import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { issueTaskId } from '../../domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../../domain/path-policy.mjs';
import { readPublication, worktreePathPolicy } from '../gate-publication-evidence.mjs';
import { caseResult, probeFailure, publicationFixture, publicationProbe, readLedger } from '../gate-smoke.mjs';
import { defineGate } from './index.mjs';

const fixtureRepository = 'wug7077-boop/xieshu-v2-fixture';

async function health(context) {
  const {registration, tree, readOperation, address, readHistory} = context;
  try {
    const policy = worktreePathPolicy(registration, tree, readOperation);
    if (!policy) return {status: 'unavailable', detail: '该工作树不是带路径快照的普通工单工作树', observedAt: new Date().toISOString()};
    const publication = await readPublication({profile: registration.profile, tree, policy,
      address: readOperation(policy.taskId + '-intake')?.address ?? address, readHistory});
    return {status: publication.status === 'verified' ? 'healthy' : publication.status,
      observedAt: new Date().toISOString(), detail: publication.detail,
      evidence: {policyVersion: policy.version, taskId: policy.taskId, publication}};
  } catch (error) {
    return {status: 'error', detail: '只读探针无法核对敏感路径门禁：' + error.message, observedAt: new Date().toISOString()};
  }
}

async function smoke({standIns} = {}) {
  let root;
  try {
    const policy = bindPathPolicy(fixtureRepository, issueTaskId(fixtureRepository, 17),
      parsePathPolicy(fixtureRepository, {rules: [{id: 'project.private', path: 'private/'}]}));
    root = await mkdtemp(path.join(await realpath(tmpdir()), 'xieshu-gate-smoke-'));
    const cases = [];
    for (const scenario of ['blocked', 'reverted', 'clean']) {
      const clean = scenario === 'clean';
      const prepared = await publicationFixture(path.join(root, scenario), policy, clean, scenario === 'reverted');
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
      cases, cleanup: '临时仓库及裸仓已删除', checkedAt: new Date().toISOString()};
  } catch (error) {
    return {verdict: 'error', scope: '隔离临时 Git 仓库与本地裸仓',
      cases: [probeFailure('夹具', 'hit', error)], cleanup: '临时仓库由 finally 清理',
      checkedAt: new Date().toISOString()};
  } finally {
    if (root) await rm(root, {recursive: true, force: true});
  }
}

export default defineGate({
  id: 'sensitive-path',
  name: 'Sensitive Paths · 敏感路径门禁',
  purpose: '按工单固定的路径快照在候选发布前阻断敏感路径。',
  timings: [
    {at: 'publish', effect: '命中时拒绝 pushInitialCandidate，远端分支不会出现该候选', records: '原交付 Workflow 历史中的 SensitivePathsBlocked 失败活动及 SHA/版本'},
  ],
  health,
  smoke,
});
