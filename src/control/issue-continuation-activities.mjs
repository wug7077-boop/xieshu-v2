import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Context } from '@temporalio/activity';
import { communicationSession } from '../agents/communication-session.mjs';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { communicationThreadId, normalizeSessionId, projectCommunication } from '../domain/communication.mjs';
import { continuationItems } from '../domain/issue-continuation.mjs';
import { normalizeContinuationPlan, STARTUP_CONTINUATION_PLAN } from '../domain/issue-continuation-plan.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { CANDIDATE_INTERVAL_MS, watchForChange } from './activity-watch.mjs';
import { communicationService, continuationCommunicationFacts } from './communication.mjs';
import { recordDriveObservation } from './communication-drive.mjs';
import { DEFAULT_COMMUNICATION_API, normalizeCommunicationApi } from './communication-http.mjs';
import { openProjectStore } from './project-store.mjs';

const unavailable = { state: 'unavailable' };
const controlRoot = fileURLToPath(new URL('../../', import.meta.url));
const shell = value => "'" + value.replaceAll("'", "'\\''") + "'";
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const observed = receipt => typeof receipt.messageId === 'string' && receipt.messageId.startsWith('msg_');

export async function resolveIssueContinuationStarter(repository, orca) {
  const sessionId = await communicationSession().catch(() => undefined);
  if (!sessionId) return undefined;
  const target = await orca.locate(repository, sessionId);
  if (target.state === 'unavailable') return undefined;
  return { sessionId, workspaceIdentity: target.workspaceIdentity };
}

