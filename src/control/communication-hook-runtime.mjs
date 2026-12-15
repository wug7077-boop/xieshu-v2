import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { communicationSession, findHookWorktree } from '../agents/communication-session.mjs';
import { formatHookOutput, hookWorkspaceCandidates } from '../domain/clarification-hook.mjs';
import { observerDigest } from '../domain/issue-observer.mjs';
import { machineCredential } from './communication-access.mjs';
import { hasActiveRepoSessionHookRuntime } from './session-hook-runtime.mjs';

export const communicationControlRoot = fileURLToPath(new URL('../../', import.meta.url));
const shell = value => "'" + value.replaceAll("'", "'\\''") + "'";
const endingReasons = {SessionEnd: 'native-exit', Interrupt: 'interrupted', StopFailure: 'api-error'};

const claudeAndCodex = ['claude', 'codex'];
const allAgents = [...claudeAndCodex, 'antigravity'];
export const communicationEvents = [
  {event: 'SessionStart', agents: allAgents}, {event: 'UserPromptSubmit', agents: claudeAndCodex},
  {event: 'Stop', agents: allAgents}, {event: 'SessionEnd', agents: claudeAndCodex, timeout: 3},
  {event: 'PreInvocation', agents: ['antigravity']},
  {event: 'PreToolUse', agents: ['antigravity']},
  {event: 'Interrupt', agents: ['codex'], timeout: 3}, {event: 'StopFailure', agents: ['claude'], timeout: 3},
];

export const communicationDefinition = ({event, timeout = 10}) => ({
  key: 'communication',
  antigravityKey: 'xieshu-communication',
  ...(event === 'PreToolUse' && {matchers: {antigravity: 'schedule'}}),
  tag: `xieshu-communication-${event.toLowerCase()}`,
  event,
  timeout,
  script: 'bin/communication-hook.mjs',
});

export function buildCommunicationRepoHookCheck(agent, eventName, options = {}) {
  const spec = communicationEvents.find(spec => spec.event === eventName && spec.agents.includes(agent));
  if (!spec) return null;
  const {env = process.env, payload = {}} = options;
  const acceptPosition = ({group: {matcher}}) => {
    if (agent === 'antigravity') return matcher === 'schedule';
    const matchField = {SessionStart: 'source', SessionEnd: 'reason', StopFailure: 'error'}[eventName];
    return !matcher || matcher === '*' || matcher === '.*' || !matchField ||
      (typeof payload[matchField] === 'string' && new RegExp(matcher).test(payload[matchField]));
  };
  return {
    definition: communicationDefinition(spec),
    options: {
      controlRoot: communicationControlRoot, statePath: env.XIESHU_PROJECT_STATE, ...options,
      acceptPreviousRelease: true,
      acceptPosition: agent === 'antigravity' && eventName !== 'PreToolUse' ? undefined : acceptPosition,
    },
  };
}

async function nativeResumeKey(payload, launchInstance) {
  if (payload.source !== 'resume' || typeof payload.session_id !== 'string' || !payload.session_id) return undefined;
  const transcriptPath = payload.transcript_path ?? payload.transcriptPath;
  const boundary = typeof transcriptPath === 'string'
    ? await stat(transcriptPath).catch(() => null) : null;
  const event = payload.event_id ?? payload.eventId ??
    (boundary && [transcriptPath, boundary.size, boundary.mtimeMs]) ??
    (typeof launchInstance === 'string' && launchInstance ? ['launch', launchInstance] : randomUUID());
  return 'resume-' + observerDigest([payload.session_id, event]);
}

function observerContext(thread, check, controlRoot, communicationTargetArgs) {
  const read = `npm --prefix ${shell(controlRoot)} run --silent project -- communication observations ${thread.repository} ${communicationTargetArgs(thread)}`;
  return `[xieshu:observer:private] 工单恢复核对 ${check.id}。只供本单主 Agent 核对及处置。回读结论、未结事项和原回执：${read}`;
}

function projectCliPrefix({controlRoot = communicationControlRoot, statePath} = {}) {
  const cli = path.join(controlRoot, 'bin', 'project.mjs');
  const state = statePath ? `XIESHU_PROJECT_STATE=${shell(statePath)} ` : '';
  return `${state}${shell(process.execPath)} ${shell(cli)}`;
}

