import { observeProject, workflowMetadata } from './project-checks.mjs';
import { NON_REGULAR_REPO_FILE, optional, readRepoFile, workflowPath } from './project-remote.mjs';
import { readCandidateCheck } from './candidate-check.mjs';
import { api, run, openIssueTitle } from './api.mjs';
import { ApplicationFailure } from '@temporalio/activity';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { candidateMergeGate } from '../domain/shadow.mjs';
import { classifyInitialPublicationDetail, classifyInitialPublicationList, matchCreatedPublication, matchInitialPublicationRemote, observeInitialPush } from '../domain/initial-publication.mjs';
import { observeMergeReceipt } from '../domain/merge-receipt.mjs';
import { effectiveAllowedPaths, evaluateCommitPaths, matchesPathPolicyBinding, nulPaths, sensitivePaths } from '../domain/path-policy.mjs';
import { readScopeExtensions, ScopeExtensionLedgerUnreadable } from '../agents/path-scope-extensions.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { allowsChangedPaths, isValidBranch, requireSinglePrProfile, projectDigest } from '../domain/project.mjs';

const exec = promisify(execFile);
const BUILTIN_PILOT = requireSinglePrProfile({
  repository: 'wug7077-boop/xieshu-v2-pilot',
  baseBranch: 'main',
  workflow: 'pilot.yml',
  job: 'candidate-test',
  allowedPaths: ['sum.mjs', 'test/sum.test.mjs', 'test/sum-all.test.mjs', 'test/sumAll.test.mjs'],
});
const BUILTIN_PILOT_DIGEST = projectDigest(BUILTIN_PILOT);
const hex = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const pilotProject = process.env.XIESHU_PROJECT_SNAPSHOT
  ? requireSinglePrProfile(JSON.parse(process.env.XIESHU_PROJECT_SNAPSHOT))
  : BUILTIN_PILOT;
const localDelivery = Symbol('local-delivery');


function check(ok, message, conflictReason = 'binding-or-scope') {
  if (!ok) throw Object.assign(new Error(message), { conflictReason });
}

// Temporal preserves an Activity error's constructor name as its ApplicationFailure type.
class RepairPublicationUncertain extends Error {}

class InitialPublicationUncertain extends Error {}

class InitialPushUncertain extends Error {}

// 写入前的远端读取没有完成，远端尚无写入；由 Workflow 退避后沿原工单重试，用尽后返回待核对。
class InitialReadUnavailable extends Error {}

class MergeCheckPendingBeforeWrite extends Error {}

class MergeReceiptUncertain extends Error {
  constructor(cause) {
    super('GitHub 合并请求结果尚未核实', { cause });
    this.name = 'MergeReceiptUncertain';
  }
}

async function isAncestor(git, ancestor, descendant) {
  try {
    await git('merge-base', '--is-ancestor', ancestor, descendant);
    return true;
  } catch (error) {
    if (error.code === 1) return false;
    throw error;
  }
}

async function requireAncestor(git, ancestor, sha, reason) {
  if (!await isAncestor(git, ancestor, sha)) {
    check(false, '候选不属于已绑定的基线或失败候选', reason);
  }
}

// Preserve every byte emitted by git: filenames may start/end with whitespace.
async function runRaw(program, args, cwd) {
  const { stdout } = await exec(program, args, { cwd, timeout: 45_000, maxBuffer: 2_000_000, encoding: 'utf8' });
  return stdout;
}

function splitNulPaths(output) {
  if (output.length === 0) return [];
  const paths = output.split('\0');
  if (paths.at(-1) === '') paths.pop(); // git -z terminates the list with one NUL
  return paths;
}

async function listPulls(repository, query) {
  const output = await run('gh', [
    'api', '--paginate', '--slurp', '--hostname', 'github.com', `repos/${repository}/pulls?${query}`,
  ]);
  const pages = JSON.parse(output);
  if (!Array.isArray(pages) || pages.length === 0 || pages.some(page => !Array.isArray(page))) return null;
  return pages.flat();
}

function definitiveWriteRejection(error) {
  const message = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
  return /\bHTTP\s+(?:400|401|403|404|405|409|412|422)\b/i.test(message);
}

function initialPublicationBinding(input, sha, context) {
  return {
    repository: context.repository,
    baseBranch: context.base,
    branch: context.branch,
    marker: marker(input.workflowId),
    sha,
  };
}

function initialPublicationQuery(context) {
  return new URLSearchParams({
    state: 'all',
    head: context.repository.split('/')[0] + ':' + context.branch,
    per_page: '100',
  });
}

async function confirmInitialPull(context, input, sha, pr, { propagateReadError = false } = {}) {
  const binding = initialPublicationBinding(input, sha, context);
  try {
    const pull = await api(context.repository, 'pulls/' + pr);
    return classifyInitialPublicationDetail(pull, binding, pr);
  } catch (error) {
    if (propagateReadError) throw error;
    return {
      status: 'pending', repository: binding.repository, baseBranch: binding.baseBranch,
      branch: binding.branch, pr, head: null, reason: 'pull-read-unavailable',
    };
  }
}

function marker(workflowId) {
  // Retain the old marker so existing pilot PR readback remains compatible.
  return `<!-- xieshu-v2-pilot ${workflowId} -->`;
}

function validateIssue(issue) {
  if (issue === undefined || issue === null) return null;
  check(Number.isSafeInteger(issue) && issue > 0, 'Issue 编号无效');
  return issue;
}

function publicationTarget(input) {
  const {repository, baseBranch} = input?.[localDelivery]?.project ?? pilotProject;
  return {repository, baseBranch, branch: typeof input?.branch === 'string' ? input.branch : null};
}

