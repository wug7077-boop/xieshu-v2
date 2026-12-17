import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCatalog } from '../packages/experiment-records/src/catalog.mjs';
import ExperimentRecords from '../packages/experiment-records/src/index.mjs';

const execFile = promisify(execFileCallback);
const sha = 'a'.repeat(40);
const id = '2026-01-02T03-04-05-000Z-run01';

function fixtureManifest(captureBytes, extra = {}) {
  return {
    formatVersion: 1,
    id,
    startedAt: '2026-01-02T03:04:05.000Z',
    status: 'passed',
    workflow: 'autoSinglePr',
    scenarioSet: ['publish-green', 'publish-repair'],
    revisions: { base: 'b'.repeat(40), candidate: sha },
    comparisons: { 'publish-repair': { status: 'changed', firstDifference: { index: 2, previous: { stage: 'inspectCandidate', outcome: 'failed' }, current: { stage: 'inspectCandidate', outcome: 'passed' } }, reason: 'repair path changed' } },
    sides: {
      base: { status: 'passed', commit: 'b'.repeat(40), scenarios: { 'publish-green': { scenario: 'publish-green', verdict: 'passed', phase: 'merged', errorKind: 'none', layerTrace: { layers: [{ name: 'workflow', result: 'passed' }] }, captureFile: 'base/run.json', captureSha256: createHash('sha256').update(captureBytes).digest('hex'), steps: [{ stage: 'publishCandidate', outcome: 'published', eventId: '8', scheduledEventId: '7', iteration: 1 }] } } },
      candidate: { status: 'passed', scenarios: {} },
    },
    ...extra,
  };
}