function communicationTarget(thread, communicationTargetArgs, api) {
  return `${shell(thread.repository)} ${communicationTargetArgs(thread)}${api ? ` --api ${shell(api)}` : ''}`;
}

function continuationContext(thread, {controlRoot, statePath, api, driveState}, communicationTargetArgs) {
  const cli = `${projectCliPrefix({controlRoot, statePath})} communication`;
  const target = communicationTarget(thread, communicationTargetArgs, api);
  const lines = [`本工单已登记自动续办。接手待办前先回读并认领：${cli} continuation ${target}`];
  const checks = (driveState?.pending ?? []).filter(item => item.kind === 'continuation' && item.verifyMerge && item.itemId);
  if (checks.length) {
    lines.push('以下待办只需核对子单 PR 合入，回读确认后直接运行以下命令即可认领、核对并回传，无需再读 read 或另发消息：',
      ...checks.map(item => `${cli} continuation-verify ${target} --item ${shell(item.itemId)}`));
  }
  return lines.join('\n');
}

export async function deliverPending(client, session, options) {
  const {delivery} = await deliverPendingWithSignature(client, session, options);
  return delivery;
}

async function deliverPendingWithSignature(client, session, {controlRoot = communicationControlRoot, statePath, api, threadId, resumeKey, pinThread} = {}) {
  const actor = { role:'agent', session };
  const thread = (await client.threads({session},actor)).threads[0];
  if (!thread || (threadId !== undefined && thread.threadId !== threadId)) return {delivery: null};
  if (pinThread && !pinThread(thread.threadId)) return {delivery: null};
  if (thread.hasWorkerDelegations) {
    // A temporary native read failure must not hold up user replies already in the ledger.
    await client.collectWorkerReports(thread.threadId).catch(() => {});
  }
  const { events, channel: controlChannel, entry, openRequests, continuationManaged, driveState } = await client.events(thread.threadId,thread.readSequence,actor);
  const { buildCommunicationContext, communicationTargetArgs, projectCommunication } = await import('../domain/communication.mjs');
  const {pending} = projectCommunication(events, {readSequence: thread.readSequence});
  const channel = entry ?? controlChannel;
  const communication = buildCommunicationContext({thread, controlRoot, pending, openRequests, waiting: driveState?.waiting});
  const observation = resumeKey && thread.issue
    ? (await client.resumeObservation(thread.threadId, resumeKey).catch(() => null))?.observation : null;
  const managed = continuationManaged || Boolean(thread.continuation);
  const startupContext = [communication,
    managed && continuationContext(thread, {controlRoot, statePath, api, driveState}, communicationTargetArgs)].filter(Boolean).join('\n\n');
  const context = [startupContext, observation && observerContext(thread, observation, controlRoot, communicationTargetArgs)].filter(Boolean).join('\n\n');
  const delivery = {threadId:thread.threadId,channel,readSequence:thread.readSequence,pending,openRequests,context,
    ...(managed && {continuationManaged: true}),
    ...(observation && {observation})};
  const startupSignature = observerDigest([thread.threadId, channel, pending.map(event => event.sequence),
    openRequests.map(request => [request.requestId, request.sequence, request.state]), startupContext,
    driveState?.state ?? null, (driveState?.pending ?? []).map(item => [item.id, item.kind, item.sequence ?? null, item.status ?? null])]);
  const hasContinuationPending = Boolean(driveState?.pending?.some(item => item.kind === 'continuation'));
  return {delivery, startupSignature, hasContinuationPending};
}

const promptKey = turn => 'native-user-' + turn.turn;

function isNativeInput(input, threadId, session, turn) {
  return input?.threadId === threadId && input.operationKey === promptKey(turn) &&
    input.actor?.role === 'user' && input.actor.entry === 'main-agent' && input.actor.session === session &&
    ['message.recorded', 'input.resolved'].includes(input.type) && Number.isSafeInteger(input.sequence) && input.sequence > 0 &&
    (turn.received == null || turn.received === input.sequence);
}

