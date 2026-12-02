import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { digest } from './communication-access.mjs';

// 转录只在本机短暂读取，轮次收据只存文件身份和字节边界。
function transcriptTail(path) {
  if (!path) return null;
  const fd = openSync(path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const buffer = Buffer.alloc(Math.min(stat.size,262144));
    const start = stat.size - buffer.length;
    const length = readSync(fd,buffer,0,buffer.length,start);
    const records = [];
    let cursor = 0;
    while (cursor < length) {
      const newline = buffer.indexOf(10,cursor);
      const end = newline < 0 ? length : newline;
      try {
        const item = JSON.parse(buffer.toString('utf8',cursor,end));
        if (item && typeof item === 'object') records.push({item,offset:start+cursor});
      } catch { /* 尾部可能从一条记录的中间开始。 */ }
      cursor = end+1;
    }
    return {file:`${stat.dev}:${stat.ino}`,size:stat.size,records};
  } finally { closeSync(fd); }
}

// Antigravity repeats lastUserInput across model calls and Stop events. Match the explicit
// request to its trajectory step so repeated prompts get separate receipts and internal
// wakeups never inherit an older user's answer.
export function antigravityTurn(payload, {stopping}) {
  if (typeof payload.lastUserInput !== 'string' || !payload.lastUserInput.trim()) return null;
  let tail;
  try { tail = transcriptTail(payload.transcriptPath); } catch { return null; }
  const user = tail?.records.findLast(({item}) => item.type === 'USER_INPUT')?.item;
  if (user?.source !== 'USER_EXPLICIT' || !Number.isSafeInteger(user.step_index) || user.step_index < 0 ||
      typeof user.content !== 'string') return null;
  const prompt = payload.lastUserInput;
  const wrapped = '<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>';
  if (user.content !== prompt && user.content !== wrapped && !user.content.startsWith(wrapped + '\n')) return null;
  const turnId = 'user-step-' + user.step_index;
  if (!stopping) {
    if (payload.initialNumSteps !== user.step_index + 1) return null;
    return {turnId, prompt};
  }
  const final = tail.records.at(-1)?.item;
  const reply = final?.type === 'PLANNER_RESPONSE' && final.source === 'MODEL' && final.status === 'DONE' &&
    final.step_index > user.step_index && !final.tool_calls?.length && typeof final.content === 'string'
    ? final.content.trim() : '';
  return {turnId, prompt, reply};
}

export function finalText(payload,agent,allowTail) {
  if (typeof payload.last_assistant_message === 'string') return payload.last_assistant_message.trim();
  const tail = transcriptTail(payload.transcript_path);
  if (!tail) return '';
  for (const {item} of tail.records.reverse()) {
    const msg = agent === 'claude' ? item.message : item.payload;
    // 共享转录可能已经切换轮次，迟到的 Stop 只能使用带本轮标识的最终可见记录。
    if (!allowTail && (!payload.turn_id || (item.turn_id ?? msg?.turn_id) !== payload.turn_id ||
        (msg?.phase !== 'final_answer' && msg?.stop_reason !== 'end_turn'))) continue;
    if (msg?.role === 'user' || msg?.type === 'user_message') break;
    if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    if (msg.phase === 'commentary' || msg.content.some(b => b.type === 'tool_use')) break;
    const visible = msg.content.filter(b => ['text','output_text'].includes(b.type)).map(b => b.text).join('\n').trim();
    if (visible) return visible;
  }
  return '';
}

function nativeUser(item) {
  if (item.type !== 'user' || item.message?.role !== 'user' || item.isSidechain || item.isMeta) return null;
  const body = item.message.content;
  if (typeof body === 'string') return body;
  return Array.isArray(body) && body.length === 1 && body[0].type === 'text' ? body[0].text : null;
}

export function promptBoundary(payload) {
  if (!payload.transcript_path) return null;
  let tail;
  try { tail = transcriptTail(payload.transcript_path); } catch { return null; }
  if (!tail) return null;
  // 有的运行时在 Hook 前已经写入本条提问，有的在 Hook 返回后才写入。
  const last = tail.records.findLast(({item}) => ['user','assistant'].includes(item.type));
  const floor = last && nativeUser(last.item) === payload.prompt ? last.offset : tail.size;
  return {file:tail.file,floor};
}

// 无轮次 ID 时，晚到的 Stop 只能使用有原生父消息链的 Claude 可见回复。
// 沿链跨过工具结果，遇到任何其他用户输入立即止步，避免把内部邮件跨接到真人提问。
export function transcriptReply(payload) {
  const tail = transcriptTail(payload.transcript_path);
  if (!tail) return null;
  const rows = tail.records.filter(({item}) => ['user','assistant'].includes(item.type));
  const final = rows.at(-1)?.item;
  if (final?.type !== 'assistant' || final.message?.role !== 'assistant' || !final.uuid ||
      final.isSidechain || !Array.isArray(final.message.content) || final.message.content.some(b => b.type === 'tool_use')) return null;
  const text = final.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  if (!text || (typeof payload.last_assistant_message === 'string'
    ? text !== payload.last_assistant_message.trim() : final.message.stop_reason !== 'end_turn')) return null;
  const byId = new Map();
  for (const row of rows) {
    if (!row.item.uuid) continue;
    if (byId.has(row.item.uuid)) return null;
    byId.set(row.item.uuid,row);
  }
  let child = rows.at(-1);
  while (child?.item.parentUuid) {
    const parent = byId.get(child.item.parentUuid);
    if (!parent || parent.offset >= child.offset || parent.item.isSidechain ||
        (parent.item.sessionId && parent.item.sessionId !== payload.session_id) ||
        (child.item.sessionId && child.item.sessionId !== payload.session_id)) return null;
    if (parent.item.type === 'user') {
      const prompt = nativeUser(parent.item);
      if (typeof prompt === 'string') return {file:tail.file,offset:parent.offset,signature:digest(prompt),text};
      const body = parent.item.message?.content;
      if (!Array.isArray(body) || !body.length || !body.every(block => block.type === 'tool_result')) return null;
    }
    child = parent;
  }
  return null;
}
