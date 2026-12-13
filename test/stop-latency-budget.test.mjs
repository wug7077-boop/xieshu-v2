import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertStopLatencyBudget,
  COMMUNICATION_STOP_LATENCY_LIMIT_MS,
  evaluateCommunicationStopLatency,
  evaluateLocalStopLatency,
  LOCAL_STOP_LATENCY_LIMIT_MS,
  STOP_LATENCY_TARGET_MS,
} from './fixtures/stop-latency-budget.mjs';

test('local Stop budget: target 200ms, warn on (200, 300], fail strictly > 300ms without rounding', () => {
  assert.equal(STOP_LATENCY_TARGET_MS, 200);
  assert.equal(LOCAL_STOP_LATENCY_LIMIT_MS, 300);

  // <= 200ms passes silently with zero warnings (including just below and exact 200.0).
  for (const medianP95 of [0, 120.5, 199.99, 199.9999, 200, 200.0]) {
    const warnings = [];
    const result = assertStopLatencyBudget(
      evaluateLocalStopLatency({ medianP95, roundP95s: [100, 150, medianP95, 210, 220] }),
      { diagnostic: msg => warnings.push(msg) },
    );
    assert.equal(result.status, 'ok', `local Stop ${medianP95}ms should be ok`);
    assert.equal(result.actualMs, medianP95);
    assert.deepEqual(warnings, [], `local Stop ${medianP95}ms must not warn`);
  }

  // Strictly > 200ms and <= 300ms emits visible warning and passes (including tiny unrounded fractions like 200.000001 and exact 300).
  for (const medianP95 of [200.000001, 200.001, 200.01, 200.04, 245.6, 299.99, 300, 300.0]) {
    const warnings = [];
    const result = assertStopLatencyBudget(
      evaluateLocalStopLatency({ medianP95, roundP95s: [180, 195, medianP95, 310, 320] }),
      { diagnostic: msg => warnings.push(msg) },
    );
    assert.equal(result.status, 'warn', `local Stop ${medianP95}ms should warn`);
    assert.equal(result.actualMs, medianP95);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[性能告警\]/);
    assert.match(warnings[0], /local Stop/);
    assert.match(warnings[0], /200 ms/);
    assert.match(warnings[0], /300 ms/);
    if (medianP95 > 200 && medianP95 < 200.05) {
      assert.ok(
        !warnings[0].includes('实测 200.0 ms') && !warnings[0].includes('实测 200 ms'),
        `unrounded ${medianP95}ms must preserve exact direction in message: ${warnings[0]}`,
      );
      assert.ok(warnings[0].includes(`实测 ${String(medianP95)} ms`));
    }
  }

  // Strictly > 300ms fails with AssertionError (including tiny unrounded fractions like 300.000001 / 300.001 / 300.01 / 300.04).
  for (const medianP95 of [300.000001, 300.001, 300.01, 300.04, 300.1, 420.5]) {
    const warnings = [];
    assert.throws(
      () => assertStopLatencyBudget(
        evaluateLocalStopLatency({ medianP95, roundP95s: [250, 280, medianP95, 350, 380] }),
        { diagnostic: msg => warnings.push(msg) },
      ),
      err => {
        assert.match(err.message, /\[性能超限\]/);
        assert.match(err.message, /local Stop/);
        assert.match(err.message, /300 ms/);
        assert.match(err.message, /200 ms/);
        if (medianP95 > 300 && medianP95 < 300.05) {
          assert.ok(
            !err.message.includes('实测 300.0 ms') && !err.message.includes('实测 300 ms'),
            `unrounded ${medianP95}ms must preserve exact direction in message: ${err.message}`,
          );
          assert.ok(err.message.includes(`实测 ${String(medianP95)} ms`));
        }
        return true;
      },
      `local Stop ${medianP95}ms must fail`,
    );
    assert.deepEqual(warnings, []);
  }
});

