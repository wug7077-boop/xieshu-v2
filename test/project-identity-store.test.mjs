import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { projectLifecycle } from '../src/control/project-lifecycle.mjs';
import { backfillProjectIdentity, containerConfigMigrationKey, foreignKeyCheck, openProjectStore, singlePrPathFloor } from '../src/control/project-store.mjs';
import { communicationThreadId } from '../src/domain/communication.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const repo = 'acme/one';
const other = 'acme/two';
const defaultContainer = 'single-pr-default';
const project = repository => ({state: 'active', profile: {repository, baseBranch: 'main',
  workflow: 'check.yml', job: 'checks', allowedPaths: ['src']}});
const fk = {errcode: 787, message: /FOREIGN KEY constraint failed/};

function registry(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-identity-'));
  t.after(() => rmSync(dir, {force: true, recursive: true}));
  return path.join(dir, 'registry.sqlite');
}

function connect(t, connection) {
  t.after(() => connection.close());
  return connection;
}

test('旧两列登记库升级后原连接仍能重放，保存与回填保持身份稳定', t => {
  const filename = registry(t);
  const legacy = connect(t, new DatabaseSync(filename));
  legacy.exec('PRAGMA foreign_keys = ON; CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const replace = legacy.prepare('INSERT OR REPLACE INTO projects VALUES(?,?)');
  replace.run(repo, JSON.stringify(project(repo)));

  const store = connect(t, openProjectStore(filename));
  const {projectId} = store.projectIdentity(repo);
  assert.ok(projectId);
  assert.equal(store.container(projectId, defaultContainer).businessType, 'single-pr');
  assert.deepEqual(legacy.prepare('PRAGMA table_info(projects)').all().map(r => r.name), ['repository', 'data']);
  const paused = {...project(repo), state: 'paused'};
  replace.run(repo, JSON.stringify(paused));
  assert.deepEqual(store.get(repo), paused);
  store.save({...project(repo), projectId: 'replacement'});
  assert.equal(store.projectIdentity(repo).projectId, projectId);
  assert.equal(store.get(repo).state, 'active');

  // A project created by a process still running the old SQL appears on the next writable open.
  replace.run(other, JSON.stringify(project(other)));
  const upgraded = connect(t, openProjectStore(filename));
  const otherId = upgraded.projectIdentity(other).projectId;
  assert.notEqual(otherId, projectId);
  assert.equal(upgraded.container(otherId, defaultContainer).businessType, 'single-pr');

  legacy.exec(`CREATE TRIGGER fail_identity BEFORE INSERT ON project_identities
    WHEN NEW.repository='acme/rollback' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  assert.throws(() => store.save(project('acme/rollback')), /fixture failure/);
  assert.equal(store.get('acme/rollback'), null);
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('三级 RESTRICT 删除和错配外键均被拒绝，命名容器和按项目唯一的别名可读写', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const db = connect(t, new DatabaseSync(filename, {readOnly: true}));
  for (const name of [repo, other]) store.put(project(name));
  const {projectId} = store.projectIdentity(repo);
  const otherId = store.projectIdentity(other).projectId;
  const container = {projectId, containerId: 'review', businessType: 'single-pr', name: 'review'};
  const instance = {projectId, containerId: 'review', instanceId: 'one', externalRef: 'issue:2',
    legacyWorkflowId: 'flow', legacyThreadId: 'thread'};
  const binding = {projectId, containerId: 'review', instanceId: 'one', bindingId: 'local', resourceKind: 'pr', resourceKey: '41'};
  store.putContainer(container);
  store.putInstance(instance);
  store.putResourceBinding(binding);
  for (const table of ['containers', 'instances', 'resource_bindings']) {
    assert.ok(db.prepare(`PRAGMA foreign_key_list(${table})`).all().every(r => r.on_delete === 'RESTRICT'));
  }
  assert.throws(() => store.deleteProject(projectId), fk);
  assert.throws(() => store.deleteContainer(projectId, 'review'), fk);
  assert.throws(() => store.deleteInstance(projectId, 'review', 'one'), fk);
  assert.throws(() => store.putInstance({...instance, projectId: otherId}), fk);
  assert.throws(() => store.putResourceBinding({...binding, containerId: defaultContainer}), fk);
  assert.throws(() => store.putContainer({...container, containerId: 'duplicate'}), /UNIQUE/);
  assert.throws(() => store.putContainer({...container, state: 'closed'}), /CHECK/);
  assert.throws(() => store.putInstance({...instance, state: 'paused'}), /CHECK/);
  assert.throws(() => store.putInstance({...instance, instanceId: 'duplicate', legacyThreadId: null}), /UNIQUE/);
  assert.throws(() => store.putInstance({...instance, instanceId: 'duplicate', legacyWorkflowId: null}), /UNIQUE/);
  store.putInstance({...instance, projectId: otherId, containerId: defaultContainer});
  assert.equal(store.instanceByLegacyThreadId(otherId, 'thread').projectId, otherId);
  store.putContainer({...container, generation: 2, state: 'paused'});
  assert.equal(store.container(projectId, 'review').state, 'paused');
  store.putInstance({...instance, state: 'closed'});
  assert.equal(store.instance(projectId, 'review', 'one').state, 'closed');
  const tombstone = {...binding, entityKind: 'resource_binding', tombstoneId: 'cleanup', generation: 1, status: 'pending'};
  store.putLifecycleTombstone(tombstone);
  store.deleteResourceBinding('local');
  store.deleteInstance(projectId, 'review', 'one');
  store.deleteContainer(projectId, 'review');
  store.putLifecycleTombstone({...tombstone, status: 'completed'});
  assert.equal(store.lifecycleTombstone('cleanup').status, 'completed');
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('按需修复默认容器的业务类型和缺失的旧键索引', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  store.put(project(repo));
  const {projectId} = store.projectIdentity(repo);
  const db = connect(t, new DatabaseSync(filename));
  db.prepare("UPDATE containers SET business_type='review' WHERE project_id=? AND container_id=?")
    .run(projectId, defaultContainer);
  backfillProjectIdentity(filename);
  assert.equal(store.container(projectId, defaultContainer).businessType, 'single-pr');

  // Starting fully populated, remove only an index to isolate schema detection from data drift.
  const alias = db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='instances'
    AND sql LIKE '%WHERE legacy_workflow_id IS NOT NULL%'`).get();
  assert.ok(alias);
  db.exec(`DROP INDEX "${alias.name}"`);
  connect(t, openProjectStore(filename));
  assert.equal(db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(alias.name).sql, alias.sql);
  assert.deepEqual(foreignKeyCheck(filename), []);
});

test('另一连接持有 RESERVED 锁时默认模式可打开已回填的库并查询', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const op = {id: 'writer', workflowId: 'work', state: 'reserved', type: 'writer'};
  store.put(project(repo));
  store.putOperation(repo, op);
  store.backfillIdentities();
  const writer = connect(t, new DatabaseSync(filename));
  writer.exec('BEGIN IMMEDIATE');
  try {
    for (const options of [undefined, {readOnly: true}]) {
      const query = connect(t, openProjectStore(filename, options));
      assert.equal(query.foreignKeysEnabled(), true);
      assert.deepEqual(query.get(repo), project(repo));
      assert.deepEqual(query.operation(repo, op.id), op);
    }
  } finally { writer.exec('ROLLBACK'); }
});

