import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { acceptanceSubject, finishAcceptanceInstance } from '../src/business/acceptance/index.mjs';

const repository = 'acme/demo';

function database(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'change-stream-'));
  const filename = path.join(root, 'registry.sqlite');
  const sql = new DatabaseSync(filename);
  const store = openProjectStore(filename);
  t.after(() => {
    store.close();
    sql.close();
    rmSync(root, {recursive: true, force: true});
  });
  return {filename, store, sql};
}

test('acceptance close emits its report once and leaves earlier SSE frames unchanged', t => {
  const {filename, store, sql} = database(t);
  const {projectId} = store.save({profile: {repository, baseBranch: 'main', containers: {acceptance: {}}}, state: 'active'});
  const subject = acceptanceSubject(repository, projectId, 8);
  const {containerId, instanceId, threadId} = subject;
  // Model a registry with an existing 4.2 UPDATE trigger before the controller upgrade.
  sql.exec(`DROP TRIGGER stream_instances_UPDATE;
    CREATE TRIGGER stream_instances_UPDATE AFTER UPDATE ON instances BEGIN
      INSERT INTO change_stream(repository,project_id,container_id,instance_id,entity_kind,event_type,data)
        VALUES('acme/demo',NEW.project_id,NEW.container_id,NEW.instance_id,'instance','instance.updated',
          json_object('projectId',NEW.project_id,'containerId',NEW.container_id,'instanceId',NEW.instance_id,'state',NEW.state));
    END;`);
  store.putInstance({projectId, containerId, instanceId, legacyThreadId: threadId, externalRef: 'issue:8'});
  store.putCommunicationThread({...subject, sessionId: '22222222-2222-4222-8222-222222222222', boundAt: new Date().toISOString(), readSequence: 0});
  const first = communicationService(store).readChanges({repository});
  assert.ok(first.events.some(event => event.eventType === 'thread.bound'));
  assert.ok(first.events.some(event => event.eventType === 'instance.created'));

  const upgraded = openProjectStore(filename);
  t.after(() => upgraded.close());
  const report = {status: 'read-back', sequence: 5, eventId: 'accepted', operationKey: null};
  finishAcceptanceInstance(upgraded, subject, report);
  const service = communicationService(upgraded);
  const reread = service.readChanges({repository});
  assert.deepEqual(reread.events.filter(event => event.changeSeq <= first.watermark), first.events);
  const delta = service.readChanges({repository, afterSeq: first.watermark});
  assert.deepEqual(delta.events.map(event => [event.eventType, event.data.acceptanceReport]), [['instance.updated', report]]);
  assert.deepEqual(service.readChanges({repository, threadId, afterSeq: first.watermark}).events, delta.events);
  upgraded.putInstance({projectId, containerId, instanceId, externalRef: 'issue:8:verified'});
  const later = service.readChanges({repository, afterSeq: delta.watermark});
  assert.deepEqual(later.events.map(event => [event.eventType, event.data.acceptanceReport]), [['instance.updated', undefined]]);
  upgraded.pruneChanges(0);
  const {snapshot} = service.readChanges({repository});
  assert.deepEqual(snapshot.instances.find(instance => instance.instanceId === instanceId).acceptanceReport, report);
  assert.deepEqual(snapshot.threads.find(thread => thread.threadId === threadId).acceptanceReport, report);
});

test('an aborted short command rolls back the receipt, domain write and change sequence', t => {
  const {store} = database(t);
  const key = {scopeKey: repository, actorScope: 'cli', operationKey: 'save'};
  const command = {...key, commandType: 'project.save', payload: {state: 'active', profile: {repository}}};
  const apply = () => {
    store.save(command.payload);
    return {saved: true};
  };
  assert.throws(() => store.executeCommand(command, () => {
    apply();
    throw new Error('fixture interruption');
  }), /fixture interruption/);
  assert.equal(store.get(repository), null);
  assert.equal(store.commandReceipt(key), null);
  assert.deepEqual(store.readChanges({afterSeq: 0}).events, []);
  assert.deepEqual(store.executeCommand(command, apply), {saved: true});
  const committed = store.readChanges({afterSeq: 0});
  assert.ok(committed.events.length > 0);
  assert.deepEqual(store.executeCommand({...command, payload: {profile: {repository}, state: 'active'}},
    () => assert.fail('called twice')), {saved: true});
  assert.deepEqual(store.readChanges({afterSeq: committed.watermark}).events, []);
  assert.throws(() => store.executeCommand({...command, commandType: 'project.replace'}, apply),
    {status: 409, code: 'idempotency-payload-mismatch'});
});

test('a writer committing during snapshot authorization is visible after the snapshot watermark', t => {
  const {filename, store, sql} = database(t);
  store.save({profile: {repository}, state: 'active'});
  store.pruneChanges(0);
  const writer = openProjectStore(filename);
  t.after(() => writer.close());
  // WAL is confined to this fixture so both connections can interleave synchronously.
  sql.exec('PRAGMA journal_mode=WAL');
  const {projectId} = store.projectIdentity(repository);
  const container = {projectId, containerId: 'new-during-read', name: 'new-during-read', businessType: 'single-pr'};
  let wrote = false;
  const page = store.readChanges({afterSeq: 0, permits: repo => {
    if (!wrote) {
      writer.putContainer(container);
      wrote = true;
    }
    return repo === repository;
  }});
  assert.equal(wrote, true);
  assert.equal(page.kind, 'snapshot');
  assert.equal(JSON.stringify(page.snapshot).includes(container.containerId), false);
  const delta = store.readChanges({afterSeq: page.watermark});
  assert.equal(delta.kind, 'delta');
  assert.ok(delta.events.some(event => event.containerId === container.containerId));
  assert.ok(delta.events.every(event => event.changeSeq > page.watermark));
  writer.beginContainerDrain(container);
  assert.ok(store.readChanges({afterSeq: delta.watermark}).events.some(event => event.containerId === container.containerId));
});