function recordInput(input, turn, journal) {
  if (!input || !journal.recorded(turn, input.sequence, input.threadId)) return false;
  turn.received = input.sequence;
  turn.received_thread_id = input.threadId;
  turn.archivePlan = null;
  return true;
}

async function reconcileInput(client, threadId, session, turn, journal) {
  // 已读位置可能已经越过晚到的输入。旧轮次若仅有序号，必须在该序号上核对原键和身份。
  const {events, openRequests} = await client.events(threadId, turn.received ? turn.received - 1 : 0);
  const input = events.find(event => isNativeInput(event, threadId, session, turn));
  if (recordInput(input, turn, journal)) return {recorded: true};
  const requestId = turn.archivePlan?.requestId;
  return {recorded: false, closed: Boolean(requestId) && !openRequests.some(r => r.requestId === requestId)};
}

const unconfirmed = reason => ({reason, notice: '本轮输入的归档回执尚未确认。将沿原线程和操作键核对，请不要重复提交。'});

function archiveStatus(turn, journal, reason = 'archive-unconfirmed') {
  // 预读等待期间，同轮另一个 Hook 可能已经写入。按最新收据区分尚未提交和回执不明。
  const current = journal.archiveState(turn.turn);
  turn.received = current.received;
  if (!current.human || current.stopped || current.received) return;
  if (!current.archivePlan) return unconfirmed(reason);
  return {reason, notice: '本轮归档前核对失败，输入尚未提交。服务恢复后，同一轮 Hook 可在原线程重试。'};
}

async function archiveNativePrompt(client, delivery, payload, session, turn, journal) {
  if (typeof payload.prompt !== 'string' || !payload.prompt.trim() || turn.received) return;
  const id = delivery.threadId;
  const text = payload.prompt.trim();
  if (turn.archivePlan && !Object.hasOwn(turn.archivePlan, 'requestId')) {
    const matches = delivery.openRequests.filter(r => r.kind === 'choice' && r.options.includes(text));
    const requestId = matches.length === 1 ? matches[0].requestId : null;
    if (!journal.prepareArchive(turn, {threadId: id, requestId}) || turn.received) return;
  }
  let check;
  try {
    check = await reconcileInput(client, id, session, turn, journal);
  } catch (error) {
    return archiveStatus(turn, journal, error.code);
  }
  if (check.recorded) return;
  if (!journal.beginArchive(turn)) return archiveStatus(turn, journal);
  if (check.closed) {
    // 另一端已闭合原题，不能把旧答复改投同文新题或降为普通留言。
    journal.exclude(turn.turn);
    return;
  }
  const {requestId} = turn.archivePlan;
  const user = { role:'user',entry:'main-agent' };
  const operationKey = promptKey(turn);
  let reason = 'archive-unconfirmed';
  try {
    const receipt = requestId
      ? await client.answer(id, requestId, {operationKey, answer:{option:text}}, user)
      : await client.message(id, {operationKey, text}, user);
    if (isNativeInput(receipt, id, session, turn) && recordInput(receipt, turn, journal)) return;
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && error.status !== 408) {
      journal.exclude(turn.turn);
      // 另一端已先闭合或目标失效时，回读控制端的终结事件。
      if (error.status === 409 && ['request-not-open', 'target-invalid'].includes(error.code)) return;
      let detail = '';
      if (error.code === 'invalid-text') {
        const { COMMUNICATION_TEXT_LIMIT } = await import('../domain/communication.mjs');
        detail = `输入上限为 ${COMMUNICATION_TEXT_LIMIT} 字符，`;
      }
      return {reason: error.code, notice: `本轮输入未归档（${detail}${error.code}），不会自动回传本轮回复。`};
    }
    reason = error.code ?? reason;
  }
  const confirmed = await reconcileInput(client, id, session, turn, journal).catch(() => null);
  if (!confirmed?.recorded) return unconfirmed(reason);
}

async function archiveNativeReply(client, delivery, payload, agent, turn, journal, proof) {
  if (!turn.received || !delivery.priorReply) return null;
  const owner = proof ? journal.fromTranscript(proof) : journal.current();
  if (owner?.turn !== turn.turn) return null;
  let text = proof?.text;
  if (text == null) {
    const { finalText } = await import('./communication-transcript.mjs');
    text = finalText(payload, agent, journal.isIsolated(turn));
  }
  if (!text) return null;
  return delivery.replies.includes(text) ? {} : client.archiveNativeReply(delivery.thread.threadId,
    {operationKey:'native-assistant-' + turn.turn, text, replyTo:turn.received});
}

