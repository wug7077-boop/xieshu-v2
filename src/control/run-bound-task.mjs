import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Connection, WorkflowIdConflictPolicy, WorkflowIdReusePolicy, WorkflowNotFoundError } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { activityInfo, ApplicationFailure } from '@temporalio/activity';

import { bindDeliveryWriter } from '../agents/delivery-writer-binding.mjs';
import { command } from '../agents/native-orca.mjs';
import { CANDIDATE_INTERVAL_MS, CHECK_INTERVAL_MS, watchForChange } from './activity-watch.mjs';
import { projectDigest, requireSinglePrProfile } from '../domain/project.mjs';
import { taskApprovalFile } from '../domain/issue-task.mjs';
import { readProject } from './read-project.mjs';
import { admitProjectTask, managedProjectPin } from './project-admission.mjs';
import { hasDeliveryReviewMail, readIssueCandidate, readRequiredIssueReview } from './issue-review.mjs';
import { projectStorePath } from './project-store.mjs';
import { taskBinding } from './task-binding.mjs';
import { recordDriveTerminal } from './communication-drive.mjs';
import { resolveLiveCoordinatorHandle } from './controller-wake-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const pilotFile = path.resolve(here, '../../profiles/pilot.json');

export async function runBoundTask({ id, receipt, profilePath, issue, childRunId, intakeRunId, automaticReview = false, observeDelivery }) {
  const tree = receipt?.result?.worktree;
  const project = requireSinglePrProfile(await readProject(profilePath ?? pilotFile, {worktreePath:tree?.path}));
  const managed = childRunId ? await managedProjectPin(project, id + '-intake') : undefined;
  const input = taskBinding(receipt, project, id, issue, managed?.pathPolicy?.digest, managed?.pathPolicy?.mode);
  const writerBinding = await bindDeliveryWriter(tree.path, input, receipt);
  const approvalFile = taskApprovalFile(process.env.XIESHU_STATE_DIR ?? '.xieshu/tasks', id);
  const dir = path.dirname(approvalFile);
  await mkdir(dir, {recursive:true,mode:0o700});
  const relative = path.relative(await realpath(tree.path), await realpath(dir));
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new Error('状态和人工决定目录必须位于候选工作区之外');
  }
  const pin = childRunId ? managed : await admitProjectTask(project, {id, workflowId: id, type: 'autoSinglePr'});
  delete process.env.XIESHU_MANAGED_PROJECT;
  Object.assign(process.env,{
    ...(pin && {XIESHU_MANAGED_PROJECT: JSON.stringify(pin)}),
    XIESHU_WRITER_BINDING:JSON.stringify(writerBinding),
    XIESHU_PROJECT_SNAPSHOT:JSON.stringify(project),
    PILOT_WORKFLOW_ID:id,PILOT_BRANCH:input.branch,PILOT_WORKTREE:tree.path,PILOT_WORKSPACE_ID:input.workspaceIdentity,
    PILOT_SESSION_ID:input.sessionId,PILOT_APPROVAL_FILE:approvalFile,V2_RECEIPT_DIR:path.join(dir,'feedback'),
  });
  const address = process.env.TEMPORAL_ADDRESS;
  const queue = 'xieshu-v2-' + id;
  const native = await NativeConnection.connect({address});
  const connection = await Connection.connect({address});
  try {
    const client = new Client({connection});
    const orca = await import('../agents/orca.mjs');
    const github = await import('../github/activities.mjs');
    const reviewStore = childRunId && managed && intakeRunId ? await projectStorePath() : null;
    const intake = reviewStore && automaticReview ? client.workflow.getHandle(id + '-intake', intakeRunId) : null;
    const readReview = (task, sha, automatic = false) => reviewStore
      ? readRequiredIssueReview(task, sha, {filename: reviewStore, runId: intakeRunId, automatic})
      : null;
    async function observeActivity(delivery) {
      if (!observeDelivery) return;
      const execution = activityInfo().workflowExecution;
      if (execution.workflowId !== id || execution.runId !== childRunId) throw new Error('交付观察与原子 Run 不符');
      observeDelivery({...delivery, state: 'active', runId: childRunId});
    }
    async function observeReview(review) {
      if (review?.status === 'completed') {
        await observeActivity({phase: 'review-completed', sha: review.sha, review: 'completed'});
      }
    }
    async function readIssueReview(task, sha) {
      const review = readReview(task, sha);
      await observeReview(review);
      return review;
    }
    async function readCandidate(task, previousSha) {
      const candidate = reviewStore
        ? await readIssueCandidate(task, previousSha, {readCandidate: orca.readCandidate, filename: reviewStore,
          runId: intakeRunId, automatic: Boolean(intake)})
        : await orca.readCandidate(task, previousSha);
      if (candidate?.reportId && candidate.sha !== previousSha) {
        await observeActivity({phase: 'candidate-reported', sha: candidate.sha});
      }
      await observeReview(candidate?.review);
      return candidate;
    }
    async function inspectCandidate(task, pr, sha) {
      const result = await github.inspectCandidate(task, pr, sha);
      if (result.head === sha) await observeActivity({phase: 'checking-ci', pr, sha, check: result.status});
      return result;
    }
    function watchCandidate(task, previousSha, prior) {
      const review = prior?.review;
      const watchingReview = review?.automatic && review.enabled && review.status === 'awaiting-review';
      return watchForChange(async () => {
        const current = await readCandidate(task, previousSha);
        if (watchingReview && review.assigned && current?.review?.operationId === review.operationId &&
            current.review.enabled && current.review.status === 'awaiting-review' &&
            await hasDeliveryReviewMail(reviewStore, task.workflowId, review.operationId)) {
          return {...current, reviewMailReady: true};
        }
        return current;
      }, prior, {intervalMs: CANDIDATE_INTERVAL_MS, ...(watchingReview && !review.assigned && {sliceMs: 15_000})});
    }
    async function readPrePublishReview(task, sha) {
      const head = (await command('git', ['rev-parse', 'HEAD'], tree.path)).trim();
      if (head !== sha) return {head, review: null};
      const review = readReview(task, sha, Boolean(intake));
      await observeReview(review);
      const mailReady = review?.automatic && review.enabled && review.status === 'awaiting-review' &&
        review.assigned && await hasDeliveryReviewMail(reviewStore, task.workflowId, review.operationId);
      return {head, review, ...(mailReady && {mailReady: true})};
    }
    const worker = await Worker.create({connection:native,taskQueue:queue,
      workflowsPath:path.resolve(here,'../engine/auto-workflow.ts'),activities:{
        ...github, ...orca, inspectCandidate, readIssueReview, readPrePublishReview,
        // 空闲等待在 Activity 内观察同一组读取；读到的值仍由随后的一次性读取交给 Workflow。
        watchCandidate,
        watchCandidateCheck: (task, pr, sha, prior) => watchForChange(() => inspectCandidate(task, pr, sha), prior,
          {intervalMs: CHECK_INTERVAL_MS}),
        watchVerificationRerun: (task, pr, sha, verification, prior) =>
          watchForChange(() => github.inspectVerificationRerun(task, pr, sha, verification), prior, {intervalMs: CHECK_INTERVAL_MS}),
        watchIssueReview: (task, sha, prior) => watchForChange(() => readIssueReview(task, sha), prior,
          {intervalMs: CANDIDATE_INTERVAL_MS}),
        watchPrePublishReview: (task, sha, prior) => watchForChange(() => readPrePublishReview(task, sha), prior,
          {intervalMs: CANDIDATE_INTERVAL_MS,
            ...(prior.review?.automatic && prior.review.enabled && !prior.review.assigned && {sliceMs: 15_000})}),
        ...(intake && {
          advanceIssueReview: (_task, candidateReview) => connection.withDeadline(Date.now() + 185_000, () =>
            intake.executeUpdate('delegateIssueWork', {args: [{candidateReview}]})),
        }),
        ...(reviewStore && {
          readCandidate,
          sendFeedback: (task, feedback) => orca.sendFeedback(task, feedback, {
            resolveCoordinator: () => resolveLiveCoordinatorHandle(task.workflowId, tree.path),
          }),
          mergeCandidate: (task, pr, sha) => github.mergeCandidate(task, pr, sha, {beforeWrite: () => {
            const review = readReview(task, sha);
            if (review?.status === 'awaiting-review') {
              throw ApplicationFailure.nonRetryable('当前候选仍待独立审查', 'IssueReviewPendingBeforeMerge', review);
            }
          }}),
        }),
      }});
    const handle = childRunId ? client.workflow.getHandle(id, childRunId) : await client.workflow.start('autoSinglePr',{workflowId:id,taskQueue:queue,args:[input],
      workflowIdConflictPolicy:WorkflowIdConflictPolicy.USE_EXISTING,workflowIdReusePolicy:WorkflowIdReusePolicy.REJECT_DUPLICATE});
    // USE_EXISTING supports host restart. Verify the persisted input before polling
    // this task-specific queue with the current process's external credentials.
    const history = await handle.fetchHistory();
    const start = history.events[0]?.workflowExecutionStartedEventAttributes;
    const payload = start?.input?.payloads?.[0]?.data;
    const original = payload && JSON.parse(Buffer.from(payload).toString());
    // Pre-profile pilot runs can only resume with the original trusted pilot configuration.
    const expected = {...input};
    // Runs started before mandatory verification retain their original Activity sequence.
    if (original && !Object.hasOwn(original, 'verifyForMerge')) delete expected.verifyForMerge;
    if (original && !Object.hasOwn(original, 'profileDigest') &&
        projectDigest(await readProject(pilotFile, {worktreePath:tree.path})) === input.profileDigest) {
      delete expected.profileDigest;
    }
    if (start?.workflowType?.name !== 'autoSinglePr' || !original ||
        Object.keys(original).length !== Object.keys(expected).length ||
        !Object.keys(expected).every(key => original[key] === expected[key])) throw new Error('原 Workflow 的启动绑定不同');
    console.log(JSON.stringify({workflowId:id,queue,initialHead:input.baseSha,workspace:input.workspaceIdentity}));
    const stop = () => worker.shutdown();
    process.once('SIGTERM',stop); process.once('SIGINT',stop);
    try {
      const result = await worker.runUntil(async () => {
        if (reviewStore) {
          try { await handle.signal('recheckIssueReview'); }
          catch (error) { if (!(error instanceof WorkflowNotFoundError)) throw error; }
        }
        const result = await handle.result();
        observeDelivery?.({...result, runId: childRunId, state: 'ended'});
        return result;
      }, {promiseCompletionTimeout: '5s'});
      if (pin && result.phase === 'merged') {
        recordDriveTerminal(reviewStore ?? await projectStorePath(), {threadId: id, repository: project.repository, issue, intakeRunId}, result);
      }
      console.log(JSON.stringify(result));
      return result;
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  } finally {
    await connection.close(); await native.close();
  }
}
