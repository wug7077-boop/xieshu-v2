import { MANAGED_AGENT_IDS } from '../../../platform/contracts/agent-profiles.mjs';

const text = (value, max = 2000) => typeof value === 'string' && value.trim() && value.length <= max;
const revisionId = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const action = (id, label, style = 'secondary') => ({id, label, style});
const cancel = action('cancel', '取消交付', 'danger');
const returnToHandoff = action('handoff', '返回原约定并核对交接');

// Only a deliberate, single-line public report may add structured facts to a
// decision. The conversation, file paths and internal prompt stay with Orca.
function report(reason) {
  if (!text(reason, 8192) || !reason.startsWith('{')) return {};
  let item;
  try { item = JSON.parse(reason); } catch { return {}; }
  const fields = ['assumption', 'evidence', 'impact', 'proposal'];
  if (item.kind === 'counterexample' && fields.every(field => text(item[field]))) {
    return {blockerType: 'counterexample', counterexample: Object.fromEntries(fields.map(k => [k, item[k].trim()]))};
  }
  if (item.kind === 'handoff' && MANAGED_AGENT_IDS.includes(item.targetAgent) && text(item.reason)) {
    return {blockerType: 'handoff', suggestedAgent: item.targetAgent, summary: item.reason};
  }
  return {};
}

function canRevise(run) {
  return !run.parentRunId && !run.configSnapshot?.qualityTask && run.context.issue > 0;
}

// Re-project an already open legacy wait without rewriting its journal.
export function codingDecisionView(wait, run) {
  if (run?.flowType !== 'single-pr-delivery' || wait.kind !== 'user_input' || wait.stepId !== 'coding' ||
      wait.status !== 'open') return wait;
  if (wait.card?.blockerType === 'revision' && !wait.card.actions.some(a => a.id === 'handoff')) {
    return {...wait, card:{...wait.card, actions:[...wait.card.actions, returnToHandoff]}};
  }
  if (wait.card?.blockerType) return wait;
  const ctx = run.context;
  const facts = report(wait.binding?.reason);
  const type = facts.blockerType ?? 'blocked';
  const label = {counterexample:'重审前提', handoff:'核对执行交接', blocked:'核对执行阻塞'}[type];
  const revision = ctx.delivery?.reviewCard?.revision;
  const binding = {...wait.binding, repository:run.repository, runId:run.runId, ...(revision && {revision})};
  if (facts.blockerType) binding.reason = facts.counterexample?.impact ?? facts.summary;
  const actions = [action('resume', '原会话继续观察')];
  if (binding.sessionId && revisionId(revision) && ctx.delivery?.workflowId) {
    if (!binding.sessionStopped) {
      actions.push(action('supplement', '按原约定补查'));
      if (canRevise(run)) actions.push(action('revise', '交回工单重审', type === 'counterexample' ? 'primary' : 'secondary'));
    }
    actions.push(action('handoff', '核对并交接', type === 'handoff' || binding.sessionStopped ? 'primary' : 'secondary'));
  }
  actions.push(cancel);
  return {...wait, binding, card: {
    ...wait.card, blockerType:type, ...facts, title:label + ' · ' + ctx.title,
    summary:facts.summary ?? facts.counterexample?.impact ?? wait.card?.summary ?? binding.reason,
    binding:{runId:run.runId, repository:run.repository, sessionId:binding.sessionId, revision}, actions,
  }};
}

export function blockedCoder(run, session, reason, stopped = session.status === 'stopped') {
  const {status, ...wait} = codingDecisionView({
    stepId:'coding', kind:'user_input', status:'open',
    binding:{sessionId:session.sessionId, reason, ...(stopped && {sessionStopped:true})},
  }, run);
  return wait;
}

function conflict(message) {
  throw Object.assign(new Error(message), {status:409, code:'invalid-wait-resolution'});
}

