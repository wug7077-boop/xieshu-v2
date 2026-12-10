import { activityInfo } from '@temporalio/activity';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { command } from '../agents/native-orca.mjs';
import { prepareIntegrationCandidate } from '../agents/integration-candidate.mjs';
import { readWorktreeWriter } from '../agents/writer-claims.mjs';
import { observeSliceReport, reconcileFeedback, sendFeedback } from '../agents/orca.mjs';
import { parseGateManifest } from '../domain/delivery-core.mjs';
import { nulPaths } from '../domain/path-policy.mjs';
import { matchesPath } from '../domain/project.mjs';
import { sliceDeliveryTarget } from '../domain/slice-delivery.mjs';
import { githubActivitiesFor, verifyLocalRepair } from '../github/activities.mjs';
import { decodePayload } from './slice-delivery-source.mjs';
import { deliveryCoreActivities } from './delivery-core-activities.mjs';
import { noteWorktreeBindings } from './worktree-naming.mjs';
import { CANDIDATE_INTERVAL_MS, CHECK_INTERVAL_MS, watchForChange } from './activity-watch.mjs';

const SHA = /^[a-f0-9]{40}$/;
const digest = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex');
const pin = (timing, id, kind, implementationVersion = 'v1') =>
  ({timing, id, kind, implementationVersion, paramsDigest: digest([id, implementationVersion])});
const publicationGates = [
  pin('pre-publish', 'push-initial-candidate', 'side-effect'),
  pin('pre-publish', 'publish-candidate', 'side-effect'),
  pin('candidate', 'publication-readback', 'readonly'),
  pin('candidate', 'candidate-verification', 'readonly'),
  pin('pre-merge', 'verification-rerun', 'side-effect'),
  pin('pre-merge', 'verified-rerun', 'readonly', 'v2'),
  pin('pre-merge', 'merge-candidate', 'side-effect'),
];
const fixedManifest = parseGateManifest(publicationGates);
const repairManifest = parseGateManifest([...publicationGates, pin('feedback', 'author-feedback', 'side-effect')]);

export function sliceDeliveryManifest(maxRepairs) {
  return maxRepairs === 1 ? repairManifest : fixedManifest;
}

const pending = {status: 'pending'};
const applied = receipt => ({status: 'applied', receipt});
const rejected = (verdict, reason) => ({status: 'rejected', error: {verdict, reason}});

function readback(receipt, matches, project = value => value) {
  if (receipt?.status === 'confirmed' && matches(receipt)) return applied(project(receipt));
  if (receipt?.status === 'conflict') return rejected('block-for-human', receipt.reason);
  if (receipt?.reason?.includes('unavailable')) throw new Error(receipt.reason);
  return pending;
}

function checkVerdict({target, gate, round}, result, allowedPaths) {
  if (result.status === 'read-unavailable') return {verdict: 'read-unavailable', reason: 'verification-read-unavailable'};
  if (result.status === 'stale' || result.head !== target.sha) {
    return {verdict: 'block-for-human', reason: result.summary ?? 'verification-target-changed'};
  }
  if (result.status === 'failed') {
    const repair = allowedPaths && round === 1 && gate.id === 'candidate-verification';
    return {verdict: repair ? 'reject-to-author' : 'block-for-human', reason: result.summary ?? 'verification-failed',
      receipt: {checkUrl: result.checkUrl ?? null}};
  }
  // The GitHub adapter already verifies the live base of each check. A sibling
  // slice can advance it between the initial verification and the approved rerun.
  return result.status === 'passed' ? {verdict: 'pass', receipt: result.verification}
    : {verdict: 'wait', reason: 'verification-pending'};
}

function repairPublication({target, previousPublication}) {
  return previousPublication?.pr === target.pr && previousPublication.sha !== target.sha
    ? {pr: target.pr, previousSha: previousPublication.sha} : undefined;
}

