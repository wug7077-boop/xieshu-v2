import { communicationSession } from '../agents/communication-session.mjs';
import { fileURLToPath } from 'node:url';
import { stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { buildCommunicationContext, projectCommunication } from '../domain/communication.mjs';
import { formatHookOutput } from '../domain/clarification-hook.mjs';
import { observerDigest } from '../domain/issue-observer.mjs';
import { communicationClient } from './communication-http.mjs';
import { finalText, transcriptReply } from './communication-transcript.mjs';
import { nativeTurnStore } from './communication-native-turn.mjs';
import { machineCredential } from './communication-access.mjs';

const DEFAULT_CONTROL_ROOT = fileURLToPath(new URL('../../', import.meta.url));

async function nativeResumeKey(payload) {
  if (payload.source !== 'resume' || typeof payload.session_id !== 'string' || !payload.session_id) return undefined;
  const boundary = typeof payload.transcript_path === 'string'
    ? await stat(payload.transcript_path).catch(() => null) : null;
  const event = payload.event_id ?? (boundary && [payload.transcript_path, boundary.size, boundary.mtimeMs]) ?? randomUUID();
  return 'resume-' + observerDigest([payload.session_id, event]);
}

function observerContext(thread, check, controlRoot) {
  const root = "'" + controlRoot.replaceAll("'", "'\\''") + "'";
  const read = `npm --prefix ${root} run --silent project -- communication observations ${thread.repository} --issue ${thread.issue}`;
  return `[xieshu:observer:private] 工单恢复核对 ${check.id}。只供本单主 Agent 核对及处置。回读结论、未结事项和原回执：${read}`;
}

export async function deliverPending(client, session, {controlRoot = DEFAULT_CONTROL_ROOT, threadId, resumeKey} = {}) {
  const actor = { role:'agent', session };
  const thread = (await client.threads({session},actor)).threads[0];
  if (!thread || (threadId !== undefined && thread.threadId !== threadId)) return null;
  if (thread.hasWorkerDelegations) {
    // A temporary native read failure must not hold up user replies already in the ledger.
    await client.collectWorkerReports(thread.threadId).catch(() => {});
  }
  const { events, channel: controlChannel, entry, openRequests, continuationManaged } = await client.events(thread.threadId,thread.readSequence,actor);
  const {pending} = projectCommunication(events, {readSequence: thread.readSequence});
  // 管控是全局开关；本事项的留言和答复按当前入口受理。较早的控制端不返回入口，按全局入口处理。
  const channel = entry ?? controlChannel;
  const communication = buildCommunicationContext({thread,channel,workbenchControl: controlChannel === 'workbench',controlRoot,pending,openRequests});
  const observation = resumeKey && thread.issue
    ? (await client.resumeObservation(thread.threadId, resumeKey).catch(() => null))?.observation : null;
  const managed = continuationManaged || Boolean(thread.continuation);
  const root = "'" + controlRoot.replaceAll("'", "'\\''") + "'";
  const continuation = managed &&
    `本工单已登记自动续办。接手待办前先回读并认领：npm --prefix ${root} run --silent project -- communication continuation ${thread.repository} --issue ${thread.issue}`;
  const context = [communication, observation && observerContext(thread, observation, controlRoot), continuation].filter(Boolean).join('\n\n');
  return {threadId:thread.threadId,channel,readSequence:thread.readSequence,pending,openRequests,context,
    ...(managed && {continuationManaged: true}),
    ...(observation && {observation})};
}

async function archiveNative(client, delivery, eventName, payload, session, agent, turn, journal, proof) {
  const id = delivery.threadId;
  const view = await client.view(id);
  const user = { role:'user',entry:'main-agent' };
  if (eventName === 'UserPromptSubmit' && typeof payload.prompt === 'string' && payload.prompt.trim()) {
    const text = payload.prompt.trim();
    if (turn.received) return;
    const operationKey = 'native-user-' + turn.turn;
    const existing = view.events.find(e => e.operationKey === operationKey && e.actor.session === session);
    if (existing) {
      journal.recorded(turn.turn,existing.sequence);
      return;
    }
    const matches = delivery.openRequests.filter(r => r.kind === 'choice' && r.options.includes(text));
    const receipt = matches.length === 1
      ? await client.answer(id,matches[0].requestId,{operationKey,answer:{option:text}},user)
      : await client.message(id,{operationKey,text},user);
    journal.recorded(turn.turn,receipt.sequence);
  }
  if (eventName === 'Stop') {
    if (!turn.received) return false;
    const owner = proof ? journal.fromTranscript(proof) : journal.current();
    if (owner?.turn !== turn.turn) return false;
    if (owner.requirePriorReply && !view.events.some(e => e.actor.role === 'agent' && e.actor.session === session &&
        e.sequence < turn.received && e.message?.replyTo === owner.requirePriorReply)) return false;
    const text = proof?.text ?? finalText(payload,agent,journal.isIsolated(turn));
    if (!text) return false;
    const replyTo = turn.received;
    const alreadySent = view.events.some(e => e.actor.role === 'agent' && e.actor.session === session &&
      e.message?.replyTo === replyTo && e.message.text === text);
    if (!alreadySent) {
      await client.message(id,{operationKey:'native-assistant-' + turn.turn,text,replyTo},{role:'agent',session});
    }
    return true;
  }
}

export async function runCommunicationHook({agent,eventName,payload = {},env = process.env} = {}) {
  if (!['SessionStart','UserPromptSubmit','Stop'].includes(eventName)) return {output:{}};
  let journal;
  try {
    const session = await communicationSession(env);
    if (!session) return {output:{}};
    const credential = machineCredential('agent',session,env);
    if (!credential) return {output:{}};
    let turn;
    if (eventName !== 'SessionStart') {
      journal = nativeTurnStore(session,env,payload);
      turn = eventName === 'UserPromptSubmit'
        ? journal.submitted(typeof payload.prompt === 'string' ? payload.prompt : '') : journal.current();
    }
    const client = communicationClient(credential.api,{timeout:2000,token:credential.token,session});
    const resumeKey = eventName === 'SessionStart' ? await nativeResumeKey(payload) : undefined;
    let delivery = await deliverPending(client,session,{resumeKey});
    if (!delivery) {
      // The first submission may bind the issue inside this native turn.
      if (eventName === 'UserPromptSubmit' && turn?.human) journal.exclude(turn.turn);
      if (eventName === 'Stop' && turn && !turn.stopped) journal.stopped(turn.turn);
      return {output:{}};
    }
    let proof;
    if (eventName === 'Stop' && !turn && payload.turn_id == null && agent === 'claude' && delivery.channel === 'main-agent') {
      proof = transcriptReply(payload);
      if (proof) turn = journal.fromTranscript(proof);
    }
    let completed = true;
    if (delivery.channel === 'main-agent' && turn?.human && !turn.stopped) {
      completed = await archiveNative(client,delivery,eventName,payload,session,agent,turn,journal,proof);
      if (eventName === 'UserPromptSubmit') delivery = await deliverPending(client,session);
    }
    if (eventName === 'Stop') {
      if (turn && !turn.stopped && completed) journal.stopped(turn.turn);
      const lastPending = delivery.pending.at(-1);
      const crossEntry = delivery.pending.some(e => e.actor.entry === 'workbench');
      const wake = lastPending && !delivery.continuationManaged && !payload.stop_hook_active &&
        (delivery.channel === 'workbench' || !turn?.human || crossEntry) && journal.claimWake(lastPending.eventId);
      return {delivery,output:wake ? {decision:'block',reason:delivery.context} : {}};
    }
    // Provenance governs archiving this prompt. The authenticated recipient may still
    // consume earlier operator messages whenever existing business work resumes the session.
    if (turn && !turn.human && !delivery.pending.length) return {delivery,output:{}};
    return {delivery,output:formatHookOutput(agent,eventName,delivery.context)};
  } catch (error) {
    return {output:{},unavailable:true,reason:error.code ?? 'control-end-unavailable'};
  } finally { journal?.close(); }
}