for (const type of ['parallelSliceCollection', 'issueTaskIntake']) {
  for (const threadFirst of [true, false]) {
    test(`${type} 工单${threadFirst ? '先建线程' : '先建操作'}，中途回填后仍归入原实例`, t => {
      const filename = registry(t);
      const store = connect(t, openProjectStore(filename));
      store.put(project(repo));
      const {projectId} = store.projectIdentity(repo);
      const threadId = issueTaskId(repo, 300);
      const workflowId = threadId + '-intake';
      const putThread = () => store.putCommunicationThread({threadId, repository: repo, sessionId: 'session', issue: 300});
      const putOperation = () => store.putOperation(repo, {id: workflowId, workflowId, type, repository: repo, state: 'reserved'});
      const readThread = () => store.instanceByLegacyThreadId(projectId, threadId);
      const readWorkflow = () => store.instanceByLegacyWorkflowId(projectId, workflowId);
      (threadFirst ? putThread : putOperation)();
      store.backfillIdentities();
      const {instanceId} = (threadFirst ? readThread : readWorkflow)();
      (threadFirst ? putOperation : putThread)();
      const reopened = connect(t, openProjectStore(filename));
      assert.equal(readThread().instanceId, instanceId);
      assert.deepEqual(readWorkflow(), readThread());
      const db = connect(t, new DatabaseSync(filename, {readOnly: true}));
      const rows = () => db.prepare('SELECT * FROM instances').all();
      const before = rows();
      assert.equal(before.length, 1);
      reopened.backfillIdentities();
      reopened.backfillIdentities();
      assert.deepEqual(rows(), before);
      assert.deepEqual(reopened.foreignKeyCheck(), []);
    });
  }
}

