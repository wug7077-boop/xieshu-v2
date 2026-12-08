import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { resetAgentProfile } from '../src/control/agent-profiles.mjs';
import { shadowMigrateConfig } from '../src/control/config-migration.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { digest, grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repo = 'acme/first';
const otherRepo = 'acme/second';
const session = '10000000-0000-4000-8000-000000000001';
const session2 = '10000000-0000-4000-8000-000000000002';
const session3 = '10000000-0000-4000-8000-000000000003';

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'change-stream-'));
  const filename = path.join(home, 'registry.sqlite');
  const env = { ...process.env, XIESHU_COMMUNICATION_HOME: home, XIESHU_PROJECT_STATE: filename };
  const store = openProjectStore(filename);
  const writer = openProjectStore(filename);
  const sql = new DatabaseSync(filename);
  const local = communicationService(writer);
  for (const repository of [repo, otherRepo]) writer.put({state: 'active', profile: {repository}});
  const bind = (repository, issue, session) => local.bind({repository, issue, session}).threadId;
  const first = bind(repo, 1, session);
  const sibling = bind(repo, 2, session2);
  const foreign = bind(otherRepo, 3, session3);
  const service = communicationService(store);
  const server = await listenCommunication(service, {port: 0, pollIntervalMs: 5, heartbeatIntervalMs: 40});
  t.after(async () => {
    server.server.closeAllConnections();
    await server.close();
    store.close();
    writer.close();
    sql.close();
    await rm(home, {recursive: true, force: true});
  });
  const credential = (role, threadId, principalSession, repository = repo) => {
    grantAccess(writer, {role, repository, threadId, session: principalSession, api: server.url, env});
    return machineCredential(role, principalSession, env).token;
  };
  const message = (threadId, key) => local.message(threadId, {operationKey: key, text: key}, {role: 'source', principal: 'source'});
  const seq = () => sql.prepare('SELECT max(change_seq) AS seq FROM change_stream').get().seq;
  return {env, writer, sql, service, server, first, sibling, foreign, credential, message, seq};
}

async function subscribe(url, token, headers = {}) {
  const req = http.get(url, {headers: {authorization: 'Bearer ' + token, ...headers}});
  const [res] = await once(req, 'response');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
  const lines = createInterface({input: res, crlfDelay: Infinity})[Symbol.asyncIterator]();
  async function next() {
    const frame = {};
    for (;;) {
      const {value: line, done} = await lines.next();
      if (done) throw Error('连接在下一帧之前结束');
      if (!line && frame.event) return frame;
      if (line.startsWith('id: ')) frame.id = Number(line.slice(4));
      if (line.startsWith('event: ')) frame.event = line.slice(7);
      if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
    }
  }
  return {next, close: () => res.destroy(), res};
}

test('4330 reads trusted project CLI commits and resumes across threads using Last-Event-ID', {timeout: 15000}, async t => {
  const f = await fixture(t);
  const token = f.credential('reader');
  const start = f.seq();
  let polls = 0;
  const read = f.service.readChanges;
  f.service.readChanges = options => { polls++; return read(options); };
  const url = f.server.url + '/v1/events?repository=' + repo;
  const feed = await subscribe(url + '&afterSeq=' + start, token);
  await promisify(execFile)(process.execPath, ['bin/project.mjs', 'issue-policy', repo, 'required'], {env: f.env});
  const cli = await feed.next();
  assert.equal(cli.event, 'change');
  assert.equal(cli.id, f.seq());
  assert.equal(cli.data.changeSeq, cli.id);
  assert.equal(cli.data.entityKind, 'project');
  assert.equal(cli.data.repository, repo);
  assert.ok(cli.id > start);
  feed.close();

  const expected = [];
  for (const [id, key] of [[f.first, 'one'], [f.sibling, 'two'], [f.first, 'three']]) {
    f.message(id, key);
    expected.push(f.seq());
  }
  const disconnected = new Promise(resolve => f.server.server.prependOnceListener('request', (_req, res) => res.once('close', resolve)));
  const resumed = await subscribe(url + '&afterSeq=0', token, {'Last-Event-ID': String(cli.id)});
  for (const [i, threadId] of [f.first, f.sibling, f.first].entries()) {
    const frame = await resumed.next();
    assert.equal(frame.id, expected[i]);
    assert.equal(frame.data.threadId, threadId);
    assert.equal(frame.data.eventType, 'message.recorded');
  }
  resumed.close();
  await disconnected;
  const stopped = polls;
  f.sql.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; COMMIT');
  await delay(40);
  assert.equal(polls, stopped);
});