export function issueContinuationActivities({ request, runId, client, filename, address,
  orca = issueContinuationOrca(), env = process.env }) {
  const { repository, issue, workflowId, profileDigest, coordinationOnly } = request;
  const intakeId = workflowId + '-intake';
  const verifiedSources = new Set();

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
      repository, issue, session: input.sessionId, runId, coordinatorSession, expectedSession,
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
      const other = starterId && store.communicationThreadBySession(starterId);
      return {thread, reserved: store.hasDeliveryReservation(workflowId), occupied: starterId &&
        ((other && other.threadId !== workflowId) || store.hasOtherAgentScope(starterId, subject))};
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

  async function originalDelivery(workflow, sourceRun, sourceIssue) {
    const handle = client.workflow.getHandle(workflow, sourceRun);
    const key = workflow + '/' + sourceRun;
    if (!verifiedSources.has(key)) {
      const { history } = await client.workflow.workflowService.getWorkflowExecutionHistory({
        namespace: client.workflow.options.namespace,
        execution: { workflowId: workflow, runId: sourceRun },
        maximumPageSize: 1,
      });
      const started = history?.events?.[0]?.workflowExecutionStartedEventAttributes;
      const data = started?.input?.payloads?.[0]?.data;
      const input = data && JSON.parse(Buffer.from(data).toString());
      if (started?.workflowType?.name !== 'autoSinglePr' || started?.parentWorkflowExecution?.workflowId !== workflow + '-intake' ||
          (workflow === workflowId && started.parentWorkflowExecution.runId !== runId) ||
          input?.repository?.toLowerCase() !== repository.toLowerCase() || input.issue !== sourceIssue || input.workflowId !== workflow ||
          started.originalExecutionRunId !== sourceRun) return null;
      verifiedSources.add(key);
    }
    return handle;
  }

  async function deliveryFacts(workflow, sourceRun, sourceIssue) {
    try {
      return await client.connection.withDeadline(Date.now() + 5000, async () => {
        const handle = await originalDelivery(workflow, sourceRun, sourceIssue);
        if (!handle) return unavailable;
        const info = await handle.describe();
        if (info.status.name === 'RUNNING') {
          const view = await handle.query('continuationEvidence');
          return { ...view, state: 'active', runId: sourceRun };
        }
        if (info.status.name !== 'COMPLETED') return { state: 'ended', runId: sourceRun, phase: info.status.name };
        const { phase, pr, sha, mergeSha } = await handle.result({ followRuns: false });
        return { state: 'ended', runId: sourceRun, phase, pr, sha, mergeSha };
      });
    } catch {
      return unavailable;
    }
  }

  function mailFor(wake) {
    const cli = `npm --prefix ${shell(controlRoot)} run --silent project -- communication`;
    const subject = '工单续办 ' + wake.id;
    const body = [
      `协枢工单 ${repository}#${issue} 有已登记的待办。原登记 Run ${runId}，唤醒请求 ${wake.id}。`,
      `先运行 ${cli} continuation ${repository} --issue ${issue} 回读当前证据及可办项。`,
      '按该命令回显的用法认领可办项，再按原授权办理。已有认领时沿原业务操作键核对回执。',
      '用户答复沿任务对话回读并确认已读。实际办理结果写入任务对话，再登记结果回执。投递成功只表示通知送达。',
      '合并、部署和开工继续使用各自既有授权与办理入口。',
    ].join('\n');
    return { subject, body };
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
        const valid = op?.type === 'issueTaskIntake' && op.workflowId === id + '-intake' &&
          op.onboardPlan === project.onboardPlan && op.address === address && op.state === 'reserved';
        return { step, id, valid };
      });
      return { sources, revision: store.threadDriveSnapshot(workflowId)?.revision ?? 0,
        attempt: wake && store.issueContinuationAttempt(wake.id) };
    });
    if (local.hold) return { hold: local.hold };
    const { sources, attempt, revision } = local;
    const [target, delivery, childEntries, status] = await Promise.all([
      locateSession && orca.locate(repository, registration.sessionId, registration.workspaceIdentity, { history: Boolean(attempt && !wake?.observedAt) }),
      terminalDelivery ?? (childRunId && deliveryFacts(workflowId, childRunId, issue)),
      Promise.all(sources.map(async ({ step, id, valid }) =>
        [step.id, valid ? await deliveryFacts(id, step.childRunId, step.childIssue) : unavailable])),
      client.connection.withDeadline(Date.now() + 2000,
        () => client.workflow.getHandle(intakeId, runId).query('issueContinuation')).catch(() => null),
    ]);
    const { transcript, ...session } = target || {};
    const mail = attempt && await orca.receipt(registration.sessionId, attempt.mail, attempt, transcript);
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
    const { sessionId, workspaceIdentity } = scope.registration;
    const target = await orca.locate(repository, sessionId, workspaceIdentity);
    if (target.state !== 'idle') return { status: 'deferred', reason: target.reason ?? '原会话尚未空闲' };
    const mail = mailFor(wake);
    const reserved = withStore(store => store.transaction(() => {
      const { hold } = lookup(store, scope.registration);
      if (hold) return { status: 'deferred', reason: hold };
      if (store.issueContinuationAttempt(wake.id)) return { status: 'uncertain' };
      store.putIssueContinuationAttempt(wake.id, { at: new Date().toISOString(), mail });
      return null;
    }));
    if (reserved) return reserved;
    let receipt;
    try {
      receipt = await orca.send(sessionId, mail);
    } catch (error) {
      receipt = { requestId: error.receipt?.requestId, nativeCode: error.nativeCode };
    }
    withStore(store => store.transaction(() => {
      const attempt = store.issueContinuationAttempt(wake.id);
      store.putIssueContinuationAttempt(wake.id, { ...attempt, ...receipt });
    }));
    return observed(receipt) ? { status: 'delivered', ...receipt } : { status: 'uncertain', ...receipt };
  }

  // 只读验收的结束回执：原主会话在登记之后发出的第一条任务对话消息。
  async function readAcceptanceBaseline() {
    checkRun();
    return withStore(store => {
      const thread = store?.communicationThread(workflowId);
      if (!thread?.sessionId) return null;
      return { sessionId: thread.sessionId, sequence: store.communicationLastSequence(workflowId) };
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