test('同 workflow 所有 writer 共同决定状态，两个项目均可用原 workflow 反查', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const workflowId = 'explicit-task';
  const active = {id: 'a', workflowId, type: 'writer', state: 'reserved'};
  const done = {...active, id: 'b', state: 'done'};
  for (const [repository, writers] of [[repo, [done, active]], [other, [active, done]]]) {
    store.put(project(repository));
    for (const op of writers) store.putOperation(repository, op);
  }
  store.backfillIdentities();
  const byWorkflow = repository => store.instanceByLegacyWorkflowId(store.projectIdentity(repository).projectId, workflowId);
  for (const repository of [repo, other]) {
    assert.equal(byWorkflow(repository).state, 'active');
    assert.equal(byWorkflow(repository).projectId, store.projectIdentity(repository).projectId);
  }
  store.putOperation(repo, {...active, state: 'done'});
  // Opening sees a stale state even though every table, index and legacy alias already exists.
  const reopened = connect(t, openProjectStore(filename));
  assert.equal(byWorkflow(repo).state, 'closed');
  assert.equal(byWorkflow(other).state, 'active');
  reopened.putOperation(repo, active);
  reopened.backfillIdentities();
  assert.equal(byWorkflow(repo).state, 'active');
  assert.deepEqual(reopened.foreignKeyCheck(), []);
});

test('基础项目回填保持无默认容器，只读配置可以登记实例', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const profile = {repository: repo, baseBranch: 'main'};
  const {projectId} = store.save({profile});
  store.putOperation(repo, {id: 'old', type: 'writer'});
  backfillProjectIdentity(filename);
  assert.deepEqual(store.containers(projectId), []);
  store.save({profile: {...profile, containers: {'read-only': {}}}});
  backfillProjectIdentity(filename);
  assert.deepEqual(store.containers(projectId).map(c => c.containerId), ['read-only']);
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('独立切片 release-intake 保留全名，回填与同名任务线程归入同一实例', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const {projectId} = store.save(project(repo));
  const workflowId = 'release-intake';
  store.putOperation(repo, {id: workflowId, workflowId, type: 'parallelSliceCollection'});
  store.putCommunicationThread({threadId: workflowId, task: workflowId, repository: repo, sessionId: 'solo'});
  backfillProjectIdentity(filename);
  const instance = store.instanceByLegacyWorkflowId(projectId, workflowId);
  assert.equal(instance.externalRef, 'task:release-intake');
  assert.deepEqual(store.instanceByLegacyThreadId(projectId, workflowId), instance);
  assert.equal(store.instances(projectId, defaultContainer).length, 1);
});

