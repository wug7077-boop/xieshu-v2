import { digest, permits } from './communication-access.mjs';
import { investigationState } from './investigation-events.mjs';
import { communicationError } from '../domain/communication.mjs';
import { codingDecisionView } from './orchestrator/flows/coding-decisions.mjs';

const names = {
  'run.superseded':'已授权新版接续', 'session.transferred':'执行交接已确认',
  'run.created':'任务已启动', 'run.completed':'本次执行已完成', 'run.failed':'本次执行失败',
  'run.cancelled':'本次执行已取消', 'run.escalated':'执行受阻', 'child.escalated':'子任务受阻',
  'run.recovered':'执行已恢复', 'session.release-pending':'等待释放会话',
  'wait.opened':'待处理', 'wait.resolved':'决定已记录', 'wait.expired':'等待已过期',
  'input.requested':'待答复', 'input.resolved':'答复已记录', 'input.closed':'问题已关闭',
  'draft.submitted':'草稿已提交', 'investigation.previewed':'核对调查方案',
  'investigation.approved':'调查已批准', 'investigation.dispatched':'调查派发状态更新',
  'investigation.recorded':'收到调查发现', 'worker.reported':'收到执行报告',
  'agent.stopped':'执行者已停止', 'claim-overdue':'待办超时', 'agent.paused':'执行者已暂停',
  'worker.alerted':'执行告警', 'review.reported':'已收到审查报告', 'delivery.changed':'交付状态更新',
};
const steps = {
  opening:'已准备执行会话', coding:'收到候选', reviewing:'独立审查已返回',
  publishing:'已发布 PR', checking_ci:'首轮 CI 已返回', awaiting_approval:'合并审批已处理',
  rechecking:'合并前重测已返回', merging:'合并结果已回读', deploy_staging:'预发部署已返回',
  verify_staging:'预发验收已返回', deploy_prod:'生产部署已返回', verify_prod:'生产验收已返回',
};
const actions = {
  approve:'已批准', reject:'已拒绝', cancel:'已取消', handoff:'已要求交接', resume:'继续观察',
  revise:'交回工单重审', continue_revision:'已授权新版', supplement:'已要求补查',
  accept:'已接受审查风险', repair:'已打回返修', verify_revision:'已要求核对新版定稿',
};
const compare = (a,b) => a === b ? 0 : a < b ? -1 : 1;
const order = (a,b) => compare(b.createdAt,a.createdAt) || compare(b.sortId,a.sortId);
const excerpt = value => typeof value === 'string' ? value.replace(/\s+/g,' ').trim().slice(0,240) : '';
const waitingId = row => 'wait:' + row.waitId;
const proposalId = row => 'investigation:' + row.decisionId;
const messageId = row => 'message:' + row.threadId + ':' + row.sequence;

// Expose only card text and typed references. Neither a raw event payload nor
// the presence of an event grants permission to reply or resolve a decision.
function project(row) {
  const {repository, createdAt, eventType, runId, rootRunId, stepId, eventSeq, threadId, sequence,
    decisionId, requestId, waitId, blockerType} = row;
  const issue = row.issue ?? Number(/^issue:(\d+)$/.exec(row.externalRef)?.[1]);
  const task = excerpt(row.task);
  let kind = runId ? 'run' : 'message';
  let id = runId ? 'run:' + eventSeq : messageId(row);
  let title = names[eventType];
  if (['delivery.changed','review.reported','worker.reported','worker.alerted','agent.paused',
    'agent.stopped','claim-overdue'].includes(eventType)) kind = 'run';
  if (eventType === 'step.completed') title = Object.hasOwn(steps,stepId) ? steps[stepId] : '执行进展已更新';
  if (eventType === 'wait.opened') {
    id = waitingId(row);
    kind = row.kind;
    title = excerpt(row.title) || {approval:'待批准', review_risk:'待核对审查风险',
      review_protocol_error:'待处理审查协议故障',user_input:'待核对阻塞'}[kind];
  }
  if (eventType === 'input.requested') kind = 'reply';
  if (eventType === 'investigation.previewed') {
    kind = 'investigation';
    id = proposalId(row);
  }
  if (eventType === 'message.recorded') title = row.actor === 'agent' ? '执行者留言' : '收到任务消息';
  if (['wait.resolved','wait.expired','input.resolved','input.closed','investigation.approved'].includes(eventType)) {
    kind = 'decision';
    if (eventType === 'wait.resolved' && Object.hasOwn(actions,row.action)) title = actions[row.action];
    if (row.kind === 'review_protocol_error' && row.action === 'retry') title = '已要求重新派审';
    if (row.kind === 'review_risk' && row.action === 'reject') title = '已要求返修';
    if (eventType === 'investigation.approved') id = 'approved:' + decisionId;
  }
  return {
    id, kind, title, repository, createdAt, eventType,
    summary: excerpt(row.question || row.objective || row.message || row.summary) || task || (issue ? '工单 #' + issue : title),
    ...(Number.isSafeInteger(issue) && issue > 0 && {issue}), ...(task && {task}),
    ...(runId && {runId,rootRunId}), ...(stepId && {stepId}), ...(eventSeq && {eventSeq}),
    ...(threadId && {threadId}), ...(sequence && {sequence}), ...(decisionId && {decisionId}),
    ...(requestId && {requestId}), ...(waitId && {waitId}), ...(blockerType && {blockerType}),
  };
}

