import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { issueTaskId } from '../../domain/issue-task.mjs';
import { bindPathPolicy, matchesPathPolicyBinding, parsePathPolicy } from '../../domain/path-policy.mjs';
import { readScopeExtensions } from '../../agents/path-scope-extensions.mjs';
import { readPublication, worktreePathPolicy } from '../gate-publication-evidence.mjs';
import { caseResult, probeFailure, publicationFixture, publicationProbe, readLedger } from '../gate-smoke.mjs';
import { defineGate } from './index.mjs';

const fixtureRepository = 'wug7077-boop/xieshu-v2-fixture';

/** 未启用严格白名单：按本单配置关闭，不计入总健康状态。 */
const closed = () => ({status: 'disabled', inactive: true,
  detail: '未启用严格白名单（一般路径模式 open）：候选发布不核对路径清单，路径只按敏感路径门禁核对。',
  observedAt: new Date().toISOString()});

async function health(context) {
  const {registration, tree, readOperation, address, readHistory, run} = context;
  try {
    const policy = worktreePathPolicy(registration, tree, readOperation);
    if (!policy) return {status: 'unavailable', detail: '该工作树不是带路径快照的普通工单工作树', observedAt: new Date().toISOString()};
    if (policy.mode === 'open') return closed();
    let scopeExtensions;
    if (policy.mode === 'strict' && run && tree.path) {
      if (!matchesPathPolicyBinding(policy, policy.repository, policy.taskId, policy.digest)) throw new Error('原策略快照无效');
      const common = await realpath((await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], tree.path)).trimEnd());
      scopeExtensions = readScopeExtensions(common, policy.repository, policy);
    }
    const publication = await readPublication({profile: registration.profile, tree, policy,
      address: readOperation(policy.taskId + '-intake')?.address ?? address, readHistory});
    return {
      status: publication.status === 'verified' ? 'healthy' : publication.status,
      observedAt: new Date().toISOString(),
      detail: scopeExtensions?.length ? publication.detail + '。本任务已授权扩窗 ' + scopeExtensions.length + ' 条' : publication.detail,
      evidence: {taskId: policy.taskId, mode: policy.mode ?? 'legacy', policyVersion: policy.version, publication,
        ...(scopeExtensions && {scopeExtensions})},
    };
  } catch (error) {
    return {status: 'error', detail: '只读探针无法核对路径范围检查：' + error.message, observedAt: new Date().toISOString()};
  }
}

async function smoke({standIns} = {}) {
  let root;
  try {
    const policy = bindPathPolicy(fixtureRepository, issueTaskId(fixtureRepository, 17),
      parsePathPolicy(fixtureRepository, {rules: []}), {mode: 'strict', paths: ['README.md']});
    root = await mkdtemp(path.join(await realpath(tmpdir()), 'xieshu-gate-smoke-'));
    // 候选含清单外的普通改动：发布在第一次推送之前拒绝，远端零写入。
    const prepared = await publicationFixture(path.join(root, 'publish'), policy, true, false, ['src/extra.mjs']);
    const {error} = publicationProbe(policy, prepared, standIns);
    const pushed = spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + prepared.branch],
      {cwd: prepared.remote}).status === 0;
    const records = await readLedger(prepared.ledger);
    const cases = [caseResult('清单外的普通改动在候选推送前被阻断', 'hit',
      /超出开工时固定的路径白名单/.test(error?.message ?? '') && !pushed &&
        !records.some(row => row.transport === 'push' || row.refused), error?.message ?? '发布意外放行')];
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
  id: 'allowed-paths',
  name: 'Allowed Paths · 路径范围检查',
  purpose: '严格白名单的工单在候选推送前核对开工范围和已授权扩窗，并回读授权条目。一般路径模式只按敏感路径核对。',
  timings: [
    {at: 'publish', effect: '严格白名单工单的候选含清单外改动时拒绝推送，远端分支不会出现该候选',
      records: '原交付 Workflow 历史中 pushInitialCandidate 的放行或失败活动及 SHA'},
  ],
  health,
  smoke,
});