test('communication Stop budget: target 200ms, warn on (200, 500], fail strictly > 500ms using max (never average)', () => {
  assert.equal(COMMUNICATION_STOP_LATENCY_LIMIT_MS, 500);

  // Both paths <= 200ms pass silently (including max strictly just below 200 and exact 200).
  for (const [parkedP95, runnableP95, expectedMax] of [
    [120, 150, 150],
    [199.99, 100, 199.99],
    [100, 199.99, 199.99],
    [199.99, 200, 200],
    [200, 199.99, 200],
    [200, 200, 200],
  ]) {
    const warnings = [];
    const result = assertStopLatencyBudget(
      evaluateCommunicationStopLatency({ parkedP95, runnableP95 }),
      { diagnostic: msg => warnings.push(msg) },
    );
    assert.equal(result.status, 'ok');
    assert.equal(result.actualMs, expectedMax);
    assert.deepEqual(warnings, []);
  }

  // Single-sided slowdown > 200ms and <= 500ms MUST warn even when average <= 200ms
  // (including max strictly just below 500 and exact 500).
  for (const [parkedP95, runnableP95, expectedMax] of [
    [200.000001, 100, 200.000001],
    [200.01, 100, 200.01], // avg 150.005 <= 200, max 200.01 > 200
    [100, 200.01, 200.01], // avg 150.005 <= 200, max 200.01 > 200
    [100, 260, 260],       // avg 180 <= 200, max 260 > 200
    [280, 110, 280],       // avg 195 <= 200, max 280 > 200
    [499.99, 100, 499.99], // max strictly just below 500
    [100, 499.99, 499.99],
    [120, 500, 500],       // exact upper limit 500 warns and passes
    [500, 120, 500],
    [499.99, 500.0, 500],
  ]) {
    const warnings = [];
    const result = assertStopLatencyBudget(
      evaluateCommunicationStopLatency({ parkedP95, runnableP95 }),
      { diagnostic: msg => warnings.push(msg) },
    );
    assert.equal(result.status, 'warn', `(${parkedP95}, ${runnableP95}) should warn`);
    assert.equal(result.actualMs, expectedMax);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[性能告警\]/);
    assert.match(warnings[0], /communication Stop/);
    assert.match(warnings[0], /放行 P95/);
    assert.match(warnings[0], /阻断 P95/);
    assert.match(warnings[0], /200 ms/);
    assert.match(warnings[0], /500 ms/);
    if (expectedMax > 200 && expectedMax < 200.05) {
      assert.ok(warnings[0].includes(`实测 ${String(expectedMax)} ms`));
    }
  }

  // Single-sided exceedance strictly > 500ms MUST fail even when average <= 500ms (and without rounding 500.000001 / 500.01 -> 500.0).
  for (const [parkedP95, runnableP95] of [
    [100, 500.000001],
    [500.000001, 100],
    [100, 500.001],
    [500.001, 100],
    [120, 500.01],
    [500.04, 120],
    [120, 550], // avg 335 <= 500, max 550 > 500
    [600, 620],
  ]) {
    const warnings = [];
    assert.throws(
      () => assertStopLatencyBudget(
        evaluateCommunicationStopLatency({ parkedP95, runnableP95 }),
        { diagnostic: msg => warnings.push(msg) },
      ),
      err => {
        assert.match(err.message, /\[性能超限\]/);
        assert.match(err.message, /communication Stop/);
        assert.match(err.message, /放行 P95/);
        assert.match(err.message, /阻断 P95/);
        assert.match(err.message, /500 ms/);
        assert.match(err.message, /200 ms/);
        const max = Math.max(parkedP95, runnableP95);
        if (max > 500 && max < 500.05) {
          assert.ok(
            !err.message.includes('实测 500.0 ms') && !err.message.includes('实测 500 ms'),
            `unrounded ${max}ms must preserve exact direction in message: ${err.message}`,
          );
          assert.ok(err.message.includes(`实测 ${String(max)} ms`));
        }
        return true;
      },
      `(${parkedP95}, ${runnableP95}) must fail`,
    );
    assert.deepEqual(warnings, []);
  }
});

test('invalid or negative latency statistics fail explicitly', () => {
  for (const bad of [Number.NaN, -0.01, -5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => assertStopLatencyBudget(evaluateLocalStopLatency({ medianP95: bad })), /统计值无效/);
    assert.throws(() => assertStopLatencyBudget(evaluateCommunicationStopLatency({ parkedP95: bad, runnableP95: 100 })), /统计值无效/);
    assert.throws(() => assertStopLatencyBudget(evaluateCommunicationStopLatency({ parkedP95: 100, runnableP95: bad })), /统计值无效/);
  }
});
