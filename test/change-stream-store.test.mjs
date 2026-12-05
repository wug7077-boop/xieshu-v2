import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';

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
