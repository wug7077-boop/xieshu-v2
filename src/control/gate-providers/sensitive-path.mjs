import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { issueTaskId } from '../../domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../../domain/path-policy.mjs';
import { hookStatus, observeHook, ruleReason } from '../gate-health.mjs';
import { readPublication } from '../gate-publication-evidence.mjs';
import { attemptCommit, caseResult, probeFailure, publicationFixture, publicationProbe, readLedger } from '../gate-smoke.mjs';
import { precommitGate } from '../precommit-gate.mjs';
import { openFixture, precommitSmoke, smokeGit, smokeGitEnv } from '../precommit-smoke.mjs';
import { worktreePathPolicy } from '../project-precommit.mjs';
import { defineGate } from './index.mjs';

const fixtureRepository = 'wug7077-boop/xieshu-v2-fixture';
const whitespace = /trailing whitespace/;

async function health(context) {
  const {registration, tree, readOperation, address, readHistory} = context;
  try {
    const policy = worktreePathPolicy(registration, tree, readOperation);
    if (!policy) return {status: 'unavailable', detail: '该工作树不是带路径快照的普通工单工作树', observedAt: new Date().toISOString()};
    const {target, status} = await observeHook(context, policy);
    const publication = await readPublication({profile: registration.profile, tree, policy,
      address: readOperation(policy.taskId + '-intake')?.address ?? address, readHistory});
    const hook = hookStatus(status);
    const published = publication.status === 'verified' ? 'healthy' : publication.status;
    const aggregate = hook === 'pending' && published !== 'healthy' ? published : hook;
    return {
      status: aggregate,
      stages: {commit: hook, publish: published},
      observedAt: new Date().toISOString(),
      detail: status.effective === 'enabled' ? '提交时提示已启用，等待真实执行证据。' : (ruleReason(status) ?? '已按私有配置核对 Hook。'),
      evidence: {target, hook: status, policyVersion: policy.version, taskId: policy.taskId, publication},
    };
  } catch (error) {
    return {status: 'error', detail: '只读探针无法核对敏感路径门禁：' + error.message, observedAt: new Date().toISOString()};
  }
}

async function commitCases(root, policy) {
  const {target, expectedCommon} = await openFixture(root);
  const options = {target, expectedCommon, policy};
  await precommitGate('enable', options, smokeGit);
  try {
    // 命中只提示并放行；同时确认暂存差异自身的问题仍会阻断。
    await mkdir(path.join(target, '.github/workflows'), {recursive: true});
    await writeFile(path.join(target, '.github/workflows/extra.yml'), 'name: extra\n');
    await mkdir(path.join(target, 'private'), {recursive: true});
    await writeFile(path.join(target, 'private/secret.txt'), 'fixture secret\n');
    await smokeGit(target, ['add', '--', '.github/workflows/extra.yml', 'private/secret.txt']);
    const before = await smokeGit(target, ['rev-parse', 'HEAD']);
    const warned = spawnSync('git', ['commit', '-m', 'warn and allow'], {cwd: target, env: smokeGitEnv(), encoding: 'utf8'});
    const output = warned.stderr + warned.stdout;
    if (warned.error) throw warned.error;
    const cases = [caseResult('敏感路径提交只提示并放行', 'warn', warned.status === 0 &&
      output.includes('platform.github-workflows') && output.includes(policy.rules[0].id) &&
      await smokeGit(target, ['rev-parse', 'HEAD']) !== before, output.trim())];
    const blocked = await attemptCommit(target, 'bad.txt', 'bad \n', whitespace);
    cases.push(caseResult('暂存差异仍阻断提交', 'hit', blocked.blocked && blocked.unchanged, blocked.detail));
    return cases;
  } finally {
    await precommitGate('uninstall', options, smokeGit);
  }
}

async function smoke({standIns} = {}) {
  let fixture;
  try {
    // 复用生产夹具布局，满足 precommitGate 对 linked worktree 的严格核对。
    fixture = await precommitSmoke('init');
    const policy = bindPathPolicy(fixtureRepository, issueTaskId(fixtureRepository, 17),
      parsePathPolicy(fixtureRepository, {rules: [{id: 'project.private', path: 'private/'}]}));
    const cases = await commitCases(fixture.root, policy);
    for (const scenario of ['blocked', 'reverted', 'clean']) {
      const clean = scenario === 'clean';
      const prepared = await publicationFixture(path.join(fixture.root, scenario), policy, clean, scenario === 'reverted');
      const {error, result} = publicationProbe(policy, prepared, standIns);
      const pushed = spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + prepared.branch],
        {cwd: prepared.remote}).status === 0;
      const records = await readLedger(prepared.ledger);
      const pushes = records.filter(row => row.transport === 'push').length;
      const refused = records.some(row => row.refused);
      cases.push(clean
        ? caseResult('干净候选推送到隔离裸仓', 'miss',
          !error && result?.head === prepared.sha && pushed && pushes === 1 && !refused, '隔离裸仓收到唯一一次推送。GitHub 与 Orca 只应答声明的读取。')
        : caseResult(scenario === 'reverted' ? '已还原的敏感历史仍阻断推送' : '敏感候选在推送前被阻断', 'hit',
          error?.type === 'SensitivePathsBlocked' && error.details?.sha === prepared.sha &&
          error.details?.violations?.some(row => row.rule === 'platform.github-workflows' &&
            row.path === '.github/workflows/extra.yml') && !pushed && pushes === 0 && !refused,
          error?.message ?? '发布意外放行'));
    }
    return {verdict: cases.every(item => item.outcome === 'as-expected') ? 'passed' : 'failed',
      scope: '隔离临时 Git 仓库、本地裸仓与 git/gh/Orca 替身；不接触真实登记、远程 GitHub 或现有 Run',
      cases, cleanup: 'hook 已卸载，临时仓库及裸仓已删除', checkedAt: new Date().toISOString()};
  } catch (error) {
    return {verdict: 'error', scope: '隔离临时 Git 仓库与本地裸仓',
      cases: [probeFailure('夹具', 'hit', error)], cleanup: '临时仓库由 finally 清理',
      checkedAt: new Date().toISOString()};
  } finally {
    if (fixture) await rm(fixture.root, {recursive: true, force: true});
  }
}

export default defineGate({
  id: 'sensitive-path',
  name: 'Sensitive Paths · 敏感路径门禁',
  purpose: '按工单固定的路径快照在提交时提示敏感路径，并在候选发布前阻断。',
  timings: [
    {at: 'commit', effect: '命中仅输出 JSON 提示并允许本地提交；空白和冲突标记仍由 staged-diff 阻断', records: 'git commit 标准错误中的 JSON 警告；无持久记录'},
    {at: 'publish', effect: '命中时拒绝 pushInitialCandidate，远端分支不会出现该候选', records: '原交付 Workflow 历史中的 SensitivePathsBlocked 失败活动及 SHA/版本'},
  ],
  health,
  smoke,
});