async function stopInstructions(delivery, {statePath, api} = {}) {
  const { buildCommunicationContext, communicationTargetArgs } = await import('../domain/communication.mjs');
  const {thread, driveState} = delivery;
  const prefix = projectCliPrefix({controlRoot: communicationControlRoot, statePath});
  const target = communicationTarget(thread, communicationTargetArgs, api);
  const communication = (action, args = '') => `${prefix} communication ${action} ${target}${args}`;
  const lines = ['协枢仍有本轮应办理的事项。继续推进到合法交接点。'];
  if (delivery.continuationManaged) {
    lines.push(continuationContext(thread, {controlRoot: communicationControlRoot, statePath, api, driveState}, communicationTargetArgs));
  }
  const input = driveState.pending.filter(item => ['user-message', 'user-answer'].includes(item.kind));
  const through = input.reduce((last, item) => Math.max(last, item.sequence), 0);
  const pending = delivery.pending.filter(event => event.sequence <= through);
  const rendered = new Set(pending.map(event => event.sequence));
  const context = buildCommunicationContext({thread, openRequests: delivery.openRequests,
    controlRoot: communicationControlRoot, pending, includeEventActions: false});
  if (context) lines.push(context);
  if (input.some(item => !rendered.has(item.sequence))) lines.push(`先回读用户沟通：${communication('read')}`);
  for (const item of driveState.pending) {
    if (rendered.has(item.sequence) && ['user-message', 'user-answer'].includes(item.kind)) continue;
    lines.push(`- ${item.reason}`);
    if (item.kind === 'user-message' || item.kind === 'user-answer') {
      lines.push(`  实际读到后确认：${communication('ack', ` --sequence ${item.sequence}`)}`,
        `  办理后回传：${communication('message', ` --reply-to ${item.sequence} --text <实际结果>`)}`);
    } else if (item.kind === 'worker-report') {
      lines.push(`  ${communication('worker-reports', ` --delegation ${shell(item.delegationId)}`)}`,
        `  ${communication('receive-report', ` --sequence ${item.sequence} --text <核收说明>`)}`);
    } else if (item.kind === 'investigation') {
      const action = item.status === 'approved' ? 'dispatch' : 'status';
      lines.push(`  ${prefix} clarification ${action} ${thread.repository} ${shell(item.topic)} ${shell(item.decisionId)}`);
    } else if (item.kind === 'continuation') {
      const args = ` --item ${shell(item.itemId)}`;
      if (item.next) lines.push(`  ${item.next}`);
      if (item.verifyMerge) {
        lines.push(`  运行以下命令认领、核对 PR 合入并回传，成功后无需另发消息。\n  ${communication('continuation-verify', args)}`);
        continue;
      }
      if (item.claim) {
        const key = shell(item.claim.operationKey);
        lines.push('  沿原认领键核对业务回执和结果事件。回执不明时保持原键。',
          `  ${communication('continuation-result', `${args} --operation-key ${key} --sequence <结果事件序号> --outcome completed|blocked`)}`);
      } else lines.push(`  ${communication('continuation-claim', args)}`);
    }
  }
  lines.push(`遇到须由用户解除的阻塞时，说明原因：${communication('pause', ' --reason <具体原因>')}`);
  return lines.join('\n');
}

const stoppedNotice = sequence => `协枢已在「任务对话」的事件 #${sequence} 汇报本次异常停止，待办仍可从原任务继续办理。`;

