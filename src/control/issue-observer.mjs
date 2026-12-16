import { randomUUID } from 'node:crypto';
import { createLiveDeliverySource } from '@xieshu-v2/experiment-records/live-delivery-source';
import { canRunObserver, observerAgents, observerWorktree, runObserver } from '../agents/issue-observer.mjs';
import { communicationError, onlyFields, validateOperationKey } from '../domain/communication.mjs';
import { observerDigest, observerInput, observerLedger, parseObserverConclusion } from '../domain/issue-observer.mjs';
import { managedAgentInfo } from '../platform/contracts/agent-profiles.mjs';
import { prepareAgentProfileMutation, resolveRoleAgentProfile } from './agent-profiles.mjs';

const checkDeadline = 110_000;
const reason = {
  'worktree-unavailable': '原主会话的工单工作树不可读或无法唯一确认',
  'list-unavailable': 'Orca 已安装 Agent 列表读取失败',
  empty: '目标工作树的 Orca Agent 列表为空',
  'type-unavailable': '已选类型在目标 Orca 工作树中不可用',
  'runner-unavailable': '所选类型在该执行主机暂无只读执行方式',
  failed: '所选 Agent 未返回可核对的完成回执',
  interrupted: '原核对未取得完成回执，请沿该记录核对',
};

async function readLiveDelivery(thread, statePath) {
  const records = createLiveDeliverySource({ statePath });
  try { return await records.read(thread.threadId); }
  finally { await records.close(); }
}

