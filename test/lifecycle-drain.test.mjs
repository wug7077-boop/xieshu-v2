import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { drainContainer, drainInstance, resumeLifecycleTombstone } from '../src/control/lifecycle-drain.mjs';
import { admitProjectTask } from '../src/control/project-admission.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const profile = {repository: 'acme/drain', baseBranch: 'main', workflow: 'ci.yml', job: 'check', allowedPaths: ['src']};
const clear = {probeTemporal: async () => [], probeWriterClaims: async () => []};
const conflict = {status: 409};

function registry(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'lifecycle-drain-'));
  const filename = path.join(root, 'registry.sqlite');
  let store = openProjectStore(filename);
  function reopen() {
    store.close();
    store = openProjectStore(filename);
    return store;
  }
  t.after(() => { store.close(); rmSync(root, {recursive: true, force: true}); });
  store.put({profile, state: 'active', onboardPlan: 'registered', workflowBlob: 'ci'});
  const {projectId} = store.projectIdentity(profile.repository);
  const container = {projectId, containerId: 'single-pr-default'};
  const instance = {...container, instanceId: 'release'};
  const thread = {...instance, threadId: 'release-thread', sessionId: 'session', repository: profile.repository, task: 'release'};
  const binding = {...instance, bindingId: 'resource', resourceKind: 'workspace', resourceKey: 'checkout'};
  return {root, filename, store, reopen, container, instance, thread, binding};
}

function verifyBlocked(result, kind) {
  assert.equal(result.state, 'draining');
  assert.ok(result.blockers.some(blocker => blocker.kind === kind), JSON.stringify(result.blockers));
}

test('draining container rejects fresh and late reservations and scoped writes while another connection can write', async t => {
  const {filename, store, container, instance, thread, binding} = registry(t);
  store.putContainer({...container, state: 'paused'});
  store.putInstance(instance);
  const healthEntered = Promise.withResolvers();
  const healthRelease = Promise.withResolvers();
  const admit = (id, health) => admitProjectTask(profile, {id, type: 'writer', workflowId: id}, {filename, health});
  const late = admit('late', () => { healthEntered.resolve(); return healthRelease.promise; });
  await healthEntered.promise;
  const probing = Promise.withResolvers();
  const releaseProbe = Promise.withResolvers();
  const drain = drainContainer(store, container, {...clear, probeTemporal: () => {
    probing.resolve();
    return releaseProbe.promise;
  }});
  await probing.promise;
  try {
    const probe = new DatabaseSync(filename);
    try {
      probe.exec('PRAGMA busy_timeout=100; BEGIN IMMEDIATE; CREATE TABLE write_probe(id INTEGER); COMMIT');
    } finally { probe.close(); }
    const other = openProjectStore(filename);
    try {
      assert.equal(other.container(container.projectId, container.containerId).state, 'draining');
      await assert.rejects(admit('fresh', async () => ({checks: []})), conflict);
      healthRelease.resolve({checks: []});
      await assert.rejects(late, conflict);
      for (const id of ['fresh', 'late']) assert.equal(other.operation(profile.repository, id), null);
      assert.throws(() => other.putInstance({...instance, instanceId: 'new'}), conflict);
      assert.throws(() => other.putResourceBinding(binding), conflict);
      assert.throws(() => other.putCommunicationThread(thread), conflict);
      assert.throws(() => other.putCommunicationThread({repository: profile.repository, task: 'legacy',
        threadId: 'legacy', sessionId: 'legacy-session'}), conflict);
      assert.equal(other.resourceBinding(binding.bindingId), null);
      assert.equal(other.communicationThread(thread.threadId), null);
    } finally { other.close(); }
  } finally {
    healthRelease.resolve({checks: []});
    releaseProbe.resolve([]);
  }
  verifyBlocked(await drain, 'instance');
  const generation = store.container(container.projectId, container.containerId).generation;
  assert.equal(generation, 2);
  assert.equal(store.beginContainerDrain(container).generation, generation);
});

test('instance drain fences bindings and thread creation through draining and tombstone', async t => {
  const {store, instance, thread, binding} = registry(t);
  store.putInstance(instance);
  for (const state of ['draining', 'tombstone']) {
    const runs = state === 'draining' ? ['run'] : [];
    const result = await drainInstance(store, instance, {...clear, probeTemporal: async () => runs});
    assert.equal(result.state, state);
    assert.throws(() => store.putResourceBinding(binding), conflict);
    assert.throws(() => store.putCommunicationThread(thread), conflict);
    assert.equal(store.resourceBinding(binding.bindingId), null);
    assert.equal(store.communicationThread(thread.threadId), null);
  }
  assert.equal(store.putInstance({...instance, instanceId: 'sibling'}).state, 'active');
});