test('expired cursor receives an authorized snapshot then only changes after its watermark', {timeout: 10000}, async t => {
  const f = await fixture(t);
  const token = f.credential('reader', f.first);
  const url = f.server.url + '/v1/events';
  f.message(f.first, 'snapshot-visible');
  f.message(f.foreign, 'forbidden-other-repository');
  f.message(f.sibling, 'forbidden-other-thread');
  f.writer.pruneChanges(1);
  const watermark = f.seq();
  const feed = await subscribe(url, token);
  const {id, event, data} = await feed.next();
  assert.equal(event, 'snapshot');
  assert.equal(id, watermark);
  assert.equal(data.watermark, id);
  assert.match(JSON.stringify(data.snapshot), /snapshot-visible/);
  assert.doesNotMatch(JSON.stringify(data.snapshot), /forbidden-other|acme\/second/);
  f.message(f.sibling, 'forbidden-other-thread-live');
  f.message(f.foreign, 'forbidden-other-repository-live');
  f.message(f.first, 'visible-live');
  const change = await feed.next();
  assert.equal(change.event, 'change');
  assert.ok(change.id > watermark);
  assert.equal(change.id, f.seq());
  assert.equal(change.data.threadId, f.first);
  assert.match(JSON.stringify(change.data), /visible-live/);
  feed.close();
});

test('agent profile snapshots and deltas require workbench or operator scope', {timeout: 10000}, async t => {
  const f = await fixture(t);
  const scopes = ['global', 'repository:' + repo, 'repository:' + otherRepo, 'thread:' + f.first];
  const writeProfiles = effort => {
    for (const scope of scopes) f.writer.putAgentProfile({
      scope, role: scope.startsWith('thread:') ? 'observer' : 'worker', agent: 'codex', model: 'test-model', effort,
    });
  };
  writeProfiles('medium');
  f.writer.pruneChanges(1);
  const watermark = f.seq();
  const url = f.server.url + '/v1/events';
  const repoEvents = url + '?repository=' + repo;
  f.credential('operator', undefined, undefined, otherRepo);
  const cases = [
    [repoEvents, f.credential('reader'), undefined, []],
    [repoEvents, f.credential('source'), undefined, []],
    [url + '?threadId=' + f.first, f.credential('agent', f.first, session), {'x-xieshu-session': session}, []],
    [repoEvents, f.credential('workbench'), undefined, [scopes[1], scopes[3]]],
    [url, f.credential('operator'), undefined, scopes],
  ];
  const feeds = await Promise.all(cases.map(async ([endpoint, token, headers, expected]) => {
    const feed = await subscribe(endpoint, token, headers);
    const frame = await feed.next();
    assert.equal(frame.event, 'snapshot');
    assert.equal(frame.id, watermark);
    assert.deepEqual(frame.data.snapshot.agentProfiles.map(row => row.scope).sort(), expected.toSorted());
    return {feed, expected};
  }));
  writeProfiles('high');
  f.message(f.first, 'public-event-after-settings');
  const last = f.seq();
  await Promise.all(feeds.map(async ({feed, expected}) => {
    const seen = [];
    for (;;) {
      const frame = await feed.next();
      assert.equal(frame.event, 'change');
      if (frame.id === last) {
        assert.equal(frame.data.eventType, 'message.recorded');
        break;
      }
      assert.equal(frame.data.entityKind, 'agent-profile');
      assert.equal(frame.data.data.effort, 'high');
      seen.push(frame.data.data.scope);
    }
    assert.deepEqual(seen.sort(), expected.toSorted());
    feed.close();
  }));
});

