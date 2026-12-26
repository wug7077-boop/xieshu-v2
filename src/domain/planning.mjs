import { createHash } from 'node:crypto';
import { communicationError, onlyFields } from './communication.mjs';

export const fingerprint = text => createHash('sha256').update(text).digest('hex');
export const conflict = message => communicationError(409, 'planning-conflict', message);
export function requirePlan(condition, message) {
  if (!condition) throw communicationError(422, 'invalid-plan', message);
}

export function linkedIssue(text, repository) {
  const url = text.match(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b/i);
  if (url) requirePlan(url[1].toLowerCase() === repository, '请切换到工单所属项目');
  const number = url?.[2] ?? text.match(/(?:^|\s|GitHub\s*)#([1-9]\d*)\b/i)?.[1];
  if (!number) return null;
  requirePlan(Number.isSafeInteger(+number) && +number > 0, '无效的工单编号');
  return +number;
}

// 保留原文的字符偏移。围栏里的标题属于代码或示例。
export function sections(text) {
  const rows = [];
  const seen = new Map();
  let fence;
  for (const match of text.matchAll(/^.*$/gm)) {
    const line = match[0];
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
      continue;
    }
    if (mark) { fence = mark; continue; }
    const h = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (!h) continue;
    const title = h[2].trim();
    const occurrence = (seen.get(title) ?? 0) + 1;
    seen.set(title, occurrence);
    rows.push({id:fingerprint(title + '\n' + occurrence).slice(0,16), title, level:h[1].length, start:match.index});
  }
  for (let i = 0; i < rows.length; i++) {
    const h = rows[i];
    let j = i + 1;
    while (rows[j]?.level > h.level) j++;
    h.end = rows[j]?.start ?? text.length;
  }
  return rows;
}

export function range(text, id) {
  if (id === 'all') return {start:0,end:text.length,title:'全文',id};
  const row = sections(text).find(s => s.id === id);
  if (!row) throw conflict('章节已变化，请回读目录');
  return row;
}

export function portion(text, id) {
  const {start,end} = range(text,id);
  return text.slice(start,end);
}

export function applyPlanEdit(original, input, readMessage) {
  const edits = input.edits ?? [input];
  requirePlan(Array.isArray(edits) && edits.length > 0 && edits.length <= 100, '需要提供本轮修改');
  let text = original;
  const sources = [];
  for (const edit of edits) {
    if (input.edits) onlyFields(edit,['action','text','sourceMessageId','section','before'],'规划修改');
    const {action,section = 'all',sourceMessageId,before} = edit;
    let content = edit.text;
    if (sourceMessageId != null) {
      requirePlan(Number.isSafeInteger(sourceMessageId) && content === undefined, '引用原文时只传来源消息编号');
      const message = readMessage(sourceMessageId);
      requirePlan(message?.role === 'assistant', '未找到本任务中的原始回答');
      content = message.text;
      sources.push(sourceMessageId);
    }
    requirePlan(typeof content === 'string' && content.trim(), '规划内容不能为空');
    if (action === 'create') {
      if (text) throw conflict('已有首稿，请在原稿上更新');
      text = content;
    } else {
      requirePlan(text && ['append','update'].includes(action), '请先建立首稿或指定正确操作');
      const {start,end} = range(text,section);
      const current = text.slice(start,end);
      let replacement;
      if (action === 'append') {
        replacement = current + (current.endsWith('\n\n') ? '' : '\n\n') + content;
      } else if (before !== undefined) {
        requirePlan(typeof before === 'string' && before && current.split(before).length === 2, '请指定唯一的原文片段');
        replacement = current.replace(before, () => content);
      } else replacement = content;
      text = text.slice(0,start) + replacement + (end < text.length && !replacement.endsWith('\n') ? '\n\n' : '') + text.slice(end);
    }
    requirePlan(Buffer.byteLength(text) <= 4_194_304, '单份规划超出 4 MiB');
  }
  for (const seq of sources) requirePlan(text.includes(readMessage(seq).text), '后续编辑覆盖了要求完整保留的原文');
  return {text, sources};
}
