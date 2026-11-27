import { spawnSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { issueTaskId } from '../../domain/issue-task.mjs';
import { bindPathPolicy, bindWorktreeScope, parsePathPolicy } from '../../domain/path-policy.mjs';
import { hookStatus, observeHook, ruleReason } from '../gate-health.mjs';
import { readPublication } from '../gate-publication-evidence.mjs';
import { attemptCommit, caseResult, probeFailure, publicationFixture, publicationProbe, readLedger } from '../gate-smoke.mjs';
import { precommitGate } from '../precommit-gate.mjs';
import { openFixture, precommitSmoke, smokeGit } from '../precommit-smoke.mjs';
import { worktreePathPolicy } from '../project-precommit.mjs';
import { defineGate } from './index.mjs';

const fixtureRepository = 'wug7077-boop/xieshu-v2-fixture';
const outside = /超出该任务的允许范围/;

/** 未启用严格白名单：按本单配置关闭，不计入总健康状态。 */
const closed = () => ({status: 'disabled', inactive: true, stages: {commit: 'disabled', publish: 'disabled'},
  detail: '未启用严格白名单（一般路径模式 open）：工作树 Hook 与候选发布都不核对路径清单，路径只按敏感路径门禁核对。',
  observedAt: new Date().toISOString()});

/** 切片与治理工作树的范围只保存在工作树里：读取 Hook 私有目录中的存量快照。 */
async function storedScope(status) {
  try { return JSON.parse(await readFile(status.managedPolicyFile, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function health(context) {
  const {registration, tree, readOperation, address, readHistory} = context;
  try {
    const policy = worktreePathPolicy(registration, tree, readOperation);
    if (policy?.mode === 'open') return closed();
    const {target, status} = await observeHook(context, policy);
    // 切片与治理工作树没有独立的发布 Run：只按存量快照核对本地 Hook。
    const scope = policy ?? (['slice', 'governance'].includes(status.identity?.role) ? await storedScope(status) : undefined);
    if (!scope) return {status: 'unavailable', detail: '该工作树不是带路径快照的普通工单工作树', observedAt: new Date().toISOString()};
    if (scope.mode === 'open') return closed();
    // 模式引入前的登记只在候选发布前核对路径；严格白名单另在提交时核对本地 Hook。
    const commit = scope.mode === 'strict' ? hookStatus(status) : undefined;
    const publication = policy ? await readPublication({profile: registration.profile, tree, policy,
      address: readOperation(policy.taskId + '-intake')?.address ?? address, readHistory}) : undefined;
    const published = publication && (publication.status === 'verified' ? 'healthy' : publication.status);
    return {
      // 发布证据不抵消未安装或失效的本地 Hook；本地 Hook 只是待验证时，发布阶段的异常优先呈现。
      status: commit === undefined ? published : commit === 'pending' && published && published !== 'healthy' ? published : commit,
      stages: {...(commit && {commit}), ...(published && {publish: published})},
      observedAt: new Date().toISOString(),
      detail: commit === undefined ? publication.detail
        : status.effective === 'enabled' ? '严格白名单已在提交时启用，等待真实执行证据。'
        : ruleReason(status) ?? '已按工作树私有配置核对提交前的路径检查',
      evidence: {target, hook: status, taskId: scope.taskId, mode: scope.mode ?? 'legacy',
        ...(policy && {policyVersion: policy.version, publication})},
    };
  } catch (error) {
    return {status: 'error', detail: '只读探针无法核对路径范围检查：' + error.message, observedAt: new Date().toISOString()};
  }
}

/** 严格白名单下在受管树提交：清单内的路径放行，清单外的路径被 pre-commit 阻断且 HEAD 与暂存区不变。 */
async function scopeCases(root, subject, policy, identity, beyond) {
  const {target, expectedCommon} = await openFixture(root);
  const options = {target, expectedCommon, policy, ...(identity && {identity})};
  await precommitGate('enable', options, smokeGit);
  try {
    const inside = await attemptCommit(target, policy.allowlist[0], 'candidate\n', outside);
    const blocked = await attemptCommit(target, beyond, 'export const candidate = 1;\n', outside);
    return [caseResult(subject + '：白名单内的路径正常提交', 'miss', inside.blocked === false, inside.detail),
      caseResult(subject + '：白名单外的路径在 git commit 被阻断', 'hit', blocked.blocked && blocked.unchanged, blocked.detail)];
  } finally {
    await precommitGate('uninstall', options, smokeGit);
  }
}

async function smoke({standIns} = {}) {
  let fixture;
  try {
    fixture = await precommitSmoke('init');
    const strict = bindPathPolicy(fixtureRepository, issueTaskId(fixtureRepository, 17),
      parsePathPolicy(fixtureRepository, {rules: []}), {mode: 'strict', paths: ['README.md']});
    const slice = bindWorktreeScope(fixtureRepository, 'slices-trial/A', ['A.mjs']);
    const cases = [
      ...await scopeCases(fixture.root, '严格白名单工单', strict, undefined, 'outside.md'),
      ...await scopeCases(fixture.root, '切片', slice, {role: 'slice', workflowId: 'slices-trial', sliceId: 'A'}, 'B.mjs'),
    ];
    // 候选含清单外的普通改动：发布在第一次推送之前拒绝，远端零写入。
    const prepared = await publicationFixture(path.join(fixture.root, 'publish'), strict, true, false, ['src/extra.mjs']);
    const {error} = publicationProbe(strict, prepared, standIns);
    const pushed = spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + prepared.branch],
      {cwd: prepared.remote}).status === 0;
    const records = await readLedger(prepared.ledger);
    cases.push(caseResult('清单外的普通改动在候选推送前被阻断', 'hit',
      /超出开工时固定的路径白名单/.test(error?.message ?? '') && !pushed &&
        !records.some(row => row.transport === 'push' || row.refused), error?.message ?? '发布意外放行'));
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
  id: 'allowed-paths',
  name: 'Allowed Paths · 路径范围检查',
  purpose: '严格白名单的工单与切片只提交开工时固定的路径，候选推送前再核对一次；一般路径模式只按敏感路径核对。',
  timings: [
    {at: 'commit', effect: '严格白名单的工单与切片拒绝清单外的本地提交，工作树与暂存区保持原样',
      records: 'git commit 标准错误中的越界路径清单；无长期执行记录'},
    {at: 'publish', effect: '严格白名单工单的候选含清单外改动时拒绝推送，远端分支不会出现该候选',
      records: '原交付 Workflow 历史中 pushInitialCandidate 的放行或失败活动及 SHA'},
  ],
  health,
  smoke,
});