test('events validates filters, cursor and credentials before sending SSE headers', {timeout: 10000}, async t => {
  const f = await fixture(t);
  const token = f.credential('reader', f.first);
  const agent = f.credential('agent', f.first, session);
  const repoReader = f.credential('workbench');
  const url = f.server.url + '/v1/events';
  const status = async (query, credential = token, headers = {}) => {
    const response = await fetch(url + query, {method: 'HEAD', headers: {authorization: 'Bearer ' + credential, ...headers}});
    return response.status;
  };
  assert.equal(await status('', 'wrong'), 401);
  assert.equal(await status('', agent, {'x-xieshu-session': session2}), 403);
  assert.equal(await status('?repository=' + otherRepo), 403);
  assert.equal(await status('?threadId=' + f.sibling), 403);
  assert.equal(await status('?threadId=' + f.foreign, repoReader), 403);
  assert.equal(await status('?repository=' + repo + '&threadId=' + f.foreign, repoReader), 403);
  assert.equal(await status('?threadId=' + f.first), 200);
  assert.equal(await status('?repository=' + repo), 403);
  assert.equal(await status('?repository=' + repo, repoReader), 200);
  for (const cursor of ['-1', '1.2', '1e2', '9007199254740992']) {
    assert.equal(await status('?afterSeq=' + cursor), 400);
  }
  assert.equal(await status('?afterSeq=0', token, {'Last-Event-ID': 'bad'}), 400);

  const feed = await subscribe(url + '?afterSeq=' + f.seq(), token);
  const ended = new Promise(resolve => feed.res.once('close', resolve));
  const key = digest(token);
  f.writer.putCommunicationGrant(key, {...f.writer.communicationGrant(key), scopes: []});
  f.message(f.first, 'after-revocation');
  await ended;
});

test('unfiltered delta and snapshot omit all history of a removed project', async t => {
  const f = await fixture(t);
  const token = f.credential('reader');
  grantAccess(f.writer, {role: 'reader', repository: otherRepo, api: f.server.url, env: f.env});
  const cursor = f.seq();
  f.message(f.first, 'removed-history');
  f.writer.put({state: 'removed', profile: {repository: repo}});
  f.message(f.foreign, 'still-visible');

  const url = f.server.url + '/v1/events?afterSeq=' + cursor;
  const delta = await subscribe(url, token);
  assert.equal((await delta.next()).id, f.seq());
  delta.close();

  f.writer.pruneChanges(0);
  const expired = await subscribe(url, token);
  const frame = await expired.next();
  assert.equal(frame.event, 'snapshot');
  assert.deepEqual(frame.data.snapshot.projects.map(project => project.repository), [otherRepo]);
  assert.match(JSON.stringify(frame.data.snapshot), /still-visible/);
  assert.doesNotMatch(JSON.stringify(frame.data.snapshot), /removed-history|acme\/first/);
  expired.close();
});

test('a scope narrowed atomically with a write before the page read also restricts that page', async t => {
  const f = await fixture(t);
  const token = f.credential('reader');
  const key = digest(token);
  const cursor = f.seq();
  const read = f.service.readChanges;
  f.service.readChanges = options => {
    f.service.readChanges = read;
    f.writer.transaction(() => {
      f.writer.putCommunicationGrant(key, {...f.writer.communicationGrant(key), scopes: [{repository: repo, threadId: f.first}]});
      f.message(f.sibling, 'after-scope-revocation');
      f.message(f.first, 'still-authorized');
    });
    return read(options);
  };
  const feed = await subscribe(f.server.url + '/v1/events?afterSeq=' + cursor, token);
  const frame = await feed.next();
  assert.equal(frame.data.threadId, f.first);
  assert.match(JSON.stringify(frame.data), /still-authorized/);
  feed.close();
});

test('server.close ends active SSE subscriptions without waiting for either client', {timeout: 3000}, async t => {
  const f = await fixture(t);
  const token = f.credential('reader');
  const url = f.server.url + '/v1/events?afterSeq=' + f.seq();
  const feeds = await Promise.all([subscribe(url, token), subscribe(url, token)]);
  const ended = feeds.map(({res}) => once(res, 'end'));
  await Promise.all([...ended, new Promise((resolve, reject) =>
    f.server.server.close(error => error ? reject(error) : resolve()))]);
});