test('late writer reservation resolves the draining instance by workflow after a writable reopen', async t => {
  const {filename, store, reopen, instance} = registry(t);
  store.putInstance({...instance, legacyWorkflowId: 'flow'});
  store.putOperation(profile.repository, {id: 'earlier', workflowId: 'flow', type: 'writer', state: 'reserved'});
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const late = admitProjectTask(profile, {id: 'late', workflowId: 'flow', type: 'writer'},
    {filename, health: () => { entered.resolve(); return release.promise; }});
  await entered.promise;
  try {
    verifyBlocked(await drainInstance(store, instance, clear), 'operation');
    // Writable open re-runs the legacy writer backfill with an active operation.
    const reopened = reopen();
    assert.equal(reopened.instanceByLegacyWorkflowId(instance.projectId, 'flow').state, 'draining');
    release.resolve({checks: []});
    await assert.rejects(late, conflict);
    assert.equal(reopened.operation(profile.repository, 'late'), null);
  } finally { release.resolve({checks: []}); }
});

test('in-flight Temporal runs, a failed query and missing probe each keep container draining', async t => {
  const {store, container} = registry(t);
  for (const probeTemporal of [async () => [{runId: 'in-flight'}], async () => { throw Error('unreachable'); }, undefined]) {
    verifyBlocked(await drainContainer(store, container, {...clear, probeTemporal}), 'temporal');
    assert.equal(store.container(container.projectId, container.containerId).state, 'draining');
    assert.deepEqual(store.lifecycleTombstones(container.projectId), []);
  }
});

test('source Git writer claims block in each active phase and an unreadable claims DB fails closed', async t => {
  const {root, store, container} = registry(t);
  const repoPath = path.join(root, 'source');
  execFileSync('git', ['init', '-q', repoPath]);
  const options = {repoPath, probeTemporal: clear.probeTemporal};
  const claimsFile = path.join(repoPath, '.git', 'xieshu-v2', 'writer-claims.sqlite');
  verifyBlocked(await drainContainer(store, container, options), 'writer_claims');
  assert.equal(existsSync(claimsFile), false);
  mkdirSync(path.dirname(claimsFile), {recursive: true});
  writeFileSync(claimsFile, 'corrupt fixture');
  verifyBlocked(await drainContainer(store, container, options), 'writer_claims');
  assert.equal(readFileSync(claimsFile, 'utf8'), 'corrupt fixture');
  rmSync(claimsFile);
  const claims = await openWriterClaims(repoPath);
  const claim = {repository: profile.repository, workspaceIdentity: 'wt2:local:1', workflowId: 'release',
    sliceId: 'A', operationId: 'launch', scopeDigest: 'a'.repeat(64), gitDir: path.join(repoPath, '.git')};
  try {
    assert.equal(claims.acquire(claim).status, 'acquired');
    verifyBlocked(await drainContainer(store, container, options), 'writer_claims');
    assert.equal(claims.beginLaunch(claim).status, 'launch');
    verifyBlocked(await drainContainer(store, container, options), 'writer_claims');
    assert.equal(claims.confirmLaunch(claim, 'session').status, 'confirmed');
    verifyBlocked(await drainContainer(store, container, options), 'writer_claims');
    assert.deepEqual(store.lifecycleTombstones(container.projectId), []);
    assert.equal(claims.release(claim).status, 'released');
  } finally { claims.close(); }
  assert.equal((await drainContainer(store, container, options)).state, 'tombstone');
});

test('local operations, both kinds of wake and unreleased bindings each hold the instance in draining', async t => {
  const {store, container, instance, thread, binding} = registry(t);
  store.putInstance({...instance, legacyWorkflowId: 'flow'});
  store.putCommunicationThread(thread);
  const operation = {id: 'writer', workflowId: 'flow', type: 'writer', state: 'reserved'};
  store.putOperation(profile.repository, operation);
  verifyBlocked(await drainInstance(store, instance, clear), 'operation');
  store.putOperation(profile.repository, {...operation, state: 'done'});
  const wake = {threadId: thread.threadId, operationKey: 'wake', status: 'deferred'};
  store.putWakeOutbox(wake);
  verifyBlocked(await drainInstance(store, instance, clear), 'wake_outbox');
  store.putWakeOutbox({...wake, status: 'settled'});
  const message = {threadId: thread.threadId, eventId: 'event', done: false};
  store.putCommunicationMessageWake(message);
  verifyBlocked(await drainInstance(store, instance, clear), 'communication_message_wakes');
  store.putCommunicationMessageWake({...message, done: true});
  assert.deepEqual(store.lifecycleTombstones(container.projectId), []);
  assert.equal((await drainInstance(store, instance, clear)).state, 'tombstone');

  const sibling = {...instance, instanceId: 'sibling'};
  store.putInstance(sibling);
  store.putResourceBinding({...binding, ...sibling});
  verifyBlocked(await drainInstance(store, sibling, clear), 'resource_binding');
  assert.equal(store.resourceBinding(binding.bindingId).state, 'active');
  store.putResourceBinding({bindingId: binding.bindingId, state: 'released'});
  assert.equal((await drainInstance(store, sibling, clear)).state, 'tombstone');
});

