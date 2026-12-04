import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readHookRegistry } from '../src/control/hook-registry-read.mjs';
import { backfillProjectIdentity, foreignKeyCheck, openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const repository = 'acme/one';
const project = {state: 'active', profile: {
  repository, baseBranch: 'main', workflow: 'check.yml', job: 'checks', allowedPaths: ['src'],
}};
const defaultContainer = 'single-pr-default';

function registryPath(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-identity-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return path.join(dir, 'registry.sqlite');
}

function createLegacyRegistry(filename) {
  const threadId = issueTaskId(repository, 298);
  const workflowId = threadId + '-intake';
  const intake = {id: workflowId, workflowId, type: 'issueTaskIntake', repository, state: 'reserved',
    intakeRequest: {workflowId: threadId, issue: 298, repository}};
  const writer = {id: 'write-1', workflowId: 'write-1', type: 'writer', repository, state: 'done'};
  const thread = {threadId, issue: 298, task: null, repository, sessionId: 'session-298'};
  const standalone = {threadId: issueTaskId(repository, 55), issue: 55, task: null, repository, sessionId: 'session-55'};
  // Use the on-disk columns and constraints from the pre-identity registry.
  const db = new DatabaseSync(filename);
  try {
    db.exec(`
      CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE operations(repository TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(repository,id));
      CREATE TABLE communication_threads(thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
        session_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO projects VALUES(?,?)').run(repository, JSON.stringify(project));
    for (const row of [intake, writer, {...writer, id: 'other-op', workflowId: 'other-op', repository: 'acme/gone'}]) {
      db.prepare('INSERT INTO operations VALUES(?,?,?)').run(row.repository, row.id, JSON.stringify(row));
    }
    for (const row of [thread, standalone, {...thread, threadId: 'other-thread', repository: 'acme/gone', sessionId: 'gone'}]) {
      db.prepare('INSERT INTO communication_threads VALUES(?,?,?,?)')
        .run(row.threadId, row.repository, row.sessionId, JSON.stringify(row));
    }
  } finally { db.close(); }
  return {intake, writer, thread, standalone};
}

test('旧登记库升级、重复回填与只读打开保持身份及旧查询结果', t => {
  const filename = registryPath(t);
  const {intake, writer, thread, standalone} = createLegacyRegistry(filename);
  const secondCopy = registryPath(t);
  copyFileSync(filename, secondCopy);
  const oldReader = openProjectStore(filename, {readOnly: true});
  try {
    assert.equal(oldReader.foreignKeysEnabled(), true);
    assert.deepEqual(oldReader.get(repository), project);
    assert.deepEqual(oldReader.communicationThread(thread.threadId), thread);
  } finally { oldReader.close(); }

  const hookState = () => readHookRegistry(filename, repository, 'agent-pretool-guard');
  assert.deepEqual(hookState(), {status: 'ok', value: {registered: true, pluginEnabled: true}});
  const store = openProjectStore(filename);
  let projectId;
  let snapshot;
  const rows = reader => ({
    project: reader.projectById(projectId),
    containers: reader.containers(projectId),
    instances: reader.instances(projectId, defaultContainer),
  });
  try {
    projectId = store.projectByRepository(repository.toUpperCase()).projectId;
    assert.ok(projectId);
    assert.deepEqual(store.get(repository), project);
    assert.deepEqual(store.projects(), [project]);
    assert.deepEqual(store.operation(repository, intake.id), intake);
    assert.deepEqual(store.communicationThreadBySession(thread.sessionId), thread);
    assert.deepEqual(hookState(), {status: 'ok', value: {registered: true, pluginEnabled: true}});
    snapshot = rows(store);
    assert.deepEqual(snapshot.project, {...project, projectId});
    assert.equal(snapshot.containers.length, 1);
    const [container] = snapshot.containers;
    assert.equal(container.containerId, defaultContainer);
    assert.equal(container.businessType, 'single-pr');
    for (const key of ['baseBranch', 'workflow', 'job', 'allowedPaths']) {
      assert.deepEqual(container.config[key], project.profile[key]);
    }
    assert.equal(snapshot.instances.length, 3);
    const paired = store.instanceByLegacyWorkflowId(intake.workflowId);
    assert.equal(paired.legacyThreadId, thread.threadId);
    assert.equal(paired.externalRef, 'issue:298');
    assert.deepEqual(store.instanceByLegacyThreadId(thread.threadId), paired);
    assert.deepEqual(store.instancesByExternalRef(projectId, paired.externalRef), [paired]);
    assert.notEqual(paired.instanceId, store.instanceByLegacyWorkflowId(writer.workflowId).instanceId);
    assert.equal(store.instanceByLegacyThreadId(standalone.threadId).projectId, projectId);
    assert.equal(store.instanceByLegacyWorkflowId('other-op'), null);
    assert.equal(store.instanceByLegacyThreadId('other-thread'), null);
    for (let i = 0; i < 3; i++) {
      store.backfillProjectIdentity();
      assert.deepEqual(rows(store), snapshot);
      assert.deepEqual(store.foreignKeyCheck(), []);
    }
  } finally { store.close(); }

  backfillProjectIdentity(filename);
  assert.deepEqual(foreignKeyCheck(filename), []);
  const reopened = openProjectStore(filename, {readOnly: true});
  try {
    assert.equal(reopened.foreignKeysEnabled(), true);
    assert.deepEqual(rows(reopened), snapshot);
  } finally { reopened.close(); }
  const independent = openProjectStore(secondCopy);
  try {
    assert.equal(independent.projectByRepository(repository).projectId, projectId);
    assert.equal(independent.instanceByLegacyWorkflowId(intake.workflowId).instanceId,
      snapshot.instances.find(row => row.legacyWorkflowId === intake.workflowId).instanceId);

    // Old writers may add a counterpart after the first migration has completed.
    const threadOnlyId = independent.instanceByLegacyThreadId(standalone.threadId).instanceId;
    const lateWorkflow = standalone.threadId + '-intake';
    independent.putOperation(repository, {...intake, id: lateWorkflow, workflowId: lateWorkflow,
      intakeRequest: {workflowId: standalone.threadId, issue: standalone.issue, repository}});
    const opOnlyId = independent.instanceByLegacyWorkflowId(writer.workflowId).instanceId;
    independent.putCommunicationThread({threadId: writer.workflowId, repository, task: writer.workflowId,
      issue: null, sessionId: 'session-writer'});
    independent.backfillProjectIdentity();
    assert.equal(independent.instanceByLegacyWorkflowId(lateWorkflow).instanceId, threadOnlyId);
    assert.equal(independent.instanceByLegacyThreadId(writer.workflowId).instanceId, opOnlyId);
    assert.equal(independent.instances(projectId, defaultContainer).length, snapshot.instances.length);
  } finally { independent.close(); }
});

test('父记录更新保留身份，删除和跨项目、跨容器的子写入受到实际外键约束', t => {
  const store = openProjectStore(registryPath(t));
  t.after(() => store.close());
  store.put(project);
  store.save({...project, profile: {...project.profile, repository: 'acme/two'}});
  const {projectId} = store.projectByRepository(repository);
  const otherId = store.projectByRepository('acme/two').projectId;
  const container = {projectId, containerId: 'review', businessType: 'single-pr', name: 'review'};
  const instance = {projectId, containerId: 'review', instanceId: 'one', externalRef: 'issue:2'};
  const binding = {projectId, containerId: 'review', instanceId: 'one', bindingId: 'b', resourceKind: 'pr', resourceKey: '41'};
  store.putContainer(container);
  store.putInstance(instance);
  store.putResourceBinding(binding);
  assert.equal(store.foreignKeysEnabled(), true);
  const fk = {errcode: 787, message: /FOREIGN KEY constraint failed/};
  assert.throws(() => store.deleteProject(projectId), fk);
  assert.throws(() => store.deleteContainer(projectId, 'review'), fk);
  assert.throws(() => store.deleteInstance(projectId, 'review', 'one'), fk);
  assert.throws(() => store.putInstance({...instance, projectId: otherId}), fk);
  assert.throws(() => store.putResourceBinding({...binding, containerId: defaultContainer}), fk);
  assert.deepEqual(store.resourceBindings(projectId, 'review', 'one'), [store.resourceBinding('b')]);

  store.save({...project, state: 'paused', projectId: 'replacement-id', profile: {...project.profile, job: 'new-checks'}});
  assert.equal(store.container(projectId, defaultContainer).config.job, 'new-checks');
  assert.equal(store.get(repository).state, 'paused');
  assert.equal(store.projectByRepository(repository).projectId, projectId);
  assert.equal(store.projectById(projectId).state, 'paused');
  assert.equal(store.container(projectId, 'review').containerId, 'review');
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('不同容器共享外部引用，旧别名全局唯一，资源绑定和墓碑可重复更新', t => {
  const store = openProjectStore(registryPath(t));
  t.after(() => store.close());
  store.save(project);
  const {projectId} = store.projectByRepository(repository);
  const extra = {projectId, containerId: 'second', businessType: 'single-pr', name: 'second'};
  store.putContainer(extra);
  store.putContainer({...extra, state: 'paused', generation: 2, config: {job: 'extra'}});
  assert.equal(store.container(projectId, 'second').generation, 2);
  assert.throws(() => store.putContainer({...extra, containerId: 'third'}), /UNIQUE/);
  assert.throws(() => store.putContainer({...extra, state: 'closed'}), /CHECK/);

  const first = {projectId, containerId: defaultContainer, instanceId: 'same-id', externalRef: 'issue:298',
    legacyWorkflowId: 'wf-1', legacyThreadId: 'thread-1', pinnedConfigDigest: 'digest', definitionVersion: 'v1'};
  const second = {...first, containerId: 'second', legacyWorkflowId: 'wf-2', legacyThreadId: 'thread-2'};
  store.putInstance(first);
  store.putInstance(second);
  store.putInstance({...second, data: {round: 2}});
  assert.deepEqual(store.instance(projectId, 'second', 'same-id').data, {round: 2});
  const sameIssue = store.instancesByExternalRef(projectId, first.externalRef);
  assert.deepEqual(sameIssue.map(row => row.containerId).sort(), ['second', defaultContainer]);
  assert.equal(store.instanceByLegacyWorkflowId('wf-2').containerId, 'second');
  assert.equal(store.instanceByLegacyThreadId('thread-1').containerId, defaultContainer);
  assert.throws(() => store.putInstance({...second, legacyWorkflowId: 'wf-1'}), /UNIQUE/);
  assert.throws(() => store.putInstance({...second, legacyThreadId: 'thread-1'}), /UNIQUE/);
  assert.throws(() => store.putInstance({...second, state: 'paused'}), /CHECK/);

  const binding = {projectId, containerId: 'second', instanceId: 'same-id',
    bindingId: 'local', resourceKind: 'worktree', resourceKey: '/checkout'};
  const tombstone = {projectId, containerId: 'second', instanceId: 'same-id', entityKind: 'instance',
    tombstoneId: 'cleanup', generation: 2, status: 'pending'};
  store.transaction(() => {
    store.putResourceBinding(binding);
    store.putLifecycleTombstone(tombstone);
  });
  store.putResourceBinding({...binding, data: {revision: 2}});
  assert.deepEqual(store.resourceBinding('local').data, {revision: 2});
  store.putLifecycleTombstone({...tombstone, status: 'completed', data: {released: true}});
  assert.deepEqual(store.lifecycleTombstones(projectId), [store.lifecycleTombstone('cleanup')]);
  assert.equal(store.lifecycleTombstone('cleanup').status, 'completed');
  assert.throws(() => store.putLifecycleTombstone({...tombstone, status: 'invalid'}), /CHECK/);
  store.deleteResourceBinding('local');
  store.deleteInstance(projectId, 'second', 'same-id');
  store.deleteContainer(projectId, 'second');
  assert.deepEqual(store.lifecycleTombstone('cleanup').data, {released: true});
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('回填中断后沿已提交批次续办，保留既有 project_id、实例身份和时间戳', t => {
  const filename = registryPath(t);
  createLegacyRegistry(filename);
  const projectId = 'previously-assigned-id';
  const legacy = new DatabaseSync(filename);
  try {
    legacy.exec('ALTER TABLE projects ADD COLUMN project_id TEXT');
    legacy.prepare('UPDATE projects SET project_id=? WHERE repository=?').run(projectId, repository);
  } finally { legacy.close(); }
  backfillProjectIdentity(filename);

  const db = new DatabaseSync(filename);
  try {
    // Model an old writer that still knows only the original operations table.
    const write = db.prepare('INSERT INTO operations(repository,id,data) VALUES(?,?,?)');
    db.exec('BEGIN');
    for (let i = 0; i < 140; i++) {
      const id = 'batch-' + String(i).padStart(3, '0');
      write.run(repository, id, JSON.stringify({id, workflowId: id, type: 'writer', state: 'done'}));
    }
    db.exec('COMMIT');
    db.exec(`CREATE TRIGGER interrupt_backfill BEFORE INSERT ON instances
      WHEN NEW.legacy_workflow_id='batch-130' BEGIN SELECT RAISE(ABORT, 'interrupt backfill'); END`);
    const batchRows = () => db.prepare(`SELECT * FROM instances WHERE legacy_workflow_id LIKE 'batch-%'
      ORDER BY legacy_workflow_id`).all();
    assert.throws(() => backfillProjectIdentity(filename), /interrupt backfill/);
    const committed = batchRows();
    assert.ok(committed.length > 0 && committed.length <= 130);
    assert.ok(committed.every(row => row.project_id === projectId));
    db.exec('DROP TRIGGER interrupt_backfill');
    backfillProjectIdentity(filename);
    const complete = batchRows();
    assert.equal(complete.length, 140);
    assert.deepEqual(complete.slice(0, committed.length), committed);
    assert.ok(complete.every(row => row.project_id === projectId));
    assert.deepEqual(foreignKeyCheck(filename), []);
  } finally { db.close(); }
});