test('后补工单入口在原事务归并 writer 与线程实例，并迁移资源归属', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const {projectId} = store.save(project(repo));
  const threadId = issueTaskId(repo, 302);
  const workflowId = threadId + '-intake';
  store.putOperation(repo, {id: 'writer', type: 'writer', workflowId});
  store.putCommunicationThread({repository: repo, threadId, issue: 302, sessionId: 'agent'});
  store.backfillIdentities();
  const writer = store.instanceByLegacyWorkflowId(projectId, workflowId);
  const thread = store.instanceByLegacyThreadId(projectId, threadId);
  assert.notEqual(thread.instanceId, writer.instanceId);
  store.putResourceBinding({...thread, bindingId: 'pr', resourceKind: 'pull', resourceKey: '42'});
  store.putOperation(repo, {id: 'intake', type: 'issueTaskIntake', workflowId});
  backfillProjectIdentity(filename);
  const merged = store.instanceByLegacyWorkflowId(projectId, workflowId);
  assert.deepEqual(merged, store.instanceByLegacyThreadId(projectId, threadId));
  assert.equal(store.resourceBinding('pr').instanceId, merged.instanceId);
  assert.deepEqual(store.instances(projectId, defaultContainer), [merged]);
  backfillProjectIdentity(filename);
  assert.deepEqual(store.instanceByLegacyThreadId(projectId, threadId), merged);
  assert.deepEqual(foreignKeyCheck(filename), []);
});

test('writer 实例的显式三元组线程在重开可写库后保留 legacy_thread_id', t => {
  const filename = registry(t);
  const store = openProjectStore(filename);
  const {projectId} = store.save(project(repo));
  const workflowId = 'release-writer';
  store.putOperation(repo, {id: 'writer', type: 'writer', workflowId});
  store.backfillIdentities();
  const writer = store.instanceByLegacyWorkflowId(projectId, workflowId);
  const thread = communicationThreadId(repo, {projectId, containerId: writer.containerId,
    instanceId: writer.instanceId, task: workflowId});
  const {threadId} = thread;
  store.putCommunicationThread({...thread, sessionId: 'agent'});
  assert.equal(store.instanceByLegacyWorkflowId(projectId, workflowId).legacyThreadId, threadId);
  store.close();

  const reopened = connect(t, openProjectStore(filename));
  const rebound = reopened.instanceByLegacyWorkflowId(projectId, workflowId);
  assert.equal(rebound.legacyThreadId, threadId);
  assert.deepEqual(reopened.instanceByLegacyThreadId(projectId, threadId), rebound);
});


