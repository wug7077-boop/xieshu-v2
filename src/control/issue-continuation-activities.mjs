import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Context } from '@temporalio/activity';
import { communicationSession } from '../agents/communication-session.mjs';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { communicationThreadId, normalizeSessionId, projectCommunication } from '../domain/communication.mjs';
import { continuationItems } from '../domain/issue-continuation.mjs';
import { normalizeContinuationPlan, STARTUP_CONTINUATION_PLAN } from '../domain/issue-continuation-plan.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { CANDIDATE_INTERVAL_MS, watchForChange } from './activity-watch.mjs';
import { controllerWakeClient } from './controller-wake-client.mjs';
import { communicationService, continuationCommunicationFacts } from './communication.mjs';
import { recordDriveObservation } from './communication-drive.mjs';
import { DEFAULT_COMMUNICATION_API, normalizeCommunicationApi } from './communication-http.mjs';
import { openProjectStore } from './project-store.mjs';
import { acceptanceScope } from '../business/acceptance/index.mjs';

const unavailable = { state: 'unavailable' };
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function resolveIssueContinuationStarter(repository, orca, {
  env = process.env, cwd = env.INIT_CWD || process.cwd(),
} = {}) {
  const sessionId = await communicationSession(env, undefined, {cwd}).catch(() => undefined);
  if (!sessionId) return undefined;
  const target = await orca.locate(repository, sessionId);
  if (target.state === 'unavailable') return undefined;
  return { sessionId, workspaceIdentity: target.workspaceIdentity };
}