function boundary(value) {
  if (value === undefined) return ['~','~'];
  if (/^[\w-]{1,2048}$/.test(value)) {
    try {
      const key = JSON.parse(Buffer.from(value,'base64url').toString());
      if (Array.isArray(key) && key.length === 2 && key.every(part => typeof part === 'string' && part.length)) return key;
    } catch { /* Invalid opaque paging token. */ }
  }
  throw communicationError(400,'invalid-cursor','事件历史游标无效，请从最新事件开始');
}

function pendingWait(store, row) {
  // A legacy writer may have recorded a protocol fault under review_risk.
  if (row.kind === 'review_risk') {
    const wait = store.orchestrator.getWait(row.waitId);
    if (wait?.kind === 'review_protocol_error') {
      row = {...row, kind:wait.kind, title:wait.card.title, summary:wait.card.summary};
    }
  }
  if (row.kind === 'user_input' && row.stepId === 'coding') {
    const {card} = codingDecisionView(store.orchestrator.getWait(row.waitId),store.orchestrator.getRun(row.runId));
    if (card) row = {...row, title:card.title, summary:card.summary, blockerType:card.blockerType};
  }
  // Older approval cards could call a waiver a review pass. Keep this
  // notification neutral and load the current evidence from the decision view.
  if (row.kind === 'approval' && row.stepId === 'awaiting_approval') {
    row = {...row,summary:'请核对当前候选、独立审查结论和 CI 结果。'};
  }
  return project({...row,eventType:'wait.opened'});
}

function investigations(store, scopes) {
  const result = [];
  for (const decision of store.investigationDecisions()) {
    const {threadId,decisionId,createdAt,decidedAt,binding} = decision;
    const repository = binding.repository.toLowerCase();
    if (!permits({scopes},repository,threadId)) continue;
    const status = investigationState(store,decision);
    result.push({status,threadId,decisionId,repository,createdAt,decidedAt,
      task:binding.topic, objective:binding.scope.objective, eventType:'investigation.previewed'});
  }
  return result;
}

// A fingerprint invalidates the client snapshot. Journal rows are never copied
// into a second queue and a disconnected client can page back to every event.
export function readActivity(store,{authorize, repository, before, limit = 50, cursorOnly = false}) {
  const key = boundary(before);
  return store.readSnapshot(() => {
    const grant = authorize();
    const scopes = grant.scopes.filter(s => s.repository !== 'global' && (!repository || s.repository === repository))
      .filter(s => {
        const project = store.get(s.repository);
        return project && project.state !== 'removed';
      }).map(({repository,threadId}) => ({repository,threadId}));
    if (!['operator','workbench'].includes(grant.role) || (repository && !scopes.length)) {
      throw communicationError(403,'scope-denied','未获该事件流范围授权');
    }
    const proposals = investigations(store,scopes);
    const cursor = digest(JSON.stringify([grant.id,scopes,store.activityWatermark(scopes),
      proposals.map(p => [p.decisionId,p.status,p.threadId])]));
    if (cursorOnly) return {cursor};

    const {waits,replies} = store.activityPending(scopes);
    const pending = [...waits.map(row => pendingWait(store,row)), ...replies.map(project)];
    const history = store.activityHistory(scopes,{before:key,limit:limit+1});
    for (const proposal of proposals) {
      if (proposal.status === 'pending') {
        if (proposal.threadId) {
          const preview = store.communicationOperation(proposal.threadId,'investigation-preview-' + proposal.decisionId);
          proposal.sequence = preview?.sequence;
          proposal.issue = store.communicationThread(proposal.threadId)?.issue;
        }
        pending.push(project(proposal));
      }
      // Bound investigations have authoritative preview/approval journal entries.
      if (proposal.threadId) continue;
      const rows = [{...proposal,sortId:'i:' + proposal.decisionId}];
      if (proposal.decidedAt) rows.push({...proposal,sortId:'a:' + proposal.decisionId,
        eventType:'investigation.approved', createdAt:proposal.decidedAt});
      history.push(...rows.filter(row => order(row,{createdAt:key[0],sortId:key[1]}) > 0));
    }
    const open = pending.map(row => ({...row,status:'open'})).sort((a,b) => compare(b.createdAt,a.createdAt) || compare(b.id,a.id));
    const index = new Map(open.map(row => [row.id,row]));
    history.sort(order);
    const page = history.slice(0,limit);
    const events = page.map(row => {
      const item = project(row);
      const current = index.get(item.id);
      if (current) return {...item,...current,createdAt:item.createdAt};
      const closed = {'wait.opened':'曾发起人工决定','input.requested':'曾请求答复','investigation.previewed':'已发起调查审批'};
      return closed[item.eventType] ? {...item,title:closed[item.eventType],status:'closed'} : item;
    });
    const last = page.at(-1);
    const next = history.length > limit ? Buffer.from(JSON.stringify([last.createdAt,last.sortId])).toString('base64url') : null;
    return {events,open,cursor,next,scopeId:digest(JSON.stringify([grant.id,scopes]))};
  });
}
