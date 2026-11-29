import assert from 'node:assert/strict';
import test from 'node:test';
import { CHECK_INTERVAL_MS, CANDIDATE_INTERVAL_MS, WATCH_SLICE_MS, watchForChange } from '../src/control/activity-watch.mjs';

const candidate = { sha: 'a'.repeat(40), reportId: 'r1' };

// 用注入的时钟、休眠与心跳代替真实 Activity，只观察读取与心跳的次数。
function harness(reads, { sliceMs = 1_000, intervalMs = 100, abortOnSleep = false } = {}) {
  const seen = { reads: 0, heartbeats: 0, sleeps: 0 };
  let clock = 0;
  const controller = new AbortController();
  const watch = (prior, read = reads) => watchForChange(async () => { seen.reads += 1; return read(); }, prior, {
    intervalMs, sliceMs,
    heartbeat: () => { seen.heartbeats += 1; },
    signal: controller.signal,
    now: () => clock,
    sleep: async ms => {
      seen.sleeps += 1;
      assert.equal(ms, intervalMs);
      clock += ms;
      if (abortOnSleep) {
        // 与真实的 timers/promises 休眠一致：等待期间收到取消就中止。
        controller.abort();
        throw Object.assign(new Error('等待已取消'), { name: 'AbortError' });
      }
    },
  });
  return { seen, watch };
}

test('观察只在读到与先前值不同的结果时返回变化', async () => {
  const { seen, watch } = harness(async () => (seen.reads >= 3 ? candidate : null));
  assert.equal(await watch(null), true);
  assert.deepEqual(seen, { reads: 3, heartbeats: 3, sleeps: 2 });
});

test('一段时间内没有变化时按间隔读取并心跳，到期返回没有变化', async () => {
  const { seen, watch } = harness(async () => null, { sliceMs: 1_000, intervalMs: 100 });
  assert.equal(await watch(null), false);
  assert.deepEqual(seen, { reads: 11, heartbeats: 11, sleeps: 10 });
});

test('读取出错时立即返回，由 Workflow 自己再读一次并记下失败', async () => {
  const { seen, watch } = harness(async () => { throw new Error('变更路径超出受信任 allowlist'); });
  assert.equal(await watch(null), true);
  assert.deepEqual(seen, { reads: 1, heartbeats: 1, sleeps: 0 });
});

test('未传先前值时按空值比较，取消信号中断等待', async () => {
  const { seen, watch } = harness(async () => null, { abortOnSleep: true });
  await assert.rejects(watch(undefined), { name: 'AbortError' });
  assert.equal(seen.sleeps, 1);
});

test('观察时长不超过 Activity 的执行上限，读取间隔沿用原轮询间隔', () => {
  assert.ok(WATCH_SLICE_MS < 12 * 60_000);
  assert.deepEqual([CANDIDATE_INTERVAL_MS, CHECK_INTERVAL_MS], [5_000, 10_000]);
});