export function issueContinuationActivities({ request, runId, client, filename, address,
  orca = issueContinuationOrca(), env = process.env, wakeGateway = controllerWakeClient(request.workflowId, env) }) {
  const { repository, issue, workflowId, profileDigest, coordinationOnly } = request;
  const scope = acceptanceScope(request);
  const intakeId = workflowId + '-intake';
  const verifiedSources = new Map();

  function checkRun() {
    const execution = Context.current().info.workflowExecution;
    if (execution.workflowId !== intakeId || execution.runId !== runId) throw new Error('续办 Activity 与原登记 Run 不符');
  }

  function withStore(action) {
    if (!filename) return action(null);
    const store = openProjectStore(filename);
    try { return action(store); }
    finally { store.close(); }
  }

  function lookup(store, owner) {
    const project = store?.get(repository);
    const reservation = store?.operation(repository, intakeId);
    const thread = store?.communicationThread(workflowId);
    if (!project || !reservation || reservation.type !== 'issueTaskIntake' || reservation.workflowId !== intakeId ||
        reservation.state !== 'reserved' || reservation.onboardPlan !== project.onboardPlan ||
        reservation.profileDigest !== profileDigest || reservation.address !== address ||
        thread?.repository !== repository.toLowerCase() || thread.issue !== issue ||
        (owner && (thread.sessionId !== owner.sessionId || thread.continuation?.intakeRunId !== runId ||
          thread.continuation.workspaceIdentity !== owner.workspaceIdentity))) {
      return { hold: '原工单登记或主会话绑定无法确认' };
    }
    if (project.state !== 'active') return { hold: project.state === 'paused' ? '项目已暂停' : '项目当前不可办理' };
    return { project, thread };
  }

  async function registerIssueContinuation(raw, owner) {
    checkRun();
    const plan = normalizeContinuationPlan(raw, { issue, coordinationOnly });
    const planDigest = signature(plan);
    const initial = withStore(store => lookup(store));
    if (initial.hold) return { reason: initial.hold };
    const { sessionId } = initial.thread;
    if (owner && owner.sessionId !== sessionId) return { reason: '原主会话绑定已变化' };
    const target = await orca.locate(repository, sessionId, owner?.workspaceIdentity ?? initial.thread.continuation?.workspaceIdentity);
    if (target.state === 'unavailable') return { reason: target.reason };
    return withStore(store => store.transaction(() => {
      const { thread, hold } = lookup(store);
      if (hold || thread.sessionId !== sessionId) return { reason: hold ?? '原主会话绑定已变化' };
      const prior = thread.continuation;
      if (prior && (prior.intakeRunId !== runId || prior.planDigest !== planDigest || prior.workspaceIdentity !== target.workspaceIdentity)) {
        return { reason: '本事项已有不同版本的续办登记' };
      }
      const registration = prior ?? {
        intakeRunId: runId, sessionId, workspaceIdentity: target.workspaceIdentity, planDigest,
        startSequence: store.communicationLastSequence(workflowId),
        openRequestIds: projectCommunication(store.communicationEvents(workflowId)).requests
          .filter(item => item.state === 'open').map(item => item.requestId),
        at: new Date().toISOString(),
      };
      if (!prior) store.putCommunicationThread({ ...thread, continuation: registration });
      return { registration, plan };
    }));
  }

  async function attachIssueConversation(input) {
    checkRun();
    if (!request.bindTaskConversation || !filename || input.workflowId !== workflowId) {
      throw new Error('任务对话接入与原工单登记不符');
    }
    const api = normalizeCommunicationApi(env.XIESHU_COMMUNICATION_API || DEFAULT_COMMUNICATION_API);
    const bind = (coordinatorSession, expectedSession) => withStore(store => communicationService(store).bindLaunchedIssue({
      ...scope, repository, issue, workflowId, session: input.sessionId, runId, coordinatorSession, expectedSession,
    }, {api, env}));
    if (!request.startupContinuation) {
      bind();
      return;
    }
    const subject = communicationThreadId(repository, {issue});
    const {starter} = request.startupContinuation;
    const starterId = starter && normalizeSessionId(starter.sessionId);
    const {thread, reserved, occupied} = withStore(store => {
      const thread = store.communicationThread(workflowId);
      return {thread, reserved: store.hasDeliveryReservation(workflowId),
        occupied: starterId && store.communicationSessionBlocker(starterId, subject)};
    });
    if (reserved) {
      bind(undefined, input.sessionId);
      return {reason: '未自动登记续办，该工单已为交付会话预留'};
    }
    const prior = thread?.continuation;
    if (prior?.intakeRunId === runId) {
      const plan = normalizeContinuationPlan(STARTUP_CONTINUATION_PLAN, {issue, coordinationOnly});
      if (prior.sessionId !== thread.sessionId || prior.planDigest !== signature(plan)) {
        throw new Error('启动续办回执与原主会话或计划不符');
      }
      return {registration: prior, plan};
    }
    const original = thread?.sessionId ?? (!occupied ? starterId : undefined);
    const pinned = original && original === starterId ? starter : undefined;
    let owner;
    let reason = occupied && !thread ? '发起会话已绑定其他事项' : '本工单缺少独立的 Orca 主会话';
    if (original && original !== input.sessionId) {
      const target = await orca.locate(repository, original, pinned?.workspaceIdentity ?? thread?.continuation?.workspaceIdentity);
      if (target.state !== 'unavailable') owner = {sessionId: original, workspaceIdentity: target.workspaceIdentity};
      else if (pinned) throw new Error(target.reason);
      else reason = target.reason;
    }
    const launch = bind(owner?.sessionId, thread?.sessionId ?? owner?.sessionId ?? input.sessionId);
    if (!owner || launch.sessionId !== owner.sessionId) {
      return { reason: '未自动登记续办，' + (owner ? '发起会话已绑定其他事项' : reason) };
    }
    const registered = await registerIssueContinuation(STARTUP_CONTINUATION_PLAN, owner);
    if (!registered.registration) throw new Error(registered.reason);
    return registered;
  }

  async function originalDelivery(workflow, sourceRun, sourceIssue, version) {
    const v2 = version === 'v2';
    const id = v2 ? workflow + '-intake' : workflow;
    const handle = client.workflow.getHandle(id, sourceRun);
    const key = id + '/' + sourceRun;
    if (!verifiedSources.has(key)) {
      const { history } = await client.workflow.workflowService.getWorkflowExecutionHistory({
        namespace: client.workflow.options.namespace,
        execution: { workflowId: id, runId: sourceRun },
        maximumPageSize: 1,
      });
      const started = history?.events?.[0]?.workflowExecutionStartedEventAttributes;
      const data = started?.input?.payloads?.[0]?.data;
      const input = data && JSON.parse(Buffer.from(data).toString());
      const correctWorkflow = v2
        ? started?.workflowType?.name === 'deliveryCoreV2' && input?.engineVersion === 'v2' && started.taskQueue?.name === 'xieshu-v2-' + id
        : started?.workflowType?.name === 'autoSinglePr' && started.parentWorkflowExecution?.workflowId === workflow + '-intake' &&
          (workflow !== workflowId || started.parentWorkflowExecution.runId === runId);
      if (!correctWorkflow ||
          input?.repository?.toLowerCase() !== repository.toLowerCase() || input.issue !== sourceIssue || input.workflowId !== workflow ||
          started.originalExecutionRunId !== sourceRun) return null;
      verifiedSources.set(key, input.baseBranch);
    }
    return {handle, baseBranch: verifiedSources.get(key)};
  }

  async function deliveryFacts(workflow, sourceRun, sourceIssue, version) {
    try {
      return await client.connection.withDeadline(Date.now() + 5000, async () => {
        const source = await originalDelivery(workflow, sourceRun, sourceIssue, version);
        if (!source) return unavailable;
        const {handle, baseBranch} = source;
        const info = await handle.describe();
        if (info.status.name === 'RUNNING') {
          const view = await handle.query(version === 'v2' ? 'state' : 'continuationEvidence');
          return { ...view, state: 'active', runId: sourceRun };
        }
        if (info.status.name !== 'COMPLETED') return { state: 'ended', runId: sourceRun, phase: info.status.name };
        const { phase, pr, sha, mergeSha } = await handle.result({ followRuns: false });
        return { state: 'ended', runId: sourceRun, phase, pr, sha, mergeSha, ...(baseBranch && {baseBranch}) };
      });
    } catch {
      return unavailable;
    }
  }

  function gatewayInput(wake) {
    return {intakeRunId: runId, operationKey: wake.id, itemIds: wake.itemIds};
  }

  async function gatewayReceipt(wake, legacyAttempt) {
    if (!wake) return undefined;
    try {
      const receipt = await wakeGateway.get({intakeRunId: runId, operationKey: wake.id});
      // A historical Activity may have sent before 4330 held this key. Submit imports
      // its persisted attempt for reconciliation under the same key.
      if (!receipt && legacyAttempt) return await wakeGateway.submit(gatewayInput(wake));
      if (receipt === null && wake.status === 'uncertain') return {missing: true};
      return receipt ?? undefined;
    } catch {
      return {reason: '4330 唤醒网关状态暂不可用'};
    }
  }

  async function readFacts(scope, wake, { locateSession = true } = {}) {
    const { registration, plan, childRunId, terminalDelivery } = scope;
    const observedAt = Date.now();
    const local = withStore(store => {
      const { project, hold } = lookup(store, registration);
      if (hold) return { hold };
      const sources = plan.steps.filter(step => step.when === 'child-terminal').map(step => {
        const id = issueTaskId(repository, step.childIssue);
        const op = store.operation(repository, id + '-intake');
        const archivedChild = op?.state === 'done' && !op.discarded && op.engineVersion === 'v2' &&
          !op.intakeRequest?.coordinationOnly && !op.intakeRequest?.acceptance &&
          typeof op.runId === 'string' && op.runId === step.childRunId;
        const valid = op?.type === 'issueTaskIntake' && op.workflowId === id + '-intake' &&
          op.onboardPlan === project.onboardPlan && op.address === address && !op.discarded &&
          (!op.repository || op.repository.toLowerCase() === repository.toLowerCase()) &&
          (!op.profileDigest || op.profileDigest === profileDigest) &&
          (op.state === 'reserved' || archivedChild);
        return {step, id, valid: valid && (op.engineVersion !== 'v2' || op.runId === step.childRunId), version: op?.engineVersion};
      });
      return { sources, revision: store.threadDriveSnapshot(workflowId)?.revision ?? 0,
        attempt: wake && store.issueContinuationAttempt(wake.id) };
    });
    if (local.hold) return { hold: local.hold };
    const { sources, attempt, revision } = local;
    const [target, delivery, childEntries, status] = await Promise.all([
      locateSession && orca.locate(repository, registration.sessionId, registration.workspaceIdentity),
      terminalDelivery ?? (childRunId && deliveryFacts(workflowId, childRunId, issue)),
      Promise.all(sources.map(async ({step, id, valid, version}) =>
        [step.id, valid ? await deliveryFacts(id, step.childRunId, step.childIssue, version) : unavailable])),
      client.connection.withDeadline(Date.now() + 2000,
        () => client.workflow.getHandle(intakeId, runId).query('issueContinuation')).catch(() => null),
    ]);
    const { transcript, ...session } = target || {};
    const mail = await gatewayReceipt(wake, attempt);
    return withStore(store => store.transaction(() => {
      const {thread, hold} = lookup(store, registration);
      if (hold) return {hold};
      const facts = childRunId && !terminalDelivery && delivery.state !== 'active'
        ? {hold: delivery.state === 'ended' ? '原交付 Run 已结束' : '等待核对原交付 Run', delivery, session, mail}
        : {...continuationCommunicationFacts(store, thread, registration, plan), delivery,
          children: Object.fromEntries(childEntries), session, mail};
      recordDriveObservation(store, thread, {registration, plan, facts, status, revision, observedAt});
      return facts;
    }));
  }

  async function readIssueContinuation(scope, wake) {
    checkRun();
    return readFacts(scope, wake);
  }

  async function watchIssueContinuation(scope, prior, wake) {
    checkRun();
    const context = Context.current();
    const deadline = Date.now() + 120_000;
    // No workflow-history event for each unchanged idle poll.
    for (;;) {
      context.heartbeat();
      const facts = await readFacts(scope, wake);
      if (JSON.stringify(facts) !== JSON.stringify(prior) || Date.now() >= deadline) return facts;
      await delay(3500, undefined, { signal: context.cancellationSignal });
    }
  }

  async function sendIssueContinuation(scope, wake) {
    checkRun();
    const facts = await readFacts(scope, undefined, { locateSession: false });
    if (facts.hold) return { status: 'deferred', reason: facts.hold };
    const ready = continuationItems(scope.plan, facts);
    if (!ready.some(item => item.ready && wake.itemIds.includes(item.id))) {
      return { status: 'deferred', reason: '唤醒前原条件已变化' };
    }
    try {
      return await wakeGateway.submit(gatewayInput(wake));
    } catch (error) {
      // The gateway owns idempotency. Even a lost HTTP response can be retried
      // by the Workflow with the same operation key.
      return {status: 'deferred', reason: '4330 唤醒网关暂不可用：' + (error.code ?? error.message)};
    }
  }

  // 只读验收的结束回执：原主会话在登记之后发出的第一条任务对话消息。
  async function readAcceptanceBaseline() {
    checkRun();
    return withStore(store => {
      const thread = store?.communicationThread(workflowId);
      if (!thread?.sessionId) return null;
      if (!scope.instanceId) return { sessionId: thread.sessionId, sequence: store.communicationLastSequence(workflowId) };
      const launch = store.communicationEvents(workflowId).find(event =>
        event.type === 'message.recorded' && event.actor.role === 'control' && event.operationKey === 'issue-start:' + runId);
      if (!launch) throw new Error('缺少原验收会话的对话接入回执');
      return {sessionId: thread.sessionId, sequence: launch.sequence};
    });
  }

  function acceptanceConclusion(baseline) {
    return withStore(store => {
      const thread = store?.communicationThread(workflowId);
      if (!thread || thread.sessionId !== baseline.sessionId) return null;
      const event = store.communicationEvents(workflowId).find(candidate =>
        candidate.sequence > baseline.sequence && candidate.type === 'message.recorded' &&
        candidate.actor?.role === 'agent' && candidate.actor?.session === baseline.sessionId);
      return event ? { sequence: event.sequence, eventId: event.eventId ?? null, at: event.at ?? null,
        operationKey: typeof event.operationKey === 'string' ? event.operationKey : null } : null;
    });
  }

  async function readAcceptanceConclusion(baseline) {
    checkRun();
    if (!baseline || typeof baseline.sessionId !== 'string' || !Number.isSafeInteger(baseline.sequence)) return null;
    return acceptanceConclusion(baseline);
  }

  async function watchAcceptanceConclusion(baseline, prior) {
    checkRun();
    return watchForChange(() => acceptanceConclusion(baseline), prior ?? null, { intervalMs: CANDIDATE_INTERVAL_MS });
  }

  async function readIssueContinuationResult(registration, claim, sequence) {
    checkRun();
    return withStore(store => {
      const thread = store?.communicationThread(workflowId);
      const event = store?.communicationEvent(workflowId, sequence);
      if (thread?.continuation?.intakeRunId !== runId || thread.sessionId !== registration.sessionId ||
          event?.actor.role !== 'agent' || event.actor.session !== thread.sessionId ||
          event.operationKey !== claim.operationKey || !['message.recorded', 'draft.submitted'].includes(event.type)) return null;
      if (claim.answerSequence && ((event.message ?? event.draft)?.replyTo !== claim.answerSequence ||
          thread.readSequence < claim.answerSequence)) return null;
      return { sequence, eventId: event.eventId, at: event.at, operationKey: event.operationKey };
    });
  }

  return { attachIssueConversation, registerIssueContinuation, readIssueContinuation, watchIssueContinuation,
    sendIssueContinuation, readIssueContinuationResult, readAcceptanceBaseline, readAcceptanceConclusion,
    watchAcceptanceConclusion };
}