function boundDelivery(input, sha) {
  const local = input?.[localDelivery];
  const project = local?.project ?? pilotProject;
  const digest = projectDigest(project);
  if (input?.profileDigest === undefined) {
    check(digest === BUILTIN_PILOT_DIGEST, '外部项目配置要求输入绑定 profileDigest');
    check(typeof input.branch === 'string' && input.branch.startsWith('pilot/'), '缺少 profileDigest 时仅接受 pilot 分支');
  } else {
    check(typeof input.profileDigest === 'string' && input.profileDigest === digest, '输入 profileDigest 与受信任项目快照不匹配');
  }
  const repository = project.repository;
  const branch = input?.branch;
  const base = project.baseBranch;
  check(input && input.repository === repository && input.baseBranch === base && isValidBranch(branch) && branch !== base &&
    /^[\w.-]{1,128}$/.test(input.workflowId ?? '') && hex(sha), '仓库、分支、流程或候选绑定不符');
  const workflowId = local?.workflowId ?? process.env.PILOT_WORKFLOW_ID;
  const workspaceIdentity = local?.workspaceIdentity ?? process.env.PILOT_WORKSPACE_ID;
  const expectedBranch = local?.branch ?? process.env.PILOT_BRANCH;
  check(typeof workflowId === 'string' && input.workflowId === workflowId, '流程 ID 与操作员绑定不符');
  check(typeof workspaceIdentity === 'string' && input.workspaceIdentity === workspaceIdentity, '工作区身份与操作员绑定不符');
  check(branch === (expectedBranch || (input.profileDigest === undefined && !input.sessionId ? 'pilot/single-pr' : null)), '分支与操作员绑定不符');
  check(typeof input.workspaceIdentity === 'string' && input.workspaceIdentity.length > 0, '缺少工作区身份');
  check(local ? input.sessionId === local.sessionId : (!input.sessionId || input.sessionId === process.env.PILOT_SESSION_ID), '会话绑定不符');
  if (local) check(sha === local.candidateSha || sha === local.repairSha, '交付候选必须匹配原切片、返修或整合 SHA');
  const pathPolicy = local ? local.pathPolicy : JSON.parse(process.env.XIESHU_MANAGED_PROJECT ?? 'null')?.pathPolicy;
  if (input.pathPolicyDigest !== undefined || input.pathMode !== undefined || pathPolicy !== undefined) {
    check(!input.sliceDelivery && Number.isSafeInteger(input.issue) && input.issue > 0 &&
      issueTaskId(repository, input.issue) === workflowId && branch === 'xieshu/' + workflowId &&
      matchesPathPolicyBinding(pathPolicy, repository, workflowId, input.pathPolicyDigest),
      '普通工单路径门禁与原登记版本不符');
    // Runs registered before path modes existed carry no mode and keep their original checks.
    check(input.pathMode === undefined || input.pathMode === pathPolicy.mode, '普通工单路径白名单模式与原登记不符');
  }
  const slicePathPolicy = local?.slicePathPolicy;
  if (input.sliceDelivery?.mode === 'split' && local?.allowedPaths?.some(entry => entry.endsWith('/'))) {
    const {sourceWorkflowId, slices} = input.sliceDelivery;
    check(slices?.length === 1 && slicePathPolicy?.floor &&
      matchesPathPolicyBinding(slicePathPolicy, repository, sourceWorkflowId + '/' + slices[0].id, slicePathPolicy.digest),
      '无法核对原切片路径 Floor');
  }
  return { project, digest, repository, branch, base, pathPolicy, slicePathPolicy };
}

async function trustedContext(input, sha) {
  const bound = boundDelivery(input, sha);
  const { repository, branch } = bound;
  const cwd = input[localDelivery]?.worktreePath ?? process.env.PILOT_WORKTREE;
  check(typeof cwd === 'string' && cwd.length > 0, '缺少目标工作树路径');
  const cli = process.env.ORCA_CLI_COMMAND || 'orca-ide';
  const native = JSON.parse(await run(cli, ['worktree', 'show', '--worktree', 'path:' + cwd, '--json']));
  const tree = native.result?.worktree;
  check(native.ok && tree?.identity?.key === input.workspaceIdentity && tree.projectId === 'github:' + repository && tree.path === cwd &&
    tree.branch === 'refs/heads/' + branch, 'Orca 工作区身份、项目、分支或路径不符');
  const git = (...args) => run('git', args, cwd);
  const gitRaw = (...args) => runRaw('git', args, cwd);
  const url = `https://github.com/${repository}.git`;
  check(await git('remote', 'get-url', 'origin') === url && await git('rev-parse', '--abbrev-ref', 'HEAD') === branch, 'Git 写入目标不符');
  return { ...bound, cwd, url, git, gitRaw };
}

function boundPull(pr, input, context) {
  return pr?.head?.repo?.full_name === context.repository && pr.base?.repo?.full_name === context.repository &&
    pr.head.ref === context.branch && pr.base.ref === context.base && pr.body?.includes(marker(input.workflowId));
}

async function readPull(pr, input, context) {
  check(Number.isSafeInteger(pr) && pr > 0, 'PR 编号无效');
  const pull = await api(context.repository, 'pulls/' + pr);
  check(pull?.number === pr && boundPull(pull, input, context), 'PR 与受信任仓库、分支或原流程不符', 'pr-binding');
  return pull;
}

function pullBody(input, sha, context, issue) {
  const source = input[localDelivery]?.source;
  const issueLine = issue !== null ? `\n\nCloses #${issue}` :
    source?.issue !== undefined ? `\n\n关联工单 #${source.issue}` : '';
  const provenance = source ? `\n父任务 ${source.workflowId}，源 Run ${source.runId}。\n` +
    source.slices.map(slice => `- 切片 ${slice.id} · ${slice.sha}`).join('\n') + '\n' : '';
  return `${marker(input.workflowId)}\n\n## Summary\n候选提交 ${sha}，目标仓库 ${context.repository}。\n${provenance}\n` +
    `## Evidence\nGitHub Actions 运行 ${context.project.workflow} 的 ${context.project.job} 检查，目标分支为 ${context.base}。\n\n` +
    `## Merge Danger\n合并会把候选提交 ${sha} 写入 ${context.base}；仅在该 workflow/job 对此 SHA 成功且取得匹配的人工批准后合并。${issueLine}`;
}

async function remoteBranchHead(git, url, ref) {
  const result = await git('ls-remote', '--refs', url, ref);
  if (!result) return null;
  const head = result.slice(0, 40);
  check(hex(head) && result === head + '\t' + ref, '无法核实远端分支');
  return head;
}