test('同名的仓库作用域线程和旧进程补写的裸任务线程在重开后各保留归属', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const {projectId} = store.save(project(repo));
  const task = 'release-1';
  const subject = communicationThreadId(repo, {task});
  const scoped = {...subject, sessionId: 'new-agent'};
  store.putCommunicationThread(scoped);
  store.putOperation(repo, {id: 'writer', workflowId: task, type: 'writer'});
  backfillProjectIdentity(filename);
  const owner = store.instanceByLegacyThreadId(projectId, scoped.threadId);
  assert.deepEqual(store.instanceByLegacyWorkflowId(projectId, task), owner);

  const db = connect(t, new DatabaseSync(filename));
  const bare = {...scoped, threadId: task, sessionId: 'old-agent'};
  db.prepare('INSERT INTO communication_threads VALUES(?,?,?,?)').run(task, repo, bare.sessionId, JSON.stringify(bare));
  backfillProjectIdentity(filename);
  const old = store.instanceByLegacyThreadId(projectId, task);
  assert.equal(old.externalRef, 'task:release-1');
  assert.notEqual(old.instanceId, owner.instanceId);
  backfillProjectIdentity(filename);
  assert.deepEqual(store.instanceByLegacyWorkflowId(projectId, task), owner);
  assert.deepEqual(store.instanceByLegacyThreadId(projectId, task), old);
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('从旧库拆开误绑到 release 线程的独立切片，保留两个线程的反查', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const {projectId} = store.save(project(repo));
  const db = connect(t, new DatabaseSync(filename));
  const insert = db.prepare('INSERT INTO communication_threads VALUES(?,?,?,?)');
  for (const task of ['release', 'release-intake']) {
    insert.run(task, repo, task, JSON.stringify({repository: repo, threadId: task, task, sessionId: task}));
  }
  store.putOperation(repo, {id: 'release-intake', type: 'parallelSliceCollection'});
  // In 2.1 the thread-first legacy row got both the wrong alias and this primary key.
  store.putInstance({projectId, containerId: defaultContainer, instanceId: 'legacy-thread:release',
    legacyWorkflowId: 'release-intake', legacyThreadId: 'release', externalRef: 'task:release'});
  backfillProjectIdentity(filename);
  const release = store.instanceByLegacyThreadId(projectId, 'release');
  const intake = store.instanceByLegacyThreadId(projectId, 'release-intake');
  assert.equal(release.legacyWorkflowId, null);
  assert.equal(intake.legacyWorkflowId, 'release-intake');
  assert.notEqual(release.instanceId, intake.instanceId);
  backfillProjectIdentity(filename);
  assert.deepEqual(store.instanceByLegacyThreadId(projectId, 'release'), release);
  assert.deepEqual(store.instanceByLegacyWorkflowId(projectId, 'release-intake'), intake);
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('两个纯基础项目仅在独立任务出现时创建任务容器，兼容旧进程的裸任务线程', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const db = connect(t, new DatabaseSync(filename));
  const task = 'release-1';
  for (const repository of [repo, other]) {
    const {projectId} = store.save({profile: {repository, baseBranch: 'main'}});
    assert.deepEqual(store.containers(projectId), []);
    const subject = communicationThreadId(repository, {task});
    const thread = {...subject, sessionId: repository};
    // One active old process inserted a bare row, the other uses the new scoped key.
    if (repository === repo) {
      thread.threadId = task;
      db.prepare('INSERT INTO communication_threads VALUES(?,?,?,?)').run(task, repository, repository, JSON.stringify(thread));
      backfillProjectIdentity(filename);
    } else {
      store.putCommunicationThread(thread);
    }
    assert.deepEqual(store.containers(projectId).map(c => c.businessType), ['standalone-task']);
    const owner = store.instanceByLegacyThreadId(projectId, thread.threadId);
    assert.equal(owner.externalRef, 'task:release-1');
    store.save(project(repository));
    backfillProjectIdentity(filename);
    assert.deepEqual(store.instanceByLegacyThreadId(projectId, thread.threadId), owner);
  }
  assert.deepEqual(foreignKeyCheck(filename), []);
});

test('旧进程迟到的 intake 在重开时保留 draining writer 的工单线程并阻断归档', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const {projectId} = store.save(project(repo));
  const threadId = issueTaskId(repo, 304);
  store.putOperation(repo, {id: threadId, type: 'writer', state: 'reserved'});
  store.putCommunicationThread({repository: repo, threadId, issue: 304, sessionId: 'agent'});
  const writer = store.instanceByLegacyThreadId(projectId, threadId);
  const {generation} = store.beginInstanceDrain(writer);
  store.putOperation(repo, {id: threadId, type: 'writer', state: 'done'});

  const legacy = connect(t, new DatabaseSync(filename));
  const id = threadId + '-intake';
  legacy.prepare('INSERT INTO operations VALUES (?,?,?)').run(repo, id, JSON.stringify({id, type: 'issueTaskIntake', state: 'reserved'}));
  const reopened = connect(t, openProjectStore(filename));
  assert.equal(reopened.instanceByLegacyThreadId(projectId, threadId).instanceId, writer.instanceId);
  assert.deepEqual(reopened.completeInstanceTombstone(writer, generation), {
    tombstone: null, blockers: [{kind: 'operation', id}],
  });
  assert.equal(reopened.instanceByLegacyThreadId(projectId, threadId).state, 'draining');
});