export function issueObserver(store, {
  findWorktree = observerWorktree, listAgents = observerAgents, supports = canRunObserver,
  observe = runObserver, readDelivery = readLiveDelivery,
  statePath = process.env.XIESHU_PROJECT_STATE,
  temporalAddress = process.env.TEMPORAL_ADDRESS,
  now = () => new Date().toISOString(),
} = {}) {
  const running = new Set();
  const controller = new AbortController();
  const profileFor = thread => resolveRoleAgentProfile(store, 'observer', {
    repository: thread.repository, threadId: thread.threadId,
  });

  function requireIssue(thread) {
    if (!thread.issue) throw communicationError(404, 'issue-required', '只有普通工单可以配置观察者');
  }

  function owner(thread, actor) {
    requireIssue(thread);
    if (actor?.role !== 'agent' || actor.session !== thread.sessionId) {
      throw communicationError(403, 'wrong-session', '观察提示只交给本单绑定的主 Agent');
    }
  }

  async function choices(thread) {
    let target;
    try { target = await findWorktree(thread); }
    catch { return {listStatus: 'worktree-unavailable', agents: []}; }
    let agents;
    try { agents = await listAgents(target); }
    catch { return {target, listStatus: 'list-unavailable', agents: []}; }
    return {target, listStatus: agents.length ? 'available' : 'empty',
      agents: agents.map(agent => ({...agent, runnable: supports(target, agent.id)}))};
  }

  function configView(config, profile, agents = []) {
    const enabled = config?.enabled === true;
    if (!enabled && profile.source !== 'thread') return {enabled, agent: null};
    const {agent: id, model, effort} = profile;
    const saved = config?.selection ?? config?.agent;
    const name = agents.find(agent => agent.id === id)?.name ??
      (saved?.id === id ? saved.name : managedAgentInfo(id).label);
    return {enabled, agent: {id, name}, ...(model && {model}), ...(effort && {effort})};
  }

  function publicCheck(check) {
    const {threadId, operationKey, expiresAt, ...entry} = check;
    if (entry.state === 'checking' && Date.parse(now()) >= expiresAt) {
      return {...entry, state: 'interrupted', detail: reason.interrupted};
    }
    return entry;
  }

  function history(thread) {
    return store.observerChecks(thread.threadId).map(publicCheck);
  }

  function reservationFor(thread) {
    const intake = store.operation(thread.repository, thread.threadId + '-intake');
    const request = intake?.intakeRequest;
    if (intake?.type === 'issueTaskIntake' && intake.workflowId === thread.threadId + '-intake' &&
        (!request || (request.repository?.toLowerCase() === thread.repository &&
          request.issue === thread.issue && request.workflowId === thread.threadId))) return intake;
  }

  async function execute(check, thread, ledger, address) {
    const {target, listStatus, agents} = await choices(thread);
    const agent = agents.find(item => item.id === check.agent.id);
    const unavailable = listStatus !== 'available' ? listStatus
      : !agent ? 'type-unavailable' : !agent.runnable ? 'runner-unavailable' : null;
    const delivery = address
      ? await Promise.resolve().then(() => readDelivery(thread, address)).catch(() => null)
      : null;
    if (controller.signal.aborted || Date.parse(now()) >= check.expiresAt) return;
    const input = observerInput(ledger, check.trigger, delivery, Boolean(address));
    const evidence = {evidence: input.evidence, receipts: input.receipts, deliveryRead: input.deliveryRead};
    let result;
    if (unavailable) {
      result = {...evidence, state: 'unavailable', detail: reason[unavailable]};
    } else {
      try {
        const receipt = await observe(target, agent.id, input, {
          signal: controller.signal, ...(check.model && {model: check.model}), ...(check.effort && {effort: check.effort}),
        });
        if (receipt.agentId !== agent.id || typeof receipt.sessionId !== 'string' || !receipt.sessionId.trim()) {
          throw new Error('实际承办回执与原选择不符');
        }
        result = {...evidence, state: 'completed', actualAgent: {id: agent.id, name: agent.name, sessionId: receipt.sessionId},
          ...parseObserverConclusion(receipt.result, input.evidence)};
      } catch (error) {
        const missingRunner = error.code === 'ENOENT';
        result = {...evidence, state: missingRunner ? 'unavailable' : 'failed',
          detail: missingRunner ? reason['runner-unavailable'] : reason.failed};
      }
    }
    const finishedAt = now();
    if (!controller.signal.aborted && Date.parse(finishedAt) < check.expiresAt) {
      store.putObserverCheck({...check, ...result, finishedAt});
    }
  }

  function schedule(thread, trigger, operationKey, {proposed, inTransaction = false} = {}) {
    if (controller.signal.aborted) return null;
    function claim() {
      const previous = store.observerCheck(thread.threadId, trigger, operationKey);
      if (previous) return {check: previous};
      const stored = store.observerConfig(thread.threadId);
      if (!stored?.enabled) return null;
      const {agent, model, effort} = configView(stored, profileFor(thread));
      const startedAt = now();
      const check = {id: randomUUID(), threadId: thread.threadId, operationKey, trigger, startedAt,
        expiresAt: Date.parse(startedAt) + checkDeadline,
        agent, ...(model && {model}), ...(effort && {effort}), state: 'checking'};
      const reservation = reservationFor(thread);
      const ledger = observerLedger(thread, store.communicationEvents(thread.threadId), reservation?.intakeRequest?.issueCard, proposed);
      store.putObserverCheck(check);
      return {check, ledger, address: statePath ?? reservation?.address ?? temporalAddress ?? null};
    }
    const claimed = inTransaction ? claim() : store.transaction(claim);
    if (!claimed) return null;
    if (claimed.ledger) {
      const {check, ledger, address} = claimed;
      // Delivery preparation claims inside the original communication transaction. Start after it commits.
      const pending = Promise.resolve().then(() => {
        if (!controller.signal.aborted &&
            store.observerCheck(check.threadId, check.trigger, check.operationKey)?.id === check.id) {
          return execute(check, thread, ledger, address);
        }
      }).catch(() => {
        if (!controller.signal.aborted) {
          store.putObserverCheck({...check, state: 'failed', detail: reason.failed, finishedAt: now()});
        }
      }).finally(() => running.delete(pending));
      running.add(pending);
    }
    return publicCheck(claimed.check);
  }

  return {
    async read(thread) {
      requireIssue(thread);
      const {listStatus, agents} = await choices(thread);
      const profile = profileFor(thread);
      const config = configView(store.observerConfig(thread.threadId), profile, agents);
      const selected = agents.find(agent => agent.id === config.agent?.id);
      const selectionStatus = listStatus === 'available' && config.agent
        ? !selected ? 'type-unavailable' : !selected.runnable ? 'runner-unavailable' : 'available'
        : listStatus;
      return {config, inheritedAgent: profile.source === 'thread' ? null : profile.agent,
        listStatus, selectionStatus, detail: reason[selectionStatus] ?? null, agents, checks: history(thread)};
    },
    async configure(thread, input) {
      requireIssue(thread);
      const {enabled, agentId, model, effort} = onlyFields(input, ['enabled', 'agentId', 'model', 'effort'], '本单观察者配置');
      const patch = [agentId, model, effort].some(value => value !== undefined);
      if (typeof enabled !== 'boolean' || (!enabled && patch) || (agentId !== undefined && typeof agentId !== 'string')) {
        throw communicationError(400, 'invalid-observer-config', '启用可指定 Agent、模型或思维强度，停用保留原配置');
      }
      const {agents, listStatus} = enabled ? await choices(thread) : {agents: []};
      return store.transaction(() => {
        const profile = patch ? prepareAgentProfileMutation({
          role: 'observer', scope: 'thread:' + thread.threadId, repository: thread.repository, agent: agentId, model, effort,
        }, {now})(store).effective : profileFor(thread);
        const installed = agents.find(item => item.id === profile.agent && item.runnable);
        if (enabled && !installed) throw communicationError(409, 'observer-type-unavailable',
          reason[listStatus] ?? '所选类型当前无法执行本单只读核对，已保留原配置');
        const config = {...store.observerConfig(thread.threadId), enabled,
          ...(installed && {selection: {id: installed.id, name: installed.name}})};
        store.putObserverConfig(thread.threadId, config);
        return {config: configView(config, profile, agents)};
      });
    },
    inbox(thread, actor) {
      owner(thread, actor);
      return {checks: history(thread)};
    },
    resume(thread, input, actor) {
      owner(thread, actor);
      const {operationKey} = onlyFields(input, ['operationKey'], '恢复核对');
      validateOperationKey(operationKey);
      const enabled = store.observerConfig(thread.threadId)?.enabled;
      return {observation: enabled ? schedule(thread, 'resume', operationKey) : null};
    },
    beforeDelivery(thread, {operationKey, actor, content, proposed, receiptId}) {
      owner(thread, actor);
      if (!store.observerConfig(thread.threadId)?.enabled) return null;
      // A revised notice is a new preparation. Retries of the exact notice retain its original check.
      const key = observerDigest([actor.principal, operationKey, content]);
      if (receiptId !== undefined) {
        const record = store.observerCheck(thread.threadId, 'delivery-ready', key);
        if (!record || record.id !== receiptId) {
          throw communicationError(409, 'observer-receipt-mismatch', '观察回执不属于本轮拟交付报告，请先读回该报告的核对');
        }
        if (publicCheck(record).state !== 'checking') return null;
      }
      return {status: 'observer-review', operationKey,
        observation: schedule(thread, 'delivery-ready', key, {proposed, inTransaction: true})};
    },
    async close() {
      controller.abort();
      await Promise.allSettled(running);
    },
  };
}