async function verifyCandidateScope(context, input, sha, baseHead) {
  const { git, gitRaw, project, pathPolicy, slicePathPolicy } = context;
  check(hex(baseHead), '无法核实目标分支的基线');
  const scoped = pathPolicy ?? slicePathPolicy;
  const readGit = scoped ? (...args) => git('--no-replace-objects', ...args) : git;
  await requireAncestor(readGit, baseHead, sha, 'base-diverged');
  if (input.baseSha) {
    check(hex(input.baseSha), '初始基线不是完整 SHA');
    await requireAncestor(readGit, input.baseSha, sha);
  }
  if (scoped) {
    const options = ['--no-renames', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'];
    check(await readGit('rev-parse', '--is-shallow-repository') === 'false', '完整历史是发布前路径门禁的必要条件');
    // Compare the actual net diff and every introduced commit. For merges, history
    // also includes each introduced parent, and the combined diff adds merge-only edits.
    const [net, history] = await Promise.all([
      gitRaw('--no-replace-objects', 'diff', ...options, baseHead, sha, '--'),
      gitRaw('--no-replace-objects', 'log', '--full-history', '--root', '--no-show-signature', '--no-notes', '--format=', '--diff-merges=combined',
        ...options, baseHead + '..' + sha, '--'),
    ]);
    const paths = nulPaths(net);
    const introduced = [...paths, ...nulPaths(history)];
    if (slicePathPolicy) {
      const {outside} = evaluateCommitPaths(introduced, slicePathPolicy);
      check(paths.length !== 0 && !outside.length, '候选超出原切片的路径 Floor 或允许范围' +
        (outside.length ? '：' + outside.join('、') : '（净变更为空）'));
      return;
    }
    const violations = sensitivePaths(pathPolicy, introduced);
    if (violations.length) {
      throw ApplicationFailure.nonRetryable('敏感路径发布门禁拒绝候选', 'SensitivePathsBlocked', {
        sha, baseSha: baseHead, version: pathPolicy.version, violations,
      });
    }
    check(paths.length !== 0, '候选净变更为空');
    if (pathPolicy.mode === 'strict') {
      // trustedContext already checked the original pin and Git worktree binding.
      const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
      const extensions = readScopeExtensions(common, project.repository, pathPolicy);
      check(allowsChangedPaths({...project, allowedPaths: effectiveAllowedPaths(pathPolicy, extensions)}, paths),
        '变更路径为空、非法或超出开工时固定的路径白名单');
    }
    return;
  }
  const paths = splitNulPaths(await gitRaw('diff', '--no-renames', '--name-only', '-z', baseHead, sha));
  const allowedPaths = input[localDelivery]?.allowedPaths;
  check(allowsChangedPaths(allowedPaths ? {...project, allowedPaths} : project, paths),
    '变更路径为空、非法或超出受信任 allowlist');
}

function checkRepair(repair, sha) {
  check(Number.isSafeInteger(repair?.pr) && repair.pr > 0 && hex(repair.previousSha) && repair.previousSha !== sha,
    '返修缺少原 PR 或失败候选');
}

/** 受管任务树的 pre-push 只认令牌：从源仓 Git 公共目录读取后经环境变量交给 git，推送命令行保持不变。 */
async function pushWithToken(git, cwd) {
  let token;
  try {
    const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
    token = (await readFile(path.join(common.trim(), 'xieshu-v2', 'git-hooks', 'push-token'), 'utf8')).trim();
  } catch {
    // 未安装项目级钩子的仓库没有令牌，按原样推送。
  }
  const env = token ? { ...process.env, XIESHU_PUSH_TOKEN: token } : undefined;
  return (...args) => run('git', args, cwd, { env });
}

async function verifyPrePushBaseDrift(context, input, sha, baseHead, issue) {
  const { git, pathPolicy, repository, base, url, branch } = context;
  check(hex(baseHead), '无法核实目标分支的基线');
  const readGit = pathPolicy ? (...args) => git('--no-replace-objects', ...args) : git;
  if (await isAncestor(readGit, baseHead, sha)) return;
  if (input.baseSha) {
    check(hex(input.baseSha), '初始基线不是完整 SHA');
    await requireAncestor(readGit, input.baseSha, sha);
    if (!await isAncestor(readGit, input.baseSha, baseHead)) {
      check(false, '目标分支历史已改写，不再包含开工基线', 'base-rewritten');
    }
  }
  if (issue === null || input.sliceDelivery || !hex(input.baseSha)) {
    check(false, '候选不属于已绑定的基线或失败候选', 'base-diverged');
  }
  const pulls = await listPulls(repository, initialPublicationQuery(context));
  if (!Array.isArray(pulls)) {
    throw new Error('首次推送前未能完整读取同源 PR 列表');
  }
  if (pulls.length > 0) {
    check(false, '远端已存在同源 PR，不能走主线前移换候选恢复', 'remote-pr-exists');
  }
  const remote = await remoteBranchHead(git, url, 'refs/heads/' + branch);
  if (remote !== null) {
    check(false, '远端候选分支已存在，不能走主线前移换候选恢复', 'remote-branch-exists');
  }
  throw ApplicationFailure.nonRetryable('首次推送前目标分支已前移，远端尚无写入', 'BaseBranchDiverged', {
    sha,
    baseSha: input.baseSha,
    remoteBaseSha: baseHead,
    baseBranch: base,
  });
}

/**
 * 独立审查前的只读主线前移预检：复用首次推送前的零远端写入核对。
 * 确认主线已快进前移且远端无分支/无 PR 时返回 { drifted: true, ... }；
 * 未前移时返回 { drifted: false, remoteBaseSha }（供审查对齐已同步的新基线）；
 * 读取受阻、HEAD 变化或遇到非可恢复冲突时返回 { drifted: false }，交由既有审查与 pushInitialCandidate 严格门禁兜底。
 */
export async function checkPreReviewBaseDrift(input, sha) {
  const issue = validateIssue(input?.issue);
  if (issue === null || input?.sliceDelivery || !hex(input?.baseSha) || !hex(sha)) {
    return { drifted: false };
  }
  try {
    const context = await trustedContext(input, sha);
    const { base, url, git } = context;
    if (await git('rev-parse', 'HEAD') !== sha) return { drifted: false };
    await git('fetch', url, `refs/heads/${base}`);
    const baseHead = await git('rev-parse', 'FETCH_HEAD');
    try {
      await verifyPrePushBaseDrift(context, input, sha, baseHead, issue);
      return { drifted: false, remoteBaseSha: baseHead };
    } catch (error) {
      if (error instanceof ApplicationFailure && error.type === 'BaseBranchDiverged') {
        const detail = error.details?.[0];
        if (detail?.sha === sha && hex(detail.baseSha) && hex(detail.remoteBaseSha) && detail.baseBranch === base) {
          return { drifted: true, ...detail };
        }
      }
      return { drifted: false };
    }
  } catch {
    return { drifted: false };
  }
}

async function publicationContext(input, sha, { allowBaseDrift = false } = {}) {
  const context = await trustedContext(input, sha);
  const { repository, base, url, git } = context;
  const issue = validateIssue(input.issue);
  check(await git('rev-parse', 'HEAD') === sha, '本地工作树候选已经变化');
  await git('fetch', url, `refs/heads/${base}`);
  const baseHead = await git('rev-parse', 'FETCH_HEAD');
  if (allowBaseDrift) await verifyPrePushBaseDrift(context, input, sha, baseHead, issue);
  await verifyCandidateScope(context, input, sha, baseHead);
  const title = issue === null ? '协枢单 PR 交付 · ' + input.workflowId : await openIssueTitle(repository, issue);
  return { ...context, title, issue, push: await pushWithToken(git, context.cwd) };
}

// Only a complete, empty list authorizes first creation. An observed PR stays bound
// to its number even if GitHub temporarily stops listing it between Activities.
async function existingInitialPull(context, input, sha, observedPr, options) {
  const pulls = await listPulls(context.repository, initialPublicationQuery(context));
  if (Array.isArray(pulls) && pulls.length === 0) {
    check(observedPr == null, `此前已见 PR #${observedPr}，列表暂未显示，须核对原 PR`);
    return null;
  }
  const binding = initialPublicationBinding(input, sha, context);
  const listed = classifyInitialPublicationList(pulls, binding);
  check(listed.status !== 'conflict' && listed.pr !== null, '同源 PR 占用或绑定不完整：' + listed.reason);
  check(observedPr == null || observedPr === listed.pr, '同源 PR 编号与推送前所见不符');
  const confirmed = await confirmInitialPull(context, input, sha, listed.pr, options);
  check(confirmed.status === 'confirmed', `无法核实同源 PR #${listed.pr}：${confirmed.reason}`);
  return listed.pr;
}

export async function pushInitialCandidate(input, sha) {
  let context;
  let observedPr;
  let remote;
  try {
    context = await publicationContext(input, sha, { allowBaseDrift: true });
    observedPr = await existingInitialPull(context, input, sha, null);
    remote = await remoteBranchHead(context.git, context.url, 'refs/heads/' + context.branch);
  } catch (error) {
    // 写入前的这些步骤只读远端。同源 PR 占用、绑定不符、路径门禁和基线前进是确定结论，
    // 照原样抛出；其余读取失败时远端尚无写入，由 Workflow 退避后沿原工单重试。
    if (error.conflictReason || error instanceof ApplicationFailure || error instanceof ScopeExtensionLedgerUnreadable) throw error;
    throw new InitialReadUnavailable('首次推送前未能读到目标分支、同源 PR 或远端分支', { cause: error });
  }
  const { push, url, branch } = context;
  const ref = 'refs/heads/' + branch;
  if (remote !== sha) {
    check(remote === null && observedPr === null, '远端分支与首次候选不符');
    try {
      await push('push', url, '--force-with-lease=' + ref + ':', sha + ':' + ref);
    } catch (error) {
      throw new InitialPushUncertain('Git 首次推送未取得回执，请核对原远端分支', { cause: error });
    }
  }
  return { head: sha, observedPr };
}

export async function reconcileInitialPush(input, sha) {
  const fields = publicationTarget(input);
  try {
    boundDelivery(input, sha);
  } catch (error) {
    return { status: 'conflict', ...fields, remoteHead: null, reason: error.conflictReason ?? 'binding-or-scope' };
  }
  let remoteHead;
  try {
    const url = `https://github.com/${fields.repository}.git`;
    remoteHead = await remoteBranchHead((...args) => run('git', args), url, 'refs/heads/' + fields.branch);
  } catch {
    // A transport failure or malformed ref is not evidence of a competing push.
  }
  return observeInitialPush(fields, sha, remoteHead);
}

async function createInitialPull(context, input, sha, recordCreatedPr = false) {
  const { repository, branch, base, title, issue } = context;
  let created;
  try {
    created = await api(repository, 'pulls', '--method', 'POST', '-f', 'head=' + branch, '-f', 'base=' + base,
      '-f', 'title=' + title, '-f', 'body=' + pullBody(input, sha, context, issue));
  } catch (error) {
    if (definitiveWriteRejection(error)) throw error;
    throw new InitialPublicationUncertain('GitHub 初次创建 PR 的回执尚未核实', { cause: error });
  }
  if (process.env.PILOT_LOSE_CREATE_REPLY === '1') {
    throw new InitialPublicationUncertain('试点故障注入：GitHub 建 PR 后丢失响应');
  }
  if (!Number.isSafeInteger(created?.number) || created.number < 1) {
    throw new InitialPublicationUncertain('GitHub 已接受建 PR 请求，但响应没有可核对的 PR 编号');
  }
  if (recordCreatedPr) return { status: 'created', pr: created.number };
  const receipt = await confirmInitialPull(context, input, sha, created.number);
  if (receipt.status === 'confirmed') return { pr: created.number, head: sha };
  if (receipt.status === 'conflict') {
    check(false, 'GitHub 返回的 PR 与原仓库、分支、标记或候选不符');
  }
  throw new Error(`已收到 PR #${created.number} 的编号，但尚无法确认其完整绑定；请人工核对该 PR`);
}

export async function publishCandidate(input, sha, repair, prepared) {
  let context;
  let observedPr;
  let pr;
  let remote;
  try {
    context = await publicationContext(input, sha);
    const { repository, branch, url, git } = context;
    if (prepared !== undefined) {
      check(repair == null && prepared?.head === sha && (prepared.observedPr == null ||
        (Number.isSafeInteger(prepared.observedPr) && prepared.observedPr > 0)), '首次推送记录与候选不符');
      observedPr = await existingInitialPull(context, input, sha, prepared.observedPr, { propagateReadError: true });
    } else if (repair !== undefined) {
      checkRepair(repair, sha);
      pr = await readPull(repair.pr, input, context);
      check(pr.state === 'open' && [repair.previousSha, sha].includes(pr.head.sha), '原 PR 已关闭或出现其他候选');
      await requireAncestor(git, repair.previousSha, sha);
    } else {
      const list = await api(repository, 'pulls?' + initialPublicationQuery(context));
      check(Array.isArray(list) && list.length <= 1 &&
        (!list.length || (boundPull(list[0], input, context) && list[0].state === 'open')),
      '原 PR 已关闭或分支已被占用');
      pr = list[0];
    }
    remote = await remoteBranchHead(git, url, 'refs/heads/' + branch);
  } catch (error) {
    throw publicationReadFailure(error);
  }
  if (prepared !== undefined) {
    check(remote === sha, '首次推送后远端分支与候选不符');
    return observedPr === null ? createInitialPull(context, input, sha, prepared.recordCreatedPr === true)
      : { pr: observedPr, head: sha };
  }
  const { branch, url, push } = context;
  const ref = 'refs/heads/' + branch;
  const previousHead = repair?.previousSha ?? pr?.head.sha;
  if (repair && remote === sha && pr.head.sha === sha) return { pr: pr.number, head: sha };
  if (remote !== sha) {
    check(pr ? remote === previousHead && pr.head.sha === remote : remote === null, '远端分支与原 PR 候选不符');
    try {
      await push('push', url, sha + ':' + ref);
    } catch (error) {
      if (!repair) throw error;
      throw new RepairPublicationUncertain('原 PR 的候选推送未取得回执');
    }
  }
  if (!pr) return createInitialPull(context, input, sha);
  // Git can already serve the new ref while the bound PR still reports its previous head.
  // Only that known predecessor is safe to wait for. Each retry below is a read.
  for (let attempt = 1; ; attempt += 1) {
    let confirmed;
    try {
      confirmed = await readPull(pr.number, input, context);
    } catch (error) {
      if (remote === sha) throw publicationReadFailure(error);
      if (!repair || error.conflictReason) throw error;
      throw new RepairPublicationUncertain('暂不能回读已推送的修复候选');
    }
    check(confirmed.state === 'open', '原 PR 已关闭');
    if (confirmed.head.sha === sha) return { pr: pr.number, head: sha };
    const message = `未能回读原 PR 和候选，PR #${pr.number} 当前为 ${confirmed.head.sha}，预期 ${sha}`;
    check(confirmed.head.sha === previousHead, message);
    if (repair && attempt === 5) throw new RepairPublicationUncertain(message);
    check(attempt < 5, message);
    await new Promise(resolve => setTimeout(resolve, attempt * 250));
  }
}

function publicationReadFailure(error) {
  if (error.conflictReason || error instanceof ApplicationFailure || error instanceof ScopeExtensionLedgerUnreadable) return error;
  return new InitialReadUnavailable('发布候选前未能读取工单、目标分支、PR 或远端候选分支', { cause: error });
}

/**
 * Confirm a PR number already returned by the create request. This path never
 * lists PRs, because the durable create receipt fixes the number to read.
 */
export async function confirmCreatedPublication(input, sha, pr) {
  const fields = publicationTarget(input);
  const bound = Number.isSafeInteger(pr) && pr > 0;
  try {
    const context = boundDelivery(input, sha);
    if (!bound) check(false, 'PR 编号无效');
    const receipt = await confirmInitialPull(context, input, sha, pr);
    let remoteHead;
    try {
      remoteHead = await remoteBranchHead((...args) => run('git', args),
        `https://github.com/${context.repository}.git`, 'refs/heads/' + context.branch);
    } catch {
      // A failed read is not proof that the ref is absent or different.
    }
    return matchCreatedPublication({ ...receipt, ...fields }, sha, remoteHead);
  } catch (error) {
    return {
      status: 'conflict', ...fields, pr: bound ? pr : null, head: null, remoteHead: null,
      reason: error.conflictReason ?? 'binding-or-scope',
    };
  }
}

/** Recover a first PR creation with a complete, paginated listing and an exact PR read. */
export async function reconcileInitialPublication(input, sha) {
  const fields = publicationTarget(input);
  try {
    const context = boundDelivery(input, sha);
    const binding = initialPublicationBinding(input, sha, context);
    let pulls;
    try {
      pulls = await listPulls(context.repository, initialPublicationQuery(context));
    } catch {
      return { status: 'pending', ...fields, pr: null, head: null, reason: 'pull-list-unavailable' };
    }
    const listed = classifyInitialPublicationList(pulls, binding);
    if (listed.status === 'conflict') return listed;
    if (listed.status === 'pending' && listed.pr === null) return listed;

    const receipt = await confirmInitialPull(context, input, sha, listed.pr);
    if (receipt.status !== 'confirmed') return receipt;
    let remoteHead;
    try {
      const url = `https://github.com/${context.repository}.git`;
      remoteHead = await remoteBranchHead((...args) => run('git', args), url, 'refs/heads/' + context.branch);
    } catch {
      // Keep the observed PR number while its remote ref cannot be read.
    }
    return matchInitialPublicationRemote(receipt, remoteHead);
  } catch (error) {
    const status = error.conflictReason ? 'conflict' : 'pending';
    return {
      status, ...fields, pr: null, head: null,
      reason: error.conflictReason ?? 'delivery-context-unavailable',
    };
  }
}

/** Reconcile a bound repair publication using only the original Git and PR read targets. */
export async function reconcilePublication(input, sha, repair) {
  const pr = repair?.pr;
  let head = null;
  let remoteHead = null;
  try {
    const context = await trustedContext(input, sha);
    const { repository, base, git, url, branch } = context;
    checkRepair(repair, sha);
    // A definitive conflict on one side still matters when the other read is unavailable.
    const [prRead, branchRead] = await Promise.allSettled([
      readPull(pr, input, context), remoteBranchHead(git, url, 'refs/heads/' + branch),
    ]);
    const knownHeads = [repair.previousSha, sha];
    if (branchRead.status === 'fulfilled') remoteHead = branchRead.value;
    if (prRead.status === 'fulfilled') {
      const pull = prRead.value;
      head = hex(pull.head.sha) ? pull.head.sha : null;
      check(pull.state === 'open', '原 PR 已关闭', 'pr-closed');
      check(knownHeads.includes(head), '原 PR 出现其他候选', 'unexpected-head');
    } else if (prRead.reason.conflictReason) {
      throw prRead.reason;
    }
    if (branchRead.status === 'fulfilled') {
      check(remoteHead !== null, '原分支已消失', 'branch-missing');
      check(knownHeads.includes(remoteHead), '分支出现其他候选', 'unexpected-head');
    }
    if (branchRead.status === 'rejected') throw branchRead.reason;
    if (prRead.status === 'rejected') throw prRead.reason;
    check(head !== sha || remoteHead === sha, '原 PR 和远端分支不一致', 'unexpected-head');
    if (!input[localDelivery]?.allowMovedLocalHead) check(await git('rev-parse', 'HEAD') === sha, '本地工作树候选已经变化');
    if (head !== sha || remoteHead !== sha) {
      return { status: 'pending', pr, head, remoteHead, reason: 'previous-head-visible' };
    }

    // A timeout can precede the original preflight. Recheck the allowed diff against the
    // observed target tip, including a main commit created in another clone.
    const baseHead = await remoteBranchHead(git, url, 'refs/heads/' + base);
    check(hex(baseHead), '无法核实目标分支的基线');
    try {
      await git('cat-file', '-e', baseHead + '^{commit}');
    } catch {
      // Read objects for this exact SHA without writing local refs or the operator's FETCH_HEAD.
      await git('fetch', url, '--no-write-fetch-head', '--refmap=', '--no-tags',
        '--no-recurse-submodules', '--no-auto-maintenance', baseHead);
    }
    await verifyCandidateScope(context, input, sha, baseHead);
    await requireAncestor(git, repair.previousSha, sha);
    const issue = validateIssue(input.issue);
    if (issue !== null) await openIssueTitle(repository, issue);
    return { status: 'confirmed', pr, head, remoteHead };
  } catch (error) {
    return error.conflictReason
      ? { status: 'conflict', pr, head, remoteHead, reason: error.conflictReason }
      : { status: 'pending', pr, head, remoteHead, reason: 'read-unavailable' };
  }
}

async function readBaseProjectConfig(project) {
  try {
    return {status: 'ok', observed: await observeProject(project)};
  } catch (error) {
    if (error?.code === NON_REGULAR_REPO_FILE) return {status: 'drift'};
    throw error;
  }
}

async function readCandidateWorkflow(repository, filePath, sha) {
  try {
    return {status: 'ok', file: await readRepoFile(repository, filePath, sha)};
  } catch (error) {
    if (error?.code === NON_REGULAR_REPO_FILE) return {status: 'drift'};
    throw error;
  }
}

export async function inspectCandidate(input, pr, sha) {
  const context = await trustedContext(input, sha);
  const pull = await readPull(pr, input, context);
  const result = { head: pull.head.sha, checkUrl: null };
  if (pull.head.sha !== sha || pull.state !== 'open') return { ...result, status: 'stale' };
  const managed = input[localDelivery]?.managed ?? JSON.parse(process.env.XIESHU_MANAGED_PROJECT ?? 'null');
  if (managed) {
    let effectiveWorkflowBlob = managed.workflowBlob;
    if (typeof input[localDelivery]?.resolveWorkflowBlob === 'function') {
      let resolved;
      try {
        resolved = await input[localDelivery].resolveWorkflowBlob();
      } catch {
        return {...result, status: 'read-unavailable', summary: '暂时无法核对项目 CI 配置'};
      }
      if (resolved?.status === 'read-unavailable') {
        return {...result, status: 'read-unavailable', summary: '暂时无法核对项目 CI 配置'};
      }
      if (resolved?.status === 'rejected') {
        return {...result, status: 'config-drift', reason: 'project-ci-config-drift',
          summary: '项目 CI 配置漂移，请核对并重新验收项目 CI 配置后恢复'};
      }
      if (resolved?.status === 'ok') {
        effectiveWorkflowBlob = resolved.workflowBlob;
      }
    }
    try {
      const workflowFile = workflowPath(context.project);
      const [base, candidate, workflow] = await Promise.all([
        readBaseProjectConfig(context.project),
        readCandidateWorkflow(context.repository, workflowFile, sha),
        optional(workflowMetadata(context.project)),
      ]);
      if (base.status === 'drift' || base.observed.repo.id !== managed.repositoryId ||
          !effectiveWorkflowBlob || base.observed.file?.sha !== effectiveWorkflowBlob ||
          workflow?.state !== 'active' || workflow?.path !== workflowFile) {
        return {...result, status: 'config-drift', reason: 'project-ci-config-drift',
          summary: '项目 CI 配置漂移，请核对并重新验收项目 CI 配置后恢复'};
      }
      if (candidate.status === 'drift' || candidate.file?.sha !== effectiveWorkflowBlob) {
        return {...result, status: 'config-drift', reason: 'candidate-workflow-drift',
          summary: '候选分支 CI 配置与已验收基线不符，请同步基线或核对工作流改动'};
      }
    } catch {
      return {...result, status: 'read-unavailable', summary: '暂时无法核对项目 CI 配置'};
    }
  }
  return readCandidateCheck({repository: context.repository, branch: context.branch, base: context.base,
    workflow: context.project.workflow, jobName: context.project.job, pr, sha}, result, api,
    {requireVerification: input.verifyForMerge === true});
}

function validVerification(verification, context, pr, sha) {
  return verification?.repository === context.repository && verification.pr === pr &&
    verification.headSha === sha && verification.headBranch === context.branch &&
    verification.baseBranch === context.base && verification.workflow === context.project.workflow &&
    verification.jobName === context.project.job && Number.isSafeInteger(verification.runId) &&
    verification.runId > 0 && Number.isSafeInteger(verification.attempt) && verification.attempt > 0 &&
    hex(verification.baseSha) && hex(verification.testedSha) && Number.isSafeInteger(verification.workflowId);
}

async function verifyRunBinding(input, context, pr, sha, verification) {
  check(validVerification(verification, context, pr, sha), '候选验证身份不完整或绑定不匹配');
  const run = await api(context.repository, `actions/runs/${verification.runId}`);
  check(run?.id === verification.runId && run.head_sha === sha &&
    run.head_repository?.full_name === context.repository && run.head_branch === context.branch &&
    run.event === 'pull_request' && run.workflow_id === verification.workflowId, '验证运行与候选不匹配');
  const pull = await readPull(pr, input, context);
  check(pull.state === 'open' && !pull.merged && pull.head.sha === sha &&
    pull.head.ref === verification.headBranch && pull.base.ref === verification.baseBranch,
    '验证运行对应的 PR 已变化');
  return run;
}

export async function requestVerificationRerun(input, approval, pr, sha, verification) {
  const context = await trustedContext(input, sha);
  check(validMergeApproval(input, approval) && approval.repository === context.repository &&
    approval.pr === pr && approval.sha === sha, '人工决定与仓库、PR 或 SHA 不匹配');
  const approvalEvidence = await persistedMergeApproval(input, approval);
  if (approvalEvidence === 'pending') {
    throw ApplicationFailure.nonRetryable('原始批准文件 approval.json 暂不可用，尚未发送 GitHub 重测请求',
      'VerificationRerunReadUnavailable');
  }
  check(approvalEvidence === 'confirmed', '原始用户决定未确认');
  try {
    const initialRun = await verifyRunBinding(input, context, pr, sha, verification);
    check(initialRun.run_attempt === verification.attempt, '验证运行尝试已变化，禁止重复重测');
    const baseline = await readCandidateCheck({repository: context.repository, branch: context.branch, base: context.base,
      workflow: context.project.workflow, jobName: context.project.job, pr, sha},
    {head: sha, checkUrl: initialRun.html_url}, api,
    {requireVerification: true, runId: verification.runId, expectedAttempt: verification.attempt, requireLatestRun: true,
      frozenBaseSha: verification.baseSha});
    check(baseline.status === 'passed' && baseline.verification?.baseSha === verification.baseSha &&
      baseline.verification?.testedSha === verification.testedSha, '初次验证凭据已失效，不能请求重测');
  } catch (error) {
    if (error?.conflictReason) throw error;
    // This failure happened before any POST. Keep it out of next-attempt readback.
    throw ApplicationFailure.create({message: 'GitHub 重测前置读取暂不可用，尚未发送重测请求',
      type: 'VerificationRerunReadUnavailable', nonRetryable: true, cause: error});
  }
  try {
    await run('gh', ['api', '--hostname', 'github.com',
      `repos/${context.repository}/actions/runs/${verification.runId}/rerun`, '--method', 'POST']);
  } catch (error) {
    if (!definitiveWriteRejection(error)) {
      throw ApplicationFailure.create({message: 'GitHub 重测请求回执不明，不得重复提交',
        type: 'VerificationRerunUncertain', nonRetryable: true, cause: error});
    }
    throw error;
  }
  return {status: 'requested', runId: verification.runId, previousAttempt: verification.attempt,
    expectedAttempt: verification.attempt + 1};
}

// Read the exact rerun attempt following a lost POST receipt.
async function reconcileVerificationRequest(input, pr, sha, verification) {
  const context = await trustedContext(input, sha);
  const run = await verifyRunBinding(input, context, pr, sha, verification);
  if (run.run_attempt !== verification.attempt + 1) return null;
  return {runId: run.id, previousAttempt: verification.attempt, expectedAttempt: run.run_attempt};
}

export async function inspectVerificationRerun(input, pr, sha, verification, {preserveReadFailure = false} = {}) {
  const context = await trustedContext(input, sha);
  try {
    const run = await verifyRunBinding(input, context, pr, sha, verification);
    if (run.run_attempt < verification.attempt + 1) return {status: 'pending', head: sha};
    if (run.run_attempt !== verification.attempt + 1) return {status: 'stale', head: sha,
      summary: '重测运行已出现额外尝试，请重新确认候选并发起新的合并前验证。'};
    const result = await readCandidateCheck({repository: context.repository, branch: context.branch, base: context.base,
      workflow: context.project.workflow, jobName: context.project.job, pr, sha},
    {head: sha, checkUrl: run.html_url}, api,
    {requireVerification: true, runId: verification.runId, expectedAttempt: verification.attempt + 1,
      requireLatestRun: true});
    if (result.status === 'passed' && (result.verification?.runId !== verification.runId ||
        result.verification?.attempt !== run.run_attempt)) {
      return {status: 'stale', head: sha, checkUrl: run.html_url,
        summary: '重测凭据与已批准的候选基线不一致，请更新分支后重新验证。'};
    }
    return result;
  } catch (error) {
    if (error?.conflictReason) return {status: 'stale', head: sha,
      summary: 'PR、候选或目标基线已变化，请更新分支后重新验证。'};
    return {status: preserveReadFailure ? 'read-unavailable' : 'pending', head: sha};
  }
}

export async function mergeCandidate(input, pr, sha, {beforeWrite} = {}) {
  const context = await trustedContext(input, sha);
  const approval = input.approval;
  check(validMergeApproval(input, approval) && approval.repository === context.repository &&
    approval.pr === pr && approval.sha === sha, '人工决定与仓库、PR 或 SHA 不匹配');
  const approvalEvidence = await persistedMergeApproval(input, approval);
  check(approvalEvidence === 'confirmed', approvalEvidence === 'pending'
    ? '原始用户决定暂不可用' : '原始用户决定未与当前动作绑定');
  const pull = await readPull(pr, input, context);
  check(pull.head.sha === sha, '批准的候选已过期');
  let mergeWriteStarted = false;
  if (!pull.merged) {
    const observed = await inspectCandidate(input, pr, sha);
    if (observed.status === 'read-unavailable') {
      throw new InitialReadUnavailable(observed.summary ?? '合并前无法核对项目 CI 配置，合并请求尚未发送');
    }
    if (observed.status === 'config-drift') {
      check(false, observed.summary ?? '项目 CI 配置漂移，合并请求已拒绝', observed.reason ?? 'project-ci-config-drift');
    }
    const gate = candidateMergeGate({ repository: context.repository, pr, sha, currentHead: pull.head.sha, approval, check: observed });
    if (gate === 'pending-check') throw new MergeCheckPendingBeforeWrite('已批准候选的 CI 尚未完成，合并请求尚未发送');
    if (input.verifyForMerge) {
      const baseline = input.verification;
      const proof = observed.verification;
      if (gate !== 'eligible' || !validVerification(baseline, context, pr, sha) ||
          !proof || proof.runId !== baseline.runId || proof.attempt !== baseline.attempt + 1 ||
          proof.workflowId !== baseline.workflowId) {
        throw ApplicationFailure.nonRetryable(observed.summary ?? '合并前验证与批准的运行或轮次不符',
          'MergeVerificationChangedBeforeWrite', {status: observed.status === 'failed' ? 'failed' : 'stale', head: observed.head});
      }
    } else check(gate === 'eligible', '当前候选、检查与人工决定未对齐');
    await beforeWrite?.();
    if (input.verifyForMerge) {
      const target = await api(context.repository, `branches/${encodeURIComponent(context.base)}`);
      if (target?.commit?.sha !== observed.verification.baseSha) {
        throw ApplicationFailure.nonRetryable('目标分支在重测后前进，请在当前目标上重新验证',
          'MergeVerificationChangedBeforeWrite', {status: 'stale', head: sha});
      }
    }
    let merged;
    mergeWriteStarted = true;
    try {
      merged = await api(context.repository, 'pulls/' + pr + '/merge', '--method', 'PUT', '-f', 'sha=' + sha, '-f', 'merge_method=merge');
    } catch (error) {
      if (definitiveWriteRejection(error)) throw error;
      throw new MergeReceiptUncertain(error);
    }
    if (merged?.merged === false) check(false, '托管端拒绝合并候选');
    if (merged?.merged !== true) throw new MergeReceiptUncertain(new Error('GitHub 合并响应缺少明确 merged 布尔值'));
  }
  let receipt;
  try {
    receipt = await readPull(pr, input, context);
    check(receipt.merged === true && receipt.head.sha === sha && hex(receipt.merge_commit_sha), '无法确认原候选的合并回执');
  } catch (error) {
    if (mergeWriteStarted) throw new MergeReceiptUncertain(error);
    throw error;
  }
  return { mergeSha: receipt.merge_commit_sha };
}

function mergeObservation(status, repository, baseBranch, pr, pull = null, reason = undefined) {
  return {
    status,
    repository,
    baseBranch,
    pr,
    head: typeof pull?.head?.sha === 'string' && hex(pull.head.sha) ? pull.head.sha : null,
    mergeSha: pull?.merged === true && typeof pull?.merge_commit_sha === 'string' && hex(pull.merge_commit_sha)
      ? pull.merge_commit_sha
      : null,
    ...(reason ? { reason } : {}),
  };
}

function validMergeApproval(input, approval) {
  return !!input && approval?.repository === input.repository &&
    Number.isSafeInteger(approval.pr) && approval.pr > 0 &&
    typeof approval.sha === 'string' && hex(approval.sha) &&
    typeof approval.decisionId === 'string' && approval.decisionId.trim().length > 0;
}

async function persistedMergeApproval(input, approval) {
  const file = input[localDelivery]?.approvalFile ?? process.env.PILOT_APPROVAL_FILE;
  if (!file) return 'pending';
  let record;
  try {
    record = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return 'pending';
  }
  const matches = record && typeof record === 'object' && record.action === 'merge' && record.workflowId === input.workflowId &&
    record.repository === approval.repository && record.pr === approval.pr &&
    record.sha === approval.sha && record.decisionId === approval.decisionId &&
    typeof record.source === 'string' && record.source.trim().length > 0;
  return matches ? 'confirmed' : 'conflict';
}

/** Read the result of an already-authorized merge without issuing another write. */
export async function reconcileMerge(input, approval) {
  const repository = input?.repository ?? null;
  const baseBranch = input?.baseBranch ?? null;
  const pr = approval?.pr ?? null;
  if (!validMergeApproval(input, approval)) {
    return mergeObservation('conflict', repository, baseBranch, pr, null, 'approval-binding-mismatch');
  }
  const approvalEvidence = await persistedMergeApproval(input, approval);
  if (approvalEvidence === 'pending') {
    return mergeObservation('pending', repository, baseBranch, pr, null, 'approval-record-unavailable');
  }
  if (approvalEvidence === 'conflict') {
    return mergeObservation('conflict', repository, baseBranch, pr, null, 'approval-binding-mismatch');
  }

  let context;
  try {
    context = boundDelivery(input, approval.sha);
  } catch (error) {
    if (error.conflictReason) {
      return mergeObservation('conflict', repository, baseBranch, pr, null, 'delivery-binding-mismatch');
    }
    return mergeObservation('pending', repository, baseBranch, pr, null, 'delivery-context-unavailable');
  }

  let pull;
  try {
    // Reconciliation must distinguish a conflicting observed value from a field
    // GitHub has not made available yet. readPull is intentionally stricter for
    // write preflights, so classify the raw read-only response here.
    pull = await api(context.repository, 'pulls/' + pr);
  } catch (error) {
    return mergeObservation('pending', repository, baseBranch, pr, null, 'github-read-unavailable');
  }
  return observeMergeReceipt({
    repository: context.repository,
    baseBranch: context.base,
    branch: context.branch,
    pr,
    sha: approval.sha,
    marker: marker(input.workflowId),
    pull,
  });
}

/** Validate an observed repair with the same Git read preflight used at publication. */
export async function verifyLocalRepair(input, binding, sha, previousSha) {
  const {git} = await publicationContext({...input, [localDelivery]: {...binding, repairSha: sha}}, sha);
  await requireAncestor(git, previousSha, sha);
}

/** Install a local capability on Activity input. Temporal payloads cannot supply this symbol. */
export function githubActivitiesFor(resolve) {
  const activities = {pushInitialCandidate, reconcileInitialPush, publishCandidate, confirmCreatedPublication,
    reconcileInitialPublication, reconcilePublication, inspectCandidate, requestVerificationRerun,
    inspectVerificationRerun, reconcileVerificationRequest, mergeCandidate, reconcileMerge};
  return Object.fromEntries(Object.entries(activities).map(([name, activity]) => [
    name, async (input, ...args) => activity({...input, [localDelivery]: await resolve(input)}, ...args),
  ]));
}