async function guardStop(client, delivery, eventName, journal, turn, cliContext) {
  const {threadId} = delivery.thread;
  const snapshot = {...delivery, threadId, readSequence: delivery.thread.readSequence, channel: delivery.entry};
  const reason = endingReasons[eventName];
  const action = journal.stopAttempt(threadId, delivery, {reason, turn: turn?.turn});
  if (action.reported) {
    journal.clearDrive(threadId);
    return {delivery: snapshot, output: {systemMessage: stoppedNotice(action.reported)}};
  }
  if (action.block) return {delivery: snapshot, output: {decision:'block', reason: await stopInstructions(delivery, cliContext)}};
  if (!action.report) return {delivery: snapshot, output:{}};
  try {
    const receipt = await client.reportStop(threadId, action.report);
    if (receipt.type !== 'agent.stopped' || !receipt.sequence) throw new Error('停止报告回执不明');
    journal.clearDrive(threadId);
    const systemMessage = stoppedNotice(receipt.sequence);
    const ids = new Set(delivery.driveState.pending.map(item => item.id));
    if (!reason && !receipt.stoppage.pending.every(item => ids.has(item.id))) {
      return {delivery: snapshot, output: {decision:'block', reason: await stopInstructions(delivery, cliContext), systemMessage}};
    }
    return {delivery: snapshot, output:{systemMessage}};
  } catch (error) {
    if (error.code === 'drive-state-changed') {
      journal.clearDrive(threadId);
      const changed = {...delivery, driveState: error.driveState, pending: []};
      return {delivery: {...snapshot, driveState: error.driveState}, output: !reason && changed.driveState.state === 'RUNNABLE'
        ? {decision:'block', reason: await stopInstructions(changed, cliContext)} : {}};
    }
    const systemMessage = '协枢尚未确认停止报告的写入回执，已保留原操作键。';
    return {delivery: snapshot, unavailable:true, reason:error.code ?? 'stop-report-unavailable', output: reason ? {systemMessage}
      : {decision:'block', reason:systemMessage + '\n' + await stopInstructions(delivery, cliContext), systemMessage}};
  }
}