test('shadow review backfills stay out of subscribed deltas and snapshots', {timeout: 10000}, async t => {
  const f = await fixture(t);
  const scope = 'repository:' + repo;
  f.writer.putFlowPlugin({id: 'issue-review', scope, enabled: true, agent: 'codex'});
  // Exercise an installed registry still using the old, unfiltered triggers.
  for (const verb of ['INSERT', 'UPDATE', 'DELETE']) {
    const row = verb === 'DELETE' ? 'OLD' : 'NEW';
    const name = 'stream_agent_profiles_' + verb;
    f.sql.exec(`DROP TRIGGER stream_project_config_${verb};
      CREATE TRIGGER stream_project_config_${verb} AFTER ${verb} ON project_config BEGIN
        INSERT INTO change_stream(repository,entity_kind,event_type,data)
        VALUES('${repo}','project-config','project-config.fixture','{}');
      END;
      DROP TRIGGER ${name};
      CREATE TRIGGER ${name} AFTER ${verb} ON agent_profiles BEGIN
        INSERT INTO change_stream(repository,entity_kind,event_type,data)
        VALUES('${repo}','agent-profile','agent-profile.fixture',${row}.data);
      END;`);
  }
  const token = f.credential('workbench');
  const url = f.server.url + '/v1/events?repository=' + repo;
  const cursor = f.seq();
  const delta = await subscribe(url + '&afterSeq=' + cursor, token);
  t.after(() => delta.close());
  const migration = shadowMigrateConfig(f.env.XIESHU_PROJECT_STATE);
  assert.equal(migration.status, 'ok', JSON.stringify(migration.conflicts));
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM agent_profiles WHERE role='review'").get().count, 1);
  assert.equal(f.seq(), cursor);
  f.writer.pruneChanges(1);
  const snapshot = await subscribe(url, token);
  t.after(() => snapshot.close());
  const frame = await snapshot.next();
  assert.equal(frame.event, 'snapshot');
  assert.deepEqual(frame.data.snapshot.agentProfiles, []);

  const explicit = {scope, role: 'review', agent: 'claude'};
  f.writer.putAgentProfile(explicit);
  const change = await delta.next();
  assert.equal(change.event, 'change');
  assert.equal(change.data.eventType, 'agent-profile.created');
  assert.deepEqual(change.data.data, explicit);
});