function childDelivery({delivery, initial, slice, targetTree, request, project, managed, directory, childRunId, sourcePathFloor}) {
  const {sourceWorkflowId, sourceRunId, issue} = request;
  const {input} = delivery;
  const {workflowId, workspaceIdentity, branch, sessionId, gateManifest, maxRepairs} = input;
  const filename = path.join(directory, 'delivery-core.sqlite');
  const allowedPaths = maxRepairs === 1 ? slice.allowedPaths : undefined;
  const prefixDenies = sourcePathFloor?.deny.filter(rule =>
    allowedPaths?.some(entry => entry.endsWith('/') && matchesPath(entry, rule))) ?? [];
  const binding = {project, managed, workflowId, candidateSha: initial.sha, allowedPaths, workspaceIdentity,
    worktreePath: targetTree.tree.path, sessionId, branch, approvalFile: path.join(directory, 'approval.json'),
    source: {workflowId: sourceWorkflowId, runId: sourceRunId, slices: input.sliceDelivery.slices, issue}};

  async function requireWorktree({writer = false} = {}) {
    const {resource, operation} = await readWorktreeWriter(binding.worktreePath, targetTree.resource);
    if (resource.gitDirKey !== targetTree.resource.gitDirKey) throw new Error('子 PR 的原工作树已变化');
    if (writer && (operation?.launchState !== 'confirmed' || operation.workflowId !== sourceWorkflowId ||
        operation.sliceId !== slice.id || operation.operationId !== slice.operationId || operation.sessionId !== slice.sessionId ||
        operation.workspaceIdentity !== slice.workspaceIdentity || operation.gitDirKey !== slice.gitDirKey ||
        operation.repository !== resource.repository)) {
      throw new Error('返修必须沿用原切片、工作树和会话持有的写入权');
    }
  }

  async function repairDenies(sha) {
    if (!prefixDenies.length) return [];
    const history = await command('git', ['--no-replace-objects', 'log', '--full-history', '--no-show-signature',
      '--no-notes', '--format=', '--diff-merges=combined', '--no-renames', '--name-only', '-z', '--ignore-submodules=none',
      initial.sha + '..' + sha, '--'], binding.worktreePath);
    return [...new Set(nulPaths(history).filter(file => prefixDenies.some(rule => matchesPath(rule, file))))];
  }

  function checkTarget({target, round}) {
    if (target.repository !== initial.repository || target.branch !== initial.branch || target.baseSha !== initial.baseSha ||
        target.policyDigest !== initial.policyDigest || !(target.sha === initial.sha
          ? round === 1 && target.reportId === initial.reportId
          : allowedPaths && round === 2 && target.pr > 0 && target.reportId)) {
      throw new Error('门禁目标与已登记的原切片、整合或返修候选不同');
    }
  }

  const github = githubActivitiesFor(() => binding);
  function githubFor(context) {
    checkTarget(context);
    return context.round === 2 ? githubActivitiesFor(() => ({...binding, repairSha: context.target.sha})) : github;
  }

  const orcaInput = {...input,
    commandRunner: (program, args, options) => command(program,
      program === 'git' ? args : [...args, '--environment', 'local'], options.cwd ?? binding.worktreePath)};

  function feedbackContext(key, context) {
    checkTarget(context);
    if (!allowedPaths || context.round !== 1 || context.feedback?.verdict !== 'reject-to-author') {
      throw new Error('反馈与原切片候选不符');
    }
    return [orcaInput, {key, sha: initial.sha, pr: context.target.pr, checkUrl: context.feedback.receipt?.checkUrl ?? null,
      summary: context.feedback.reason}, {
      worktreePath: binding.worktreePath,
      receiptDir: path.join(directory, 'feedback'),
      candidateFor: sourceWorkflowId + '/' + slice.id,
      instructions: [
        '仅可修改原切片允许路径：' + allowedPaths.join('、'),
        '目标分支可能已推进。请先取回 origin/' + project.baseBranch + '，必要时合入本分支，保留上方失败 SHA 为 Git 祖先。',
      ],
      checkWriter: () => requireWorktree({writer: true}),
    }];
  }

  const reads = {
    async 'publication-readback'(context) {
      const {target} = context;
      const receipt = await githubFor(context).confirmCreatedPublication(input, target.sha, target.pr);
      if (receipt.status === 'confirmed' && receipt.pr === target.pr && receipt.head === target.sha &&
          receipt.remoteHead === target.sha) return {verdict: 'pass', receipt};
      return {verdict: receipt.status === 'conflict' ? 'block-for-human' : 'read-unavailable', reason: receipt.reason};
    },
    async 'candidate-verification'(context) {
      const {target} = context;
      return checkVerdict(context, await githubFor(context).inspectCandidate(input, target.pr, target.sha), allowedPaths);
    },
    async 'verified-rerun'(context) {
      const {target, verification} = context;
      return checkVerdict(context, await githubFor(context).inspectVerificationRerun(input, target.pr, target.sha, verification,
        {preserveReadFailure: true}), allowedPaths);
    },
  };

  const effects = {
    'push-initial-candidate': {
      async dispatch(_key, context) {
        const {target} = context;
        if (target.pr) return applied({skipped: true, pr: target.pr});
        const receipt = await githubFor(context).pushInitialCandidate(input, target.sha);
        return receipt.head === target.sha ? applied(receipt) : pending;
      },
      async reconcile(_key, context) {
        const {target} = context;
        if (target.pr) return applied({skipped: true, pr: target.pr});
        const receipt = await githubFor(context).reconcileInitialPush(input, target.sha);
        return readback(receipt, observed => observed.remoteHead === target.sha, () => ({head: target.sha}));
      },
    },
    'publish-candidate': {
      async dispatch(_key, context) {
        const {target, stageOutcomes} = context;
        const repair = repairPublication(context);
        if (target.pr !== null && !repair) return rejected('block-for-human', 'repair-publication-binding-missing');
        if (repair) {
          const denied = await repairDenies(target.sha);
          if (denied.length) return rejected('block-for-human', '返修超出原切片的路径 Floor：' + denied.join('、'));
        }
        const prepared = repair ? undefined : {...stageOutcomes['push-initial-candidate']?.receipt, recordCreatedPr: true};
        const receipt = await githubFor(context).publishCandidate(input, target.sha, repair, prepared);
        if (receipt.status === 'created') return applied({pr: receipt.pr, head: target.sha, needsReadback: true});
        return receipt.head === target.sha && Number.isSafeInteger(receipt.pr) && receipt.pr > 0 &&
          (target.pr === null || target.pr === receipt.pr) ? applied(receipt) : pending;
      },
      async reconcile(_key, context) {
        const {target} = context;
        const github = githubFor(context);
        const repair = repairPublication(context);
        const receipt = await (repair ? github.reconcilePublication(input, target.sha, repair) :
          github.reconcileInitialPublication(input, target.sha));
        return readback(receipt, observed => observed.head === target.sha && observed.remoteHead === target.sha &&
          Number.isSafeInteger(observed.pr) && observed.pr > 0 && (target.pr === null || observed.pr === target.pr),
        ({pr, head}) => ({pr, head}));
      },
    },
    'verification-rerun': {
      async dispatch(_key, context) {
        const {target, verification, approval} = context;
        return applied(await githubFor(context).requestVerificationRerun(input, approval, target.pr, target.sha, verification));
      },
      async reconcile(_key, context) {
        const {target, verification} = context;
        const receipt = await githubFor(context).reconcileVerificationRequest(input, target.pr, target.sha, verification);
        return receipt ? applied(receipt) : pending;
      },
    },
    'merge-candidate': {
      async dispatch(_key, context) {
        const {target, approval, verification} = context;
        const receipt = await githubFor(context).mergeCandidate({...input, approval, verification}, target.pr, target.sha,
          {beforeWrite: () => requireWorktree({writer: Boolean(allowedPaths)})});
        return SHA.test(receipt.mergeSha ?? '') ? applied(receipt) : pending;
      },
      async reconcile(_key, context) {
        const {target, approval} = context;
        const receipt = await githubFor(context).reconcileMerge(input, approval);
        return readback(receipt, observed => observed.pr === target.pr && observed.head === target.sha &&
          SHA.test(observed.mergeSha ?? ''), ({mergeSha}) => ({mergeSha}));
      },
    },
    'author-feedback': {
      async dispatch(key, context) {
        const {messageId} = await sendFeedback(...feedbackContext(key, context));
        return typeof messageId === 'string' && messageId ? applied({status: 'confirmed', messageId}) : pending;
      },
      async reconcile(key, context) {
        const result = await reconcileFeedback(...feedbackContext(key, context));
        return result.status === 'confirmed' ? applied(result) : pending;
      },
    },
  };
  const providers = gateManifest.entries.map(gate => {
    const {id, kind} = gate;
    if (kind === 'side-effect') return {...gate, provider: id,
      async dispatch(key, context) {
        checkTarget(context);
        try { await requireWorktree({writer: Boolean(allowedPaths)}); }
        catch (error) { return rejected('read-unavailable', error.message); }
        try { return await effects[id].dispatch(key, context); }
        catch (error) {
          if (['InitialReadUnavailable', 'MergeCheckPendingBeforeWrite', 'FeedbackTargetUnavailable'].includes(error?.constructor?.name)) {
            return rejected('read-unavailable', error.message);
          }
          if (error.conflictReason || ['SensitivePathsBlocked', 'BaseBranchDiverged',
            'MergeVerificationChangedBeforeWrite'].includes(error.type)) {
            return rejected('block-for-human', error.message);
          }
          throw error; // The original operation may have crossed the write boundary.
        }
      },
      reconcile: (key, context) => effects[id].reconcile(key, context),
    };
    async function evaluate(context) {
      const result = await reads[id](context);
      return {...context.target, ...result, evidenceId: digest([context.target, id, result]), expiresAt: Date.now() + 60_000};
    }
    async function watch(context) {
      const withoutExpiry = ({expiresAt, ...rest}) => rest;
      await watchForChange(async () => withoutExpiry(await evaluate(context)), withoutExpiry(context.prior), {intervalMs: CHECK_INTERVAL_MS});
      return evaluate(context);
    }
    return {...gate, evaluate, watch};
  });

  return {
    ...deliveryCoreActivities({filename, workflowId, threadId: workflowId, repository: input.repository,
      runId: childRunId, manifest: gateManifest, providers}),
    async watchDeliveryTarget(task, prior) {
      if (!allowedPaths || task || !prior?.pr || prior.sha !== initial.sha) throw new Error('子 PR 未开放原候选返修');
      checkTarget({target: prior, round: 1});
      let candidate, failed;
      async function readRepair() {
        await requireWorktree({writer: true});
        const report = await observeSliceReport(orcaInput, binding.worktreePath);
        if (!report || report.reportFor !== sourceWorkflowId + '/' + slice.id ||
            report.sha !== report.head || report.sha === initial.sha || !report.reportId) return null;
        await verifyLocalRepair(input, binding, report.sha, initial.sha);
        const denied = await repairDenies(report.sha);
        if (denied.length) throw new Error('返修超出原切片的路径 Floor：' + denied.join('、'));
        const [head, dirty] = await Promise.all([
          command('git', ['rev-parse', 'HEAD'], binding.worktreePath),
          command('git', ['status', '--porcelain=v1', '-z'], binding.worktreePath),
        ]);
        if (head.trim() !== report.sha || dirty) return null;
        await requireWorktree({writer: true});
        return {...initial, pr: prior.pr, sha: report.sha, reportId: report.reportId};
      }
      await watchForChange(async () => {
        try { return candidate = await readRepair(); }
        catch (error) { failed = error; throw error; }
      }, null, {intervalMs: CANDIDATE_INTERVAL_MS});
      if (failed) throw failed;
      return candidate ?? null;
    },
  };
}