test('显式配置跨保存、doctor、回填和重开保留，并按 revision 受控更新', async t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const {projectId} = store.save(project(repo));
  const settings = store.putProjectConfig(projectId, {set: {'review.dispatchEnabled': false}}, {expectedRevision: 0});
  const override = store.putContainerConfigOverride(projectId, defaultContainer,
    {set: {'candidates.dualCandidate': true}}, {expectedRevision: 0});
  assert.equal(settings.revision, 1);
  assert.equal(override.revision, 1);
  store.save({...store.get(repo), state: 'paused'});
  const health = {checkedAt: '2030-01-01T00:00:00Z', checks: []};
  const doctor = await projectLifecycle(store, {health: async () => health}).doctor(repo);
  assert.deepEqual(doctor.project.health, health);
  const db = connect(t, new DatabaseSync(filename));
  db.prepare("UPDATE containers SET config_json='{}' WHERE project_id=?").run(projectId);
  backfillProjectIdentity(filename);
  assert.ok(store.container(projectId, defaultContainer).config.allowedPaths);
  const reopened = connect(t, openProjectStore(filename));
  const {changed, ...settingsRow} = settings;
  assert.deepEqual(reopened.projectConfig(projectId), settingsRow);
  assert.equal(reopened.containerConfigOverride(projectId, defaultContainer).revision, override.revision);
  assert.deepEqual(reopened.containerConfigOverrides(projectId), [
    {containerId: defaultContainer, ...reopened.containerConfigOverride(projectId, defaultContainer)},
  ]);
  assert.deepEqual(reopened.containerConfigOverride(projectId, defaultContainer).document, override.document);
  assert.equal(reopened.configMigration(containerConfigMigrationKey).phase, 'retired');
  assert.throws(() => store.putProjectConfig(projectId, settings.document, {expectedRevision: 0}),
    {status: 409, code: 'config-revision-conflict'});
  const same = reopened.putProjectConfig(projectId, settings.document, {expectedRevision: 1});
  assert.deepEqual(same, {...settingsRow, changed: false});
  const cleared = reopened.putProjectConfig(projectId, {unset: ['review']}, {expectedRevision: 1});
  assert.equal(cleared.revision, 2);
  assert.deepEqual(cleared.document, {schemaVersion: 1});
  assert.equal(db.prepare('SELECT config_json FROM project_config WHERE project_id=?').get(projectId).config_json, '{}');
  assert.deepEqual(store.projectConfig(projectId).document, {schemaVersion: 1});
  assert.equal(store.projectConfig(projectId).revision, 2);
});

test('父层写入发现既有子容器覆盖与当前路径策略冲突时回滚', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const db = connect(t, new DatabaseSync(filename));
  const {projectId} = store.save(project(repo));
  store.putContainerConfigOverride(projectId, defaultContainer, {set: {guardFloor: {allow: ['src/a']}}},
    {expectedRevision: 0});
  const conflicting = {...store.get(repo), pathAllowlist: {enabled: true, paths: ['src/b']}};
  db.prepare('UPDATE projects SET data=? WHERE repository=?').run(JSON.stringify(conflicting), repo);
  assert.throws(() => store.putProjectConfig(projectId, {set: {'review.dispatchEnabled': false}}, {expectedRevision: 0}),
    {status: 422, code: 'config-child-conflict'});
  assert.equal(store.projectConfig(projectId).revision, 0);
  assert.deepEqual(store.containerConfigOverride(projectId, defaultContainer).document.guardFloor, {allow: ['src/a']});
});