export async function runCommunicationHook({agent,eventName,payload = {},env = process.env,scope = 'directory'} = {}) {
  const antigravity = agent === 'antigravity';
  const invocation = antigravity && eventName === 'PreInvocation';
  const scheduling = antigravity && eventName === 'PreToolUse';
  if (antigravity) {
    if (!['SessionStart','Stop','PreInvocation','PreToolUse'].includes(eventName)) return {output:{}};
    if (!payload.conversationId || (invocation && payload.invocationNum !== 0)) return {output:{}};
    if (scheduling && payload.toolCall?.name !== 'schedule') return {output:{}};
    payload = {...payload, session_id: payload.conversationId,
      stop_hook_active: payload.continuationActive === true};
  }
  const nativeEvent = eventName;
  if (antigravity && eventName === 'Stop') {
    const reason = payload.terminationReason;
    if (reason === 'ERROR') eventName = 'StopFailure';
    else if (reason === 'USER_CANCELED') eventName = 'Interrupt';
    else if (reason !== 'NO_TOOL_CALL') return {output:{}};
  }
  const stopping = eventName === 'Stop' || Object.hasOwn(endingReasons, eventName);
  if (!scheduling && !invocation && !stopping && !['SessionStart','UserPromptSubmit'].includes(eventName)) return {output:{}};
  const fallback = payload.cwd ?? payload.workspacePaths?.[0];
  const fallbackCwd = typeof fallback === 'string' && path.isAbsolute(fallback) ? fallback : null;
  let worktreeLookup;
  const resolveWorktree = options => worktreeLookup ??= findHookWorktree(hookWorkspaceCandidates(payload), options);
  const worktreeCwd = workspace => workspace?.failure ? null : workspace?.cwd ?? fallbackCwd;
  const repositoryHandlesEvent = async () => {
    if (scope !== 'user') return false;
    const check = buildCommunicationRepoHookCheck(agent, nativeEvent, {
      cwd: process.cwd(), env, payload,
    });
    if (!check) return false;
    const workspace = await resolveWorktree({timeout: 1000});
    if (!workspace?.top) return false;
    return hasActiveRepoSessionHookRuntime(workspace.top, agent, check.definition, {
      ...check.options, workspaceCwd: workspace.cwd,
    });
  };
  if (scheduling) {
    if (await repositoryHandlesEvent()) return {output:{}};
    const cwd = worktreeLookup ? worktreeCwd(await worktreeLookup) : undefined;
    const { runCommunicationScheduleGuard } = await import('./communication-schedule-guard.mjs');
    return runCommunicationScheduleGuard({payload, env, cwd});
  }
  let journal;
  let connected = false;
  try {
    const needsWorktree = env.ORCA_STRUCTURED_SESSION === '1' && !env.ORCA_AGENT_SESSION_ID && !env.ORCA_TERMINAL_HANDLE;
    const cwd = needsWorktree ? worktreeCwd(await resolveWorktree()) : null;
    const session = await communicationSession(env, undefined, {cwd, agent});
    if (!session) return {output:{}};
    const credential = machineCredential('agent',session,env);
    if (!credential || await repositoryHandlesEvent()) return {output:{}};
    connected = true;
    let turn;
    // PreInvocation repeats before model/tool steps. Only a transcript-backed user boundary may
    // become a native user message; Orca mail remains classified by workerPromptExclusion.
    let agyTurn;
    if (antigravity && (invocation || stopping)) {
      const { antigravityTurn } = await import('./communication-transcript.mjs');
      agyTurn = antigravityTurn(payload, {stopping});
    }
    if (agyTurn) payload = {...payload, turn_id: agyTurn.turnId, prompt: agyTurn.prompt};
    const [{ nativeTurnStore }, { communicationClient }] = await Promise.all([
      import('./communication-native-turn.mjs'),
      import('./communication-http.mjs'),
    ]);
    journal = nativeTurnStore(session, env, payload, agent);
    if (eventName === 'UserPromptSubmit' || (invocation && agyTurn)) {
      turn = journal.submitted(typeof payload.prompt === 'string' ? payload.prompt : '');
      if (turn.prediction) return {output:{}};
    } else if (stopping && (!antigravity || agyTurn)) {
      turn = journal.current();
      // current() 对具名回合只返回唯一命中的收据。匿名推断和会话退出仍须核对待办。
      if (turn?.prediction && payload.turn_id && (eventName === 'Stop' || eventName === 'Interrupt')) {
        journal.stopped(turn.turn);
        return {output:{}};
      }
    }
    const startupDigest = journal.takeStartupDigest(agent);
    const client = communicationClient(credential.api,{timeout:2000,token:credential.token,session});
    if (stopping) {
      let proof;
      if (eventName === 'Stop' && !turn && payload.turn_id == null && agent === 'claude') {
        try {
          const { transcriptReply } = await import('./communication-transcript.mjs');
          proof = transcriptReply(payload);
        } catch { /* Still check for actionable work. */ }
        if (proof) turn = journal.fromTranscript(proof);
      }
      const visibleTurn = eventName === 'Stop' && turn?.human && !turn.stopped;
      if (visibleTurn && turn.received == null && turn.received_thread_id) {
        await reconcileInput(client, turn.received_thread_id, session, turn, journal).catch(() => false);
      }
      const nativeReply = visibleTurn && turn.received != null;
      const {stop} = await client.activeThread(nativeReply ? {replyTo: turn.received, priorReplyTo: turn.requirePriorReply} : {});
      if (!stop) {
        if (turn && !turn.stopped) journal.stopped(turn.turn);
        return {output:{}};
      }
      if ((eventName === 'Interrupt' || eventName === 'StopFailure') &&
          turn?.received_thread_id && turn.received_thread_id !== stop.thread.threadId) {
        if (!turn.stopped) journal.stopped(turn.turn);
        return {output:{}};
      }
      if (nativeReply && turn.received_thread_id == null) {
        await reconcileInput(client, stop.thread.threadId, session, turn, journal);
      }
      const replyHere = nativeReply && turn.received_thread_id === stop.thread.threadId;
      if (nativeReply && !replyHere) {
        journal.stopped(turn.turn);
        turn.stopped = 1;
      }
      if (stop.driveState.state === 'RUNNABLE' || replyHere) {
        const workspace = await (nativeEvent === 'Stop' ? resolveWorktree() : worktreeLookup);
        if (workspace?.cwd) {
          const { isConfirmedDeliveryWorker } = await import('./communication-schedule-guard.mjs');
          if (isConfirmedDeliveryWorker(workspace.cwd, session)) return {output:{}};
        }
      }
      if (replyHere) {
        if (antigravity) payload = {...payload, last_assistant_message: agyTurn.reply};
        const archived = await archiveNativeReply(client, stop, payload, agent, turn, journal, proof).catch(() => null);
        if (archived) {
          if (archived.driveState) Object.assign(stop, {driveState: archived.driveState, agentStopped: archived.agentStopped,
            lastSequence: archived.lastSequence});
          journal.stopped(turn.turn);
        }
      } else if (turn && !turn.stopped) {
        // 具名 Stop 可能早于回执到达。仅同一线程的同一轮次可在下次 Stop 时再核对。
        const awaiting = visibleTurn && turn.native_turn && turn.received_thread_id === stop.thread.threadId;
        if (!awaiting) journal.stopped(turn.turn);
      }
      const result = await guardStop(client, stop, eventName, journal, turn,
        {statePath: env.XIESHU_PROJECT_STATE, api: credential.api});
      if (antigravity && result.output.decision === 'block') {
        result.output = {decision: 'continue', reason: result.output.reason};
      }
      return result;
    }
    const explicitResumeKey = eventName === 'SessionStart' ? await nativeResumeKey(payload, journal.launchInstance) : undefined;
    const {resumeKey} = journal.observeLaunchInstance(agent, {
      eventName,
      initialNumSteps: payload.initialNumSteps,
      explicitResumeKey,
    });
    const nativePrompt = turn?.human && !turn.stopped;
    if (nativePrompt) {
      const workspace = await resolveWorktree();
      if (workspace?.cwd) {
        const { isConfirmedDeliveryWorker } = await import('./communication-schedule-guard.mjs');
        if (isConfirmedDeliveryWorker(workspace.cwd, session)) return {output:{}};
      }
    }
    // 首读仍在途时也可能改绑。并发同轮只能沿最先查到的线程继续。
    const pinThread = nativePrompt && !turn.received && !turn.received_thread_id
      ? threadId => journal.prepareArchive(turn, {threadId}) : undefined;
    const cliContext = {statePath: env.XIESHU_PROJECT_STATE, api: credential.api};
    let {delivery, startupSignature, hasContinuationPending} = await deliverPendingWithSignature(client, session,
      {resumeKey, threadId: turn?.received_thread_id ?? undefined, pinThread, ...cliContext});
    if (!delivery) {
      // The first submission may bind the issue inside this native turn.
      if ((invocation || eventName === 'UserPromptSubmit') && turn?.human) journal.exclude(turn.turn);
      return {output:{}};
    }
    if (turn?.human && !turn.stopped) {
      let failure = await archiveNativePrompt(client, delivery, payload, session, turn, journal);
      if (!failure) {
        try {
          ({delivery, startupSignature, hasContinuationPending} = await deliverPendingWithSignature(client, session,
            {resumeKey, threadId: delivery.threadId, ...cliContext}));
          if (!delivery) return {output:{}};
        } catch (error) {
          const status = turn.received ? '本轮输入已归档' : '本轮答复未受理';
          failure = {reason: error.code, notice: status + '，刷新失败。以下为本轮首次回读，请核对最新状态。'};
        }
      }
      if (failure) {
        delivery.context = [failure.notice, delivery.context].filter(Boolean).join('\n\n');
        return {delivery, reason: failure.reason, output: formatHookOutput(agent, eventName, delivery.context)};
      }
    }
    // Provenance governs archiving this prompt. The authenticated recipient may still
    // consume earlier operator messages and ready continuation work whenever existing business work resumes the session.
    if (turn && !turn.human && !delivery.pending.length && !hasContinuationPending && !delivery.observation) return {delivery,output:{}};
    if (delivery.context) {
      if (eventName === 'SessionStart') journal.rememberStartupDigest(agent, startupSignature);
      else if (startupDigest === startupSignature && !delivery.observation) return {delivery, output:{}};
    }
    return {delivery,output:formatHookOutput(agent,eventName,delivery.context)};
  } catch (error) {
    const output = stopping && connected && ![401, 403].includes(error.status)
      ? {systemMessage:'协枢未能核对本线程的停止状态，请检查本机沟通控制端。'} : {};
    return {output,unavailable:true,reason:error.code ?? 'control-end-unavailable'};
  } finally { journal?.close(); }
}