function captureBytes(extra = {}) {
  return Buffer.from(JSON.stringify({ scenario: 'publish-green', verdict: 'passed', state: { email: 'secret@example.test', path: '/private' }, history: { events: [
    { eventId: '7', eventTime: { seconds: '1767323045', nanos: 0 }, eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', activityTaskScheduledEventAttributes: { activityType: { name: 'publishCandidate' }, input: { payloads: [{ data: Buffer.from('secret').toString('base64') }] } } },
    { eventId: '8', eventTime: { seconds: '1767323046', nanos: 0 }, eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', activityTaskCompletedEventAttributes: { scheduledEventId: '7', result: { payloads: [{ data: Buffer.from(JSON.stringify({ verdict: 'passed', pr: 42, sha, checkUrl: 'https://github.com/acme/repo/actions/runs/2', email: 'secret@example.test' })).toString('base64') }] } } },
  ] }, adapterObservations: [{ kind: 'safe-adapter-observation', value: 'kept' }], ...extra }));
}

async function git(cwd, ...args) {
  return execFile('git', ['-C', cwd, ...args]);
}

async function setup({ archive = false } = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'experiment-catalog-'));
  const repository = path.join(temp, 'repo');
  const roots = [path.join(temp, 'reports')];
  const capture = captureBytes();
  const manifest = fixtureManifest(capture);
  await mkdir(repository);
  await git(repository, 'init', '-q');
  if (archive) {
    const archived = path.join(repository, 'runs', sha, '100-1');
    await mkdir(archived, { recursive: true });
    await writeFile(path.join(archived, 'manifest.json'), JSON.stringify(manifest));
    await git(repository, 'add', '.');
    await git(repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
    await git(repository, 'update-ref', 'refs/heads/experiment-history', 'HEAD');
  }
  await mkdir(path.join(roots[0], id, 'base'), { recursive: true });
  await writeFile(path.join(roots[0], id, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(roots[0], id, 'base', 'run.json'), capture);
  return { temp, repository, roots, capture, manifest, catalog: createCatalog({ roots, repository }) };
}

test('passes the recorded duplicate read to the local timeline projector', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  const key = 'publish-duplicate';
  const observation = { activityId: '6', completedEventId: '41', returnedSha: null };
  const capture = captureBytes({ scenario: key, duplicateReadObservation: observation });
  const manifest = fixtureManifest(capture);
  manifest.scenarioSet = [key];
  manifest.sides.base.scenarios = { [key]: { ...manifest.sides.base.scenarios['publish-green'], scenario: key } };
  const run = path.join(ctx.roots[0], id);
  await writeFile(path.join(run, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(run, 'base', 'run.json'), capture);
  const [row] = (await ctx.catalog.list()).runs;
  assert.deepEqual((await ctx.catalog.capture(row.key, 'base', key)).duplicateReadObservation, observation);
});

test('first V2 blocked capture is reprojected only with intact history and capture digest', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, {recursive: true, force: true}));
  const scenario = 'publish-ambiguous';
  const runId = 'fixture-original-run';
  const repository = 'example/fixture';
  const gate = {id: 'candidate-base', timing: 'pre-publish', kind: 'readonly'};
  const target = {repository, sha, baseSha: 'b'.repeat(40), pr: null, branch: 'trial/fixture', policyDigest: 'fixture', reportId: 'report-1'};
  const state = {engineVersion: 'v2', phase: 'publishing', verdict: 'block-for-human', reason: 'candidate-path-out-of-scope',
    gateId: 'candidate-base', sha, pr: null, publishedSequence: 5};
  const payload = value => ({payloads: [{metadata: {encoding: 'anNvbi9wbGFpbg=='}, data: Buffer.from(JSON.stringify(value)).toString('base64')}]});
  const event = (eventId, type, attrs, value) => ({
    eventId: String(eventId), eventType: 'EVENT_TYPE_' + type, [attrs + 'EventAttributes']: value,
  });
  const activity = (eventId, name, input, result) => [
    event(eventId, 'ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduled', {activityType: {name}, input: payload(input)}),
    event(eventId + 1, 'ACTIVITY_TASK_COMPLETED', 'activityTaskCompleted', {scheduledEventId: String(eventId), result: payload(result)}),
  ];
  const events = [
    event(1, 'WORKFLOW_EXECUTION_STARTED', 'workflowExecutionStarted', {workflowType: {name: 'deliveryCoreV2'}, originalExecutionRunId: runId,
      input: payload({engineVersion: 'v2', repository, workflowId: scenario, gateManifest: {entries: [gate], manifestDigest: 'fixture'}})}),
    ...activity(2, 'watchDeliveryTarget', {}, target),
    ...activity(4, 'evaluateGate', {gate, target, stage: 'pre-publish', manifestDigest: 'fixture', instanceId: runId, round: 1},
      {...target, verdict: state.verdict, evidenceId: 'scope'}),
    ...activity(6, 'publishTransitionEvent', {stream: scenario, epoch: runId, sequence: 5, kind: 'gate.evaluated', payload: {state}}, {sequence: 5}),
  ];
  const capture = {scenario, state, history: {events}, deliveryCore: {intents: [], transport: {github: [], git: []}, feedback: []}};
  const run = path.join(ctx.roots[0], id);
  const captured = path.join(run, 'base', 'run.json');
  const records = {catalog: ctx.catalog, read: ExperimentRecords.prototype.read, layers: ExperimentRecords.prototype.layers};
  async function save(value) {
    const bytes = Buffer.from(JSON.stringify(value));
    const manifest = fixtureManifest(bytes, {workflow: 'deliveryCoreV2', scenarioSet: [scenario]});
    const projection = {...manifest.sides.base.scenarios['publish-green'], scenario, phase: state.phase,
      steps: [{eventId: '5', stage: 'candidate-scope', outcome: 'block-for-human'}]};
    manifest.sides.base.scenarios = {[scenario]: projection};
    manifest.sides.candidate.scenarios = {[scenario]: projection};
    await Promise.all([writeFile(captured, bytes), writeFile(path.join(run, 'manifest.json'), JSON.stringify(manifest))]);
    return (await ctx.catalog.list()).runs[0].key;
  }
  const key = await save(capture);
  assert.equal((await records.read(key)).scenarioBehaviors[scenario], 'initial');
  const trace = await records.layers(key, 'base', scenario);
  assert.equal(trace.source, 'capture');
  assert.equal(trace.rows.find(row => row.eventId === '5').outcome, 'block-for-human');
  await writeFile(captured, JSON.stringify({...capture, tampered: true}));
  await assert.rejects(records.layers(key, 'base', scenario), /capture digest mismatch/);
  await assert.rejects(records.layers(await save({...capture, history: {events: events.slice(1)}}), 'base', scenario), /独立单 PR Run/);
  await assert.rejects(records.layers(await save({...capture, deliveryCore: {...capture.deliveryCore, scenarioVersion: 2}}), 'base', scenario), /外部写入次数/);
});

