import { Context } from '@temporalio/activity';
import { setTimeout as delay } from 'node:timers/promises';

/** 一次空闲观察的最长时间；Activity 的 startToClose 超时须长于它。 */
export const WATCH_SLICE_MS = 5 * 60_000;
export const CANDIDATE_INTERVAL_MS = 5_000;
export const CHECK_INTERVAL_MS = 10_000;

/**
 * 在 Activity 内等到一次读取与其先前值不同。未变化的整段时间只向工作流历史写入一组事件，
 * 不再按轮询次数增长。读取出错时继续等，与工作流原先的一次性读取一样不当成结论。
 * 返回 true 表示读到变化，false 表示这一段时间内没有变化。
 */
export async function watchForChange(read, prior, { intervalMs, sliceMs = WATCH_SLICE_MS,
  heartbeat = () => Context.current().heartbeat(), signal = Context.current().cancellationSignal,
  sleep = delay, now = Date.now } = {}) {
  const before = JSON.stringify(prior ?? null);
  const deadline = now() + sliceMs;
  for (;;) {
    heartbeat();
    let current;
    try { current = await read(); } catch { /* 暂时读不到不构成变化 */ }
    if (current !== undefined && JSON.stringify(current) !== before) return true;
    if (now() >= deadline) return false;
    await sleep(intervalMs, undefined, { signal });
  }
}
