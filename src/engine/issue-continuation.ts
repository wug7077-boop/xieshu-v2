import { ActivityCancellationType, CancellationScope, condition, defineQuery, defineUpdate, patched, proxyActivities, setHandler, sleep, uuid4 } from '@temporalio/workflow';
import { continuationItems } from '../domain/issue-continuation.mjs';

type Plan = { steps: Array<{ id: string; when: string; next: string }>; replies: boolean };
type Registration = { intakeRunId: string; sessionId: string; workspaceIdentity: string; at: string };
export type ContinuationSetup = { registration?: Registration; plan?: Plan; reason?: string };
type Delivery = {
  state: 'active' | 'ended' | 'unavailable'; phase?: string; sha?: string | null;
  pr?: number | null; reportId?: string; runId?: string;
};
type Scope = { registration: Registration; plan: Plan; childRunId?: string; terminalDelivery?: Delivery };
type Mode = 'unregistered' | 'active' | 'paused' | 'closed';
type Actor = { role: string; session: string };
type Evidence = { sequence: number; eventId: string; at: string; operationKey: string };
type Item = {
  id: string; kind: 'delivery' | 'child' | 'reply'; evidence: { answer?: { sequence: number }; sha?: string };
  ready?: boolean; invalid?: boolean; reason?: string; handled?: Evidence;
};
type Claim = { operationKey: string; at: string; answerSequence?: number };
type Outcome = 'completed' | 'blocked';
type Receipt = Evidence & { outcome: Outcome };
type Tracked = Item & { notified?: boolean; readyAt?: string; claim?: Claim; result?: Receipt };
type Mail = { deliveredAt?: string; claimTimeoutMs?: number; messageId?: string; requestId?: string; observed?: boolean; nativeCode?: string };
type Wake = Mail & {
  id: string; itemIds: string[]; at: string; observedAt?: string; settledAt?: string; reason?: string;
  status: 'prepared' | 'deferred' | 'uncertain' | 'delivered' | 'settled' | 'superseded' | 'claim-overdue';
};
type Facts = {
  hold?: string; session?: { state: 'idle' | 'busy' | 'unavailable'; reason?: string };
  delivery?: Delivery;
  mail?: Mail & { missing?: boolean; status?: Wake['status'] };
};
type Activity = {
  registerIssueContinuation(input: unknown): Promise<ContinuationSetup>;
  readIssueContinuation(scope: Scope, wake?: Wake): Promise<Facts>;
  watchIssueContinuation(scope: Scope, prior: Facts, wake?: Wake): Promise<Facts>;
  sendIssueContinuation(scope: Scope, wake: Wake): Promise<Mail & { status: Wake['status']; reason?: string }>;
  readIssueContinuationResult(registration: Registration, claim: Claim, sequence: number): Promise<Evidence | null>;
};
type Finish = { id: string; operationKey: string; sequence: number; outcome: Outcome };
const read = proxyActivities<Activity>({ scheduleToStartTimeout: '15 seconds', startToCloseTimeout: '30 seconds', retry: { maximumAttempts: 1 } });
const write = proxyActivities<Activity>({ startToCloseTimeout: '2 minutes', retry: { maximumAttempts: 1 } });
const watch = proxyActivities<Activity>({ scheduleToStartTimeout: '15 seconds', startToCloseTimeout: '4 minutes',
  heartbeatTimeout: '25 seconds', cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 1 } });
const query = defineQuery('issueContinuation');
const register = defineUpdate<unknown, [unknown]>('registerIssueContinuation');
const setMode = defineUpdate<unknown, [Exclude<Mode, 'unregistered'>]>('setIssueContinuationMode');
const claimItem = defineUpdate<unknown, [Actor, string]>('claimIssueContinuation');
const finishItem = defineUpdate<unknown, [Actor, Finish]>('finishIssueContinuation');
const gatewayEnabled = () => patched('unified-continuation-wake-v1');
const timestamp = () => new Date().toISOString();
const blocked = (reason: string) => ({ status: 'blocked', reason });

