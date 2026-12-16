import assert from 'node:assert/strict';

// The trusted local runner creates one receipt per test file. This is not a CI receipt reader.
const kinds = new Set(['pass', 'fail', 'incomplete', 'ambiguous', 'skip', 'todo', 'unobserved']);
const hasEvent = status => !['ambiguous', 'unobserved'].includes(status);
const ran = status => ['pass', 'fail', 'incomplete'].includes(status);

function retests(baseline, current, findings) {
  const affected = new Set();
  for (const {code, id, file} of findings) {
    for (const catalog of [baseline, current]) {
      const changed = catalog.behaviors.filter(behavior =>
        code.startsWith('components-') ? behavior.componentIds.includes(id) :
          (code.startsWith('behaviors-') || code === 'unmapped-behavior') && behavior.id === id);
      for (const item of catalog.cases) {
        if (item.file === file || item.id === id || changed.some(row => item.behaviorIds.includes(row.id))) {
          affected.add(item.id);
        }
      }
    }
  }
  return [...affected];
}

export function reconcileProtection({baseline, current, binding, files, differences}) {
  const findings = [...differences];
  const expected = baseline.cases.map(item => item.id);
  const selected = current.cases.map(item => item.id);
  const discovered = binding.wholeFiles ? [] : null;
  const executed = [];
  const passed = [];
  const unavailable = (code, file) => ({
    expected, selected, discovered: null, executed: [], passed: [], retestIds: expected, verdict: 'unavailable',
    findings: [...findings, {code, ...(file && {file})}],
  });
  const groups = Map.groupBy(current.cases, item => item.file);
  // Full-file discovery also observes a removed ID against its last trusted selector.
  if (binding.wholeFiles) {
    for (const item of baseline.cases) {
      if (!selected.includes(item.id) && !groups.has(item.file)) groups.set(item.file, []);
    }
  }
  const results = new Map();
  const seen = new Set();
  const available = new Set();
  for (const row of files) {
    const {file} = row;
    if (!groups.has(file)) return unavailable('unexpected-shard');
    if (seen.has(file)) return unavailable('duplicate-shard', file);
    seen.add(file);
    if (row.runId !== binding.runId) return unavailable('stale-run', file);
    if (row.headSha !== binding.headSha) return unavailable('wrong-head', file);
    if (row.repository !== binding.repository || row.catalogDigest !== binding.catalogDigest ||
        row.baselineDigest !== binding.baselineDigest || row.node !== binding.node) return unavailable('wrong-context', file);
    if (row.interrupted || !Array.isArray(row.results) || typeof row.success !== 'boolean') {
      return unavailable('interrupted', file);
    }
    const planned = groups.get(file);
    if (binding.wholeFiles) {
      if (!Array.isArray(row.discovered)) return unavailable('missing-discovery', file);
      for (const id of row.discovered) {
        if (available.has(id) || !(planned.some(item => item.id === id) || baseline.cases.some(
          item => item.id === id && item.file === file && !selected.includes(id)))) return unavailable('invalid-discovery', file);
        available.add(id);
      }
    }
    for (const result of row.results) {
      const {id, status} = result;
      if (!planned.some(item => item.id === id) || results.has(id) || !kinds.has(status) ||
          (binding.wholeFiles && available.has(id) !== hasEvent(status)) ||
          (status === 'pass' && result.children?.some(child => child.status !== 'pass'))) {
        return unavailable('invalid-result', file);
      }
      results.set(id, {status,success:row.success});
    }
    if (!row.success) findings.push({code: 'file-failed', file});
    if (planned.length !== row.results.length) return unavailable('missing-result', file);
  }
  for (const file of groups.keys()) if (!seen.has(file)) return unavailable('missing-shard', file);
  for (const {id} of baseline.cases) {
    if (!selected.includes(id)) findings.push({code: 'not-selected', id});
    if (binding.wholeFiles && !available.has(id)) findings.push({code: 'not-discovered', id});
  }
  for (const id of new Set([...expected, ...selected])) {
    if (available.has(id)) discovered.push(id);
    const {status,success} = results.get(id) ?? {};
    if (!status) continue;
    if (ran(status)) executed.push(id);
    if (status !== 'pass') findings.push({code: 'result-' + status, id});
    else if (success && expected.includes(id)) passed.push(id);
  }
  const gap = findings.some(({code}) => ['cases-removed', 'case-remapped', 'source-missing', 'file-failed',
    'behaviors-removed', 'unmapped-behavior', 'not-selected', 'not-discovered'].includes(code) ||
      code.startsWith('result-'));
  return {expected, selected, discovered, executed, passed, findings, retestIds: retests(baseline, current, findings),
    verdict: gap ? 'gap' : findings.length ? 'review' : 'observed'};
}

export function includeExecutionSets(check, report) {
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, 'baseline-shadow');
  assert.ok(check.runId && check.headSha);
  const {scenario, ...saved} = check;
  for (const [key, expected] of Object.entries(saved)) assert.deepEqual(report[key], expected, scenario + ' ' + key);
  const {discovered, selected, executed} = report;
  const uniqueIds = rows => Array.isArray(rows) && new Set(rows).size === rows.length &&
    rows.every(id => check.expected.includes(id));
  assert.ok(uniqueIds(selected) && uniqueIds(executed));
  if (check.verdict === 'unavailable') {
    assert.equal(discovered, null);
    assert.equal(executed.length, 0);
  } else {
    assert.equal(report.wholeFiles, true);
    assert.ok(uniqueIds(discovered) && executed.every(id => selected.includes(id) && discovered.includes(id)));
  }
  assert.ok(check.passed.every(id => executed.includes(id)));
  return {...check, discovered, selected, executed};
}