test('删除所有者前清配置，外键拒绝时回滚配置与 change_stream，冻结阶段保留旧表', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const db = connect(t, new DatabaseSync(filename));
  const {projectId} = store.save(project(repo));
  store.putProjectConfig(projectId, {set: {'review.dispatchEnabled': false}}, {expectedRevision: 0});
  store.putContainerConfigOverride(projectId, defaultContainer, {set: {'review.dispatchEnabled': false}},
    {expectedRevision: 0});
  store.putInstance({projectId, containerId: defaultContainer, instanceId: 'active'});
  const events = () => db.prepare('SELECT COUNT(*) AS count, MAX(change_seq) AS latest FROM change_stream').get();
  const before = events();
  assert.throws(() => store.deleteProject(projectId), fk);
  assert.throws(() => store.deleteContainer(projectId, defaultContainer), fk);
  assert.deepEqual(events(), before);
  assert.equal(store.projectConfig(projectId).revision, 1);
  assert.equal(store.containerConfigOverride(projectId, defaultContainer).revision, 1);
  store.deleteInstance(projectId, defaultContainer, 'active');
  const scope = 'container:' + repo + ':' + defaultContainer;
  const archived = JSON.stringify({id: 'project-git-hooks', scope, enabled: false});
  db.exec('CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT)');
  db.prepare('INSERT INTO flow_plugins VALUES(?,?,?)').run('project-git-hooks', scope, archived);
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'cutover-frozen'});
  db.exec(`CREATE TRIGGER freeze_flow_plugins_DELETE BEFORE DELETE ON flow_plugins
    BEGIN SELECT RAISE(ABORT, 'flow_plugins_frozen'); END`);
  const reopened = connect(t, openProjectStore(filename));
  assert.equal(reopened.configMigration(containerConfigMigrationKey).phase, 'cutover-frozen');
  assert.equal(reopened.deleteContainer(projectId, defaultContainer), 1);
  assert.equal(reopened.containerConfigOverride(projectId, defaultContainer).revision, 0);
  assert.equal(db.prepare('SELECT data FROM flow_plugins').get().data, archived);
  assert.equal(reopened.deleteProject(projectId), 1);
  assert.equal(reopened.projectConfig(projectId).revision, 0);
  assert.equal(db.prepare('SELECT data FROM flow_plugins').get().data, archived);
  assert.deepEqual(reopened.foreignKeyCheck(), []);
});

test('authoritative paths use the explicit override, reject conflicting parent paths, and preserve the override on refresh', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const paths = {enabled: true, paths: ['src/a', 'src/b']};
  const {projectId} = store.save({...project(repo), pathAllowlist: paths});
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'cutover-frozen'});
  const {changed, ...override} = store.putContainerConfigOverride(projectId, defaultContainer,
    {set: {guardFloor: {allow: ['src/b']}}}, {expectedRevision: 0});
  assert.equal(changed, true);
  assert.deepEqual(singlePrPathFloor(store, store.get(repo)), {deny: ['.github/workflows/'], allow: ['src/b']});
  const before = store.get(repo);
  const watermark = store.readChanges().watermark;
  for (const change of [
    {pathAllowlist: {enabled: true, paths: ['src/a']}},
    {pathPolicy: {rules: [{path: 'src/b'}]}},
  ]) {
    assert.throws(() => store.save({...before, ...change}), error => {
      assert.equal(error.status, 422);
      assert.equal(error.code, 'config-child-conflict');
      assert.deepEqual(error.conflicts.map(({containerId, businessType, code}) => [containerId, businessType, code]),
        [[defaultContainer, 'single-pr', 'guard-floor-violation']]);
      return true;
    });
  }
  assert.deepEqual(store.get(repo), before);
  assert.equal(store.readChanges().watermark, watermark);
  assert.deepEqual(store.containerConfigOverride(projectId, defaultContainer), override);

  const profile = {...before.profile, guardFloor: {deny: ['.github/workflows/', 'private/']}};
  store.save({...before, profile, health: {state: 'ready'}});
  const config = store.container(projectId, defaultContainer).config;
  assert.deepEqual(config.guardFloor, profile.guardFloor);
  assert.deepEqual(singlePrPathFloor(store, store.get(repo)),
    {deny: ['.github/workflows/', 'private/'], allow: ['src/b']});

  // Force the identity repair to refresh the projection, then reopen after retirement.
  store.putContainer({projectId, containerId: defaultContainer, config: {
    ...config, guardFloor: {deny: ['.github/workflows/', 'private/', 'old-copy/']},
  }});
  store.backfillIdentities();
  assert.deepEqual(store.container(projectId, defaultContainer).config, config);
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'retired'});
  const db = connect(t, new DatabaseSync(filename));
  db.exec('UPDATE containers SET config_json = json_remove(config_json, \'$.guardFloor\')');
  const reopened = connect(t, openProjectStore(filename));
  assert.deepEqual(reopened.container(projectId, defaultContainer).config, config);
  assert.deepEqual(reopened.containerConfigOverride(projectId, defaultContainer), override);
  assert.deepEqual(singlePrPathFloor(reopened, reopened.get(repo)),
    {deny: ['.github/workflows/', 'private/'], allow: ['src/b']});

  reopened.putContainerConfigOverride(projectId, defaultContainer, {unset: ['guardFloor']}, {expectedRevision: 1});
  reopened.save({...before, health: {state: 'ready'}});
  assert.equal(singlePrPathFloor(reopened, reopened.get(repo)), undefined);
});