export function issueContinuation(childRunId?: string, startup?: ContinuationSetup) {
  let scope: Scope | undefined = startup?.registration && startup.plan
    ? { registration: startup.registration, plan: startup.plan, childRunId } : undefined;
  let mode: Mode = scope ? 'active' : 'unregistered';
  let facts: Facts = {};
  let wake: Wake | undefined;
  let watcher: CancellationScope | undefined;
  let revision = 0;
  let locked = false;
  let ended = false;
  const items = new Map<string, Tracked>();
  const wakes: Wake[] = [];

  function status() {
    const phase = ended ? 'closed' : mode;
    const reason = ended ? '原登记办理已结束' : mode === 'closed' ? '续办已结项' : mode === 'paused' ? '续办已暂停' :
      mode === 'unregistered' ? startup?.reason :
      facts.hold ?? (wake?.status === 'uncertain' ? '原投递回执待核对' : wake?.status === 'delivered' ? '等待原主会话接手' :
        facts.session?.reason ?? (facts.delivery?.phase === 'awaiting-approval' ? '等待当前候选的人工合并批准' : undefined));
    return { mode: phase, reason, registration: scope?.registration, delivery: facts.delivery, session: facts.session,
      items: [...items.values()], wakes };
  }

  async function exclusive<T>(action: () => T | Promise<T>): Promise<T> {
    while (locked) await condition(() => !locked);
    locked = true;
    try { return await action(); }
    finally { locked = false; }
  }

  function invalidateWatch() {
    revision++;
    watcher?.cancel();
  }

  function ready(item?: Tracked) {
    return item?.ready && !item.claim && !item.result && !facts.hold;
  }

  function releaseWake(entry: Wake, status: Wake['status']) {
    entry.status = status;
    if (status !== 'uncertain') entry.settledAt = timestamp();
    for (const id of entry.itemIds) {
      const item = items.get(id);
      if (item) item.notified = true;
    }
    if (wake === entry) wake = undefined;
  }

  function taken(id: string) {
    const item = items.get(id);
    return item?.claim || item?.result || item?.invalid;
  }

  function reconcileConsumption() {
    for (const entry of wakes) {
      if (entry.status === 'settled' || entry.status === 'superseded') continue;
      const consumed = patched('continuation-wake-consumption-v1')
        ? entry.itemIds.every(taken)
        : entry.itemIds.some(id => items.get(id)?.claim || items.get(id)?.result);
      if (consumed) releaseWake(entry, 'settled');
    }
  }

  function refresh(current: Facts) {
    if (ended) return;
    facts = current;
    if (!scope || current.hold) return;
    const next: Item[] = continuationItems(scope.plan, current);
    const ids = new Set(next.map(item => item.id));
    for (const [id, prior] of items) {
      if (ids.has(id) || prior.result) continue;
      if (!prior.claim && prior.kind === 'delivery' && !prior.evidence.sha) {
        items.delete(id);
        continue;
      }
      const superseded = prior.kind === 'delivery' && current.delivery?.sha && current.delivery.sha !== prior.evidence.sha;
      items.set(id, { ...prior, ready: false, invalid: Boolean(superseded || current.delivery?.state === 'ended'),
        reason: superseded ? '候选已换版，保留原候选证据' : '等待复核原条件' });
    }
    for (const { handled, ...item } of next) {
      const prior = items.get(item.id);
      items.set(item.id, { ...item,
        readyAt: prior?.readyAt ?? (item.ready ? timestamp() : undefined),
        ...(gatewayEnabled() && prior?.notified && { notified: true }),
        claim: prior?.claim,
        result: prior?.result ?? (handled && !prior?.claim ? { ...handled, outcome: 'completed' } : undefined),
      });
    }
    if (gatewayEnabled()) reconcileConsumption();
    if (!wake) return;
    if (current.mail?.messageId) {
      Object.assign(wake, { status: 'delivered', messageId: current.mail.messageId, deliveredAt: (gatewayEnabled() && current.mail.deliveredAt) || wake.deliveredAt || timestamp(), reason: undefined });
      if (current.mail.observed) wake.observedAt ??= timestamp();
    }
    const allTaken = wake.itemIds.every(taken);
    if (gatewayEnabled()) {
      if (current.mail?.missing && wake.status === 'uncertain') wake.status = 'deferred';
      const consumed = current.mail?.status === 'settled' || wake.status === 'settled' || allTaken;
      const replaced = current.mail?.status === 'superseded' || wake.status === 'superseded';
      const expired = current.mail?.status === 'claim-overdue' || wake.status === 'claim-overdue' ||
        (wake.status === 'delivered' && wake.deliveredAt && Date.parse(timestamp()) - Date.parse(wake.deliveredAt) >=
          (current.mail?.claimTimeoutMs ?? wake.claimTimeoutMs ?? 300_000));
      if (consumed || replaced || expired) {
        releaseWake(wake, consumed ? 'settled' : replaced ? 'superseded' : 'claim-overdue');
        return;
      }
      // Keep the original uncertain key for gateway reconciliation. A different
      // item can have its own request without replaying the original send.
      if (wake.status === 'uncertain' || current.mail?.status === 'uncertain') {
        const outstanding = wake.itemIds;
        if ([...items.values()].some(item => ready(item) && !item.notified && !outstanding.includes(item.id))) {
          releaseWake(wake, 'uncertain');
          return;
        }
      }
    }
    if (wake.status === 'delivered' && wake.observedAt && current.session?.state === 'idle' && allTaken) {
      Object.assign(wake, { status: 'settled', settledAt: timestamp() });
      wake = undefined;
    } else if (wake.status === 'deferred' && !wake.itemIds.some(id => ready(items.get(id)))) {
      Object.assign(wake, { status: 'superseded', settledAt: timestamp() });
      wake = undefined;
    }
  }

  async function dispatch() {
    if (!scope || ended || mode !== 'active' || facts.hold || facts.session?.state !== 'idle' ||
        (wake && wake.status !== 'deferred')) return;
    const available = [...items.values()].filter(item => ready(item) && (!gatewayEnabled() || !item.notified));
    if (!available.length) return;
    if (!wake) {
      wake = { id: uuid4(), itemIds: available.map(item => item.id), at: timestamp(), status: 'prepared' };
      wakes.push(wake);
      if (gatewayEnabled() && wakes.length > 64) wakes.splice(0, wakes.length - 64);
    }
    try {
      const resolution = await write.sendIssueContinuation(scope, wake);
      Object.assign(wake, resolution);
      if (resolution.status === 'delivered') wake.deliveredAt = (gatewayEnabled() && resolution.deliveredAt) || timestamp();
    } catch {
      wake.status = 'uncertain';
    }
    if (wake.status === 'uncertain') wake.reason = '沿原唤醒请求核对 Orca 回执';
  }

  setHandler(query, status);
  setHandler(register, input => exclusive(async () => {
    if (ended || mode === 'closed') return blocked('原登记已结束');
    try {
      const registered = await write.registerIssueContinuation(input);
      if (!registered.registration || !registered.plan) return blocked(registered.reason ?? '未能登记续办');
      if (!scope) {
        scope = { registration: registered.registration, plan: registered.plan, childRunId };
        mode = 'active';
      }
      return { status: 'registered', ...status() };
    } catch {
      return blocked('未确认续办登记，请按同一计划核对或重试');
    }
  }));
  setHandler(setMode, next => exclusive(() => {
    if (!scope || ended || mode === 'closed' || !['active', 'paused', 'closed'].includes(next)) return blocked('续办尚未登记或已结项');
    mode = next;
    if (next === 'active') facts = {};
    invalidateWatch();
    return status();
  }));
  setHandler(claimItem, (actor, id) => exclusive(async () => {
    if (!scope || actor?.role !== 'agent' || actor.session !== scope.registration.sessionId) return blocked('仅原主会话可以认领');
    if (ended || mode !== 'active') return blocked('工单续办当前不可认领');
    const prior = items.get(id);
    if (prior?.result) return { status: 'settled', result: prior.result };
    try {
      invalidateWatch();
      const observed = await read.readIssueContinuation(scope, wake);
      if (ended) return blocked('工单续办当前不可认领');
      refresh(observed);
    } catch { return blocked('暂无法复核原待办'); }
    const current = items.get(id);
    if (current?.result) return { status: 'settled', result: current.result };
    if (current?.claim) return { status: 'already-claimed', claim: current.claim, item: current,
      canProceed: !ended && !facts.hold && current.ready === true && Boolean(facts.session && facts.session.state !== 'unavailable') };
    if (ended || !current || !ready(current) || !facts.session || facts.session.state === 'unavailable') {
      return blocked(facts.hold ?? current?.reason ?? facts.session?.reason ?? '原待办当前不可认领');
    }
    current.claim = { operationKey: 'continuation-' + uuid4(), at: timestamp(), answerSequence: current.evidence.answer?.sequence };
    if (gatewayEnabled()) reconcileConsumption();
    return { status: 'claimed', claim: current.claim, item: current };
  }));
  setHandler(finishItem, (actor, finish) => exclusive(async () => {
    if (!scope || actor?.role !== 'agent' || actor.session !== scope.registration.sessionId) return blocked('仅原主会话可以登记办理结果');
    const current = items.get(finish?.id);
    if (!current?.claim || current.claim.operationKey !== finish.operationKey ||
        !Number.isSafeInteger(finish.sequence) || finish.sequence < 1 || !['completed', 'blocked'].includes(finish.outcome)) {
      return blocked('结果须关联原认领和实际沟通事件');
    }
    if (current.result) return current.result.sequence === finish.sequence && current.result.outcome === finish.outcome
      ? { status: 'settled', result: current.result } : blocked('原待办已有办理结果');
    try {
      const recorded = await read.readIssueContinuationResult(scope.registration, current.claim, finish.sequence);
      if (!recorded) return blocked('缺少原会话实际结果，答复须已读并关联原答复事件');
      current.result = { ...recorded, outcome: finish.outcome };
      invalidateWatch();
      return { status: 'settled', result: current.result };
    } catch { return blocked('暂无法回读实际结果'); }
  }));

  async function run() {
    while (!ended && mode !== 'closed') {
      if (!scope || mode !== 'active') {
        await condition(() => ended || mode === 'closed' || (scope !== undefined && mode === 'active'));
        continue;
      }
      const watching = new CancellationScope();
      watcher = watching;
      const version = revision;
      try {
        const current = await watching.run(() => watch.watchIssueContinuation(scope!, facts, wake));
        await exclusive(async () => {
          if (ended || mode !== 'active' || version !== revision) return;
          refresh(current);
          await dispatch();
        });
      } catch {
        if (!ended && version === revision) {
          facts = { ...facts, hold: '续办观察暂不可用，等待原 Worker 恢复' };
          await sleep('5 seconds');
        }
      } finally {
        if (watcher === watching) watcher = undefined;
      }
    }
  }

  async function settleTerminalCandidate(delivery: Delivery) {
    const pending = await exclusive(() => {
      if (!scope || mode === 'closed') return [];
      const eligible: Item[] = continuationItems(scope.plan, { delivery });
      const ids = eligible.filter(item => item.ready).map(item => item.id);
      if (ids.length) {
        scope = { ...scope, terminalDelivery: delivery };
        invalidateWatch();
        refresh({ delivery });
      }
      return ids;
    });
    if (pending.length) {
      await condition(() => mode === 'closed' || pending.every(id => Boolean(items.get(id)?.result)));
    }
  }

  return { run, status, settleTerminalCandidate, enrolled: () => Boolean(scope),
    end(terminalDelivery?: Delivery) {
      if (terminalDelivery) facts = { ...facts, delivery: terminalDelivery };
      ended = true;
      invalidateWatch();
    } };
}