test('config subscriptions recover authorized metadata and filter deltas after a container is removed', {timeout: 10000}, async t => {
  const f = await fixture(t);
  f.writer.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
  const url = f.server.url + '/v1/events';
  f.credential('operator');
  f.credential('operator', undefined, undefined, otherRepo);
  const globalOperator = f.credential('operator', undefined, undefined, 'global');
  const repoWorkbench = f.credential('workbench');
  const repoReader = f.credential('reader');
  const updatedAt = '2026-11-01T00:00:00.000Z';
  const metadata = {schemaVersion: 1, revision: 1, updatedAt};
  const first = {expectedRevision: 0, updatedAt};
  const containerId = 'configured';
  const global = {repository: 'global', ...metadata, changedSections: ['orca']};
  const projects = [];
  const containers = [];
  f.writer.putGlobalConfig({set: {'orca.worktreeDisplayName': false}}, first);
  for (const repository of [repo, otherRepo]) {
    const {projectId} = f.writer.projectIdentity(repository);
    f.writer.putContainer({projectId, containerId, businessType: 'single-pr', name: containerId});
    f.writer.putProjectConfig(projectId, {set: {'review.dispatchEnabled': false}}, first);
    f.writer.putContainerConfigOverride(projectId, containerId,
      {set: {guardFloor: {deny: ['.github/workflows/', 'private/fixture-sentinel']}}}, first);
    projects.push({repository, projectId, ...metadata, changedSections: ['review']});
    containers.push({repository, projectId, containerId, ...metadata, changedSections: ['guardFloor']});
  }
  f.writer.pruneChanges(1);
  const watermark = f.seq();
  const feeds = await Promise.all([
    [globalOperator, [global], projects, containers],
    [repoWorkbench, [], projects.slice(0, 1), containers.slice(0, 1)],
    [repoReader, [], [], []],
  ].map(async ([token, globalConfigs, projectConfigs, containerConfigs]) => {
    const feed = await subscribe(url, token);
    t.after(() => feed.close());
    const frame = await feed.next();
    assert.equal(frame.event, 'snapshot');
    assert.equal(frame.id, watermark);
    const snapshot = frame.data.snapshot;
    assert.deepEqual(snapshot.globalConfigs, globalConfigs);
    const byRepository = (a, b) => a.repository.localeCompare(b.repository);
    assert.deepEqual(snapshot.projectConfigs.toSorted(byRepository), projectConfigs);
    assert.deepEqual(snapshot.containerConfigs.toSorted(byRepository), containerConfigs);
    return {feed, globalConfigs, containerConfigs};
  }));

  const globalUrl = url + '?repository=global';
  const denied = await fetch(globalUrl, {method: 'HEAD', headers: {authorization: 'Bearer ' + repoWorkbench}});
  assert.equal(denied.status, 403);
  const globalFeed = await subscribe(globalUrl, globalOperator);
  t.after(() => globalFeed.close());
  const globalSnapshot = (await globalFeed.next()).data.snapshot;
  assert.deepEqual(globalSnapshot.globalConfigs, [global]);
  assert.deepEqual(globalSnapshot.projectConfigs, []);
  assert.deepEqual(globalSnapshot.containerConfigs, []);
  f.writer.putGlobalConfig({unset: ['orca']}, {expectedRevision: 1, updatedAt});
  const globalChange = await globalFeed.next();
  assert.equal(globalChange.data.eventType, 'global-config.updated');
  assert.deepEqual(globalChange.data.data, {...global, revision: 2});
  for (const {projectId} of containers) f.writer.deleteContainer(projectId, containerId);
  f.message(f.first, 'public-event-after-config');
  const last = f.seq();
  await Promise.all(feeds.map(async ({feed, globalConfigs, containerConfigs}) => {
    const changes = [];
    for (;;) {
      const frame = await feed.next();
      assert.equal(frame.event, 'change');
      if (frame.id === last) {
        assert.equal(frame.data.eventType, 'message.recorded');
        break;
      }
      if (frame.data.entityKind.endsWith('-config')) changes.push([frame.data.eventType, frame.data.data]);
    }
    assert.deepEqual(changes, [
      ...globalConfigs.map(row => ['global-config.updated', {...row, revision: 2}]),
      ...containerConfigs.map(row => ['container-config.deleted', row]),
    ]);
  }));
});

function corruptReviewProfile(f) {
  f.sql.exec('DROP TRIGGER stream_agent_profiles_INSERT');
  f.sql.prepare('INSERT INTO agent_profiles VALUES(?,?,?)').run('repository:' + otherRepo, 'review', '{broken');
}

test('a corrupt legacy review profile can be reset through the role API', {timeout: 10000}, async t => {
  const f = await fixture(t);
  corruptReviewProfile(f);
  // Simulate a database carrying the previous shadow predicate on DELETE.
  f.sql.exec(`DROP TRIGGER stream_agent_profiles_DELETE;
    CREATE TRIGGER stream_agent_profiles_DELETE AFTER DELETE ON agent_profiles BEGIN
      SELECT json_extract(OLD.data,'$.shadowMigration');
    END;`);
  const reset = await resetAgentProfile({role: 'review', repository: otherRepo}, {filename: f.env.XIESHU_PROJECT_STATE});
  assert.equal(reset.override, null);
  assert.equal(f.writer.agentProfile('repository:' + otherRepo, 'review'), null);
});

test('a scoped profile snapshot ignores malformed rows belonging to another repository', {timeout: 10000}, async t => {
  const f = await fixture(t);
  const visible = {scope: 'repository:' + repo, role: 'review', agent: 'codex'};
  f.writer.putAgentProfile(visible);
  corruptReviewProfile(f);
  f.writer.pruneChanges(1);
  const url = f.server.url + '/v1/events?repository=' + repo;
  const feed = await subscribe(url, f.credential('workbench'));
  try {
    const frame = await feed.next();
    assert.equal(frame.event, 'snapshot');
    assert.deepEqual(frame.data.snapshot.agentProfiles, [visible]);
  } finally { feed.close(); }
});
