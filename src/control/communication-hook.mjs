import { fileURLToPath } from 'node:url';
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { buildCommunicationContext, normalizeSessionId } from '../domain/communication.mjs';
import { formatHookOutput } from '../domain/clarification-hook.mjs';
import { communicationClient } from './communication-http.mjs';
import { digest, machineCredential } from './communication-access.mjs';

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

// Native hooks supply a turn ID or the current native transcript position. The latter distinguishes
// repeated identical prompts across turns on clients without turn IDs.
function nativeKey(payload, side, text, fallback) {
  const position = payload.turn_id ?? (payload.transcript_path && statSync(payload.transcript_path,{throwIfNoEntry:false})?.size) ?? fallback;
  return 'native-' + side + '-' + digest(JSON.stringify([payload.session_id,position,text]));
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

async function archiveNative(client, delivery, eventName, payload, session, agent) {
  const id = delivery.threadId;
  const view = await client.view(id);
  const last = view.events.at(-1);
  const user = { role:'user',entry:'main-agent' };
  if (eventName === 'UserPromptSubmit' && typeof payload.prompt === 'string' && payload.prompt.trim()) {
    const text = payload.prompt.trim();
    const fallback = view.events.findLast(e => e.actor.role === 'agent')?.sequence ?? 0;
    const operationKey = nativeKey(payload,'user',text,fallback);
    if (view.events.some(e => e.operationKey === operationKey)) return;
    const matches = delivery.openRequests.filter(r => r.kind === 'choice' && r.options.includes(text));
    if (matches.length === 1) {
      await client.answer(id,matches[0].requestId,{operationKey,answer:{option:text}},user);
    } else {
      await client.message(id,{operationKey,text},user);
    }
  }
  if (eventName === 'Stop') {
    const text = finalText(payload,agent);
    if (!text) return;
    if (last?.actor.role === 'agent' && last.message?.text === text) return;
    const origin = view.events.findLast(e => e.actor.entry === 'main-agent');
    const operationKey = nativeKey(payload,'assistant',text,origin?.sequence ?? 0);
    await client.message(id,{operationKey,text,replyTo:origin?.sequence},{role:'agent',session});
  }
}

export async function runCommunicationHook({agent,eventName,payload = {},env = process.env} = {}) {
  if (!['SessionStart','UserPromptSubmit','Stop'].includes(eventName) || !env.ORCA_AGENT_SESSION_ID) return {output:{}};
  try {
    const session = normalizeSessionId(env.ORCA_AGENT_SESSION_ID);
    const credential = machineCredential('agent',session,env);
    if (!credential) return {output:{}};
    const client = communicationClient(credential.api,{timeout:2000,token:credential.token,session});
    let delivery = await deliverPending(client,session);
    if (!delivery) return {output:{}};
    if (delivery.channel === 'main-agent' && eventName !== 'SessionStart') {
      await archiveNative(client,delivery,eventName,payload,session,agent);
      if (eventName === 'UserPromptSubmit') delivery = await deliverPending(client,session);
    }
    if (eventName === 'Stop') {
      // A single continuation catches answers that arrived during a running workbench turn.
      // Recording a visible native reply never blocks completion of that turn.
      const wake = delivery.channel === 'workbench' && delivery.pending.length && !payload.stop_hook_active;
      return {delivery,output:wake ? {decision:'block',reason:delivery.context} : {}};
    }
    return {delivery,output:formatHookOutput(agent,eventName,delivery.context)};
  } catch (error) {
    return {output:{},unavailable:true,reason:error.code ?? 'control-end-unavailable'};
  }
}
