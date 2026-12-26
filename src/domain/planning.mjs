import { createHash } from 'node:crypto';
import { communicationError, onlyFields } from './communication.mjs';

export const fingerprint = text => createHash('sha256').update(text).digest('hex');
export const conflict = message => communicationError(409, 'planning-conflict', message);
export function requirePlan(condition, message) {
  if (!condition) throw communicationError(422, 'invalid-plan', message);
}

// 先按完整 URL 分词，避免把片段当作工单。URL 外的连续编号也要分别核对。
export function issueIntent(text,repository) {
  const numbers=new Set();
  const rest=text.replace(/https?:\/\/[^\s，。！？、（）【】<>,;；：|)]+|(?<![\w#])(?:GitHub\s*)?#\d+\b/gi,token=>{
    let number;
    if (/^https?:/i.test(token)) {
      const url=token.replace(/\.$/,'').match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?(?:\?[^\s#]*)?(?:#[^\s#]*)?$/i);
      if (!url) {
        requirePlan(!/github\.com.*\/issues\//i.test(token),'请核对 GitHub 工单链接');
        return token;
      }
      const repo=url[1].toLowerCase();
      repository ||= repo;
      requirePlan(repo===repository,'请切换到工单所属项目');
      number=Number(url[2]);
    } else number=Number(token.split('#')[1]);
    requirePlan(Number.isSafeInteger(number) && number>0,'无效的工单编号');
    numbers.add(number);
    requirePlan(numbers.size<=12,'请一次核对不超过 12 张工单');
    return ' ';
  });
  return {numbers:[...numbers],repository,...entryAction(rest,text)};
}

function entryAction(rest,text) {
  const words=rest.replace(/[\s，、,.。；;：:|/和与及]/g,'');
  if (!words) return {kind:'locate'};
  // 明确只读或禁止发送优先于提问。即使没有绑定记录也不能借首发创建会话。
  const viewOnly=/(?:只|仅|光)(?:需|要|想)?(?:打开|定位|查看|看|读|浏览|返回|回到)|只读|read[- ]?only/i;
  const noSend=/(?:别|不用|不必|不要|无需|勿|禁止|不想|暂不|先不|不需|不再|do(?:not|n't)).{0,80}(?:发|投递|提问|打扰|联系|通知|唤醒|留言|转交|send)|不(?:发送|发消息|投递|提问)/i;
  // “为什么不发送通知”在追问原因。同句另有“不要发送”等要求时仍优先保护只读意图。
  const instructions=words.replace(/(?:为什么|为何|怎么)不(?=发送|发消息|投递|提问)/g,'');
  const readOnly=viewOnly.test(words) || noSend.test(instructions);
  if (/参考|借鉴|类似|举例|比如|仿照|参照|另开|新需求|新任务/.test(words)) return {kind:'choose',readOnly};
  if (readOnly) return {kind:'locate',readOnly};
  if (/^(?:请|帮我)?(?:打开|定位|回到|返回|查看|看)(?:的)?(?:工单|发布记录|记录)?(?:可以吗|好吗)?[?？]?$/.test(words)) {
    return {kind:'locate',readOnly:true};
  }
  // 编号开头的普通陈述不等于发问。意图不明时展示选项，保留原文。
  const request=/^(?:帮我|请)?(?:看看|查询|继续|比较|对比|解释|查一下|分析|问一下|为什么|为何|怎么|如何|哪个|哪些|是否|什么)|^请问/;
  const addressed=/^\s*(?:#\d|https:\/\/github\.com\/|GitHub\s*#)/i.test(text);
  return {kind:request.test(words) || (addressed && /[?？]$/.test(words)) ? 'ask' : 'choose'};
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
