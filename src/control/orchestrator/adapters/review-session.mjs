import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  check, journaledSession, nativeWriteUnsent, orcaModelArgs, privateAgentCall, sessionIdFormat,
} from '../../../agents/native-orca.mjs';
import * as native from '../../../agents/review-worktree.mjs';
import { reviewOperationKey } from '../../../domain/orchestrator-kernel.mjs';
import { defaultContainerId } from '../../store/identity.mjs';

const bindingKey = (runId, identity) => 'review:' + createHash('sha256').update(JSON.stringify([runId, identity])).digest('hex');

export function protocolConflict(reason, reportId) {
  return { state:'malformed-report', reason, details:{code:'review-protocol-conflict', reportId} };
}

// The reviewed workspace is a separate resource. The writer never surrenders its
// claim and a provider's native conversation ID need not be an Orca session ID.
export function reviewSessions(registry, exec, trees = native) {
  const store = registry.orchestrator;

  function persist(launch, key) {
    const step = store.getStep(launch.runId, 'reviewing');
    store.upsertStep({...step, pendingOpKey:key, pendingOpMeta:{sessionLaunch:launch}});
  }

  function reserve({runId, plan, opKey}, binding) {
    const bindingId = bindingKey(runId, binding.identity);
    const {projectId} = registry.projectIdentity(plan.repository);
    registry.reserveReadonlyWorkspace({
      projectId, containerId:defaultContainerId, instanceId:bindingId, bindingId, operationKey:opKey,
      workspaceIdentity:binding.identity, gitDir:binding.gitDir, review:{runId, plan, binding},
    });
    const row = registry.resourceBinding(bindingId);
    check(isDeepStrictEqual(row.data.review, {runId, plan, binding}), '审查树与原登记不符');
    return row;
  }

  function enqueue(row) {
    const {bindingId, data:{review:{runId}}} = row;
    const stepId = 'cleanup:' + bindingId;
    if (store.getStep(runId, stepId)) return;
    store.upsertStep({runId, stepId, label:'核对并回收审查工作树', kind:'compensate',
      status:'waiting', pendingOpMeta:{bindingId}});
    store.appendEvent({runId,stepId,eventType:'review.cleanup-queued',summary:'审查树待回收，确认无挂载前保留只读保护'});
  }

  // If cancellation wins the race with a definitive refusal the scheduler
  // discards the step result. Close the intent here, together with cleanup.
  function unsent(launch, reason, row) {
    return store.transaction(() => {
      const step = store.getStep(launch.runId,'reviewing');
      check(step.pendingOpMeta?.sessionLaunch?.opKey === launch.opKey,'待核对的审查操作已经改变');
      if (row) enqueue(row);
      const reviewBlocked = {reason, sha:launch.plan.sha, opKey:launch.opKey};
      store.upsertStep({...step, pendingOpKey:null, pendingOpMeta:{reviewBlocked}});
      return {blocked:reason};
    });
  }

  function released(session) {
    if (session.role !== 'reviewer' || !session.workspaceKey) return;
    const row = registry.resourceBinding(bindingKey(session.runId, session.workspaceKey));
    if (row?.state === 'active' && row.data.sessionId === session.sessionId &&
        row.data.review?.binding.path === session.worktreePath) enqueue(row);
  }

  function confirm(launch, sessionId) {
    const {runId, binding} = launch;
    check(sessionIdFormat.test(sessionId) && !store.listAgentSessions(runId).some(s=>s.sessionId === sessionId),
      '需要独立只读会话');
    const bindingId = bindingKey(runId,binding.identity);
    const row = registry.resourceBinding(bindingId);
    check(row?.state === 'active' && row.data.operationKey === launch.opKey &&
      (!row.data.sessionId || row.data.sessionId === sessionId), '原审查会话归属不符');
    registry.putResourceBinding({bindingId, data:{...row.data, sessionId, awaitingReceipt:false}});
    return {sessionId, worktreePath:binding.path, workspaceKey:binding.identity, branch:binding.branch};
  }

  async function recover(launch) {
    const {plan,binding,profile,prompt} = launch;
    if (launch.phase === 'creating') {
      // Cancellation interrupted tree creation, before the agent launch intent.
      const found = await trees.prepareReviewTree(plan,{recover:true,run:exec});
      unsent(launch,'已取消派审',reserve(launch,found));
      return {unsent:true};
    }
    const tree = {id:binding.id,identity:{key:binding.identity}};
    const id = await journaledSession(tree,binding.path,prompt,exec,profile);
    return confirm(launch,id);
  }

  async function spawn({run, step, opKey, parentPath, prompt, profile, signal}) {
    const {runId,context:ctx} = run;
    let launch = step.pendingOpMeta?.sessionLaunch;
    const recoverTree = Boolean(launch);
    if (!launch) {
      const coder = store.listAgentSessions(runId).find(s=>s.handleId === ctx.coderHandleId && s.role === 'coder');
      let plan;
      try {
        check(parentPath && parentPath === ctx.worktreePath && coder?.worktreePath === parentPath &&
          coder.workspaceKey && !['released','stopped'].includes(coder.status),'缺少原实施树');
        plan = await trees.planReviewTree({repository:profile.repository, parentPath, parentKey:coder.workspaceKey,
          writer:{sessionId:coder.sessionId,workflowId:ctx.delivery?.workflowId}, sha:ctx.sha, opKey, issue:ctx.issue},exec);
      } catch {
        return {blocked:'无法确认原工单、开发工作树、写者或候选 SHA，已暂停派审'};
      }
      signal?.throwIfAborted();
      launch = {runId,role:'reviewer',writable:false,phase:'creating',plan,opKey,prompt,profile};
      persist(launch,'tree:'+opKey);
    } else {
      check(launch.runId === runId && launch.plan?.sha === ctx.sha && launch.role === 'reviewer' &&
        launch.plan.repository.toLowerCase() === run.repository.toLowerCase() && launch.plan.opKey === launch.opKey &&
        step.pendingOpKey === (launch.phase === 'creating' ? 'tree:' : '') + launch.opKey,
      '原审查委托或候选已变化，待核对');
      if (launch.phase === 'launching') return recover(launch);
      check(launch.phase === 'creating','审查树启动状态未知');
    }

    const {plan} = launch;
    let binding;
    try {
      binding = await trees.prepareReviewTree(plan,{recover:recoverTree,run:exec});
    } catch (error) {
      if (!error.createUnsent || recoverTree) throw error;
      return unsent(launch,'无法创建独立审查树，已确认未发起建树');
    }
    const row = reserve(launch,binding);
    try {
      await trees.verifyReviewTree(plan,binding,exec);
      check(registry.readonlyWorkspaceIntact(row.bindingId),'只读保护缺失');
    } catch {
      return unsent(launch,'独立审查工作树、候选或只读保护发生变化',row);
    }
    signal?.throwIfAborted();
    launch = {...launch,phase:'launching',binding};
    store.transaction(() => {
      registry.putResourceBinding({bindingId:row.bindingId, data:{...row.data,awaitingReceipt:true}});
      persist(launch,launch.opKey);
    });
    let receipt;
    try {
      ({result:receipt} = await privateAgentCall(exec,['launch','--worktree','identity:'+binding.identity,
        '--agent',launch.profile.agent,...orcaModelArgs(launch.profile),'--surface','chat','--prompt',launch.prompt],binding.path));
    } catch (error) {
      if (!nativeWriteUnsent(error)) throw error;
      return unsent(launch,'审查会话启动未发出，请核对执行环境',row);
    }
    check(receipt.worktreeId === binding.id && receipt.outcome?.kind === 'structured' &&
      receipt.prompt?.outcome === 'journaled','审查会话启动回执待核对');
    return confirm(launch,receipt.outcome.sessionId);
  }

  async function verify(run,{workspaceKey,worktreePath,sessionId}) {
    const row = registry.resourceBinding(bindingKey(run.runId,workspaceKey));
    const {review,operationKey,sessionId:owner} = row?.data ?? {};
    check(review && row.state === 'active' && row.resourceKey === workspaceKey && owner === sessionId &&
      review.runId === run.runId && review.binding.identity === workspaceKey && review.binding.path === worktreePath &&
      review.plan.sha === run.context.sha && review.plan.repository.toLowerCase() === run.repository.toLowerCase() &&
      review.plan.issue === run.context.issue && review.plan.opKey === operationKey &&
      operationKey === reviewOperationKey(run) && worktreePath !== run.context.worktreePath,
    '缺少本次委托的独立只读审查树');
    await trees.verifyReviewTree(review.plan,review.binding,exec,sessionId);
    check(registry.readonlyWorkspaceIntact(row.bindingId),'审查只读保护已变化');
  }

  async function collect(step) {
    const {bindingId} = step.pendingOpMeta;
    const row = registry.resourceBinding(bindingId);
    const {review:{runId,plan,binding},sessionId} = row.data;
    check(runId === step.runId && step.stepId === 'cleanup:'+bindingKey(runId,binding.identity) &&
      row.resourceKey === binding.identity && row.data.operationKey === plan.opKey,'审查回收归属不符');
    if (row.state !== 'released') {
      const recover = Boolean(step.pendingOpKey);
      if (!recover) {
        if (!await trees.inspectReviewDetach(plan,binding,sessionId,exec)) return;
        check(registry.readonlyWorkspaceIntact(bindingId),'审查树已失去只读绑定');
        store.upsertStep({...step,pendingOpKey:'remove:'+plan.opKey});
      }
      try {
        await trees.removeReviewTree(plan,binding,{recover,run:exec,sessionId});
      } catch (error) {
        if (!recover && error.removeUnsent) store.upsertStep({...step,pendingOpKey:null});
        throw error;
      }
      const released = registry.releaseReadonlyWorkspace(bindingId,{detached:true,launch:row.data});
      check(released.state === 'released','审查树回收待确认');
    }
    store.transaction(()=>{
      store.upsertStep({...step,status:'compensated',pendingOpKey:null,pendingOpMeta:null,finishedAt:new Date().toISOString()});
      store.appendEvent({runId,stepId:step.stepId,eventType:'review.cleanup-completed',summary:'确认审查工作树已移除，释放只读保护'});
    });
  }

  async function collectReviewTrees() {
    for (const step of store.reviewCleanupQueue()) {
      const selected = store.upsertStep({...step,nextRetryAt:Date.now()});
      try { await collect(selected); }
      catch {
        if (!step.error) {
          const error = {code:'review-cleanup-unconfirmed',message:'审查树归属、挂载或移除结果待核对，保留只读登记'};
          store.upsertStep({...store.getStep(step.runId,step.stepId),error});
          store.appendEvent({runId:step.runId,stepId:step.stepId,eventType:'review.cleanup-pending',summary:error.message});
        }
      }
    }
  }

  return {spawn,recover,verify,released,collectReviewTrees};
}
