import { fileURLToPath } from 'node:url';
import { buildCommunicationContext, normalizeSessionId } from '../domain/communication.mjs';
import { formatHookOutput } from '../domain/clarification-hook.mjs';
import { DEFAULT_COMMUNICATION_API, communicationClient } from './communication-http.mjs';

const DEFAULT_CONTROL_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// 原会话适配器的读回：取回读点之后的用户沟通与仍在待答的请求，组装上下文后由该会话确认已读。
export async function deliverPending(client, session, { controlRoot = DEFAULT_CONTROL_ROOT, threadId } = {}) {
  const actor = { role: 'agent', session };
  const thread = (await client.threads({ session }, actor)).threads[0];
  if (!thread || (threadId !== undefined && thread.threadId !== threadId)) return null;
  const { events, lastSequence, channel, openRequests } = await client.events(thread.threadId, thread.readSequence, actor);
  const pending = events.filter(event => event.actor.role !== 'agent');
  const context = buildCommunicationContext({ thread, channel, controlRoot, readSequence: lastSequence, pending, openRequests });
  // 读点只随实际读到的用户与控制端事件前进，主 Agent 自己的事件不需要确认。
  const confirmed = pending.length
    ? (await client.confirmRead(thread.threadId, lastSequence, actor)).readSequence
    : thread.readSequence;
  return { threadId: thread.threadId, channel, readSequence: confirmed, pending, openRequests, context };
}

// 会话运行或恢复时由会话 Hook 调用。绑定以 Orca 会话 ID 为准；控制端未启动时不打扰会话。
export async function runCommunicationHook({ sessionId, agent, eventName, env = process.env } = {}) {
  const session = env.ORCA_AGENT_SESSION_ID || sessionId;
  if (!SESSION_ID.test(session ?? '')) return { output: {} };
  try {
    const client = communicationClient(env.XIESHU_COMMUNICATION_API || DEFAULT_COMMUNICATION_API, { timeout: 2000 });
    const delivery = await deliverPending(client, normalizeSessionId(session));
    return { delivery, output: delivery?.context ? formatHookOutput(agent, eventName, delivery.context) : {} };
  } catch {
    return { output: {}, unavailable: true };
  }
}