test('an existing two-column project writer publishes only committed changes on its original connection', t => {
  const {store, sql} = database(t);
  const replace = sql.prepare('INSERT OR REPLACE INTO projects VALUES(?,?)');
  const save = state => replace.run(repository, JSON.stringify({state, profile: {repository}}));
  sql.exec('BEGIN IMMEDIATE');
  save('active');
  assert.deepEqual(store.readChanges().events, []);
  sql.exec('COMMIT');
  const created = store.readChanges();
  assert.deepEqual(created.events.map(event => [event.repository, event.data.state]), [[repository, 'active']]);
  sql.exec('BEGIN IMMEDIATE');
  save('paused');
  sql.exec('ROLLBACK');
  assert.deepEqual(store.readChanges({afterSeq: created.watermark}).events, []);
});

test('config triggers install on an existing registry and preserve captured ownership after deletion', t => {
  const {filename, store, sql} = database(t);
  const {projectId} = store.save({profile: {repository}, state: 'active'});
  const containerId = 'config-fixture';
  store.putContainer({projectId, containerId, businessType: 'single-pr', name: containerId});
  store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
  const before = store.readChanges();
  for (const table of ['global_config', 'project_config', 'container_config_overrides']) {
    for (const verb of ['INSERT', 'UPDATE', 'DELETE']) sql.exec(`DROP TRIGGER stream_${table}_${verb}`);
  }
  const upgraded = openProjectStore(filename);
  t.after(() => upgraded.close());
  const updatedAt = '2026-11-01T00:00:00.000Z';
  const first = {expectedRevision: 0, updatedAt};
  const globalPatch = {set: {'orca.worktreeDisplayName': false, 'interaction.operatorChannel': 'main-agent'}};
  const projectPatch = {set: {'review.dispatchEnabled': false}};
  const containerPatch = {set: {guardFloor: {deny: ['.github/workflows/', 'private/fixture-sentinel']}}};
  upgraded.putGlobalConfig(globalPatch, first);
  upgraded.putProjectConfig(projectId, projectPatch, first);
  upgraded.putContainerConfigOverride(projectId, containerId, containerPatch, first);
  const all = upgraded.readChanges();
  assert.deepEqual(all.events.slice(0, before.events.length), before.events);
  const metadata = {schemaVersion: 1, revision: 1, updatedAt};
  const globalEvent = {repository: 'global', ...metadata, changedSections: ['interaction', 'orca']};
  const projectEvent = {repository, projectId, ...metadata, changedSections: ['review']};
  const containerEvent = {repository, projectId, containerId, ...metadata, changedSections: ['guardFloor']};
  function eventView({entityKind, repository, projectId, containerId, threadId, eventType, data}) {
    return [entityKind, repository, projectId, containerId, threadId, eventType, data];
  }
  assert.deepEqual(all.events.slice(before.events.length).map(eventView), [
    ['global-config', 'global', null, null, null, 'global-config.created', globalEvent],
    ['project-config', repository, projectId, null, null, 'project-config.created', projectEvent],
    ['container-config', repository, projectId, containerId, null, 'container-config.created', containerEvent],
  ]);

  const current = {expectedRevision: 1, updatedAt};
  assert.equal(upgraded.putGlobalConfig(globalPatch, current).changed, false);
  assert.equal(upgraded.putProjectConfig(projectId, projectPatch, current).changed, false);
  assert.equal(upgraded.putContainerConfigOverride(projectId, containerId, containerPatch, current).changed, false);
  assert.deepEqual(upgraded.readChanges({afterSeq: all.watermark}), {kind: 'delta', watermark: all.watermark, events: []});
  upgraded.putGlobalConfig({unset: ['interaction']}, current);
  const updated = upgraded.readChanges({afterSeq: all.watermark});
  assert.deepEqual(updated.events.map(eventView), [
    ['global-config', 'global', null, null, null, 'global-config.updated',
      {...globalEvent, revision: 2, changedSections: ['interaction']}],
  ]);

  assert.equal(upgraded.deleteContainer(projectId, containerId), 1);
  assert.equal(upgraded.container(projectId, containerId), null);
  const permitted = upgraded.readChanges({afterSeq: before.watermark, permits: repo => repo === repository});
  assert.deepEqual(permitted.events.filter(event => event.entityKind === 'container-config').map(eventView), [
    ['container-config', repository, projectId, containerId, null, 'container-config.created', containerEvent],
    ['container-config', repository, projectId, containerId, null, 'container-config.deleted', containerEvent],
  ]);
  assert.deepEqual(upgraded.readChanges({afterSeq: before.watermark, permits: repo => repo === 'acme/foreign'}).events, []);
});
