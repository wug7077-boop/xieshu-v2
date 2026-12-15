import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  COMMUNICATION_SCHEMA_VERSION,
  USER_ENTRIES,
  communicationEntry,
  communicationError,
  communicationThreadId,
  normalizeAgentPause,
  normalizeAgentStop,
  normalizeAnswer,
  normalizeClosure,
  normalizeIssueDraft,
  normalizeMessage,
  normalizeRequest,
  normalizeSessionId,
  onlyFields,
  projectCommunication,
  requestStage,
  validateDecisionKey,
  validateOperationKey,
  validatePrincipal,
} from '../domain/communication.mjs';
import { normalizeWorkerNotice, normalizeWorkerReceipt } from '../domain/issue-worker-report.mjs';
import { operatorInteractionChannel } from './config-read.mjs';
import { approveInvestigationInThread } from './investigation-approval.mjs';
import { mergeApprovalClient } from './merge-approval-client.mjs';
import { reviewRiskAcceptanceClient } from './review-risk-acceptance-client.mjs';
import { investigationCards, investigationReferable } from './investigation-events.mjs';
import { collectIssueWorkerMail, reportDelegations, sameReportAssignment } from './issue-worker-mail.mjs';
import { recordIssueReview } from './issue-review.mjs';
import { grantAccess, permitsAction, threadBusinessContext } from './communication-access.mjs';
import { wakeAlertProjections } from './wake-gateway.mjs';
import { communicationDrive, threadDeliveryTerminal } from './communication-drive.mjs';
import { readCandidateCodeGovernanceSummary } from './code-governance.mjs';
import { acceptanceDefinition } from '../business/acceptance/index.mjs';
import {
  capabilityActionsFor,
  capabilityLabelsFor,
  declareCapabilities,
  waitingActionsFor,
} from '../platform/contracts/capability-catalog.mjs';
import { containerConfigContract } from '../platform/contracts/container-config.mjs';

const defaultCommunicationCapabilities = declareCapabilities(['communication-thread']);
const WAITING_LABELS = Object.freeze({
  'merge-approval': '待合并批准',
  'review-risk-decision': '待审查裁决',
});
const mainAgentDelegableActions = new Set(['answer', 'investigation-approval']);
const endedDeliveryReportDelays = [15_000, 60_000, 300_000, 1_800_000];
const reviewOwner = ({owner}) => JSON.stringify([owner.mainSessionId, owner.runId]);
const alertMailKey = (threadId, messageId) => ({scopeKey: threadId, actorScope: '',
  operationKey: 'worker-alert-mail-' + createHash('sha256').update(messageId).digest('hex')});

export function businessCapabilities(businessType) {
  return containerConfigContract(businessType)?.capabilities ?? defaultCommunicationCapabilities;
}

export function threadBusiness(store, thread) {
  const context = threadBusinessContext(store, thread);
  return {...context, capabilities: businessCapabilities(context.businessType)};
}

function availableActionsFor(thread, capabilities, driveState, actor, auth) {
  if (thread.releasedAt || driveState?.state !== 'WAITING_HUMAN') return [];
  const waitingActions = waitingActionsFor(driveState.waiting?.kind);
  if (!waitingActions.length) return [];
  const capabilityActions = new Set(capabilityActionsFor(capabilities));
  const candidates = waitingActions.filter(action => capabilityActions.has(action));
  if (!candidates.length) return [];
  if (auth?.grant) return candidates.filter(action => permitsAction(auth.grant, auth.entry, action, thread));
  if (actor?.role === 'user' && actor.entry === 'workbench') return candidates;
  if (actor?.role === 'user' && actor.entry === 'main-agent') {
    return candidates.filter(action => mainAgentDelegableActions.has(action));
  }
  return [];
}

// 正式记录须属于线程所在仓库。调查决定在待批准时须是主题的当前预览，批准后须未被更新的批准取代；
// 后续问题沿同一决定关联到原审批卡。工单定稿以该工单当前生效的批准决定为准。
function referenceState(store, repository, reference) {
  if (reference.kind === 'investigation-decision') {
    const record = store.investigationDecision(reference.id);
    if (!record || record.binding?.repository?.toLowerCase() !== repository) return null;
    const current = investigationReferable(store, record);
    return { revision: record.revision, current, summary: {
      topic: record.binding.topic, objective: record.binding.scope?.objective ?? '',
      status: record.source ? 'approved' : current ? 'pending' : 'stale', decidedAt: record.decidedAt ?? null,
    } };
  }
  const record = store.issueApprovalDecision(reference.id);
  if (!record || record.repository !== repository) return null;
  const active = store.issueApproval(repository, record.issue);
  const current = Boolean(active && active.decisionId === reference.id && active.revision === record.revision);
  return { revision: record.revision, current, summary: { issue: record.issue, status: current ? 'current' : 'superseded' } };
}

const actorOf = actor => ({ ...actor });
function payloadOf(event) {
  if (event.type === 'claim-overdue') return {alert: event.alert};
  if (event.type === 'review.reported') return {review: event.review};
  if (event.type === 'delivery.changed') return {delivery: event.delivery};
  if (event.type === 'draft.submitted') return { draft: event.draft };
  if (event.type === 'message.recorded') return { message: event.message };
  if (event.type === 'input.requested') return { request: event.request };
  if (event.type === 'input.resolved') return { resolution: event.resolution };
  if (event.type === 'worker.reported') return { report: event.report };
  if (event.type === 'worker.received') return { reception: event.reception };
  if (event.type === 'agent.paused') return { pause: event.pause };
  if (event.type === 'agent.stopped') return { stoppage: event.stoppage };
  return { closure: event.closure };
}
// content 只用于同键重试的内容比对，不随事件返回。
const publicEvent = ({ content, ...event }) => event;
const openRequestsOf = requests => requests.filter(request => request.state === 'open');

export function continuationCommunicationFacts(store, thread, registration, plan) {
  const { threadId, sessionId, readSequence, repository } = thread;
  const events = store.communicationEvents(threadId);
  const { requests } = projectCommunication(events);
  const byId = new Map(requests.map(request => [request.requestId, request]));
  const eligible = request => request?.actor.session === sessionId && request.actor.role === 'agent';
  const current = request => {
    if (!request.target) return true;
    const state = referenceState(store, repository, request.target);
    return state?.current && state.revision === request.target.revision;
  };
  const authorities = {};
  for (const step of plan.steps) {
    const authorization = step.authorization;
    if (!authorization) continue;
    const request = byId.get(authorization.requestId);
    if (eligible(request) && request.resolution?.actor.role === 'user' && request.answer?.type === 'choice' &&
        request.answer.option === authorization.option && current(request)) {
      authorities[step.id] = { requestId: request.requestId, sequence: request.resolution.sequence, at: request.resolution.at };
    }
  }
  if (!plan.replies) return { authorities, requests: [] };
  const results = new Map();
  for (const event of events) {
    const replyTo = (event.message ?? event.draft)?.replyTo;
    if (replyTo && eligible(event) && !results.has(replyTo)) {
      results.set(replyTo, { sequence: event.sequence, eventId: event.eventId, at: event.at, operationKey: event.operationKey });
    }
  }
  const openAtRegistration = new Set(registration.openRequestIds);
  return { authorities, requests: requests.filter(request => eligible(request) &&
    (request.sequence > registration.startSequence || openAtRegistration.has(request.requestId)))
    .map(request => {
      const answer = request.resolution?.actor.role === 'user' && events[request.resolution.sequence - 1];
      const sequence = answer?.sequence;
      return { id: request.requestId, sequence: request.sequence, closed: request.state === 'closed' || !current(request),
        ...(answer && { answer: { sequence, eventId: answer.eventId, at: answer.at },
          ...(sequence <= readSequence && { result: results.get(sequence) }) }) };
    }) };
}

