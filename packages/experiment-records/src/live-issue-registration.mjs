import { temporalTimeline } from './delivery-event.mjs';
import { eventStatus } from './temporal-event-presentation.mjs';
import { issueCardEvidence } from './live-issue-card.mjs';

const activities = new Map([
  ['planIssueWorkspace', '核对工单与建树计划'],
  ['launchIssueWorkspace', '创建工单工作树'],
  ['recoverIssueWorkspace', '核对原建树回执'],
  ['attachIssueConversation', '接入任务对话'],
  ['readAcceptanceConclusion', '回读只读验收结论'],
]);
export const intakePhases = new Set([
  'registered', 'awaiting-worktree-plan', 'launching', 'awaiting-worktree-reconciliation', 'awaiting-task-conversation', 'delivering',
  'read-only-acceptance', 'coordinating',
]);

// Resource event numbers are scoped to the repository's SQLite ledger.
function writerFields(result) {
  const writer = result?.writer ?? result?.binding?.receipt?.writer;
  if (!Number.isSafeInteger(writer?.eventId) || writer.eventId < 1) return {};
  const fields = {writerRecordNumber: writer.eventId};
  const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
  for (const [key, value] of Object.entries({writerStatus: writer.status, writerReason: writer.reason,
    writerHolderTask: writer.holder?.workflowId, writerHolderSlice: writer.holder?.sliceId})) {
    if (safeId(value)) fields[key] = value;
  }
  const identity = writer.holder?.workspaceIdentity;
  if (typeof identity === 'string' && /^wt2:[a-zA-Z0-9._:-]{1,160}$/.test(identity)) fields.writerHolderWorkspace = identity;
  return fields;
}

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
        { workflowType: event.workflowExecutionStartedEventAttributes.workflowType.name,
          repository: input.repository, issue: input.issue, targetBranch: input.baseBranch, phase: 'registered',
          ...issueCardEvidence(input.issueCard) }, 'completed');
      continue;
    }
    if (schedule && activities.has(schedule.activityType?.name)) {
      const name = schedule.activityType.name;
      schedules.set(Number(event.eventId), name);
      add(event, activities.get(name), '已调度', 'Temporal 已将这个步骤加入登记任务的队列。',
        { activity: name, ...(name === 'launchIssueWorkspace' && { phase: 'launching' }),
          ...(name === 'readAcceptanceConclusion' && { phase: 'read-only-acceptance' }) }, 'scheduled');
      continue;
    }
    const completed = event.activityTaskCompletedEventAttributes;
    const end = completed ?? event.activityTaskFailedEventAttributes ?? event.activityTaskTimedOutEventAttributes;
    const name = schedules.get(Number(end?.scheduledEventId));
    if (name) {
      const result = decode(completed?.result);
      const fields = { activity: name, scheduledEventId: Number(end.scheduledEventId),
        ...(name !== 'planIssueWorkspace' && writerFields(result)) };
      if (name === 'readAcceptanceConclusion') {
        // 只读验收的结束回执：只带任务对话内的事件序号，不带会话标识与操作键。
        const [status, description] = !completed ? ['需核对', '本次回读未完成，登记保留，稍后重新读取。']
          : result ? ['已收到回执', '原主会话的验收结论已从任务对话回读，只读验收结案；没有推送，也没有 PR。']
          : ['等待中', '任务对话里还没有原主会话的验收结论，继续等待。'];
        add(event, activities.get(name), status, description,
          { ...fields, phase: 'read-only-acceptance', ...(Number.isSafeInteger(result?.sequence) && { sequence: result.sequence }) }, 'completed');
        continue;
      }
      if (!completed || result?.status === 'pending') {
        fields.phase = name === 'attachIssueConversation' ? 'awaiting-task-conversation'
          : name === 'planIssueWorkspace' ? 'awaiting-worktree-plan' : 'awaiting-worktree-reconciliation';
        const reasons = {
          'worktree-held': '该工作树已有写入者，原登记等待核对。',
          'physical-worktree-held': '同一物理工作树已由另一身份持有，原登记等待核对。',
          'confirmed-session-not-attached': '已确认的原会话当前未唯一挂在工作树上，保留写入权。',
          'session-location-unavailable': '暂时无法核对会话挂接位置，原登记等待核对。',
          'existing-session-attached': '工作树已有挂接的会话，原登记等待核对。',
        };
        const why = name === 'attachIssueConversation' ? '任务对话未接入，沿原派发回执续办。'
          : reasons[fields.writerReason] ?? '本次操作未确认，原登记保留，等待核对。';
        add(event, activities.get(name), '需核对', why, fields, 'completed');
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
