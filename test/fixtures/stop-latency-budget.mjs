import assert from 'node:assert/strict';

export const STOP_LATENCY_TARGET_MS = 200;
export const LOCAL_STOP_LATENCY_LIMIT_MS = 300;
export const COMMUNICATION_STOP_LATENCY_LIMIT_MS = 500;

function formatMs(value, boundaries = []) {
  if (!Number.isFinite(value)) return String(value);
  const rounded1 = value.toFixed(1);
  // Avoid printing "200.0 ms" when an unrounded value like 200.000001 ms strictly exceeds 200 ms.
  const masksBoundary = boundaries.some(
    boundary => value !== boundary && rounded1 === boundary.toFixed(1),
  );
  return masksBoundary ? `${String(value)} ms` : `${rounded1} ms`;
}

export function evaluateStopLatencyBudget({ entry, actualMs, targetMs, limitMs, detail = '' }) {
  const boundaries = [targetMs, limitMs];
  const suffix = detail ? `（${detail}）` : '';
  const result = (status, message) => ({ status, entry, actualMs, targetMs, limitMs, message });

  if (!Number.isFinite(actualMs) || actualMs < 0) {
    return result('fail', `[性能超限] ${entry} 统计值无效 ${formatMs(actualMs, boundaries)}${suffix}；优化目标 ${targetMs} ms，验收上限 ${limitMs} ms`);
  }
  if (actualMs > limitMs) {
    return result('fail', `[性能超限] ${entry} 实测 ${formatMs(actualMs, boundaries)} 超过验收上限 ${limitMs} ms（优化目标 ${targetMs} ms）${suffix}`);
  }
  if (actualMs > targetMs) {
    return result('warn', `[性能告警] ${entry} 实测 ${formatMs(actualMs, boundaries)} 超过优化目标 ${targetMs} ms，未超过验收上限 ${limitMs} ms${suffix}`);
  }
  return result('ok', null);
}

export function evaluateLocalStopLatency({ medianP95, roundP95s }) {
  const boundaries = [STOP_LATENCY_TARGET_MS, LOCAL_STOP_LATENCY_LIMIT_MS];
  const detail = Array.isArray(roundP95s) && roundP95s.length
    ? `各轮 P95 ${roundP95s.map(ms => formatMs(ms, boundaries)).join(' / ')}`
    : '';
  return evaluateStopLatencyBudget({
    entry: 'local Stop（5 轮各 10 次 P95 中位数）',
    actualMs: medianP95,
    targetMs: STOP_LATENCY_TARGET_MS,
    limitMs: LOCAL_STOP_LATENCY_LIMIT_MS,
    detail,
  });
}

export function evaluateCommunicationStopLatency({ parkedP95, runnableP95 }) {
  const boundaries = [STOP_LATENCY_TARGET_MS, COMMUNICATION_STOP_LATENCY_LIMIT_MS];
  const detail = `放行 P95 ${formatMs(parkedP95, boundaries)}，阻断 P95 ${formatMs(runnableP95, boundaries)}`;
  const valid = Number.isFinite(parkedP95) && parkedP95 >= 0 &&
    Number.isFinite(runnableP95) && runnableP95 >= 0;
  return evaluateStopLatencyBudget({
    entry: 'communication Stop（放行/阻断各 30 次 P95 较大值）',
    actualMs: valid ? Math.max(parkedP95, runnableP95) : Number.NaN,
    targetMs: STOP_LATENCY_TARGET_MS,
    limitMs: COMMUNICATION_STOP_LATENCY_LIMIT_MS,
    detail,
  });
}

export function assertStopLatencyBudget(evaluation, { diagnostic } = {}) {
  if (evaluation.status === 'warn') {
    diagnostic?.(evaluation.message);
    return evaluation;
  }
  if (evaluation.status === 'fail') {
    assert.fail(evaluation.message);
  }
  return evaluation;
}