test('lists safe rows and reads local captured events after digest verification', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  await mkdir(path.join(ctx.roots[0], 'unrelated-empty-dir'));
  const result = await ctx.catalog.list();
  assert.equal(result.runs.length, 1);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.runs[0].source, 'local');
  assert.equal(result.runs[0].baseSubject, null);
  assert.equal(result.runs[0].candidateSubject, null);
  assert.match(result.runs[0].key, /^[a-f0-9]{32}$/);
  assert.equal(JSON.stringify(result).includes('secret@example.test'), false);
  const read = await ctx.catalog.read(result.runs[0].key);
  assert.equal(read.rawAvailable, true);
  assert.deepEqual(read.manifest.comparisons, ctx.manifest.comparisons);
  assert.deepEqual(read.manifest.revisions, ctx.manifest.revisions);
  assert.deepEqual(read.manifest.scenarioSet, ctx.manifest.scenarioSet);
  assert.equal(read.manifest.sides.base.commit, ctx.manifest.sides.base.commit);
  assert.equal(read.manifest.sides.base.scenarios['publish-green'].errorKind, 'none');
  assert.deepEqual(read.manifest.sides.base.scenarios['publish-green'].layerTrace, ctx.manifest.sides.base.scenarios['publish-green'].layerTrace);
  assert.equal(read.manifest.sides.base.scenarios['publish-green'].steps[0].iteration, 1);
  const raw = await ctx.catalog.capture(result.runs[0].key, 'base', 'publish-green');
  assert.equal(raw.state.email, 'secret@example.test');
  assert.equal(raw.history.events.length, 2);
  assert.deepEqual(raw.adapterObservations, [{ kind: 'safe-adapter-observation', value: 'kept' }]);
  const projected = await ctx.catalog.event(result.runs[0].key, 'base', 'publish-green', '8');
  assert.deepEqual(projected.event, {
    eventId: '8', eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
    eventTime: '2026-01-02T03:04:06.000Z', scheduledEventId: '7', verdict: 'passed', pr: 42,
    sha, checkUrl: 'https://github.com/acme/repo/actions/runs/2',
  });
  assert.equal(JSON.stringify(projected).includes('secret'), false);
});

test('rejects path-like keys and detects capture digest changes', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  await assert.rejects(ctx.catalog.read('../manifest.json'), { status: 404 });
  const [{ key }] = (await ctx.catalog.list()).runs;
  await writeFile(path.join(ctx.roots[0], id, 'base', 'run.json'), '{}');
  await assert.rejects(ctx.catalog.event(key, 'base', 'publish-green', '8'), { status: 409 });
});

test('uses the established key index until list explicitly refreshes it', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  const [{ key }] = (await ctx.catalog.list()).runs;
  await rm(path.join(ctx.roots[0], id, 'manifest.json'));
  assert.equal((await ctx.catalog.read(key)).manifest.id, id);
  assert.deepEqual((await ctx.catalog.list()).runs, []);
  await assert.rejects(ctx.catalog.read(key), { status: 404 });
});

test('coalesces archive/local duplicates in favor of captured local data', async t => {
  const ctx = await setup({ archive: true });
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  const result = await ctx.catalog.list();
  assert.equal(result.runs.length, 1);
  assert.equal(result.runs[0].source, 'local');
});

test('archive-only records remain readable without raw events', async t => {
  const ctx = await setup({ archive: true });
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  await rm(ctx.roots[0], { recursive: true, force: true });
  const [{ key, source }] = (await ctx.catalog.list()).runs;
  assert.equal(source, 'archive');
  assert.equal((await ctx.catalog.read(key)).rawAvailable, false);
  await assert.rejects(ctx.catalog.event(key, 'base', 'publish-green', '8'), { status: 404 });
});

