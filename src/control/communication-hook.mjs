import { communicationSession } from '../agents/communication-session.mjs';
import { fileURLToPath } from 'node:url';
import { buildCommunicationContext, projectCommunication } from '../domain/communication.mjs';
import { formatHookOutput } from '../domain/clarification-hook.mjs';
import { communicationClient } from './communication-http.mjs';
import { finalText, transcriptReply } from './communication-transcript.mjs';
import { nativeTurnStore } from './communication-native-turn.mjs';
import { machineCredential } from './communication-access.mjs';

const DEFAULT_CONTROL_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export async function deliverPending(client, session, { controlRoot = DEFAULT_CONTROL_ROOT, threadId } = {}) {
  const actor = { role:'agent', session };
  const thread = (await client.threads({session},actor)).threads[0];
  if (!thread || (threadId !== undefined && thread.threadId !== threadId)) return null;
  if (thread.hasWorkerDelegations) {
    // A temporary native read failure must not hold up user replies already in the ledger.
    await client.collectWorkerReports(thread.threadId).catch(() => {});
  }
  const { events, channel, openRequests } = await client.events(thread.threadId,thread.readSequence,actor);
  const {pending} = projectCommunication(events, {readSequence: thread.readSequence});
  const context = buildCommunicationContext({thread,channel,controlRoot,pending,openRequests});
  return {threadId:thread.threadId,channel,readSequence:thread.readSequence,pending,openRequests,context};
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
    let delivery = await deliverPending(client,session);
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
      const wake = lastPending && !payload.stop_hook_active &&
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