// The scheduler invokes this before consuming the wait. A stale client must
// leave the decision open for every other device.
export function validateCodingDecision(wait, run, res, store) {
  if (wait.kind !== 'user_input' || wait.stepId !== 'coding' || wait.status !== 'open') return;
  const {card, binding} = codingDecisionView(wait, run);
  if (!card.actions.some(a => a.id === res?.action)) conflict('当前执行阻塞不支持此操作');
  // Existing clients can still observe or cancel their original wait.
  // When a client sends the target, never ignore a conflicting binding.
  for (const key of ['runId','repository','sessionId','revision']) {
    if (res[key] !== undefined && res[key] !== binding[key]) conflict('执行任务或版本已变化，请重新核对');
  }
  if (['resume','cancel'].includes(res.action)) return;
  const ctx = run.context;
  const session = store.listAgentSessions(run.runId).find(s => s.handleId === ctx.coderHandleId);
  if (!text(res.decisionId, 256) || run.currentStep !== 'coding' || run.status !== 'waiting' ||
      res.repository !== run.repository || res.runId !== run.runId ||
      !session || session.role !== 'coder' || session.status === 'released' ||
      res.sessionId !== binding.sessionId || session.sessionId !== binding.sessionId ||
      !revisionId(res.revision) || res.revision !== binding.revision ||
      ctx.delivery?.reviewCard?.revision !== binding.revision) conflict('请重新核对原任务、仓库、执行会话和工单版本');
  if (session.status === 'stopped' && !['handoff','verify_revision'].includes(res.action)) {
    conflict('原执行会话已停止，请先核对交接');
  }
  if (res.action === 'supplement' && !text(res.reason)) conflict('请提供 1–2000 字补查说明');
  if (res.action === 'handoff' && !MANAGED_AGENT_IDS.includes(res.targetAgent)) conflict('交接需要明确指定受管执行者');
  if (res.action === 'continue_revision' && (!revisionId(res.nextRevision) ||
      res.nextRevision !== binding.nextRevision || res.approvalId !== binding.approvalId ||
      !text(res.approvalId, 512) || res.revision === res.nextRevision)) conflict('新版工单与定稿回执不符');
}

function revisionWait(run, sessionId, summary, verified, counterexample) {
  const binding = {repository:run.repository, runId:run.runId, revision:run.context.delivery.reviewCard.revision,
    sessionId, ...verified};
  return {stepId:'coding', kind:'user_input', binding, card:{
    blockerType:'revision', title:'核对工单修订 · ' + run.context.title, summary, binding, counterexample,
    actions:[...(verified ? [action('continue_revision','授权新版开工','primary')] : []),
      action('verify_revision','核对新版定稿'), action('supplement','保留原约定并补查'), returnToHandoff, cancel],
  }};
}

export function codingTransition(run, wait, reset) {
  const res = wait.resolution;
  if (res.action === 'cancel') return {failRun:{reason:'cancelled-after-worker-block'}};
  if (res.action === 'resume') return {addSteps:reset()};
  const decision = {action:res.action, waitId:wait.waitId, decisionId:res.decisionId, sessionId:res.sessionId,
    revision:res.revision, actor:wait.resolvedBy};
  if (res.action === 'supplement') {
    return {
      setContext:{pendingFeedback:{
        subject:'保留原约定，请补充查证', body:res.reason.trim(),
        opKey:'supplement:' + run.runId + ':' + wait.waitId,
      }}, addSteps:reset(),
    };
  }
  if (res.action === 'revise') {
    return {openWait:revisionWait(run, res.sessionId, '请在原工单修改并定稿，核对新版后单独授权开工。原执行暂停。',
      null, wait.card?.counterexample),
      addSteps: reset({status:'waiting'})};
  }
  if (res.action === 'handoff') decision.targetAgent = res.targetAgent;
  if (res.action === 'continue_revision') {
    decision.nextRevision = res.nextRevision;
    decision.approvalId = res.approvalId;
  }
  return {setContext:{codingDecision:decision}, addSteps:reset()};
}