// 可信控制端持有事项线程与事件序列。每次写入在一个事务内核对绑定、幂等与当前入口。
export function communicationService(store, {
  now = () => new Date().toISOString(), monotonicNow = () => performance.now(), storePath, run, observer, readMerge,
  mergeApprovals = mergeApprovalClient(store),
  reviewRiskAcceptances = reviewRiskAcceptanceClient(store),
  codeGovernanceSummary,
} = {}) {
  const channel = () => operatorInteractionChannel(store);
  const reportBackoff = new Map();

  function isRegistered(repository) {
    const project = store.get(repository);
    return Boolean(project && project.state !== 'removed');
  }

  function registered(repository) {
    if (!isRegistered(repository)) {
      throw communicationError(403, 'repository-not-registered', '仓库未登记或已退出，不能办理沟通');
    }
  }

  function resolveSubject(input) {
    const subject = communicationThreadId(input.repository, input);
    if (subject.instanceId) {
      if (store.projectIdentity(subject.repository)?.projectId !== subject.projectId ||
          !store.container(subject.projectId, subject.containerId)) {
        throw communicationError(404, 'container-not-found', '该仓库未登记指定的项目和容器');
      }
      const bound = store.communicationThread(subject.threadId);
      if (bound && (bound.issue !== subject.issue || bound.task !== subject.task || bound.repository !== subject.repository)) {
        throw communicationError(409, 'thread-subject-conflict', '实例已绑定其他事项');
      }
      return subject;
    }
    if (!subject.task) return subject;
    const legacy = store.communicationThread(subject.task);
    if (legacy?.repository === subject.repository && legacy.task === subject.task && legacy.issue === null) {
      const session = input.sessionId ?? input.session;
      if ((session && normalizeSessionId(session) === legacy.sessionId) || !store.communicationThread(subject.threadId)) {
        return {...subject, threadId: legacy.threadId};
      }
    }
    return subject;
  }

  function threadFor(threadId) {
    const thread = store.communicationThread(threadId);
    if (!thread) throw communicationError(404, 'thread-not-found', '事项尚未绑定任务主会话');
    registered(thread.repository);
    return thread;
  }

  function permitsControllerRun(threadId, runId) {
    const thread = threadFor(threadId);
    if (!thread.issue || typeof runId !== 'string' || !runId) return false;
    const id = threadId + '-intake';
    const reservation = store.operation(thread.repository, id);
    if (reservation?.type !== 'issueTaskIntake' || reservation.workflowId !== id ||
        !['reserved', 'done'].includes(reservation.state) || reservation.onboardPlan !== store.get(thread.repository).onboardPlan) {
      return false;
    }
    return (reservation.runId ?? thread.continuation?.intakeRunId) === runId &&
      (!thread.continuation || thread.continuation.intakeRunId === runId);
  }

  function bindThread(subject, sessionId, {deliveryLaunch = false} = {}) {
    registered(subject.repository);
    const existing = store.communicationThread(subject.threadId);
    if (existing) {
      if (existing.repository !== subject.repository || existing.sessionId !== sessionId) {
        throw communicationError(409, 'thread-bound', '该事项已绑定其他任务主会话', { threadId: existing.threadId });
      }
      return existing;
    }
    if (!deliveryLaunch && store.hasDeliveryReservation(subject.threadId)) {
      throw communicationError(409, 'thread-bound', '该工单已为交付会话预留');
    }
    if (!deliveryLaunch && subject.instanceId && threadBusiness(store, subject).businessType === acceptanceDefinition.businessType) {
      throw communicationError(409, 'thread-bound', '只读验收线程由原登记的 Orca 会话接入');
    }
    const blocker = store.communicationSessionBlocker(sessionId, subject);
    if (blocker) {
      const message = blocker.reason === 'agent-scope' ? '该会话已获授其他事项' : '同一任务主会话只承接一个事项';
      throw communicationError(409, 'session-bound', message, {threadId: blocker.threadId});
    }
    const thread = { ...subject, sessionId, boundAt: now(), readSequence: 0 };
    store.releaseCompletedSessionThread(sessionId, thread.boundAt);
    store.putCommunicationThread(thread);
    return thread;
  }

  function agentFor(thread, actor) {
    if (actor?.role !== 'agent') throw communicationError(403, 'agent-required', '该操作只能由绑定的任务主会话办理');
    if (actor.session !== thread.sessionId) {
      throw communicationError(403, 'wrong-session', '当前会话不是该事项绑定的任务主 Agent');
    }
  }

  // HTTP 层先核对机器授权；业务层再次核对任务主会话绑定。
  function readAs(thread, actor) {
    if (actor?.role === 'agent') agentFor(thread, actor);
  }

  function writableThread(thread, {actor, operationKey, replyTo, receipts} = {}) {
    if (!thread.releasedAt) return;
    if (receipts?.length) {
      const sha = store.communicationMergeSha(thread);
      const repositoryUrl = `https://github.com/${thread.repository}`;
      const commitPath = `/commit/${sha}`;
      if (sha && receipts.every(({kind, url}) => kind === 'merge' && url.endsWith(commitPath) &&
          url.slice(0, -commitPath.length).toLowerCase() === repositoryUrl)) return;
    } else if (actor?.role === 'agent' && store.hasPendingContinuationResult(thread, operationKey, replyTo)) return;
    throw communicationError(409, 'thread-released', '本事项已释放主会话，历史仍可查看，留言已关闭。');
  }

  function userEntry(thread, actor) {
    if (actor?.role === 'source' && actor.principal) return;
    if (actor?.role !== 'user' || !USER_ENTRIES.includes(actor.entry)) {
      throw communicationError(403, 'user-entry-required', '该操作须由已授权的用户入口提交');
    }
    if (actor.entry === 'main-agent' && actor.session && actor.session !== thread.sessionId) {
      throw communicationError(403, 'wrong-session', '当前会话不是该事项绑定的任务主 Agent');
    }
  }

  function assertExpectedPrincipal(input, actor) {
    if (input?.expectedPrincipal === undefined) return;
    const expected = validatePrincipal(input.expectedPrincipal);
    if (!actor?.principal || actor.principal !== expected) {
      throw communicationError(409, 'principal-mismatch', '当前授权主体已变化，请核对原提交');
    }
  }

  function command(thread, actor, operationKey, commandType, content, apply) {
    const scopeKey = thread.threadId;
    const actorScope = actor.principal ?? '';
    // Principal-less system events predate machine grants and share the legacy operation-key namespace.
    const payload = {role: actor.role, content};
    return store.executeCommand({scopeKey, actorScope, operationKey, commandType, payload,
      shouldRecord: result => Boolean(result?.eventId)}, () => {
      // An upgraded registry may already contain this event from before command receipts existed.
      const legacy = store.communicationOperation(scopeKey, operationKey, actor.principal);
      if (!legacy) return apply();
      // Older references included the revision pinned by the server. It was never client input.
      const previousContent = legacy.content && JSON.parse(JSON.stringify(legacy.content),
        (key, value) => key === 'revision' ? undefined : value);
      if (legacy.type !== commandType || legacy.actor.role !== actor.role ||
          !isDeepStrictEqual(previousContent, JSON.parse(JSON.stringify(content)))) {
        throw communicationError(409, 'idempotency-payload-mismatch', '操作键已用于不同命令或内容');
      }
      return {...receipt(legacy, true), ...(commandType === 'draft.submitted' && {thread})};
    }, {replay: stored => ({...stored, duplicate: true})});
  }

  function receipt(event, duplicate = false) {
    return { threadId: event.threadId, eventId: event.eventId, sequence: event.sequence, type: event.type, at: event.at,
      operationKey: event.operationKey, actor: event.actor, duplicate, ...payloadOf(event), ...(event.notice && {notice: event.notice}) };
  }

  function append(thread, type, operationKey, actor, content, payload) {
    const event = { schemaVersion: COMMUNICATION_SCHEMA_VERSION, eventId: randomUUID(), threadId: thread.threadId,
      sequence: store.communicationLastSequence(thread.threadId) + 1, type, at: now(), actor, operationKey, content, ...payload };
    store.appendCommunicationEvent(event);
    return event;
  }

  function requestOf(threadId, requestId) {
    const request = projectCommunication(store.communicationEvents(threadId)).requests.find(item => item.requestId === requestId);
    if (!request) throw communicationError(404, 'request-not-found', '请求不属于该事项');
    return request;
  }

  function pinned(repository, reference) {
    const state = referenceState(store, repository, reference);
    if (!state) throw communicationError(422, 'reference-not-found', '引用的正式记录不存在或不属于该仓库');
    return { ...reference, revision: state.revision };
  }

  function readThread(thread) {
    const events = store.communicationEvents(thread.threadId);
    const { requests, lastSequence, pending } = projectCommunication(events, { readSequence: thread.readSequence });
    const delegations = reportDelegations(store, thread);
    const {agentStopped, ...driveState} = communicationDrive(store, {thread, events, requests, delegations, now: Date.parse(now())});
    return {events, requests, lastSequence, pending, delegations, driveState, agentStopped};
  }

  function summary(thread) {
    const {events, requests, lastSequence, pending, delegations, driveState, agentStopped} = readThread(thread);
    return { ...thread, ...threadBusiness(store, thread), lastSequence, updatedAt: events.at(-1)?.at ?? thread.boundAt,
      openRequests: openRequestsOf(requests).length, unread: pending.filter(event => event.actor.role !== 'control').length,
      driveState, agentStopped,
      ...(delegations.length > 0 && {hasWorkerDelegations: true}) };
  }

  function reportAt(thread, sequence) {
    const event = store.communicationEvent(thread.threadId, sequence);
    if (event?.type !== 'worker.reported') throw communicationError(404, 'worker-report-not-found', '报告不属于本工单');
    return event;
  }

  function beforeDelivery(thread, actor, {operationKey, content, proposed, observerReceipt}) {
    if (!thread.issue) return null;
    return observer?.beforeDelivery(thread, {operationKey, actor, content, proposed, receiptId: observerReceipt});
  }

  function reportThread(threadId, delegation) {
    const thread = threadFor(threadId);
    if (!reportDelegations(store, thread).some(record => sameReportAssignment(record, delegation))) {
      throw communicationError(403, 'report-owner-mismatch', '原委托归属已变化，请核对原回执');
    }
    return thread;
  }

  function recordWorkerAlert(threadId, delegation, alert) {
    const {messageId, runId, taskId, dispatchId} = alert.source;
    const identity = [alert.delegationId, runId, taskId, dispatchId, alert.reason];
    // Remember each mail ID for exact retries, but show just one event per dispatch and normalized reason.
    return store.transaction(() => {
      const thread = reportThread(threadId, delegation);
      return store.executeCommand({...alertMailKey(threadId, messageId), commandType: 'worker.alerted', payload: identity}, () => {
        const key = 'worker-alert-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
        const prior = store.communicationOperation(threadId, key);
        if (prior) return {eventId: prior.eventId, duplicate: true};
        const event = append(thread, 'worker.alerted', key, {role: 'control'}, undefined, {timelineOnly: true, alert});
        return {eventId: event.eventId, duplicate: false};
      }, {replay: () => ({duplicate: true})});
    });
  }

  function recordWorkerReport(threadId, delegation, report, mail) {
    const {operationId, scope, owner, assignee, slot, round} = delegation;
    return store.transaction(() => {
      const thread = reportThread(threadId, delegation);
      const content = {delegationId: operationId, ...report};
      const identity = report.key === undefined ? ['native', report] : ['ao', report.key];
      const operationKey = 'worker-report-' + createHash('sha256').update(JSON.stringify([operationId, identity])).digest('hex');
      const sender = {role: 'worker', session: assignee.sessionId};
      return command(thread, sender, operationKey, 'worker.reported', content, () => {
        const {runId, taskId, dispatchId, worktreeId} = assignee;
        return receipt(append(thread, 'worker.reported', operationKey, sender, content, {report: {
          ...content, owner, worktreeId, kind: scope.kind, baseSha: scope.baseSha, ...(slot && {slot, round}),
          source: {messageId: mail.id, runId, taskId, dispatchId, at: mail.created_at,
            ...(Number.isSafeInteger(mail.sequence) && {sequence: mail.sequence})},
        }}));
      });
    });
  }

  function collectReports(thread, input, activeIds) {
    return collectIssueWorkerMail(store, thread, input, (delegation, report, mail) => delegation.scope.review
      ? recordIssueReview(store, thread.threadId, delegation, report, mail, now)
      : recordWorkerReport(thread.threadId, delegation, report, mail), {
      run, activeIds, recordAlert: (delegation, alert) => recordWorkerAlert(thread.threadId, delegation, alert),
    });
  }

  function pendingReportAssignments(thread, ended) {
    const pending = reportDelegations(store, thread).filter(item => item.status === 'assigned' &&
      !item.reviewReceipt && (!ended || item.scope.kind !== 'candidate'));
    if (!pending.length) return pending;
    const done = new Set(store.doneReportDelegationIds(thread.threadId));
    const fullReviews = new Map();
    if (pending.some(item => item.scope.review?.mode === 'full')) {
      // Use reservation order and include withdrawn reviews in the replacement decision.
      for (const item of store.issueDelegations(thread.threadId)) {
        if (item.scope.review?.mode === 'full') fullReviews.set(reviewOwner(item), item.operationId);
      }
    }
    return pending.filter(item => !done.has(item.operationId) &&
      (item.scope.review?.mode !== 'full' || fullReviews.get(reviewOwner(item)) === item.operationId));
  }

  function referenceIndex(repository, events) {
    const index = {};
    for (const event of events) {
      const references = event.type === 'message.recorded' ? event.message.references
        : event.type === 'input.requested' && event.request.target ? [event.request.target] : [];
      for (const reference of references) {
        const state = referenceState(store, repository, reference);
        index[`${reference.kind}:${reference.id}`] = { ...reference, summary: state?.summary ?? null,
          status: !state ? 'missing' : state.current ? 'current' : 'superseded' };
      }
    }
    return index;
  }

  function projectChangePage(page) {
    const containerView = container => ({...container, capabilities: businessCapabilities(container.businessType)});
    const threadView = thread => ({...thread, ...threadBusiness(store, thread)});
    const instanceView = instance => {
      const thread = instance.legacyThreadId && store.communicationThread(instance.legacyThreadId);
      const businessType = store.container(instance.projectId, instance.containerId)?.businessType ?? 'task';
      return {...instance, ...(thread ? threadBusiness(store, thread) : {businessType, capabilities: businessCapabilities(businessType)})};
    };
    if (page.kind === 'snapshot') {
      const {snapshot} = page;
      return {...page, snapshot: {...snapshot, containers: snapshot.containers.map(containerView),
        instances: snapshot.instances.map(instanceView), threads: snapshot.threads.map(threadView)}};
    }
    // A retained delta can only use facts captured at its own sequence.
    const capturedBusiness = ({businessType, acceptanceReport, ...data}) => {
      const type = businessType ?? (data.containerId === 'acceptance' ? 'acceptance'
        : data.containerId === 'single-pr-default' || (!data.instanceId && data.issue != null) ? 'single-pr' : 'task');
      return {...data, businessType: type, capabilities: businessCapabilities(type), ...(acceptanceReport && {acceptanceReport})};
    };
    const views = {container: containerView, instance: capturedBusiness, thread: capturedBusiness};
    return {...page, events: page.events.map(event => {
      const project = views[event.entityKind];
      return project ? {...event, data: project(event.data)} : event;
    })};
  }

  return {
    observer,
    hasCodeGovernanceSummary: true,
    grant: key => store.communicationGrant(key),
    binding: id => threadFor(id),
    isRegistered,
    resolveSubject,
    readChanges: options => store.readChanges({...options, projectPage: projectChangePage}),
    permitsControllerRun,
    service() {
      return { service: 'xieshu-communication', version: COMMUNICATION_SCHEMA_VERSION, channel: channel(), entry: communicationEntry(),
        waitingLabels: WAITING_LABELS,
        repositories: store.projects().filter(project => project.state !== 'removed').map(project => project.profile.repository),
        ...(storePath ? { store: storePath } : {}) };
    },

    threads({ repository, session } = {}, actor) {
      if ((repository === undefined) === (session === undefined)) {
        throw communicationError(400, 'invalid-query', '线程列表须指定 repository 或 session 之一');
      }
      if (actor?.role === 'agent' && session !== actor.session) {
        throw communicationError(403, 'wrong-session', '任务主会话只能查看自己承接的对话');
      }
      if (session !== undefined) {
        const thread = store.communicationThreadBySession(normalizeSessionId(session));
        if (thread) registered(thread.repository);
        return thread ? [summary(thread)] : [];
      }
      registered(repository);
      // 最近活跃的事项排在最前；同一时刻沿事件序号和线程 ID 稳定排序。
      const updatedAt = thread => Date.parse(thread.updatedAt) || 0;
      return store.communicationThreads(repository).map(summary).sort((a, b) =>
        updatedAt(b) - updatedAt(a) || b.lastSequence - a.lastSequence || a.threadId.localeCompare(b.threadId));
    },

    bind(input, authorize) {
      const sessionId = normalizeSessionId(input.session);
      return store.transaction(() => {
        const subject = resolveSubject(input);
        authorize?.(subject);
        return bindThread(subject, sessionId);
      });
    },

    reserveLaunchOwner({repository, issue, workflowId}, starter) {
      const subject = communicationThreadId(repository, {issue});
      if (subject.threadId !== workflowId) throw new Error('工单登记与任务对话不符');
      return store.transaction(() => {
        if (store.hasDeliveryReservation(workflowId)) return null;
        const existing = store.communicationThread(workflowId);
        if (existing) {
          if (existing.repository !== subject.repository || existing.issue !== issue) {
            throw communicationError(409, 'thread-subject-conflict', '已有线程与本工单的归属不符');
          }
          return existing.sessionId;
        }
        registered(subject.repository);
        const sessionId = starter && normalizeSessionId(starter);
        if (sessionId && !store.communicationSessionBlocker(sessionId, subject)) return bindThread(subject, sessionId).sessionId;
        store.reserveDeliveryThread(subject);
        return null;
      });
    },

    bindLaunchedIssue({ repository, issue, session, runId, coordinatorSession, expectedSession, workflowId,
      projectId, containerId, instanceId }, { api, env }) {
      const worker = normalizeSessionId(session);
      const coordinator = coordinatorSession && normalizeSessionId(coordinatorSession);
      const expected = expectedSession && normalizeSessionId(expectedSession);
      const operationKey = validateOperationKey('issue-start:' + runId);
      const actor = { role: 'control' };
      return store.transaction(() => {
        const subject = resolveSubject({repository, issue, projectId, containerId, instanceId});
        if (workflowId && workflowId !== subject.threadId) throw new Error('原登记与任务对话不符');
        if (instanceId) {
          const operation = store.operation(repository, subject.threadId + '-intake');
          const boundWorkspace = store.resourceBindings(projectId, containerId, instanceId).some(binding =>
            binding.resourceKind === 'readonly-workspace' && binding.state === 'active' && binding.data.sessionId === worker);
          if (operation?.businessType !== acceptanceDefinition.businessType || operation.state !== 'reserved' ||
              coordinator || !boundWorkspace) {
            throw communicationError(409, 'thread-bound', '原只读验收实例或会话尚未确认');
          }
        }
        const reserved = store.hasDeliveryReservation(subject.threadId);
        const sessionId = !reserved && coordinator && !store.communicationSessionBlocker(coordinator, subject) ? coordinator : worker;
        const thread = store.communicationThread(subject.threadId) ?? bindThread(subject, sessionId, {deliveryLaunch: true});
        registered(subject.repository);
        if (thread.repository !== subject.repository || thread.issue !== issue) {
          throw communicationError(409, 'thread-subject-conflict', '已有线程与本工单的归属不符');
        }
        if (((reserved || instanceId) && thread.sessionId !== worker) || (expected && thread.sessionId !== expected)) {
          throw communicationError(409, 'thread-bound', '原主会话绑定已变化，等待核对续办身份');
        }
        if (thread.sessionId === worker || thread.sessionId === coordinator) {
          grantAccess(store, {role: 'agent', repository: subject.repository, threadId: thread.threadId,
            issue, session: thread.sessionId, api, env}, {inTransaction: true});
        }
        const content = normalizeMessage({text: instanceId
          ? 'Orca 只读验收会话已接入任务对话。' : '工单已派发到 Orca，任务对话已接入。'});
        const launch = command(thread, actor, operationKey, 'message.recorded', content, () =>
          receipt(append(thread, 'message.recorded', operationKey, actor, content, {message: content})));
        return {...launch, sessionId: thread.sessionId};
      });
    },

    submitDraft(input, actor) {
      const content = normalizeIssueDraft(input);
      const operationKey = validateOperationKey(input.operationKey);
      if (actor?.role !== 'agent') throw communicationError(403, 'agent-required', '草稿须由获授该事项的任务主会话提交');
      const sessionId = normalizeSessionId(actor.session);
      return store.transaction(() => {
        const subject = resolveSubject(input);
        const thread = bindThread(subject, sessionId);
        if (thread.issue !== subject.issue) {
          throw communicationError(409, 'thread-subject-conflict', '已有线程属于独立任务，无法提交工单草稿');
        }
        return command(thread, actor, operationKey, 'draft.submitted', content, () => {
          writableThread(thread, {actor, operationKey, replyTo: content.replyTo});
          const events = store.communicationEvents(thread.threadId);
          const version = events.findLast(event => event.type === 'draft.submitted')?.draft.version ?? null;
          if (content.expectedVersion !== version) {
            throw communicationError(409, 'draft-version-changed', '草稿版本已变化，请回读后沿当前版本修订', { version });
          }
          if (content.replyTo !== null) {
            const reply = events.find(event => event.sequence === content.replyTo);
            if (reply?.actor.role !== 'user') {
              throw communicationError(422, 'reply-not-found', '草稿修订须关联本事项内已有的用户消息或答复');
            }
          }
          const draft = { version: (version ?? 0) + 1, ...content.draft, replyTo: content.replyTo };
          const submitted = append(thread, 'draft.submitted', operationKey, actorOf(actor), content, { draft });
          return { ...receipt(submitted), thread };
        });
      });
    },

    async refreshMergedDelivery(threadId, actor) {
      const thread = threadFor(threadId);
      readAs(thread, actor);
      if (!readMerge || !thread.issue || thread.mergedDelivery || !threadBusiness(store, thread).capabilities.includes('pr-merge')) return;
      const mergedDelivery = await readMerge(store, thread);
      if (mergedDelivery) store.transaction(() => {
        const current = threadFor(threadId);
        if (current.sessionId === thread.sessionId && !current.mergedDelivery) {
          store.putCommunicationThread({...current, mergedDelivery});
        }
      });
    },

    view(threadId, actor, auth) {
      const thread = threadFor(threadId);
      readAs(thread, actor);
      const {events, requests, lastSequence, driveState, agentStopped} = readThread(thread);
      const alerts = wakeAlertProjections(store, threadId, events);
      const business = threadBusiness(store, thread);
      let governanceSummary = null;
      if (driveState?.waiting?.kind === 'merge-approval' &&
          typeof driveState.waiting.sha === 'string' && /^[a-f0-9]{40}$/.test(driveState.waiting.sha)) {
        const displayRepository = store.get(thread.repository)?.profile?.repository ?? thread.repository;
        try {
          governanceSummary = codeGovernanceSummary
            ? codeGovernanceSummary({
                store,
                storePath,
                thread,
                repository: displayRepository,
                candidateSha: driveState.waiting.sha,
                now: now(),
              })
            : readCandidateCodeGovernanceSummary({
                store,
                storePath,
                repository: displayRepository,
                candidateSha: driveState.waiting.sha,
                threadId: thread.threadId,
                issue: thread.issue,
                workspaceIdentity: thread.continuation?.workspaceIdentity,
                now: now(),
              });
        } catch {
          // 只读门禁实证投影异常绝不阻塞原有任务对话与合并审批
          governanceSummary = null;
        }
      }
      return { thread: { ...thread, ...business, lastSequence, updatedAt: events.at(-1)?.at ?? thread.boundAt }, channel: channel(),
        entry: communicationEntry(),
        events: events.map(event => event.type === 'claim-overdue'
          ? {...publicEvent(event), ...alerts.get(event.alert.wakeKey)}
          : publicEvent(event)), references: referenceIndex(thread.repository, events),
        investigations: investigationCards(store, events),
        driveState, agentStopped,
        availableActions: availableActionsFor(thread, business.capabilities, driveState, actor, auth),
        capabilityLabels: capabilityLabelsFor(business.capabilities),
        ...(governanceSummary && { codeGovernanceSummary: governanceSummary }),
        requests: requests.map(request => ({ ...request, stage: requestStage(request, thread.readSequence) })) };
    },

    // 所有入口核对同一张卡，沿同一决定和原 Run 派发。
    investigationApproval(threadId, input, actor) {
      onlyFields(input, ['decisionId', 'revision', 'expectedPrincipal'], '调查批准');
      assertExpectedPrincipal(input, actor);
      const thread = threadFor(threadId);
      userEntry(thread, actor);
      const {decisionId, revision} = input;
      return approveInvestigationInThread({store, run}, thread, {decisionId, revision}, actor);
    },

    // 合并批准只由工作台或已显式授权 merge-approval 的来源办理，不得经 main-agent 代录。
    mergeApproval(threadId, input, actor) {
      const thread = threadFor(threadId);
      if (actor?.role === 'user' && actor.entry === 'main-agent') {
        throw communicationError(403, 'scope-denied', '主会话不得代录合并批准');
      }
      if (!threadBusiness(store, thread).capabilities.includes('pr-merge')) {
        throw communicationError(403, 'capability-denied', '当前事项不支持合并批准');
      }
      if (!mergeApprovals) {
        throw communicationError(503, 'merge-approval-unavailable', '合并批准入口未装配');
      }
      return mergeApprovals(thread, input, actor);
    },

    // 审查停损风险放行只由工作台或已显式授权 review-risk-acceptance 的来源办理，不得经 main-agent 代录。
    reviewRiskAcceptance(threadId, input, actor) {
      const thread = threadFor(threadId);
      if (actor?.role === 'user' && actor.entry === 'main-agent') {
        throw communicationError(403, 'scope-denied', '主会话不得代录审查停损风险放行');
      }
      if (!threadBusiness(store, thread).capabilities.includes('pr-merge')) {
        throw communicationError(403, 'capability-denied', '当前事项不支持审查停损风险放行');
      }
      if (!reviewRiskAcceptances) {
        throw communicationError(503, 'review-risk-acceptance-unavailable', '审查停损风险放行入口未装配');
      }
      return reviewRiskAcceptances(thread, input, actor);
    },

    // 按游标补读：返回游标之后的事件与全部仍在待答的请求。
    events(threadId, { after = 0 } = {}, actor, auth) {
      const thread = threadFor(threadId);
      readAs(thread, actor);
      if (!Number.isSafeInteger(after) || after < 0) {
        throw communicationError(400, 'invalid-sequence', '游标须为不小于 0 的事件序号');
      }
      const {events, requests, lastSequence, driveState, agentStopped} = readThread(thread);
      const {capabilities} = threadBusiness(store, thread);
      return { threadId, readSequence: thread.readSequence, lastSequence,
        channel: channel(), entry: communicationEntry(), driveState, agentStopped,
        availableActions: availableActionsFor(thread, capabilities, driveState, actor, auth),
        capabilityLabels: capabilityLabelsFor(capabilities),
        openRequests: openRequestsOf(requests), events: events.filter(event => event.sequence > after).map(publicEvent),
        ...(thread.continuation && { continuationManaged: true }) };
    },

    stopContext(session, {replyTo, priorReplyTo}, actor) {
      const thread = store.communicationThreadBySession(normalizeSessionId(session));
      if (!thread) return null;
      registered(thread.repository);
      agentFor(thread, actor);
      const {events, requests, lastSequence, pending, driveState, agentStopped} = readThread(thread);
      const ownReplies = replyTo && events.filter(event => event.message && event.actor.role === 'agent' &&
        event.actor.session === session);
      return {thread, lastSequence, channel: channel(), entry: communicationEntry(),
        openRequests: openRequestsOf(requests), pending: pending.map(publicEvent), driveState, agentStopped,
        ...(ownReplies && {replies: ownReplies.filter(event => event.message.replyTo === replyTo).map(event => event.message.text),
          priorReply: !priorReplyTo || ownReplies.some(event => event.sequence < replyTo && event.message.replyTo === priorReplyTo)}),
        ...(thread.continuation && {continuationManaged: true})};
    },

    drive(threadId, actor) {
      const thread = threadFor(threadId);
      agentFor(thread, actor);
      const {driveState, agentStopped, lastSequence} = readThread(thread);
      return {driveState, agentStopped, lastSequence};
    },

    pause(threadId, input, actor) {
      const pause = normalizeAgentPause(input);
      const operationKey = validateOperationKey(input.operationKey);
      return store.transaction(() => {
        const thread = threadFor(threadId);
        agentFor(thread, actor);
        return command(thread, actor, operationKey, 'agent.paused', pause, () => {
          writableThread(thread);
          return receipt(append(thread, 'agent.paused', operationKey, actorOf(actor), pause, {pause}));
        });
      });
    },

    reportStop(threadId, input, actor) {
      const content = normalizeAgentStop(input);
      const operationKey = validateOperationKey(input.operationKey);
      return store.transaction(() => {
        const thread = threadFor(threadId);
        agentFor(thread, actor);
        const system = {...actor, role: 'control'};
        return command(thread, system, operationKey, 'agent.stopped', content, () => {
          writableThread(thread);
          const {events, driveState, agentStopped} = readThread(thread);
          if (agentStopped) return receipt(events.find(event => event.sequence === agentStopped.sequence), true);
          if (driveState.state !== 'RUNNABLE' || driveState.fingerprint !== content.fingerprint) {
            throw communicationError(409, 'drive-state-changed', '主 Agent 推进状态已变化', {driveState});
          }
          const lastPublicMessage = events.findLast(event => event.actor.role === 'agent' && event.actor.session === thread.sessionId && event.message);
          const stoppage = {reason: content.reason, phase: driveState.phase, pending: driveState.pending,
            lastSummary: lastPublicMessage?.message.text.slice(0, 500) ?? ''};
          return receipt(append(thread, 'agent.stopped', operationKey, system, content, {stoppage}));
        });
      });
    },

    decision(threadId, key, actor) {
      const decisionKey = validateDecisionKey(key);
      const thread = threadFor(threadId);
      readAs(thread, actor);
      const events = store.communicationEvents(threadId);
      const request = projectCommunication(events).requests.find(item => item.decisionKey === decisionKey);
      const answerEvent = request?.resolution && events.find(event => event.sequence === request.resolution.sequence);
      return { thread, channel: channel(), entry: communicationEntry(), decisionKey,
        request: request ? { ...request, stage: requestStage(request, thread.readSequence) } : null,
        reply: answerEvent ? publicEvent(answerEvent) : null };
    },

    async collectWakeReports(touch) {
      const pending = new Set(store.pendingReportThreadIds());
      for (const threadId of reportBackoff.keys()) {
        if (!pending.has(threadId)) reportBackoff.delete(threadId);
      }
      let failure;
      for (const threadId of pending) {
        const thread = store.communicationThread(threadId);
        if (!thread?.issue || !isRegistered(thread.repository)) {
          reportBackoff.delete(threadId);
          continue;
        }
        const snapshot = store.threadDriveSnapshot(threadId);
        const ended = Boolean(threadDeliveryTerminal(store, thread, snapshot));
        const assignments = pendingReportAssignments(thread, ended);
        if (!assignments.length) {
          reportBackoff.delete(threadId);
          continue;
        }
        const current = reportBackoff.get(threadId) ?? new Map();
        reportBackoff.set(threadId, current);
        const groups = ended ? new Map([[null, assignments]]) : Map.groupBy(assignments, item => item.assignee.runId);
        for (const key of current.keys()) if (!groups.has(key)) current.delete(key);
        const startedAt = monotonicNow();
        const due = [];
        for (const [key, group] of groups) {
          const ids = new Set(group.map(item => item.operationId));
          // Reset only the original review mailbox, once per verified pass, even when
          // multiple delivery transitions were consumed in the same 4330 poll.
          const pass = snapshot?.reviewPass;
          const verified = !ended && pass && group.some(item => item.operationId === pass.delegationId &&
            item.deliveryReview && item.owner.runId === snapshot.intakeRunId &&
            item.scope.baseSha === pass.sha && item.scope.review?.diffBaseSha === pass.baseSha);
          const fingerprint = JSON.stringify([[...ids].sort(), verified ? pass.delegationId : null]);
          const sequence = ended ? store.latestCommunicationSequence(threadId) : store.latestWorkerReportSequence(threadId, key);
          const prior = current.get(key);
          const retry = prior?.fingerprint === fingerprint && prior.sequence === sequence ? prior : undefined;
          if (!retry || startedAt < retry.startedAt || startedAt >= retry.nextAt) due.push({key, ids, fingerprint, sequence, retry});
        }
        if (!due.length) continue;
        touch?.();
        const results = await Promise.allSettled(due.map(({ids}) => collectReports(thread, {}, ids)));
        touch?.();
        const finishedAt = monotonicNow();
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected') failure ??= result.reason;
          if (reportBackoff.get(threadId) !== current) continue; // A manual read reset the schedule.
          const {key, fingerprint, sequence, retry} = due[index];
          if (result.value?.received) {
            current.delete(key);
            continue;
          }
          const step = Math.min((retry?.step ?? -1) + 1, ended ? endedDeliveryReportDelays.length - 1 : 5);
          const delay = ended ? endedDeliveryReportDelays[step] : Math.min(15_000 * 2 ** step, 300_000);
          // Keep the pre-read sequence so a report from another process resets the schedule.
          current.set(key, {fingerprint, sequence, step, startedAt: finishedAt, nextAt: finishedAt + delay});
        }
      }
      if (failure) throw failure;
    },

    recordWakeOverdue(threadId, {operationKey, deliveredAt, itemIds}) {
      const thread = threadFor(threadId);
      const actor = {role: 'control'};
      const key = 'claim-overdue-' + createHash('sha256').update(operationKey).digest('hex');
      const alert = {wakeKey: operationKey, deliveredAt, itemIds};
      return command(thread, actor, key, 'claim-overdue', alert, () =>
        receipt(append(thread, 'claim-overdue', key, actor, alert, {alert})));
    },

    recordControllerObservation(threadId, {intakeRunId, operationKey, delivery}, actor) {
      const thread = threadFor(threadId);
      if (actor?.role !== 'controller') throw communicationError(403, 'controller-required', '需要本单控制进程身份');
      validateOperationKey(operationKey);
      onlyFields(delivery, ['runId', 'state', 'phase', 'pr', 'sha', 'mergeSha', 'ci', 'review'], '交付状态');
      if (typeof delivery.phase !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(delivery.phase) ||
          (delivery.state !== undefined && !['active', 'ended'].includes(delivery.state)) ||
          (delivery.runId !== undefined && (typeof delivery.runId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(delivery.runId))) ||
          (delivery.pr !== undefined && (!Number.isSafeInteger(delivery.pr) || delivery.pr <= 0)) ||
          [delivery.sha, delivery.mergeSha].some(sha => sha !== undefined && (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha))) ||
          (delivery.ci !== undefined && !['passed', 'failed', 'pending', 'stale'].includes(delivery.ci)) ||
          (delivery.review !== undefined && delivery.review !== 'completed')) throw communicationError(422, 'invalid-delivery', '交付状态格式无效');
      const sender = {role: 'control'};
      const content = {intakeRunId, delivery};
      return store.transaction(() => {
        if (!permitsControllerRun(threadId, intakeRunId)) throw communicationError(403, 'scope-denied', '交付状态与原登记 Run 不符');
        return command(thread, sender, operationKey, 'delivery.changed', content, () =>
          receipt(append(thread, 'delivery.changed', operationKey, sender, content, {delivery})));
      });
    },

    async collectWorkerReports(threadId, input, actor) {
      const thread = threadFor(threadId);
      agentFor(thread, actor);
      if (!thread.issue) throw communicationError(404, 'issue-required', '只有普通工单有 Worker 报告');
      onlyFields(input, ['messageId'], 'Worker 收件');
      if (input.messageId !== undefined) validateOperationKey(input.messageId);
      reportBackoff.delete(threadId);
      if (input.messageId !== undefined) {
        const saved = store.commandReceipt(alertMailKey(threadId, input.messageId));
        if (saved?.commandType === 'worker.alerted') {
          return {received: 0, duplicates: 0, alerts: 0, alertDuplicates: 1, rejected: [], unavailable: 0, incomplete: 0};
        }
        const existing = store.communicationEvents(threadId).some(event => event.report?.source?.messageId === input.messageId) ||
          store.issueDelegations(threadId).some(record => record.reviewReceipt?.source.messageId === input.messageId);
        if (existing) return {received: 0, duplicates: 1, alerts: 0, alertDuplicates: 0, rejected: [], unavailable: 0, incomplete: 0};
      }
      try { return await collectReports(thread, input); }
      finally { reportBackoff.delete(threadId); }
    },

    workerReports(threadId, delegationId, actor) {
      const thread = threadFor(threadId);
      readAs(thread, actor);
      if (delegationId !== undefined) validateOperationKey(delegationId);
      const events = store.communicationEvents(threadId);
      const receptions = new Map(events.filter(event => event.type === 'worker.received')
        .map(event => [event.reception.reportSequence, publicEvent(event)]));
      const notices = new Map();
      for (const event of events) {
        if (!event.notice) continue;
        const related = notices.get(event.notice.reportSequence) ?? [];
        related.push(publicEvent(event));
        notices.set(event.notice.reportSequence, related);
      }
      const reports = events.filter(event => event.type === 'worker.reported' &&
        (delegationId === undefined || event.report.delegationId === delegationId)).map(event => ({
        ...publicEvent(event), received: receptions.get(event.sequence) ?? null, notices: notices.get(event.sequence) ?? [],
      }));
      return {threadId, reports};
    },

    receiveWorkerReport(threadId, sequence, input, actor) {
      const content = normalizeWorkerReceipt(input);
      return store.transaction(() => {
        const thread = threadFor(threadId);
        agentFor(thread, actor);
        const report = reportAt(thread, sequence);
        const receiver = {role: 'agent', session: thread.sessionId};
        const operationKey = 'worker-received-' + report.eventId;
        return command(thread, receiver, operationKey, 'worker.received', content, () =>
          receipt(append(thread, 'worker.received', operationKey, receiver, content, {
            reception: {reportSequence: sequence, ...content},
          })));
      });
    },

    notifyWorkerReport(threadId, sequence, input, actor, {observerReceipt} = {}) {
      const content = normalizeWorkerNotice(input);
      return store.transaction(() => {
        const thread = threadFor(threadId);
        agentFor(thread, actor);
        const report = reportAt(thread, sequence);
        const sender = {role: 'agent', session: thread.sessionId};
        const {reason, request, message} = content;
        const operationKey = reason === 'issue-ready' ? 'worker-notice-issue-ready' : `worker-notice-${reason}-${report.eventId}`;
        const type = request ? 'input.requested' : 'message.recorded';
        return command(thread, sender, operationKey, type, content, () => {
          writableThread(thread);
          if (reason === 'issue-ready') {
            const hold = beforeDelivery(thread, actor, {operationKey, content: [sequence, content], proposed: message, observerReceipt});
            if (hold) return hold;
          }
          if (request && store.communicationEvents(threadId).some(event => event.request?.decisionKey === operationKey)) {
            throw communicationError(409, 'decision-key-conflict', '事项决定键已关联另一条问题，请回读原请求');
          }
          const notice = {reason, reportSequence: sequence, channel: channel()};
          const payload = request
            ? {request: {requestId: randomUUID(), ...request, decisionKey: operationKey}}
            : {message: {...message, replyTo: sequence}};
          return receipt(append(thread, type, operationKey, sender, content, {...payload, notice}));
        });
      });
    },

    message(threadId, input, actor, {observerReceipt} = {}) {
      const content = normalizeMessage(input);
      const operationKey = validateOperationKey(input.operationKey);
      return store.transaction(() => {
        const thread = threadFor(threadId);
        if (actor?.role === 'agent') agentFor(thread, actor);
        else if (!['user','source'].includes(actor?.role)) throw communicationError(403, 'role-required', '发消息须带参与方身份');
        assertExpectedPrincipal(input, actor);
        if (content.delivery) {
          agentFor(thread, actor);
          if (threadBusiness(store, thread).capabilities.includes('read-only-workspace')) {
            throw communicationError(403, 'capability-required', '只读验收只接收验收报告');
          }
        }
        if (content.draftItem && actor.role !== 'user') {
          throw communicationError(403, 'user-entry-required', '草稿修改提议须由当前用户入口提交');
        }
        return command(thread, actor, operationKey, 'message.recorded', content, () => {
          writableThread(thread, {actor, operationKey, replyTo: content.replyTo, receipts: content.delivery?.receipts});
          if (actor.role !== 'agent' && thread.mergedDelivery) {
            throw communicationError(409, 'delivery-merged', '本事项已合并，历史仍可查看，留言已关闭');
          }
          const settled = { ...content, references: content.references.map(reference => pinned(thread.repository, reference)) };
          if (actor.role !== 'agent') userEntry(thread, actor);
          if (settled.replyTo !== null && settled.replyTo > store.communicationLastSequence(threadId)) {
            throw communicationError(422, 'reply-not-found', '回复的事件不存在');
          }
          if (settled.draftItem) {
            const draft = settled.replyTo && store.communicationEvent(threadId, settled.replyTo)?.draft;
            if (!draft?.items.some(item => item.id === settled.draftItem)) {
              throw communicationError(422, 'draft-item-not-found', '提议修改的草稿条目不在所选版本');
            }
          }
          if (settled.delivery) {
            const hold = beforeDelivery(thread, actor, {operationKey, content, proposed: settled, observerReceipt});
            if (hold) return hold;
          }
          const recorded = append(thread, 'message.recorded', operationKey, actorOf(actor), content, { message: settled });
          return receipt(recorded);
        });
      });
    },

    request(threadId, input, actor, { shouldOpen = () => true } = {}) {
      const content = normalizeRequest(input);
      const operationKey = validateOperationKey(input.operationKey);
      return store.transaction(() => {
        const thread = threadFor(threadId);
        agentFor(thread, actor);
        return command(thread, actor, operationKey, 'input.requested', content, () => {
          if (content.decisionKey) {
            const original = store.communicationEvents(threadId).find(event => event.request?.decisionKey === content.decisionKey);
            if (original) {
              if (JSON.stringify(original.content) !== JSON.stringify(content)) {
                throw communicationError(409, 'decision-key-conflict', '事项决定键已关联另一条问题，请回读原请求');
              }
              return receipt(original, true);
            }
          }
          writableThread(thread);
          if (!shouldOpen()) return null;
          const settled = { ...content, target: content.target ? pinned(thread.repository, content.target) : null };
          return receipt(append(thread, 'input.requested', operationKey, actorOf(actor), content, { request: { requestId: randomUUID(), ...settled } }));
        });
      });
    },

    answer(threadId, requestId, input, actor) {
      onlyFields(input, ['operationKey', 'answer', 'expectedPrincipal'], '答复');
      const operationKey = validateOperationKey(input.operationKey);
      const result = store.transaction(() => {
        const thread = threadFor(threadId);
        assertExpectedPrincipal(input, actor);
        const request = requestOf(threadId, requestId);
        const answer = normalizeAnswer(input.answer, request);
        const content = { requestId, answer };
        return command(thread, actor, operationKey, 'input.resolved', content, () => {
          writableThread(thread);
          userEntry(thread, actor);
          if (request.state !== 'open') {
            throw communicationError(409, 'request-not-open', request.state === 'resolved'
              ? '请求已答复，冲突答复不能再次终结请求' : '请求已关闭，过期答复不能终结请求', { state: request.state });
          }
          if (request.target) {
            const state = referenceState(store, thread.repository, request.target);
            if (!state || !state.current || state.revision !== request.target.revision) {
              // 固定的正式记录已变化：结束等待并留下原因，这份过期答复不受理。
              const closure = { requestId, reason: 'target-invalid', replacement: null, detail: '请求固定的正式记录已变化或失效，答复未受理' };
              const closed = append(thread, 'input.closed', operationKey + '/close', { role: 'control' }, closure,
                { closure: { requestId, requestSequence: request.sequence, ...closure } });
              return {status: 409, code: 'target-invalid', eventId: closed.eventId, closure: publicEvent(closed)};
            }
          }
          return receipt(append(thread, 'input.resolved', operationKey, actorOf(actor), content,
            { resolution: { requestId, requestSequence: request.sequence, answer } }));
        });
      });
      if (result.code === 'target-invalid') {
        throw communicationError(result.status, result.code, result.closure.closure.detail, {closure: result.closure});
      }
      return result;
    },

    close(threadId, requestId, input, actor) {
      const closure = normalizeClosure(input);
      const operationKey = validateOperationKey(input.operationKey);
      return store.transaction(() => {
        const thread = threadFor(threadId);
        agentFor(thread, actor);
        const request = requestOf(threadId, requestId);
        const content = { requestId, ...closure };
        return command(thread, actor, operationKey, 'input.closed', content, () => {
          if (request.state !== 'open') {
            throw communicationError(409, 'request-not-open', '请求已终结，不能再次关闭', { state: request.state });
          }
          if (closure.replacement && !projectCommunication(store.communicationEvents(threadId)).requests
            .some(item => item.requestId === closure.replacement)) {
            throw communicationError(422, 'replacement-not-found', '替换的新请求不在该事项的线程内');
          }
          return receipt(append(thread, 'input.closed', operationKey, actorOf(actor), content,
            { closure: { requestId, requestSequence: request.sequence, ...closure } }));
        });
      });
    },

    // 只有绑定的任务主会话能确认已读，读点只向前移动。
    confirmRead(threadId, sequence, actor) {
      return store.transaction(() => {
        const thread = threadFor(threadId);
        agentFor(thread, actor);
        const last = store.communicationLastSequence(threadId);
        if (!Number.isSafeInteger(sequence) || sequence < thread.readSequence || sequence > last) {
          throw communicationError(409, 'invalid-read-position', '已读位置须在当前读点与最新事件之间');
        }
        if (sequence !== thread.readSequence) store.putCommunicationThread({ ...thread, readSequence: sequence });
        return { threadId, readSequence: sequence };
      });
    },
  };
}
