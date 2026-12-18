// An event's read marker is device-local. Only the controller can close an action.
export const labels = {
  approval:'待批准', review_risk:'审查风险', review_protocol_error:'审查协议故障', user_input:'执行受阻', reply:'待答复',
  investigation:'调查审批', run:'任务进展', message:'对话', decision:'处理回执',
};

export function category(row) {
  if (row.kind === 'reply' || row.kind === 'message') return 'messages';
  if (row.kind === 'run') return 'runs';
  return 'decisions';
}

// Group by the business task before falling back to execution and conversation IDs.
// Issue numbers are unique only within a repository.
export function taskKey(row) {
  const key = row.issue ? '#' + row.issue :
    row.rootRunId || row.runId ? 'run:' + (row.rootRunId || row.runId) :
    row.threadId ? 'thread:' + row.threadId : '';
  return key && row.repository + '/' + key;
}

export function titleOf(row) {
  if (row.kind === 'reply') return row.summary || row.title;
  return row.title || labels[row.kind] || '任务动态';
}

export function filterEvents(rows, {repository, task, text = '', group, unread, seen}) {
  const term = text.trim().toLowerCase();
  return rows.filter(row => (!repository || row.repository.toLowerCase() === repository.toLowerCase()) &&
    (!task || taskKey(row) === task) && (!group || category(row) === group) && (!unread || !seen.has(row.id)) &&
    (!term || [row.title, row.summary, row.repository, row.issue && '#' + row.issue,
      row.runId, row.threadId, row.task, labels[row.kind]].some(value => value && String(value).toLowerCase().includes(term))));
}

export function combine(history, active) {
  const byId = new Map();
  for (const event of [...history, ...active]) byId.set(event.id, event);
  return [...byId.values()].sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

// A link from a notification can outlive the decision on another device.
// Only an unpinned list may select its first row automatically.
export function pickEvent(visible, all, {linked, current, unreadOnly, seen}) {
  const id = linked ?? current;
  const match = visible.find(row => row.id === id);
  if (match) return match;
  if (unreadOnly && seen.has(id)) return all.find(row => row.id === id);
  return linked == null ? visible[0] : undefined;
}

export function destinations(row, href) {
  const repo = row.repository;
  const run = row.runId ?? row.rootRunId;
  const base = run && href('orchestration',repo);
  const task = base && base + '#run=' + encodeURIComponent(run) +
    (row.waitId ? '&wait=' + encodeURIComponent(row.waitId) : '');
  const chat = row.threadId && href('communication',repo,{thread:row.threadId});
  const thread = chat && chat + (Number.isSafeInteger(row.sequence) ? '#event-' + row.sequence : '');
  const investigation = row.decisionId && href('investigations',repo,{decision:row.decisionId});
  const issue = row.issue && href('issues',repo,{issue:row.issue});
  return {task, thread, investigation, issue};
}

export function seenAfter(seen, ids) {
  const merged = new Set(seen);
  for (const id of ids) { merged.delete(id); merged.add(id); }
  return new Set([...merged].slice(-2500));
}

// Replacing the head must not displace an operator reading an older page.
// On a gap (more than one page since last read), resume at the new head.
export function mergeHead(previous, data) {
  if (!data.scopeId || previous.scopeId !== data.scopeId) return {events:data.events,next:data.next};
  const known = new Set(previous.events.map(e => e.id));
  const overlap = data.events.some(e => known.has(e.id));
  const events = combine(previous.events,data.events);
  return {events,next:overlap ? previous.next : data.next};
}
