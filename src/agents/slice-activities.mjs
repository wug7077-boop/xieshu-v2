import { activityInfo } from '@temporalio/activity';
import { allowsChangedPaths } from '../domain/project.mjs';
import { bindWorktreeScope, evaluateCommitPaths, nulPaths, writableScopePaths } from '../domain/path-policy.mjs';
import { issueCardBrief } from '../domain/issue-card.mjs';
import { command } from './native-orca.mjs';
import { observeSliceReport } from './orca.mjs';
import { startWorkspaceWriter, writerWorkspace } from './workspace-writer.mjs';
import { readWorktreeWriter } from './writer-claims.mjs';

export function sliceActivities({request, project, runId, plans, targets, claimBinding, pathFloor, agentProfile},
  {readWorkspace = writerWorkspace, observeReport = observeSliceReport, writer = startWorkspaceWriter} = {}) {
  function scopeFor(slice) {
    const allowed = plans.get(slice.id).allowedPaths;
    if (!pathFloor) return {allowedPaths: allowed};
    const policy = bindWorktreeScope(request.repository, request.workflowId + '/' + slice.id, allowed, pathFloor);
    return {policy, allowedPaths: writableScopePaths(policy)};
  }
  async function resolve(slice) {
    const execution = activityInfo().workflowExecution;
    const source = request.slices.find(candidate => candidate.id === slice.id);
    if (execution.workflowId !== request.workflowId || execution.runId !== runId || !source ||
        Object.keys(source).some(key => source[key] !== slice[key])) {
      throw new Error('Activity 与原父任务或切片绑定不同');
    }
    const expected = targets.get(source.id);
    const target = await readWorkspace(project, source.workspaceIdentity);
    if (target.tree.id !== expected.tree.id || target.tree.path !== expected.tree.path ||
        target.resource.gitDir !== expected.resource.gitDir || target.tree.branch !== expected.tree.branch) {
      throw new Error('切片的本机工作树与父任务绑定不同');
    }
    return target;
  }

  function matchesOwner(operation, slice) {
    return operation?.workflowId === request.workflowId && operation.operationId === slice.operationId &&
      operation.sliceId === slice.id && operation.workspaceIdentity === slice.workspaceIdentity;
  }

  return {
    async dispatchSlice(slice) {
      const target = await resolve(slice);
      const {operation} = await readWorktreeWriter(target.tree.path, target.resource);
      const alreadyStarted = matchesOwner(operation, slice) && ['attempted', 'confirmed'].includes(operation.launchState);
      if (!alreadyStarted) {
        const head = (await command('git', ['rev-parse', 'HEAD'], target.tree.path)).trim();
        const dirty = await command('git', ['status', '--porcelain=v1', '-z'], target.tree.path);
        if (head !== slice.baseSha || target.tree.head !== head || dirty) {
          return {status: 'pending', reason: 'worktree-not-at-approved-base'};
        }
      }

      const plan = plans.get(slice.id);
      // 任务绑定由控制端注入的回调给出，随 claim 首次登记写入；是否绑定由回调决定，这里不读取开关。
      let binding;
      try { binding = await claimBinding?.(slice); }
      catch (error) {
        if (error.code === 'path-scope-hook-upgrade-required') return {status: 'pending', reason: error.message};
        throw error;
      }
      const owner = {workflowId: request.workflowId, sliceId: slice.id, operationId: slice.operationId, binding};
      const issueContext = request.issue === undefined ? [] : [
        '父工单 https://github.com/' + request.repository + '/issues/' + request.issue + '。',
        '按已确认的切片简报实施，提交以普通引用关联父工单。父工单由操作员整体验收后关闭。',
      ];
      // The first brief's bytes are the original writer scope digest, including when admission pins a Floor.
      const prompt = [...issueContext, plan.brief, '允许变更路径：' + plan.allowedPaths.join('、'),
        ...issueCardBrief(request.issueCard, request.issueAcceptance?.[slice.id]),
        '协枢任务 ' + owner.workflowId + '，切片 ' + owner.sliceId + '，启动标记 ' + owner.operationId,
        '只在此工作树提交，交付由协枢办理。最终回复末行写 XIESHU_CANDIDATE ' +
          owner.workflowId + '/' + owner.sliceId + ' <完整SHA>。'].join('\n');
      const launch = await writer(target, owner, prompt, command, agentProfile);
      if (launch.status !== 'confirmed') {
        return {status: 'pending', reason: launch.reason ?? launch.status, writerEventId: launch.eventId};
      }
      return {status: 'confirmed', binding: {workspaceIdentity: slice.workspaceIdentity,
        branch: target.tree.branch.slice('refs/heads/'.length), sessionId: launch.holder.sessionId,
        writerEventId: launch.eventId, gitDirKey: launch.holder.gitDirKey}};
    },

    async readSliceCandidate(slice, binding, previousRejectedReportIds) {
      const target = await resolve(slice);
      const worktreePath = target.tree.path;
      const branch = target.tree.branch.slice('refs/heads/'.length);
      const hasBoundWriter = async () => {
        const {operation} = await readWorktreeWriter(worktreePath, target.resource);
        return matchesOwner(operation, slice) && operation.launchState === 'confirmed' &&
          operation.sessionId === binding.sessionId && operation.gitDirKey === binding.gitDirKey;
      };
      if (binding.workspaceIdentity !== slice.workspaceIdentity || binding.branch !== branch || !await hasBoundWriter()) {
        return {status: 'pending', reason: 'writer-binding-unavailable'};
      }
      const report = await observeReport({
        workflowId: request.workflowId, repository: request.repository, branch,
        workspaceIdentity: slice.workspaceIdentity, sessionId: binding.sessionId,
        commandRunner: (program, args, options) => command(program,
          program === 'git' ? args : [...args, '--environment', 'local'], options.cwd ?? target.repo.path),
      }, worktreePath);
      if (!report) return {status: 'pending', reason: 'awaiting-completed-report'};
      const reject = reason => ({status: 'rejected', reason, reportId: report.reportId});
      if (previousRejectedReportIds.includes(report.reportId)) return reject('duplicate-report');
      if (report.reportFor !== request.workflowId + '/' + slice.id) return reject('report-for-other-slice');
      if (report.sha !== report.head || report.sha === slice.baseSha) return reject('sha-not-current');
      try {
        await command('git', ['merge-base', '--is-ancestor', slice.baseSha, report.sha], worktreePath);
      } catch (error) {
        if (error.code === 1) return reject('candidate-not-descendant');
        throw error;
      }
      const changes = await command('git', ['diff', '--no-renames', '--name-only', '-z',
        '--ignore-submodules=none', slice.baseSha, report.sha], worktreePath);
      const paths = nulPaths(changes);
      const {policy, allowedPaths} = scopeFor(slice);
      if (!allowsChangedPaths({...project, allowedPaths}, paths)) {
        return reject('candidate-outside-allowed-paths');
      }
      if (policy) {
        const history = await command('git', ['--no-replace-objects', 'log', '--full-history', '--no-show-signature',
          '--no-notes', '--format=', '--diff-merges=combined', '--no-renames', '--name-only', '-z', '--ignore-submodules=none',
          slice.baseSha + '..' + report.sha, '--'], worktreePath);
        if (evaluateCommitPaths(nulPaths(history), policy).status === 'blocked') return reject('candidate-outside-allowed-paths');
      }
      const [head, dirty] = await Promise.all([
        command('git', ['rev-parse', 'HEAD'], worktreePath),
        command('git', ['status', '--porcelain=v1', '-z'], worktreePath),
      ]);
      if (head.trim() !== report.sha || dirty || !await hasBoundWriter()) {
        return {status: 'pending', reason: 'worktree-changed-during-read'};
      }
      return {status: 'accepted', candidate: {sha: report.sha, reportId: report.reportId, allowedPaths}};
    },
  };
}
