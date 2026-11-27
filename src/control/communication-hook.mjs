import { communicationSession } from '../agents/communication-session.mjs';
import { fileURLToPath } from 'node:url';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { buildCommunicationContext } from '../domain/communication.mjs';
import { formatHookOutput } from '../domain/clarification-hook.mjs';
import { communicationClient } from './communication-http.mjs';
import { nativeTurnStore } from './communication-native-turn.mjs';
import { machineCredential } from './communication-access.mjs';

const DEFAULT_CONTROL_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export async function deliverPending(client, session, { controlRoot = DEFAULT_CONTROL_ROOT, threadId } = {}) {
  const actor = { role:'agent', session };
  const thread = (await client.threads({session},actor)).threads[0];
  if (!thread || (threadId !== undefined && thread.threadId !== threadId)) return null;
  const { events, channel, openRequests } = await client.events(thread.threadId,thread.readSequence,actor);
  const pending = events.filter(e => e.actor.role !== 'agent');
  const context = buildCommunicationContext({thread,channel,controlRoot,pending,openRequests});
  return {threadId:thread.threadId,channel,readSequence:thread.readSequence,pending,openRequests,context};
}

// On clients without last_assistant_message use only the final user-visible assistant text
// from this turn. Do not walk back across a user prompt or include tool/reasoning blocks.
function finalText(payload, agent) {
  if (typeof payload.last_assistant_message === 'string') return payload.last_assistant_message.trim();
  if (!payload.transcript_path) return '';
  const fd = openSync(payload.transcript_path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return '';
    const buffer = Buffer.alloc(Math.min(stat.size,262144));
    readSync(fd,buffer,0,buffer.length,stat.size-buffer.length);
    for (const line of buffer.toString('utf8').trimEnd().split('\n').reverse()) {
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      const msg = agent === 'claude' ? item.message : item.payload;
      if (msg?.role === 'user' || msg?.type === 'user_message') break;
      if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      if (msg.phase === 'commentary' || msg.content.some(b => b.type === 'tool_use')) break;
      const visible = msg.content.filter(b => ['text','output_text'].includes(b.type)).map(b => b.text).join('\n').trim();
      if (visible) return visible;
    }
    return '';
  } finally { closeSync(fd); }
}

async function archiveNative(client, delivery, eventName, payload, session, agent, turn, journal) {
  const id = delivery.threadId;
  const view = await client.view(id);
  const last = view.events.at(-1);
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
    const text = finalText(payload,agent);
    if (!text) return;
    if (!turn.received) return;
    const resolution = view.events.findLast(e => e.sequence >= turn.received && e.type === 'input.resolved' &&
      e.actor.entry === 'main-agent' && e.actor.session === session);
    const replyTo = resolution?.sequence ?? turn.received;
    if (last?.actor.role === 'agent' && last.message?.replyTo === replyTo && last.message.text === text) return;
    await client.message(id,{operationKey:'native-assistant-' + turn.turn,text,replyTo},{role:'agent',session});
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
    if (!delivery) return {output:{}};
    if (delivery.channel === 'main-agent' && turn?.human && !turn.stopped) {
      await archiveNative(client,delivery,eventName,payload,session,agent,turn,journal);
      if (eventName === 'UserPromptSubmit') delivery = await deliverPending(client,session);
    }
    if (eventName === 'Stop') {
      if (turn && !turn.stopped) journal.stopped(turn.turn);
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