test('authoritative change snapshots skip the archive while old cursors retain authorized events', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const db = connect(t, new DatabaseSync(filename));
  for (const repository of [repo, other]) store.save(project(repository));
  const afterSeq = store.readChanges().watermark;
  const archived = db.prepare(`INSERT INTO change_stream
    (entity_kind, repository, event_type, data)
    VALUES('flow-plugin', ?, 'flow-plugin.updated', ?)`);
  for (const repository of [repo, other]) {
    archived.run(repository, JSON.stringify({enabled: false}));
  }
  store.pruneChanges(2);
  const permits = repository => repository === repo;
  const old = {afterSeq: 0, permits};
  const delta = store.readChanges({afterSeq, permits});
  assert.equal(delta.kind, 'delta');
  assert.deepEqual(delta.events.map(({entityKind, repository, data}) => [entityKind, repository, data.enabled]),
    [['flow-plugin', repo, false]]);
  const snapshot = store.readChanges(old);
  assert.equal(snapshot.kind, 'snapshot');
  assert.equal(Object.hasOwn(snapshot.snapshot, 'flowPlugins'), false);
  assert.deepEqual(snapshot.snapshot.projects.map(p => p.repository), [repo]);

  db.exec('DROP TRIGGER stream_projects_UPDATE');
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'retired'});
  const reopened = connect(t, openProjectStore(filename));
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='stream_projects_UPDATE'").get());
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name='flow_plugins' OR name GLOB 'stream_flow_plugins_*'").all(), []);
  assert.deepEqual(reopened.readChanges(old), snapshot);
});

test('after cutover a removed named container Git Hook declaration stays absent through compatibility refresh', t => {
  const filename = registry(t);
  const store = connect(t, openProjectStore(filename));
  const containerId = 'standalone-task';
  const {projectId} = store.save({state: 'active', profile: {repository: repo, baseBranch: 'main',
    containers: {[containerId]: {gitHooks: {installationRequested: false}}}}});
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'retired'});
  assert.deepEqual(store.gitHookDemand(repo).demanders, []);
  store.putContainer({...store.container(projectId, containerId), config: {}});
  const reopened = connect(t, openProjectStore(filename));
  reopened.save(reopened.get(repo));
  assert.equal(reopened.container(projectId, containerId).config.gitHooks, undefined);
  assert.deepEqual(reopened.gitHookDemand(repo).demanders, [{repository: repo, containerId}]);
});
