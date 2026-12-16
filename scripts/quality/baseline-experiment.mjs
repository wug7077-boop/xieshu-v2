// Replay controlled mutations in a disposable clone. No network or repository writes outside that clone.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { includeExecutionSets, reconcileProtection } from './baseline-coverage.mjs';

const {values: {expanded, summarize}} = parseArgs({options: {
  expanded: {type: 'boolean'}, summarize: {type: 'boolean'},
}});
if (summarize && !expanded) throw new Error('--summarize 仅用于 --expanded 的完整试验');

const repository = 'wug7077-boop/xieshu-v2';
const baselineSha = expanded ? '1b410dd930376a29141c7449652c0296c97fc64b' : '155d91526139a4dd5ed65286b66076f05bced901';
const digest = expanded ? '246ea055dd0f3db23b7a064363b2f1a1d97f75f5c75f108072b5f61a078bd4b1'
  : '0f19bc9cd066ec91ffdd3f05dac1ea6d4ca6e4ad93351aee00c68e032424147c';
const catalog = expanded ? 'scripts/quality/pilots/xieshu-protected.json' : 'scripts/quality/pilots/xieshu.json';
const source = fileURLToPath(new URL('../../', import.meta.url));
const out = path.join(source, '.xieshu/reports/engineering-quality', expanded ? 'baseline-expanded' : 'baseline');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'quality-baseline-'));
const candidate = path.join(tmp, 'candidate');
const env = {PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'};
const git = (...args) => execFileSync('git', args, {cwd: candidate, encoding: 'utf8', env}).trim();
const write = (name, value) => writeFileSync(path.join(out, name + '.json'), JSON.stringify(value, null, 2) + '\n');
const checks = [];
const scenarios = {
  control: ['observed'], removed: ['gap', 'cases-removed'], missing: ['gap', 'source-missing'],
  remapped: ['gap', 'case-remapped'], weakened: ['review', 'source-changed'], moved: ['review', 'case-modified'],
  'no-evidence': ['gap', 'result-unobserved'], 'invalid-source': ['unavailable', 'invalid-source'],
  ...(expanded ? {
    skipped: ['gap', 'result-skip'], incomplete: ['gap', 'result-incomplete'], failed: ['gap', 'result-fail'],
    'behavior-changed': ['review', 'behaviors-modified'], filtered: ['gap', 'not-selected'],
  } : {}),
};

const simulations = ['missing-shard', 'stale-run', 'wrong-head', 'interrupted'];

// Upgrade an existing complete summary only. Never reconstruct a round from loose files.
function saveSummary(summary) {
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.mode, 'baseline-experiment');
  assert.equal(summary.repository, repository);
  assert.equal(summary.baselineSha, baselineSha);
  if (expanded) {
    assert.deepEqual(summary.checks.map(row => row.scenario), [...Object.keys(scenarios), ...simulations]);
    assert.equal(new Set(summary.checks.map(row => row.runId)).size, summary.checks.length);
    summary.checks = summary.checks.map(check => {
      const {scenario} = check;
      const report = JSON.parse(readFileSync(path.join(out, scenario + '.json')));
      assert.equal(report.repository, repository);
      assert.equal(report.baselineSha, baselineSha);
      assert.equal(report.baselineDigest, scenario === 'invalid-source' ? '0'.repeat(64) : digest);
      assert.equal(report.verdict, scenarios[scenario]?.[0] ?? 'unavailable');
      assert.equal(report.simulation, simulations.includes(scenario) ? scenario : undefined);
      return includeExecutionSets(check, report);
    });
  }
  const temporary = path.join(out, 'summary-' + randomUUID() + '.tmp');
  writeFileSync(temporary, JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
  renameSync(temporary, path.join(out, 'summary.json'));
}

function mutate(scenario) {
  const manifest = path.join(candidate, catalog);
  const current = JSON.parse(readFileSync(manifest));
  const item = current.cases.find(row => row.id === 'wake.brief');
  const file = path.join(candidate, item.file);
  const code = readFileSync(file, 'utf8');
  const extra = current.cases.find(row => row.id === 'agent.models.contract');
  if (['skipped', 'failed', 'incomplete'].includes(scenario)) {
    const target = path.join(candidate, extra.file);
    const test = "test('" + extra.name + "', async t => {";
    const replacement = scenario === 'skipped' ? test.replace('test(', 'test.skip(')
      : test + (scenario === 'failed' ? "\n  assert.fail('injected regression');"
        : "\n  await t.test('check safety', {skip: true}, () => {});");
    writeFileSync(target, readFileSync(target, 'utf8').replace(test, replacement));
  } else if (scenario === 'filtered') {
    current.cases = current.cases.filter(row => row.id !== extra.id);
  } else if (scenario === 'behavior-changed') {
    current.behaviors.find(row => row.id === 'agent.models').expect = '读取可用模型选项。';
  } else if (scenario === 'missing') {
    git('rm', '-q', 'test/orca.test.mjs');
  } else if (scenario === 'removed') {
    const start = code.indexOf("test('" + item.name + "'");
    const end = code.indexOf("\ntest('", start + 1);
    assert.ok(start > 0 && end > start);
    writeFileSync(file, code.slice(0, start) + code.slice(end + 1));
    current.cases = current.cases.filter(row => row.id !== item.id);
    current.behaviors = current.behaviors.filter(row => row.id !== 'sender.pending');
  } else if (scenario === 'remapped') {
    item.behaviorIds = ['sender.expiry'];
  } else if (scenario === 'weakened') {
    writeFileSync(file, code.replace('assert.deepEqual(gateway.health(), before);', 'assert.ok(gateway.health());'));
  } else if (scenario === 'moved' || scenario === 'no-evidence') {
    const renamed = 'brief report collection retains the previous sender';
    writeFileSync(file, code.replace(item.name, renamed));
    if (scenario === 'moved') item.name = renamed;
  }
  if (['removed', 'remapped', 'moved', 'behavior-changed', 'filtered'].includes(scenario)) {
    writeFileSync(manifest, JSON.stringify(current, null, 2) + '\n');
  }
  if (!['control', 'invalid-source'].includes(scenario)) {
    git('commit', '-qam', scenario, '--author=Quality Trial <trial@example.invalid>');
  }
}

// Corrupt only copies of actual control receipts, never a candidate or the trusted pin.
function simulateEvidenceFaults(control) {
  const baseline = JSON.parse(git('show', baselineSha + ':' + catalog));
  const {node, pilotRunId, catalogDigest, baselineDigest, headSha} = control;
  const binding = {repository, node, runId: pilotRunId, headSha, catalogDigest, baselineDigest, wholeFiles: true};
  for (const scenario of simulations) {
    const files = structuredClone(control.files);
    if (scenario === 'missing-shard') files.pop();
    if (scenario === 'stale-run') files[0].runId = randomUUID();
    if (scenario === 'wrong-head') files[0].headSha = '0'.repeat(40);
    if (scenario === 'interrupted') files[0].interrupted = true;
    const result = reconcileProtection({baseline, current: baseline, binding, files, differences: []});
    assert.equal(result.verdict, 'unavailable');
    assert.equal(result.findings[0].code, scenario);
    assert.equal(result.passed.length, 0);
    const runId = randomUUID();
    write(scenario, {...control, ...result, runId, simulation: scenario, files});
    const {verdict, expected, passed, findings, retestIds} = result;
    checks.push({scenario, verdict, expected, passed, findings, headSha, runId, retestIds});
    console.log(scenario, verdict, '模拟文件回执故障');
  }
}

function runExperiment() {
  mkdirSync(out, {recursive: true});
  rmSync(path.join(out, 'summary.json'), {force: true});
  execFileSync('git', ['clone', '--quiet', '--local', '--no-hardlinks', '--no-checkout', source, candidate], {env});
  git('remote', 'set-url', 'origin', 'https://github.com/' + repository + '.git');
  git('config', 'user.name', 'Quality Trial');
  git('config', 'user.email', 'trial@example.invalid');
  const modules = path.join(candidate, 'node_modules');
  mkdirSync(path.join(modules, '@xieshu-v2'), {recursive: true});
  for (const name of readdirSync(path.join(source, 'node_modules'))) {
    const dependency = path.join(source, 'node_modules', name);
    // The hook-closure audit requires smol-toml to resolve within the checkout.
    if (name === 'smol-toml') cpSync(dependency, path.join(modules, name), {recursive: true});
    else if (name !== '@xieshu-v2') symlinkSync(dependency, path.join(modules, name));
  }
  git('checkout', '-q', '--detach', baselineSha);
  symlinkSync(path.join(candidate, 'src/domain'), path.join(modules, '@xieshu-v2/domain'));
  for (const name of readdirSync(path.join(candidate, 'packages'))) {
    symlinkSync(path.join(candidate, 'packages', name), path.join(modules, '@xieshu-v2', name));
  }
  let control;
  for (const [scenario, [verdict, code]] of Object.entries(scenarios)) {
    git('checkout', '-q', '--detach', baselineSha);
    mutate(scenario);
    const headSha = git('rev-parse', 'HEAD');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('baseline.mjs', import.meta.url)),
      '--repository', repository, '--source', source, '--base', baselineSha, '--catalog', catalog,
      '--digest', scenario === 'invalid-source' ? '0'.repeat(64) : digest, '--candidate', candidate, '--head', headSha,
      ...(expanded ? ['--whole-files'] : [])],
    {env, encoding: 'utf8'});
    assert.ok(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout);
    write(scenario, report);
    const {expected, passed, findings, runId, retestIds} = report;
    if (scenario === 'control') control = report;
    assert.equal(report.verdict, verdict, result.stdout);
    if (code) assert.ok(findings.some(item => item.code === code), result.stdout);
    const total = scenario === 'invalid-source' ? 0 : expanded ? 15 : 4;
    assert.equal(expected.length, total);
    const losses = {removed: 1, missing: expanded ? 2 : 1, 'no-evidence': 1, skipped: 1, failed: 1, incomplete: 1, filtered: 1};
    assert.equal(passed.length, total - (losses[scenario] ?? 0), result.stdout);
    if (scenario === 'filtered') {
      assert.ok(report.discovered.includes('agent.models.contract'));
      assert.ok(!report.selected.includes('agent.models.contract'));
    }
    if (expanded && scenario === 'control') {
      for (const key of ['discovered', 'selected', 'executed', 'passed']) assert.deepEqual(report[key], expected);
    }
    checks.push({scenario, verdict, expected, passed, findings, headSha, runId, retestIds});
    console.log(scenario, verdict, passed.length + '/' + expected.length);
  }
  if (expanded) simulateEvidenceFaults(control);
  saveSummary({schemaVersion: 1, mode: 'baseline-experiment', repository, baselineSha, checks});
}

try {
  if (summarize) saveSummary(JSON.parse(readFileSync(path.join(out, 'summary.json'))));
  else runExperiment();
} finally {
  rmSync(tmp, {recursive: true, force: true});
}