export async function actOnCodingDecision({run, step, session, store, orca, withPool, signal, reset}) {
  const decision = run.context.codingDecision;
  const back = wait => ({status:'wait', wait, pendingOpKey:null, pendingOpMeta:null, setContext:{codingDecision:null}});
  if (decision.action === 'handoff') {
    const status = await withPool('orca', () => orca.handoff?.({run, step, session, decision, signal}));
    if (status?.pending) return {
      status:'wait', keepAttempt:true, retryAfterMs:5000,
      setContext:{codingDecision:{...decision, awaitingReceipt:true}},
      ...(!decision.awaitingReceipt && {recordArtifacts:[{kind:'data',name:'handoff_pending',
        payload:{decisionId:decision.decisionId, targetAgent:decision.targetAgent, status:'pending'}}]}),
    };
    if (!status?.done) return back(blockedCoder(run, session, status?.reason ?? '未接入写入权核对，未执行交接'));
    return {status:'wait', keepAttempt:true, retryAfterMs:0, pendingOpKey:null, pendingOpMeta:null, setContext:{codingDecision:null}};
  }
  if (session.status === 'stopped') return back(blockedCoder(run,session,'原会话已停止，请先核对交接。'));
  const recheck = (summary, verified) => back(revisionWait(run,session.sessionId,summary,verified,
    store.getWait(decision.waitId)?.card?.counterexample));
  const verified = await withPool('github', () => orca.verifyRevision?.({run, session, decision, signal}));
  if (!verified?.card) return recheck(verified?.reason ?? '新版未定稿或无法核对，原约定保持不变。');
  if (decision.action === 'verify_revision') {
    return recheck('已确认新版定稿。授权后关闭旧执行，原会话沿用同一工作树按新版开工。',
      {nextRevision:verified.card.revision, approvalId:verified.approvalId});
  }
  if (decision.action !== 'continue_revision' || !canRevise(run) ||
      verified.card.revision !== decision.nextRevision || verified.approvalId !== decision.approvalId) {
    return recheck('定稿版本或决定已变化，请重新核对。');
  }
  signal?.throwIfAborted();
  return store.transaction(() => {
    if (!verified.stillCurrent() || !startSuccessor({run,session,store,decision,card:verified.card,reset})) {
      return recheck('执行绑定或定稿已变化，请重新核对。');
    }
    // The old run is terminal now. The scheduler observes this before
    // handling any further result and the successor owns the same session.
    return {status:'wait', keepAttempt:true, retryAfterMs:0};
  });
}

// This whole handover is one registry transaction. The old snapshot and
// review trail stay on the old run, while only the existing writer moves.
function startSuccessor({run,session,store,decision,card,reset}) {
  const ctx = run.context;
  const lockKey = 'worktree:' + session.worktreePath;
  const lock = store.getLock(lockKey);
  const live = store.liveSessions(run.runId);
  if (store.getRun(run.runId)?.status !== 'running' || live.length !== 1 || live[0].sessionId !== decision.sessionId ||
      lock?.ownerSessionId !== session.sessionId || lock.ownerRunId !== run.runId ||
      store.listRuns({parentRunId:run.runId, limit:1}).length ||
      store.listRuns({repository:run.repository,issueNumber:ctx.issue,status:['queued','running','waiting','cancelling'],limit:2}).length !== 1) {
    return false;
  }
  const {profile, managed, workflowId} = ctx.delivery;
  const {repository, flowType, flowVersion, externalRef, threadId, priority, configSnapshot} = run;
  const opening = store.getStep(run.runId,'opening');
  const context = {issue:ctx.issue, title:card.title, branch:ctx.branch, baseBranch:ctx.baseBranch,
    pathPolicy:ctx.pathPolicy, worktreePath:ctx.worktreePath, delivery:{profile,managed,workflowId,reviewCard:card},
    maxReviewRounds:ctx.maxReviewRounds, requireReview:true, reviewRounds:0, reviewProtocolFailures:0, reviewFailureStreak:0, reviewHumanRejections:0,
    pr:ctx.pr, publishedSha:ctx.publishedSha, sha:null, ciAttempt:1, approval:null, riskAcceptance:null, repairHistory:[],
    supersedes:run.runId, revisionAuthorization:decision};
  store.upsertAgentSession({...session,status:'released'});
  const retired = store.cancelRunTree(run.runId,{actor:decision.actor, reason:'issue-revision-superseded'});
  if (!retired.cancelledRunIds.includes(run.runId)) throw new Error('旧执行未完成交接');
  const next = store.createRun({repository,flowType,flowVersion,externalRef,threadId,priority,configSnapshot,
    context,steps:[opening,...reset()]});
  const {runId} = next;
  // Same Orca session. Keep the consumed report ID across the new run.
  const successor = store.upsertAgentSession({...session,runId,handleId:undefined,status:'stuck'});
  if (!store.acquireLock(lockKey,runId,{ownerSessionId:session.sessionId,meta:lock.meta}).acquired) throw new Error('无法交接写入锁');
  store.upsertStep({...opening,runId,output:{...opening.output,coderHandleId:successor.handleId,sessionId:successor.sessionId}});
  store.updateRun(runId,{context:{...context,coderHandleId:successor.handleId,pendingFeedback:{
    opKey:'revision:' + runId,subject:'新版工单已单独授权开工',body:'按新定稿版本执行，重新提交候选及逐项证据。',
  }}});
  store.updateRun(run.runId,{context:{...ctx,codingDecision:null,supersededBy:runId}});
  store.appendEvent({runId:run.runId,rootRunId:run.runId,eventType:'run.superseded',
    summary:'新版工单已授权开工，原执行由新版接续',data:{successorRunId:runId,revision:card.revision}});
  return true;
}
