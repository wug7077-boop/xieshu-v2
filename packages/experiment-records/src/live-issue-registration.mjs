import { temporalTimeline } from './delivery-event.mjs';
import { eventStatus } from './temporal-event-presentation.mjs';

const activities = new Map([
  ['planIssueWorkspace', '核对工单与建树计划'],
  ['launchIssueWorkspace', '创建工单工作树'],
  ['recoverIssueWorkspace', '核对原建树回执'],
]);
export const intakePhases = new Set([
  'registered', 'awaiting-worktree-plan', 'launching', 'awaiting-worktree-reconciliation', 'delivering',
]);

// A registration is its own Temporal Run. Expose its business evidence without the
// operator's state directory, journaled prompt, complete Orca receipt or local paths.
export function registrationEvents(history, input, decode) {
  const highlights = new Map();
  const schedules = new Map();
  function add(event, title, status, description, fields, role, layer = 'engine') {
    const id = Number(event.eventId);
    highlights.set(id, {
      key: String(id), eventId: id, eventType: event.eventType, source: 'temporal', displayId: '#' + id,
      layer, activityLabel: title, activityRole: role, technical: false, highlighted: true,
      title, time: event.eventTime ?? null, fields,
      presentation: { ...eventStatus(status), description, group: '工单登记与工作树' },
    });
  }
  for (const event of history.events) {
    const schedule = event.activityTaskScheduledEventAttributes;
    if (event.eventId === '1' || event.eventId === 1) {
      add(event, '登记 GitHub 工单', '已记录', '该仓库的工单已在 Temporal 登记，后续启动按同一任务查回。',
        { workflowType: 'issueTaskIntake', repository: input.repository, issue: input.issue, targetBranch: input.baseBranch, phase: 'registered' }, 'completed');
      continue;
    }
    if (schedule && activities.has(schedule.activityType?.name)) {
      const name = schedule.activityType.name;
      schedules.set(Number(event.eventId), name);
      add(event, activities.get(name), '已调度', 'Temporal 已将这个步骤加入登记任务的队列。',
        { activity: name, ...(name === 'launchIssueWorkspace' && { phase: 'launching' }) }, 'scheduled');
      continue;
    }
    const completed = event.activityTaskCompletedEventAttributes;
    const end = completed ?? event.activityTaskFailedEventAttributes ?? event.activityTaskTimedOutEventAttributes;
    const name = schedules.get(Number(end?.scheduledEventId));
    if (name) {
      const result = decode(completed?.result);
      const fields = { activity: name, scheduledEventId: Number(end.scheduledEventId) };
      if (!completed || result?.status === 'pending') {
        fields.phase = name === 'planIssueWorkspace' ? 'awaiting-worktree-plan' : 'awaiting-worktree-reconciliation';
        add(event, activities.get(name), '需核对', '本次操作未确认，原登记保留，等待核对。', fields, 'completed');
      } else {
        add(event, activities.get(name), '已返回', '登记步骤已返回，当前记录可从原 Run 回读。', fields, 'completed');
      }
      continue;
    }
    const child = event.childWorkflowExecutionStartedEventAttributes;
    if (child?.workflowExecution?.workflowId === input.workflowId && child.workflowType?.name === 'autoSinglePr') {
      add(event, '启动交付工作流', '已启动', '已从此登记启动绑定工单的交付 Run。',
        { workflowType: 'autoSinglePr', phase: 'delivering' }, 'completed');
    }
  }
  const events = new Map(history.events.map(event => [Number(event.eventId), event]));
  const refs = ['scheduledEventId', 'startedEventId', 'workflowTaskCompletedEventId', 'initiatedEventId'];
  return temporalTimeline(history, { events: [] }).map(row => {
    if (highlights.has(row.eventId)) return highlights.get(row.eventId);
    const event = events.get(row.eventId);
    const attrs = Object.entries(event).find(([name]) => name.endsWith('EventAttributes'))?.[1];
    const fields = {};
    for (const ref of refs) {
      const id = Number(attrs?.[ref]);
      if (id > 0 && id < row.eventId && events.has(id)) fields[ref] = id;
    }
    return { ...row, eventType: event.eventType, fields };
  });
}