test('accepts minimal archive manifests and supplies archive run-attempt id', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  await rm(path.join(ctx.repository, '.git'), { recursive: true, force: true });
  await mkdir(ctx.repository, { recursive: true });
  await git(ctx.repository, 'init', '-q');
  const archived = path.join(ctx.repository, 'runs', sha, '700-3');
  await mkdir(archived, { recursive: true });
  await writeFile(path.join(archived, 'manifest.json'), JSON.stringify({ status: 'incomparable', revisions: { candidate: sha }, reason: 'insufficient capture' }));
  await git(ctx.repository, 'add', '.');
  await git(ctx.repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'minimal');
  await git(ctx.repository, 'update-ref', 'refs/heads/experiment-history', 'HEAD');
  await rm(ctx.roots[0], { recursive: true, force: true });
  const [row] = (await ctx.catalog.list()).runs;
  assert.equal(row.id, '700-3');
  await git(ctx.repository, 'update-ref', '-d', 'refs/heads/experiment-history');
  const read = await ctx.catalog.read(row.key);
  assert.equal(read.manifest.reason, 'insufficient capture');
  assert.equal(read.manifest.id, '700-3');
  assert.deepEqual((await ctx.catalog.list()).runs, []);
  assert.equal(read.rawAvailable, false);
});

test('rejects side-directory symlinks that escape the run directory', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  const outside = path.join(ctx.temp, 'outside');
  await mkdir(outside);
  await rm(path.join(ctx.roots[0], id, 'base'), { recursive: true, force: true });
  await symlink(outside, path.join(ctx.roots[0], id, 'base'));
  const [{ key }] = (await ctx.catalog.list()).runs;
  await assert.rejects(ctx.catalog.event(key, 'base', 'publish-green', '8'), { status: 409 });
  await assert.rejects(ctx.catalog.capture(key, 'base', 'publish-green'), { status: 409 });
});

test('ignores manifest symlinks that escape the run directory', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  const manifestPath = path.join(ctx.roots[0], id, 'manifest.json');
  const externalManifest = path.join(ctx.temp, 'external-manifest.json');
  await writeFile(externalManifest, JSON.stringify(ctx.manifest));
  await rm(manifestPath);
  await symlink(externalManifest, manifestPath);
  const result = await ctx.catalog.list();
  assert.deepEqual(result.runs, []);
  assert.ok(result.warnings.includes('local-manifest-invalid'));
});

test('labels list rows with commit subjects and falls back to null when unavailable', async t => {
  const ctx = await setup();
  t.after(() => rm(ctx.temp, { recursive: true, force: true }));
  const commit = async (message, content) => {
    await writeFile(path.join(ctx.repository, 'note.txt'), content);
    await git(ctx.repository, 'add', '.');
    await git(ctx.repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', message);
    return (await git(ctx.repository, 'rev-parse', 'HEAD')).stdout.trim();
  };
  const base = await commit('基线：初始版本', '1');
  const candidate = await commit('候选：返修发布等待核对', '2');
  await writeFile(
    path.join(ctx.roots[0], id, 'manifest.json'),
    JSON.stringify(fixtureManifest(ctx.capture, { revisions: { base, candidate } })),
  );
  const [row] = (await ctx.catalog.list()).runs;
  assert.equal(row.baseSubject, '基线：初始版本');
  assert.equal(row.candidateSubject, '候选：返修发布等待核对');
  assert.equal(JSON.stringify(row).includes('secret@example.test'), false);
});

test('ignores missing roots and reports an empty archive cleanly', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'experiment-catalog-empty-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repository = path.join(temp, 'repo');
  await mkdir(repository);
  await git(repository, 'init', '-q');
  const catalog = createCatalog({ roots: [path.join(temp, 'missing')], repository });
  const result = await catalog.list();
  assert.deepEqual(result.runs, []);
});