test('same-generation final transaction rechecks local evidence and rejects a changed generation', async t => {
  const {filename, store, container} = registry(t);
  const operation = {id: 'late-from-old-process', type: 'writer', state: 'reserved'};
  const {generation} = store.beginContainerDrain(container);
  const other = openProjectStore(filename);
  try {
    assert.deepEqual(store.lifecycleBlockers(container), []);
    other.putOperation(profile.repository, operation);
    const {blockers, tombstone} = store.completeContainerTombstone(container, generation);
    assert.ok(blockers.some(b => b.kind === 'operation'));
    assert.equal(tombstone, null);
    other.putOperation(profile.repository, {...operation, state: 'done'});

    await assert.rejects(drainContainer(store, container, {...clear, probeTemporal: async () => {
      const db = new DatabaseSync(filename);
      try { db.prepare('UPDATE containers SET generation=generation+1 WHERE project_id=? AND container_id=?')
        .run(container.projectId, container.containerId); }
      finally { db.close(); }
      return [];
    }}), conflict);
  } finally { other.close(); }
  assert.deepEqual(store.lifecycleTombstones(container.projectId), []);
  assert.equal(store.container(container.projectId, container.containerId).state, 'draining');
});

test('draining scope allows read receipts, fences a new session binding and sees wakes from a legacy connection', t => {
  const {filename, store, container, instance, thread} = registry(t);
  store.putInstance(instance);
  store.putCommunicationThread(thread);
  const {generation} = store.beginContainerDrain(container);
  store.putCommunicationThread({...thread, readSequence: 3});
  assert.equal(store.communicationThread(thread.threadId).readSequence, 3);
  assert.throws(() => store.putCommunicationThread({...thread, sessionId: 'replacement'}), conflict);
  assert.equal(store.communicationThread(thread.threadId).sessionId, thread.sessionId);

  const legacy = new DatabaseSync(filename);
  const raw = {repository: profile.repository, task: 'bare', threadId: 'bare', sessionId: 'legacy'};
  const wake = {...raw, operationKey: 'late', status: 'deferred'};
  try {
    legacy.prepare('INSERT INTO communication_threads VALUES(?,?,?,?)')
      .run(raw.threadId, raw.repository, raw.sessionId, JSON.stringify(raw));
    legacy.prepare('INSERT INTO wake_outbox VALUES(?,?,?,?)')
      .run(raw.threadId, wake.operationKey, wake.status, JSON.stringify(wake));
    const {blockers, tombstone} = store.completeContainerTombstone(container, generation);
    assert.ok(blockers.some(row => row.kind === 'wake_outbox' && row.id === 'late'), JSON.stringify(blockers));
    assert.equal(tombstone, null);
  } finally { legacy.close(); }
});

test('pending tombstone survives a cleanup failure and writable reopen, preserving shared resources', async t => {
  const {root, filename, store, reopen, container, instance, thread, binding} = registry(t);
  const repoPath = path.join(root, 'source');
  execFileSync('git', ['init', '-q', repoPath]);
  (await openWriterClaims(repoPath)).close();
  const head = path.join(repoPath, '.git', 'HEAD');
  const claims = path.join(repoPath, '.git', 'xieshu-v2', 'writer-claims.sqlite');
  const queue = path.join(root, 'temporal-queue');
  const session = path.join(root, 'orca-session');
  for (const filename of [queue, session]) writeFileSync(filename, 'shared');
  const snapshots = [head, claims, queue, session].map(filename => [filename, readFileSync(filename)]);
  store.putInstance({...instance, state: 'closed'});
  const options = {repoPath, probeTemporal: clear.probeTemporal};
  const metadata = path.join(root, 'managed-metadata');
  writeFileSync(metadata, 'owned');
  const attempted = [];
  const cleanup = async tombstone => {
    assert.equal(tombstone.status, 'pending');
    attempted.push(tombstone.tombstoneId);
    rmSync(metadata, {force: true});
    if (attempted.length === 1) throw Error('cleanup interrupted');
  };
  await assert.rejects(drainContainer(store, container, {...options, cleanup}), /cleanup interrupted/);
  assert.equal(existsSync(metadata), false);

  const restarted = reopen();
  const [pending] = restarted.lifecycleTombstones(container.projectId);
  const cleanupId = pending.tombstoneId;
  assert.deepEqual(attempted, [cleanupId]);
  assert.equal(pending.status, 'pending');
  await assert.rejects(resumeLifecycleTombstone(restarted, cleanupId));
  assert.equal(restarted.lifecycleTombstone(cleanupId).status, 'pending');
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await resumeLifecycleTombstone(restarted, cleanupId, {cleanup});
    assert.equal(result.state, 'tombstone');
  }
  assert.deepEqual(attempted, [cleanupId, cleanupId]);
  assert.deepEqual(restarted.lifecycleTombstones(container.projectId).map(r => r.status), ['completed']);
  assert.throws(() => restarted.putInstance({...instance, instanceId: 'late'}), conflict);
  assert.throws(() => restarted.putResourceBinding(binding), conflict);
  assert.throws(() => restarted.putCommunicationThread(thread), conflict);
  await assert.rejects(admitProjectTask(profile, {id: 'late', type: 'writer'}, {filename}), conflict);
  for (const [filename, content] of snapshots) assert.deepEqual(readFileSync(filename), content);
  assert.equal(restarted.container(container.projectId, container.containerId).state, 'tombstone');
  assert.deepEqual(restarted.foreignKeyCheck(), []);
});