const childActivityNames = [
  'validateGateStage', 'evaluateGate', 'watchGate', 'ensureGateIntent', 'dispatchGateOnce',
  'reconcileGateByOriginalKey', 'publishTransitionEvent', 'sealContinuationFinishes',
  'acknowledgeContinuationFinish', 'readContinuationResult', 'watchDeliveryTarget',
];

export function slicePrActivities({request, targets, project, approvalRoot, handle, runId, managed, sourcePathFloor}) {
  const {workflowId, slices, deliveries, integration} = request;
  const byWorkflow = new Map(deliveries.map(delivery => [delivery.input.workflowId, delivery]));
  const children = new Map();

  async function registeredChild(execution) {
    const {events} = await handle.fetchHistory();
    const started = events.some(event => {
      const child = event.childWorkflowExecutionStartedEventAttributes;
      return child?.workflowType?.name === 'deliveryCoreV2' && child.workflowExecution?.workflowId === execution.workflowId &&
        child.workflowExecution.runId === execution.runId;
    });
    if (!started) throw new Error('子 PR 交付不属于原发布 Run');
    return events;
  }

  async function childActivity(name, args) {
    const {workflowType, workflowExecution: execution} = activityInfo();
    const delivery = byWorkflow.get(execution.workflowId);
    if (!delivery || workflowType !== 'deliveryCoreV2') throw new Error('Activity 不属于已登记的子 PR 交付');
    const directory = path.join(approvalRoot, execution.workflowId);
    if (await realpath(directory) !== directory) throw new Error('子 PR 人工决定目录已变化');
    const file = await lstat(path.join(directory, 'delivery-core.sqlite')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('子 PR 状态库不在受信任状态目录');

    let child = children.get(execution.runId);
    if (!child) {
      const events = await registeredChild(execution);
      let initial = delivery.input.target;
      if (!initial) {
        const schedules = new Set(events.filter(event =>
          event.activityTaskScheduledEventAttributes?.activityType?.name === 'prepareSliceIntegration').map(event => String(event.eventId)));
        for (const event of events) {
          const completed = event.activityTaskCompletedEventAttributes;
          if (!schedules.has(String(completed?.scheduledEventId))) continue;
          const receipt = decodePayload(completed.result);
          if (receipt?.status === 'prepared' && SHA.test(receipt.sha)) initial = sliceDeliveryTarget(delivery.input, receipt.sha);
        }
      }
      if (!initial) throw new Error('未取得原交付 Run 的整合候选回执');
      child = childDelivery({delivery, initial, slice: slices.find(slice => slice.id === delivery.id),
        targetTree: targets.get(delivery.id), request, project, managed, directory, childRunId: execution.runId, sourcePathFloor});
      children.set(execution.runId, child);
    }
    return child[name](...args);
  }

  return {
    ...Object.fromEntries(childActivityNames.map(name => [name, (...args) => childActivity(name, args)])),
    async prepareSliceIntegration() {
      const activity = activityInfo();
      if (!integration || activity.workflowExecution.workflowId !== workflowId || activity.workflowExecution.runId !== runId) {
        throw new Error('整合 Activity 与原发布任务绑定不同');
      }
      const target = targets.get('combined');
      // 整合沿用既有工作树：只记绑定，不改显示名；记录失败不影响整合。
      await noteWorktreeBindings([{repository: project.repository, identity: target.resource.workspaceIdentity,
        kind: 'integration', operationKey: integration.operationId, label: `整合 ${workflowId}`}]);
      return prepareIntegrationCandidate({project, target, slices,
        baseSha: integration.baseSha, operationId: integration.operationId, workflowId});
    },
  };
}
