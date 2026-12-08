import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { grantAccess } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { inspectConfig } from '../src/control/config-inspect.mjs';
import {
  isFlowPluginEnabled, isIssueReviewEnabled, isProjectGitHooksEnabled, listFlowPlugins,
} from '../src/control/flow-plugins.mjs';
import { readHookRegistry } from '../src/control/hook-registry-read.mjs';
import { containerConfigMigrationKey, containerPluginScope, openProjectStore, singlePrPathFloor } from '../src/control/project-store.mjs';
import { sliceClaimBinding } from '../src/control/run-slices.mjs';

const cli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
const exec = promisify(execFile);
const repoScope = name => 'repository:acme/' + name;
const containerScope = (name, id) => containerPluginScope('acme/' + name, id);
const floor = { deny: ['.github/workflows/', 'secrets/'], allow: ['docs/a', 'docs/b'] };
const readCli = async (args, options) => JSON.parse((await exec(process.execPath, [cli, 'config', 'inspect', ...args], options)).stdout);
const plugin = (target, id) => target.plugins.find(row => row.id === id);

async function tempRegistry(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-config-inspect-'));
  t.after(async () => {
    await chmod(dir, 0o700);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, filename: path.join(dir, 'registry.sqlite') };
}

async function fingerprint(dir, filename, { stream = false } = {}) {
  const { size, mtimeMs } = await stat(filename);
  const sha256 = createHash('sha256').update(await readFile(filename)).digest('hex');
  const files = (await readdir(dir)).sort();
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const schema = db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
    const cursor = stream ? db.prepare('SELECT MAX(change_seq) AS seq FROM change_stream').get().seq : null;
    const watermark = stream ? db.prepare("SELECT seq FROM sqlite_sequence WHERE name='change_stream'").get()?.seq ?? 0 : null;
    return { size, mtimeMs, sha256, files, schema, cursor, watermark };
  } finally { db.close(); }
}

function seedLegacy(filename, setup) {
  const db = new DatabaseSync(filename);
  try { setup(db); }
  finally { db.close(); }
}

test('missing and empty paths produce JSON without creating a database; --state takes precedence', async t => {
  const { dir, filename } = await tempRegistry(t);
  const expected = { path: filename, exists: false, status: 'missing' };
  assert.deepEqual(inspectConfig(filename), expected);
  assert.deepEqual(inspectConfig(''), { path: null, exists: false, status: 'missing' });
  assert.deepEqual(await readCli(['--state', 'registry.sqlite'], { cwd: dir }), expected);
  assert.deepEqual(await readCli([], { env: { ...process.env, XIESHU_PROJECT_STATE: filename } }), expected);
  assert.deepEqual(await readCli(['--state='], { env: { ...process.env, XIESHU_PROJECT_STATE: filename } }),
    { path: null, exists: false, status: 'missing' });
  for (const args of [['unexpected'], ['--repository', 'acme/legacy'], ['--state']]) {
    await assert.rejects(exec(process.execPath, [cli, 'config', 'inspect', ...args]), { code: 1 });
  }
  await assert.rejects(exec(process.execPath, [cli, '--repository', 'acme/legacy', 'config', 'inspect'],
    { env: { ...process.env, XIESHU_PROJECT_STATE: filename } }), { code: 1 });
  assert.deepEqual(await readdir(dir), []);
});

test('local configuration CLI reads and patches the registry without a workbench or controller', async t => {
  const { dir, filename } = await tempRegistry(t);
  const repository = 'acme/standalone-config';
  const containerId = 'single-pr-default';
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.save({state: 'active', profile: {repository, baseBranch: 'main',
    workflow: 'ci.yml', job: 'checks', allowedPaths: ['src']}});
  const env = {...process.env, XIESHU_PROJECT_STATE: path.join(dir, 'unused.sqlite'),
    XIESHU_COMMUNICATION_HOME: path.join(dir, 'no-credentials')};
  const invoke = (...args) => exec('npm', ['run', '--silent', 'project', '--', 'config', ...args,
    '--state', filename, '--json'], {env});
  const config = async (...args) => JSON.parse((await invoke(...args)).stdout);
  const project = ['--repository', repository];
  const container = [...project, '--container', containerId];
  const globalSet = ['set', '--global', 'interaction.operatorChannel=main-agent',
    '--expected-revision', '0', '--operation-key', 'local-global'];
  const projectSet = ['set', ...project, '{"review":{"dispatchEnabled":false}}',
    '--expected-revision', '0', '--operation-key', 'local-project'];
  const containerSet = ['set', ...container, 'candidates.dualCandidate=true',
    '--expected-revision', '0', '--operation-key', 'local-container'];
  const rejectConfig = (args, expected) => assert.rejects(invoke(...args), error => {
    assert.equal(error.code, 1);
    assert.match(error.stdout + error.stderr, expected);
    return true;
  });

  const legacy = await config('show', ...container);
  assert.equal(legacy.authorityPhase, 'legacy');
  assert.equal(legacy.writable, false);
  assert.equal(legacy.projectId, projectId);
  await rejectConfig(globalSet, /config-authority-legacy/);
  assert.equal(store.globalConfig().revision, 0);

  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'cutover-frozen'});
  const oldCursor = store.readChanges().watermark;
  // The base registry already has the configuration tables but predates their stream triggers.
  seedLegacy(filename, db => {
    for (const table of ['global_config', 'project_config', 'container_config_overrides']) {
      for (const verb of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`DROP TRIGGER stream_${table}_${verb}`);
    }
  });
  await rejectConfig([...globalSet, '--expected-revision', '1'], /revision-conflict/);
  assert.equal(store.readChanges().watermark, oldCursor);
  assert.equal(store.globalConfig().revision, 0);
  const global = await config(...globalSet);
  assert.equal(global.effective.interaction.operatorChannel, 'main-agent');
  assert.deepEqual(await config(...globalSet), global);
  const globalChanges = store.readChanges({afterSeq: oldCursor}).events;
  assert.deepEqual(globalChanges.map(event => [event.entityKind, event.data.revision]), [['global-config', 1]]);
  const settings = await config(...projectSet);
  assert.equal(settings.effective.review.dispatchEnabled, false);
  const override = await config(...containerSet);
  assert.equal(override.effective.candidates.dualCandidate, true);
  assert.equal(override.effective.review.dispatchEnabled, false);
  assert.equal(override.source['review.dispatchEnabled'], 'project');
  await rejectConfig([...containerSet.slice(0, -1), 'local-stale'], /revision-conflict/);
  const clear = await config('unset', ...container, 'candidates.dualCandidate',
    '--expected-revision', '1', '--operation-key', 'local-unset');
  assert.equal(clear.revision, 2);
  assert.equal(clear.effective.candidates.dualCandidate, false);
  assert.deepEqual(store.containerConfigOverride(projectId, containerId).document, {schemaVersion: 1});
  assert.equal((await config('show', ...container)).revision, 2);
  assert.deepEqual(store.readChanges({afterSeq: oldCursor}).events.map(event => [event.entityKind, event.data.revision]),
    [['global-config', 1], ['project-config', 1], ['container-config', 1], ['container-config', 2]]);

  const reopened = openProjectStore(filename);
  const controller = await listenCommunication(communicationService(reopened), {port: 0, pollIntervalMs: 10});
  try {
    const {file} = grantAccess(reopened, {role: 'workbench', repository, api: controller.url, env});
    const {token} = JSON.parse(await readFile(file, 'utf8'));
    const response = await fetch(controller.url + '/v1/events', {
      headers: {authorization: 'Bearer ' + token, 'last-event-id': String(oldCursor)},
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let frames = '';
    while ((frames.match(/event: change/g) ?? []).length < 3 || !frames.endsWith('\n\n')) {
      const {done, value} = await reader.read();
      assert.equal(done, false);
      frames += value;
    }
    assert.doesNotMatch(frames, /event: snapshot/);
    assert.deepEqual([...frames.matchAll(/data: (.*)\n/g)].map(([, data]) => {
      const frame = JSON.parse(data);
      return [frame.entityKind, frame.data.revision];
    }), [['project-config', 1], ['container-config', 1], ['container-config', 2]]);
    await reader.cancel();
  } finally {
    await controller.close();
    reopened.close();
  }
});

test('cold legacy configuration CLI resolves profile containers in a read-only registry', async t => {
  const {dir, filename} = await tempRegistry(t);
  const repository = 'acme/legacy';
  seedLegacy(filename, db => {
    db.exec('CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT INTO projects VALUES (?,?)').run(repository, JSON.stringify({
      state: 'active', profile: {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs']},
    }));
  });
  await chmod(dir, 0o555);
  const before = await fingerprint(dir, filename);
  const show = (...args) => exec(process.execPath,
    [cli, 'config', 'show', '--state', filename, '--json', '--repository', repository, ...args]);
  const project = JSON.parse((await show()).stdout);
  assert.equal(project.authorityPhase, 'legacy');
  assert.equal(project.writable, false);
  assert.equal(project.revision, 0);
  assert.deepEqual(project.containers.map(row => row.containerId), ['single-pr-default']);
  const container = JSON.parse((await show('--container', 'single-pr-default')).stdout);
  assert.equal(container.projectId, project.projectId);
  assert.equal(container.declared.baseBranch, 'main');
  assert.equal(container.effective.review.dispatchEnabled, true);
  assert.equal(container.revision, 0);
  await assert.rejects(show('--container', 'missing'), error =>
    error.code === 1 && JSON.parse(error.stderr).code === 'config-container-not-found');
  await assert.rejects(show('--state', path.join(dir, 'missing.sqlite')), error =>
    error.code === 1 && JSON.parse(error.stderr).code === 'config-registry-unavailable');
  assert.deepEqual(await fingerprint(dir, filename), before);
});

test('legacy configuration set and unset leave a writable cold registry unchanged', async t => {
  const {dir, filename} = await tempRegistry(t);
  const repository = 'acme/legacy';
  seedLegacy(filename, db => {
    db.exec('CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT INTO projects VALUES (?,?)').run(repository, JSON.stringify({
      state: 'active', profile: {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs']},
    }));
  });
  const before = await fingerprint(dir, filename);
  for (const [action, field] of [['set', 'review.dispatchEnabled=false'], ['unset', 'review.dispatchEnabled']]) {
    await assert.rejects(exec(process.execPath, [cli, 'config', action, '--state', filename, '--json',
      '--repository', repository, '--expected-revision', '0', '--operation-key', 'cold-' + action, field]),
    error => error.code === 1 && JSON.parse(error.stderr).code === 'config-authority-legacy');
    assert.deepEqual(await fingerprint(dir, filename), before);
  }
});

test('a cold 0555 legacy directory stays byte-for-byte unchanged through both inspection entry points', async t => {
  const { dir, filename } = await tempRegistry(t);
  const db = new DatabaseSync(filename);
  try {
    db.exec('CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT INTO projects VALUES (?,?)').run('acme/legacy', JSON.stringify({
      state: 'active', profile: { repository: 'acme/legacy', baseBranch: 'main', workflow: 'ci.yml', job: 'checks' },
    }));
  } finally { db.close(); }
  await chmod(dir, 0o555);
  const before = await fingerprint(dir, filename);
  const report = inspectConfig(filename);
  assert.equal(report.status, 'ok');
  assert.equal(report.journalMode, 'delete');
  assert.deepEqual(report.tables, ['projects']);
  assert.deepEqual(report.triggers, []);
  assert.equal(report.changeSequence, null);
  assert.equal(report.retainedChangeSequence, null);
  assert.equal(report.flowPlugins.total, 0);
  assert.equal(report.flowPlugins.unclassifiedCount, 0);
  const [legacy] = report.projects;
  assert.equal(legacy.projectId, null);
  assert.deepEqual(legacy.containers, []);
  assert.equal(legacy.plugins.length, 10);
  assert.equal(plugin(legacy, 'project-git-hooks').gitHookDemand.demandsHook, null);
  assert.deepEqual(await readCli(['--state', filename]), report);
  assert.deepEqual(await fingerprint(dir, filename), before);
});

test('an unexpected WAL registry is reported without creating sidecars', async t => {
  const { dir, filename } = await tempRegistry(t);
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.close();
  const hash = createHash('sha256').update(await readFile(filename)).digest('hex');
  await chmod(dir, 0o555);
  const report = await readCli(['--state', filename]);
  assert.equal(report.status, 'unreadable');
  assert.equal(report.exists, true);
  assert.deepEqual(await readdir(dir), ['registry.sqlite']);
  assert.equal(createHash('sha256').update(await readFile(filename)).digest('hex'), hash);
});

test('a non-text SQLite scope is inventoried alongside valid rows', async t => {
  const { dir, filename } = await tempRegistry(t);
  seedLegacy(filename, db => {
    db.exec('CREATE TABLE flow_plugins(id TEXT, scope, data TEXT NOT NULL)');
    const add = db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)');
    add.run('agent-pretool-guard', Buffer.from(repoScope('legacy')), '{"enabled":false}');
    add.run('agent-pretool-guard', null, '{"enabled":false}');
    add.run('agent-pretool-guard', 9223372036854775807n, '{"enabled":false}');
    add.run('workbench-control', 'global', '{"enabled":false}');
  });
  const before = await fingerprint(dir, filename);
  const report = await readCli(['--state', filename]);
  assert.equal(report.status, 'ok');
  assert.equal(report.flowPlugins.total, 4);
  assert.equal(report.flowPlugins['unknown-scope'], 3);
  assert.equal(report.flowPlugins.unclassifiedCount, 3);
  assert.equal(report.pretoolDisabled.length, 3);
  assert.ok(report.pretoolDisabled.every(row => row.kind === 'unknown-scope'));
  assert.ok(report.flowPlugins.rows.some(row => row.scope === '9223372036854775807'));
  assert.equal(report.global.find(row => row.id === 'workbench-control').facade.enabled, false);
  assert.deepEqual(await fingerprint(dir, filename), before);
});

test('declared guard floors are conflicts when their storage containers are absent', async t => {
  const { dir, filename } = await tempRegistry(t);
  const repository = 'acme/missing-containers';
  seedLegacy(filename, db => {
    db.exec('CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT INTO projects VALUES (?,?)').run(repository, JSON.stringify({
      state: 'active',
      profile: { repository, baseBranch: 'main', containers: {
        'single-pr': { workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a'], guardFloor: floor },
        task: { guardFloor: floor },
      } },
    }));
  });
  await chmod(dir, 0o555);
  const before = await fingerprint(dir, filename);
  const report = inspectConfig(filename);
  assert.equal(report.inFlight.containers, 0);
  assert.deepEqual(report.projects[0].containers, []);
  assert.deepEqual(report.guardFloors, ['single-pr-default', 'task'].map(containerId => ({
    projectId: null, repository, containerId, status: 'conflict', reason: 'missing-stored-container',
    declared: floor, stored: null,
  })));
  assert.deepEqual(await fingerprint(dir, filename), before);
});

test('a null guard floor declaration is rejected by both registration and inspection', async t => {
  const { filename } = await tempRegistry(t);
  const repository = 'acme/invalid-floor';
  const profile = { repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a'] };
  const invalid = { state: 'active', profile: { ...profile, guardFloor: null } };
  const store = openProjectStore(filename);
  try {
    store.put({ state: 'active', profile });
    assert.throws(() => store.put(invalid), { code: 'guard-floor-violation' });
  } finally { store.close(); }
  seedLegacy(filename, db => {
    db.prepare('UPDATE projects SET data=? WHERE repository=?').run(JSON.stringify(invalid), repository);
  });
  const report = inspectConfig(filename);
  assert.equal(report.guardFloors.length, 1);
  assert.equal(report.guardFloors[0].status, 'conflict');
  assert.equal(report.guardFloors[0].reason, 'invalid-floor-or-declaration');
});

test('Hook registration follows property reads on the stored project payload', async t => {
  const { filename } = await tempRegistry(t);
  const cases = [
    ['array', '[]', 'ok'], ['boolean', 'false', 'ok'], ['number', '0', 'ok'], ['string', '""', 'ok'],
    ['stored-state', '{"state":"unreadable"}', 'ok'],
    ['json-null', 'null', 'unreadable'], ['broken', '{broken', 'unreadable'],
    ['removed', '{"state":"removed"}', 'removed'],
  ];
  seedLegacy(filename, db => {
    db.exec(`
      CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT NOT NULL, PRIMARY KEY(id,scope));
    `);
    const addProject = db.prepare('INSERT INTO projects VALUES (?,?)');
    const addPlugin = db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)');
    addPlugin.run('workbench-control', 'global', '{"enabled":false}');
    for (const [name, data] of cases) {
      addProject.run('acme/' + name, data);
      addPlugin.run('agent-pretool-guard', repoScope(name), '{"enabled":false}');
      addPlugin.run('agent-stop-guard', repoScope(name), '{"enabled":false}');
      addPlugin.run('requirement-clarification', repoScope(name), '{"enabled":true}');
    }
  });
  const report = await readCli(['--state', filename]);
  assert.equal(report.status, 'ok');
  for (const [name, , expected] of cases) {
    await t.test(name, () => {
      const repository = 'acme/' + name;
      const project = report.projects.find(row => row.repository === repository);
      for (const id of ['agent-pretool-guard', 'agent-stop-guard', 'requirement-clarification']) {
        const current = readHookRegistry(filename, repository, id);
        const { hook } = plugin(project, id);
        if (expected === 'ok') {
          assert.equal(current.status, 'ok');
          assert.equal(current.value.registered, true);
          assert.equal(hook.enabled, current.value.pluginEnabled);
          assert.equal(hook.source, 'explicit');
          if (id === 'requirement-clarification') {
            assert.equal(project.clarificationChannel.value, current.value.interactionChannel);
          }
        } else {
          if (expected === 'removed') assert.deepEqual(current, { status: 'ok', value: { registered: false } });
          else assert.deepEqual(current, { status: 'unreadable' });
          assert.equal(hook.enabled, null);
          assert.equal(hook.source, expected === 'removed' ? 'project-not-registered' : 'invalid-project-row');
          assert.equal(project.clarificationChannel.value, null);
        }
      }
    });
  }
});

test('clarification switch and channel report an unavailable Hook read together', async t => {
  const { filename } = await tempRegistry(t);
  const repository = 'acme/clarification';
  seedLegacy(filename, db => {
    db.exec(`
      CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT NOT NULL, PRIMARY KEY(id,scope));
    `);
    db.prepare('INSERT INTO projects VALUES (?,?)').run(repository, JSON.stringify({ state: 'active', profile: { repository } }));
    const add = db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)');
    add.run('workbench-control', 'global', '{broken');
    add.run('requirement-clarification', repoScope('clarification'), '{"enabled":true}');
  });
  assert.deepEqual(readHookRegistry(filename, repository, 'requirement-clarification'), { status: 'unreadable' });
  const [project] = (await readCli(['--state', filename])).projects;
  const clarification = plugin(project, 'requirement-clarification');
  assert.equal(clarification.facade.enabled, true);
  assert.equal(clarification.injection.enabled, true);
  assert.equal(clarification.hook.enabled, null);
  assert.equal(clarification.hook.source, 'invalid-row');
  assert.equal(clarification.hook.blockedBy, 'workbench-control');
  assert.equal(project.clarificationChannel.value, null);
  assert.equal(plugin(project, 'agent-stop-guard').hook.enabled, true);
});

test('clarification context failures follow the same repository and global scope as the Hook reader', async t => {
  const { filename } = await tempRegistry(t);
  seedLegacy(filename, db => {
    db.exec(`
      CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT NOT NULL, PRIMARY KEY(id,scope));
      CREATE TABLE clarification_topics(repository TEXT, topic TEXT, data TEXT NOT NULL);
      CREATE TABLE investigation_decisions(decision_id TEXT, data TEXT NOT NULL);
    `);
    // The Hook can read a non-null JSON value without an enabled property.
    db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)').run('workbench-control', 'global', '[]');
    for (const repository of ['acme/affected', 'acme/unaffected']) {
      db.prepare('INSERT INTO projects VALUES (?,?)').run(repository, JSON.stringify({ state: 'active', profile: { repository } }));
      db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)').run('requirement-clarification', 'repository:' + repository, '{"enabled":true}');
    }
    db.prepare('INSERT INTO clarification_topics VALUES (?,?,?)').run('acme/affected', 'topic', '{broken');
  });
  const [affected, unaffected] = inspectConfig(filename).projects;
  assert.deepEqual(readHookRegistry(filename, affected.repository, 'requirement-clarification'), { status: 'unreadable' });
  assert.equal(plugin(affected, 'requirement-clarification').hook.blockedBy, 'clarification_topics');
  assert.equal(affected.clarificationChannel.value, null);
  const valid = readHookRegistry(filename, unaffected.repository, 'requirement-clarification').value;
  assert.equal(valid.pluginEnabled, true);
  assert.equal(plugin(unaffected, 'requirement-clarification').hook.enabled, valid.pluginEnabled);
  assert.equal(unaffected.clarificationChannel.value, valid.interactionChannel);

  seedLegacy(filename, db => {
    db.exec("DELETE FROM clarification_topics; INSERT INTO investigation_decisions VALUES ('decision', '{broken')");
  });
  for (const project of inspectConfig(filename).projects) {
    assert.deepEqual(readHookRegistry(filename, project.repository, 'requirement-clarification'), { status: 'unreadable' });
    assert.equal(plugin(project, 'requirement-clarification').hook.blockedBy, 'investigation_decisions');
    assert.equal(project.clarificationChannel.value, null);
  }
});

test('the change stream watermark survives pruning all retained changes', async t => {
  const { dir, filename } = await tempRegistry(t);
  const repository = 'acme/pruned';
  const store = openProjectStore(filename);
  let watermark;
  try {
    store.put({ state: 'active', profile: { repository } });
    store.putFlowPlugin({ id: 'workbench-control', scope: 'global', enabled: false });
    watermark = store.readChanges({ repository }).watermark;
    assert.ok(watermark > 0);
    store.pruneChanges(0);
    assert.equal(store.readChanges({ repository }).watermark, watermark);
  } finally { store.close(); }
  await chmod(dir, 0o555);
  const before = await fingerprint(dir, filename, { stream: true });
  assert.equal(before.cursor, null);
  assert.equal(before.watermark, watermark);
  const report = await readCli(['--state', filename]);
  assert.equal(report.changeSequence, watermark);
  assert.equal(report.retainedChangeSequence, 0);
  assert.deepEqual(await fingerprint(dir, filename, { stream: true }), before);
});

test('an older change stream without sqlite_sequence reports the retained maximum exactly', async t => {
  const { filename } = await tempRegistry(t);
  seedLegacy(filename, db => {
    db.exec('CREATE TABLE change_stream(change_seq INTEGER PRIMARY KEY)');
    db.prepare('INSERT INTO change_stream VALUES (?)').run(9007199254740993n);
  });
  const report = inspectConfig(filename);
  assert.equal(report.status, 'ok');
  assert.equal(report.changeSequence, '9007199254740993');
  assert.equal(report.retainedChangeSequence, '9007199254740993');
});

test('an invalid repository key leaves healthy project and configuration rows readable', async t => {
  const { dir, filename } = await tempRegistry(t);
  const repository = 'acme/healthy';
  seedLegacy(filename, db => {
    db.exec(`
      CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT NOT NULL, PRIMARY KEY(id,scope));
    `);
    const addProject = db.prepare('INSERT INTO projects VALUES (?,?)');
    const data = JSON.stringify({ state: 'active', profile: { repository } });
    addProject.run(repository, data);
    addProject.run(Buffer.from('acme/legacy'), data);
    db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)').run('project-git-hooks', 'repository:' + repository, '{"enabled":false}');
  });
  await chmod(dir, 0o555);
  const before = await fingerprint(dir, filename);
  const report = await readCli(['--state', filename]);
  assert.equal(report.status, 'ok');
  assert.equal(report.projects.length, 2);
  const [healthy, invalid] = report.projects;
  assert.equal(healthy.repository, repository);
  assert.equal(plugin(healthy, 'project-git-hooks').facade.enabled, false);
  assert.ok(healthy.reviewSettings.agent);
  assert.equal(invalid.reviewSettings.source, 'invalid-project-repository');
  assert.equal(plugin(invalid, 'project-git-hooks').facade.enabled, null);
  assert.equal(report.flowPlugins.total, 1);
  assert.deepEqual(await fingerprint(dir, filename), before);
});

test('parseable null and array rows keep each reader’s defaults and coercion', async t => {
  const { filename } = await tempRegistry(t);
  const id = 'project-git-hooks';
  const store = openProjectStore(filename);
  try {
    for (const name of ['null', 'array']) store.put({ state: 'active', profile: { repository: 'acme/' + name } });
  } finally { store.close(); }
  seedLegacy(filename, db => {
    const add = db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)');
    add.run(id, repoScope('null'), 'null');
    add.run(id, repoScope('array'), '[]');
  });
  const report = inspectConfig(filename);
  assert.equal(report.flowPlugins.badJson, 2);
  const reader = openProjectStore(filename, { readOnly: true });
  try {
    for (const [name, facade] of [['null', true], ['array', false]]) {
      const repository = 'acme/' + name;
      const listed = await listFlowPlugins({ filename, repository });
      const projected = plugin(report.projects.find(row => row.repository === repository), id);
      assert.equal(projected.facade.enabled, facade);
      assert.equal(projected.facade.enabled, plugin(listed, id).enabled);
      assert.equal(projected.injection.enabled, true);
      assert.equal(projected.injection.enabled, isProjectGitHooksEnabled(reader, repository));
    }
  } finally { reader.close(); }
});

test('a null container row falls through while a truthy array row follows the facade coercion', async t => {
  const { filename } = await tempRegistry(t);
  const id = 'project-git-hooks';
  const containerId = 'single-pr-default';
  fullFixture(filename);
  const store = openProjectStore(filename);
  try {
    for (const [name, enabled] of [['active', false], ['paused', true]]) {
      store.putFlowPlugin({ id, scope: repoScope(name), enabled });
    }
  } finally { store.close(); }
  seedLegacy(filename, db => {
    const upsert = db.prepare('INSERT INTO flow_plugins VALUES (?,?,?) ON CONFLICT (id,scope) DO UPDATE SET data=excluded.data');
    upsert.run(id, containerScope('active', containerId), 'null');
    upsert.run(id, containerScope('paused', containerId), '[]');
  });
  const report = inspectConfig(filename);
  for (const [name, scope, demandEnabled] of [
    ['active', repoScope('active'), false], ['paused', containerScope('paused', containerId), true],
  ]) {
    const repository = 'acme/' + name;
    const project = report.projects.find(row => row.repository === repository);
    const projected = plugin(project.containers.find(row => row.containerId === containerId), id);
    assert.equal(projected.facade.enabled, false);
    assert.equal(projected.facade.enabled, await isFlowPluginEnabled(id, { filename, repository, containerId }));
    assert.equal(projected.facade.scope, scope);
    assert.equal(projected.gitHookDemand.enabled, demandEnabled);
  }
});

function fullFixture(filename) {
  const store = openProjectStore(filename);
  for (const [name, state] of [['active', 'active'], ['paused', 'paused'], ['removed', 'removed'], ['legacy', 'active']]) {
    const project = { state, profile: { repository: 'acme/' + name, baseBranch: 'main' } };
    if (name !== 'legacy') Object.assign(project.profile, {
      workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a', 'docs/b'], guardFloor: floor,
    });
    store.put(project);
  }
  const { projectId } = store.projectIdentity('acme/active');
  const defaultId = 'single-pr-default';
  const defaultContainer = store.container(projectId, defaultId);
  store.putContainer({ ...defaultContainer, config: {
    ...defaultContainer.config, guardFloor: { ...floor, allow: ['docs/a'] },
  } });
  store.putContainer({ projectId, containerId: 'secondary', name: 'secondary', businessType: 'single-pr', config: {} });
  for (const instanceId of ['running', 'draining', 'finished']) {
    store.putInstance({ projectId, containerId: defaultId, instanceId, state: 'active' });
  }
  store.putOperation('acme/active', { id: 'open', state: 'running' });
  store.putOperation('acme/active', { id: 'finished', state: 'done' });
  store.putOperation('acme/paused', { id: 'waiting', state: 'waiting' });
  for (const name of ['active', 'paused', 'removed']) {
    store.putFlowPlugin({ id: 'agent-pretool-guard', scope: repoScope(name), enabled: false });
  }
  store.putFlowPlugin({ id: 'agent-pretool-guard', scope: containerScope('active', defaultId), enabled: false });
  store.putFlowPlugin({ id: 'project-git-hooks', scope: containerScope('active', defaultId), enabled: false });
  store.putFlowPlugin({ id: 'project-git-hooks', scope: containerScope('active', 'gone'), enabled: true });
  store.putFlowPlugin({ id: 'workbench-control', scope: 'global', enabled: false });
  store.putFlowPlugin({ id: 'issue-review', scope: repoScope('legacy'), model: 'legacy', enabled: true });
  store.putFlowPlugin({ id: 'issue-review', scope: repoScope('removed'), enabled: false });
  for (const [name, model] of [['active', 'current'], ['paused', 'different']]) {
    store.putFlowPlugin({ id: 'issue-review', scope: repoScope(name), agent: 'codex', model: 'current', enabled: false });
    store.putAgentProfile({ role: 'review', scope: repoScope(name), agent: 'codex', model });
  }
  store.putAgentProfile({ role: 'review', scope: 'global', agent: 'claude', model: 'global-model' });
  store.close();
}

test('an unreadable repository Git Hook switch blocks the entire demand read', async t => {
  const { filename } = await tempRegistry(t);
  fullFixture(filename);
  const repository = 'acme/active';
  const containerId = 'single-pr-default';
  const id = 'project-git-hooks';
  seedLegacy(filename, db => {
    db.prepare('UPDATE flow_plugins SET data=? WHERE id=? AND scope=?')
      .run('{"enabled":true}', id, containerScope('active', containerId));
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='stream_flow_plugins_INSERT'").get().sql;
    db.exec('DROP TRIGGER stream_flow_plugins_INSERT');
    db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)').run(id, repoScope('active'), '{broken');
    db.exec(trigger);
  });
  const reader = openProjectStore(filename, { readOnly: true });
  try { assert.throws(() => reader.gitHookDemand(repository), SyntaxError); }
  finally { reader.close(); }
  assert.equal(await isFlowPluginEnabled(id, { filename, repository, containerId }), true);
  const project = inspectConfig(filename).projects.find(row => row.repository === repository);
  assert.equal(plugin(project, id).injection.enabled, null);
  for (const container of project.containers) {
    const demand = plugin(container, id).gitHookDemand;
    assert.equal(demand.enabled, null);
    assert.equal(demand.demandsHook, null);
    assert.equal(demand.source, 'invalid-row');
    assert.equal(demand.scope, repoScope('active'));
  }
});

test('an unreadable container makes Git Hook demand unavailable for the entire repository', async t => {
  const { dir, filename } = await tempRegistry(t);
  fullFixture(filename);
  const repository = 'acme/active';
  seedLegacy(filename, db => {
    db.prepare('UPDATE containers SET config_json=? WHERE project_id=? AND container_id=?')
      .run('{broken', 'project:acme/active', 'single-pr-default');
  });
  const reader = openProjectStore(filename, { readOnly: true });
  try { assert.throws(() => reader.gitHookDemand(repository), SyntaxError); }
  finally { reader.close(); }
  await chmod(dir, 0o555);
  const before = await fingerprint(dir, filename, { stream: true });
  const report = await readCli(['--state', filename]);
  const project = report.projects.find(row => row.repository === repository);
  assert.equal(report.status, 'ok');
  assert.equal(report.guardFloors.find(row => row.repository === repository && row.containerId === 'single-pr-default').reason,
    'invalid-container-config');
  for (const container of project.containers) {
    const demand = plugin(container, 'project-git-hooks').gitHookDemand;
    assert.equal(demand.demandsHook, null);
    assert.equal(demand.source, 'invalid-container-config');
  }
  assert.deepEqual(await fingerprint(dir, filename, { stream: true }), before);
});

test('missing Git Hook demand dependencies stay unavailable in older registries', async t => {
  for (const missing of ['project_identities', 'identity-row', 'containers']) {
    await t.test(missing, async t => {
      const { filename } = await tempRegistry(t);
      const repository = 'acme/legacy';
      seedLegacy(filename, db => {
        db.exec('CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
        db.prepare('INSERT INTO projects VALUES (?,?)').run(repository, JSON.stringify({ state: 'active', profile: { repository } }));
        if (missing !== 'project_identities') {
          db.exec('CREATE TABLE project_identities(project_id TEXT PRIMARY KEY, repository TEXT)');
          if (missing !== 'identity-row') db.prepare('INSERT INTO project_identities VALUES (?,?)').run('project:acme/legacy', repository);
        }
        if (missing !== 'containers') {
          db.exec('CREATE TABLE containers(project_id TEXT, container_id TEXT, business_type TEXT, state TEXT, config_json TEXT)');
        }
      });
      const store = openProjectStore(filename, { readOnly: true });
      try { assert.throws(() => store.gitHookDemand(repository)); }
      finally { store.close(); }
      const report = inspectConfig(filename);
      assert.equal(report.status, 'ok');
      assert.equal(plugin(report.projects[0], 'project-git-hooks').gitHookDemand.demandsHook, null);
    });
  }
});

test('slice and governance switches look up the default key even without a stored container', async t => {
  const { filename } = await tempRegistry(t);
  fullFixture(filename);
  const repository = 'acme/legacy';
  const containerId = 'single-pr-default';
  const scope = containerScope('legacy', containerId);
  const id = 'project-git-hooks';
  const store = openProjectStore(filename);
  try {
    store.putFlowPlugin({ id, scope, enabled: false });
    assert.equal(isProjectGitHooksEnabled(store, repository, containerId), false);
  } finally { store.close(); }
  const slice = () => sliceClaimBinding({ repository, workflowId: 'fixture-slices' }, { id: 'A' }, ['docs/a'], undefined, filename);
  assert.equal(await slice(), undefined);
  const project = inspectConfig(filename).projects.find(row => row.repository === repository);
  assert.deepEqual(project.containers, []);
  const projected = plugin(project, id);
  assert.equal(projected.facade.enabled, true);
  assert.deepEqual(projected.defaultContainerSwitch, {
    containerId,
    facade: { enabled: false, source: 'explicit', scope },
    governance: { enabled: false, source: 'explicit', scope },
  });

  seedLegacy(filename, db => {
    db.prepare('UPDATE flow_plugins SET data=? WHERE id=? AND scope=?').run('[]', id, scope);
  });
  assert.equal(await slice(), undefined);
  const reopened = openProjectStore(filename, { readOnly: true });
  try { assert.equal(isProjectGitHooksEnabled(reopened, repository, containerId), true); }
  finally { reopened.close(); }
  const legacy = inspectConfig(filename).projects.find(row => row.repository === repository);
  assert.deepEqual(plugin(legacy, id).defaultContainerSwitch, {
    containerId,
    facade: { enabled: false, source: 'explicit', scope },
    governance: { enabled: true, source: 'default', scope: repoScope('legacy') },
  });
});

test('unregistered slices consume the canonical default container Git Hook override', async t => {
  const { filename } = await tempRegistry(t);
  const repository = 'acme/unregistered';
  const scope = containerScope('unregistered', 'single-pr-default');
  const id = 'project-git-hooks';
  const store = openProjectStore(filename);
  try {
    assert.equal(store.get(repository), null);
    store.putFlowPlugin({ id, scope, enabled: false });
  } finally { store.close(); }
  const slice = () => sliceClaimBinding({ repository, workflowId: 'fixture-slices' }, { id: 'A', baseSha: 'a'.repeat(40) },
    ['docs/a'], undefined, filename);
  assert.equal(await slice(), undefined);
  const row = inspectConfig(filename).flowPlugins.rows.find(row => row.id === id && row.scope === scope);
  seedLegacy(filename, db => {
    db.prepare('DELETE FROM flow_plugins WHERE id=? AND scope=?').run(id, scope);
  });
  const binding = await slice();
  assert.equal(binding.role, 'slice');
  assert.equal(binding.pathPolicy.mode, 'strict');
  assert.deepEqual(binding.pathPolicy.allowlist, ['docs/a']);
  assert.equal(row.orphanScope, true);
  assert.equal(row.unconsumedOverride, false);
});

test('candidate review retains the dispatch default when the configuration facade is off', async t => {
  const { filename } = await tempRegistry(t);
  fullFixture(filename);
  const repository = 'acme/legacy';
  const scope = repoScope('legacy');
  const store = openProjectStore(filename);
  try {
    store.putFlowPlugin({ id: 'issue-review', scope, enabled: null, model: 'legacy' });
    assert.equal(isIssueReviewEnabled(store, repository), true);
    assert.equal(plugin(await listFlowPlugins({ filename, repository }), 'issue-review').enabled, false);
  } finally { store.close(); }
  const report = inspectConfig(filename);
  const project = report.projects.find(row => row.repository === repository);
  const projected = plugin(project, 'issue-review');
  assert.equal(projected.facade.enabled, false);
  assert.equal(report.issueReview.find(row => row.scope === scope).enabled, null);
  assert.deepEqual(projected.reviewDispatch, { enabled: true, source: 'default', scope });
});

test('the raw container floor must retain restrictions supplied by the profile at runtime', async t => {
  const { filename } = await tempRegistry(t);
  const repository = 'acme/inherited-floor';
  const containerId = 'single-pr-default';
  const declared = { deny: ['.github/workflows/', 'private/'] };
  const stored = {};
  const store = openProjectStore(filename);
  try {
    const project = store.put({
      state: 'active',
      profile: { repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a'], guardFloor: declared },
    });
    const container = store.container(project.projectId, containerId);
    store.putContainer({ ...container, config: { ...container.config, guardFloor: stored } });
    assert.deepEqual(singlePrPathFloor(store, store.get(repository)), declared);
  } finally { store.close(); }
  assert.deepEqual(inspectConfig(filename).guardFloors, [{
    projectId: 'project:' + repository, repository, containerId, status: 'conflict', reason: 'weaker-than-declared',
    declared, stored,
  }]);
});

test('stored floors require an identifiable project profile and component', async t => {
  for (const [name, profile, reason] of [
    ['non-object profile', ['legacy'], 'unknown-project-profile'],
    ['profile for another repository', { repository: 'acme/other' }, 'unknown-project-profile'],
    ['undeclared container', { repository: 'acme/active', baseBranch: 'main' }, 'unknown-floor-declaration'],
  ]) {
    await t.test(name, async t => {
      const { filename } = await tempRegistry(t);
      fullFixture(filename);
      const repository = 'acme/active';
      const containerId = 'secondary';
      seedLegacy(filename, db => {
        db.prepare('UPDATE projects SET data=? WHERE repository=?').run(JSON.stringify({ state: 'active', profile }), repository);
        db.prepare('UPDATE containers SET config_json=? WHERE project_id=? AND container_id=?')
          .run(JSON.stringify({ guardFloor: floor }), 'project:' + repository, containerId);
      });
      const comparison = inspectConfig(filename).guardFloors.find(row => row.repository === repository && row.containerId === containerId);
      assert.equal(comparison.status, 'conflict');
      assert.equal(comparison.reason, reason);
      assert.equal(comparison.declared, null);
      assert.deepEqual(comparison.stored, floor);
    });
  }
});

test('a configured component without a guard floor declaration has unknown floor provenance', async t => {
  const { filename } = await tempRegistry(t);
  const repository = 'acme/undeclared-floor';
  const store = openProjectStore(filename);
  try {
    const { projectId } = store.put({
      state: 'active',
      profile: { repository, baseBranch: 'main', containers: {
        'single-pr': { workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a'] },
        task: {},
      } },
    });
    for (const container of store.containers(projectId)) {
      store.putContainer({ ...container, config: { ...container.config, guardFloor: floor } });
    }
  } finally { store.close(); }
  const report = inspectConfig(filename);
  for (const containerId of ['single-pr-default', 'task']) {
    await t.test(containerId, () => {
      const comparison = report.guardFloors.find(row => row.repository === repository && row.containerId === containerId);
      assert.equal(comparison.status, 'conflict');
      assert.equal(comparison.reason, 'unknown-floor-declaration');
      assert.equal(comparison.declared, null);
      assert.deepEqual(comparison.stored, floor);
    });
  }
});

test('a container with the expected ID and wrong business type cannot hide its declared floor', async t => {
  const { filename } = await tempRegistry(t);
  fullFixture(filename);
  const repository = 'acme/active';
  const containerId = 'single-pr-default';
  seedLegacy(filename, db => {
    db.prepare("UPDATE containers SET business_type='task', config_json='{}' WHERE project_id=? AND container_id=?")
      .run('project:acme/active', containerId);
  });
  const reader = openProjectStore(filename, { readOnly: true });
  try { assert.equal(singlePrPathFloor(reader, reader.get(repository)), undefined); }
  finally { reader.close(); }
  const { guardFloors } = inspectConfig(filename);
  const comparisons = guardFloors.filter(row => row.repository === repository && row.containerId === containerId);
  assert.equal(comparisons.length, 1);
  assert.equal(comparisons[0].status, 'conflict');
  assert.deepEqual(comparisons[0].declared, floor);
  assert.equal(comparisons[0].stored, null);

  seedLegacy(filename, db => {
    db.prepare('UPDATE containers SET config_json=? WHERE project_id=? AND container_id=?')
      .run(JSON.stringify({ guardFloor: floor }), 'project:acme/active', containerId);
  });
  const stored = openProjectStore(filename, { readOnly: true });
  try { assert.deepEqual(singlePrPathFloor(stored, stored.get(repository)), floor); }
  finally { stored.close(); }
  const retained = inspectConfig(filename).guardFloors.filter(row => row.repository === repository && row.containerId === containerId);
  assert.deepEqual(retained, [{
    projectId: 'project:acme/active', repository, containerId, status: 'conflict', reason: 'stored-container-type-mismatch',
    declared: floor, stored: floor,
  }]);
});

test('unreachable Git Hook overrides count as unconsumed even for a supported plugin ID', async t => {
  const { filename } = await tempRegistry(t);
  fullFixture(filename);
  const id = 'project-git-hooks';
  const repository = 'acme/active';
  const containerId = 'single-pr-default';
  const nonCanonical = 'container: ["Acme/Active", "single-pr-default"]';
  const missing = containerScope('active', 'missing');
  const defaultWithoutStorage = containerScope('legacy', containerId);
  seedLegacy(filename, db => {
    const insert = db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)');
    insert.run(id, nonCanonical, '{"enabled":true}');
    insert.run(id, missing, '{"enabled":true}');
    insert.run(id, defaultWithoutStorage, '{"enabled":false}');
  });
  const reader = openProjectStore(filename, { readOnly: true });
  try {
    assert.equal(isProjectGitHooksEnabled(reader, repository, containerId), false);
    assert.equal(isProjectGitHooksEnabled(reader, 'acme/legacy', containerId), false);
    assert.deepEqual(reader.gitHookDemand(repository).demanders, [{ repository, containerId: 'secondary' }]);
  } finally { reader.close(); }
  const { flowPlugins } = inspectConfig(filename);
  const rows = new Map(flowPlugins.rows.filter(row => row.id === id).map(row => [row.scope, row]));
  assert.equal(rows.get(containerScope('active', containerId)).unconsumedOverride, false);
  assert.equal(rows.get(nonCanonical).unconsumedOverride, true);
  assert.equal(rows.get(missing).unconsumedOverride, true);
  assert.equal(rows.get(defaultWithoutStorage).unconsumedOverride, false);
  assert.equal(flowPlugins.unconsumedOverride, 4);
});

test('project Git Hook demand reports aggregate demand independently of the repository switch', async t => {
  const { filename } = await tempRegistry(t);
  fullFixture(filename);
  const repository = 'acme/active';
  const id = 'project-git-hooks';
  const store = openProjectStore(filename);
  try {
    store.putFlowPlugin({ id, scope: repoScope('active'), enabled: false });
    for (const enabled of [true, false]) {
      store.putFlowPlugin({ id, scope: containerScope('active', 'secondary'), enabled });
      const { demanders } = store.gitHookDemand(repository);
      assert.equal(demanders.length > 0, enabled);
      const project = inspectConfig(filename).projects.find(row => row.repository === repository);
      assert.equal(plugin(project, id).injection.active, false);
      assert.equal(plugin(project, id).gitHookDemand.demandsHook, enabled);
      assert.equal(plugin(project.containers.find(row => row.containerId === 'secondary'), id).gitHookDemand.demandsHook, enabled);
    }
  } finally { store.close(); }
});

test('Git Hook demand still reads orphaned overrides for stored containers', async t => {
  const { filename } = await tempRegistry(t);
  fullFixture(filename);
  const id = 'project-git-hooks';
  const storedOrphans = [
    ['acme/removed', containerScope('removed', 'single-pr-default')],
    ['acme/active', containerScope('active', 'secondary')],
  ];
  const missing = containerScope('missing', 'task');
  const legacy = containerScope('legacy', 'single-pr-default');
  seedLegacy(filename, db => {
    db.prepare("UPDATE containers SET state='tombstone' WHERE project_id=? AND container_id=?")
      .run('project:acme/active', 'secondary');
    const insert = db.prepare('INSERT INTO flow_plugins VALUES (?,?,?)');
    for (const scope of [missing, legacy]) insert.run(id, scope, '{"enabled":false}');
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='stream_flow_plugins_INSERT'").get().sql;
    db.exec('DROP TRIGGER stream_flow_plugins_INSERT');
    for (const [, scope] of storedOrphans) insert.run(id, scope, '{broken');
    db.exec(trigger);
  });
  const { flowPlugins, projects } = inspectConfig(filename);
  const byScope = new Map(flowPlugins.rows.filter(row => row.id === id).map(row => [row.scope, row]));
  const reader = openProjectStore(filename, { readOnly: true });
  try {
    for (const [repository, scope] of storedOrphans) {
      await t.test(repository, () => {
        assert.throws(() => reader.gitHookDemand(repository), SyntaxError);
        const demand = plugin(projects.find(row => row.repository === repository), id).gitHookDemand;
        assert.deepEqual(demand, { enabled: null, source: 'invalid-row', scope, demandsHook: null });
        assert.equal(byScope.get(scope).orphanScope, true);
        assert.equal(byScope.get(scope).badJson, true);
        assert.equal(byScope.get(scope).unconsumedOverride, false);
      });
    }
  } finally { reader.close(); }
  assert.equal(byScope.get(missing).orphanScope, true);
  assert.equal(byScope.get(missing).unconsumedOverride, true);
  assert.equal(byScope.get(legacy).orphanScope, true);
  assert.equal(byScope.get(legacy).unconsumedOverride, false);
});

function addLegacyAnomalies(filename) {
  const raw = new DatabaseSync(filename);
  try {
    raw.exec("UPDATE instances SET state='draining' WHERE instance_id='draining'; UPDATE instances SET state='closed' WHERE instance_id='finished'");
    raw.prepare('UPDATE containers SET config_json=? WHERE project_id=?')
      .run(JSON.stringify({ guardFloor: { ...floor, deny: ['.github/workflows/'] } }), 'project:acme/removed');
    const insert = raw.prepare('INSERT INTO flow_plugins(id, scope, data) VALUES (?,?,?)');
    insert.run('foreign-plugin', 'global', '{"enabled":true}');
    // Simulate a legacy row that predates the change-stream trigger's JSON validation.
    const trigger = raw.prepare("SELECT sql FROM sqlite_schema WHERE name='stream_flow_plugins_INSERT'").get().sql;
    raw.exec('DROP TRIGGER stream_flow_plugins_INSERT');
    insert.run('agent-stop-guard', repoScope('paused'), '{broken');
    raw.exec(trigger);
    insert.run('requirement-clarification', repoScope('active'), '{"enabled":1}');
    insert.run('agent-pretool-guard', 'container:{', '{"enabled":false}');
    insert.run('orca-issue-display-name', repoScope('active'), '{"enabled":true}');
    insert.run('agent-stop-guard', 'repository:Acme/ACTIVE', '{"enabled":false}');
    raw.prepare('INSERT INTO resource_bindings (binding_id, project_id, container_id, instance_id, resource_kind, resource_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('readonly', 'project:acme/active', 'single-pr-default', 'running', 'readonly-workspace', 'fixture-workspace', 'fixture', 'fixture');
  } finally { raw.close(); }
}

test('full fixture classifies every row and reports raw floors, dual review sources and reader-specific values', async t => {
  const { dir, filename } = await tempRegistry(t);
  fullFixture(filename);
  const clean = inspectConfig(filename).flowPlugins;
  assert.equal(clean.total, 11);
  assert.equal(clean.unclassifiedCount, 0);
  addLegacyAnomalies(filename);
  await chmod(dir, 0o555);
  const before = await fingerprint(dir, filename, { stream: true });
  const report = await readCli(['--state', filename]);
  assert.deepEqual(report, JSON.parse(JSON.stringify(inspectConfig(filename))));
  assert.deepEqual(await fingerprint(dir, filename, { stream: true }), before);
  assert.equal(report.status, 'ok');
  assert.equal(report.journalMode, 'delete');
  assert.equal(report.changeSequence, before.watermark);
  assert.equal(report.retainedChangeSequence, before.cursor);
  assert.ok(report.triggers.includes('stream_containers_UPDATE'));
  assert.deepEqual(report.inFlight, {
    activeProjects: 2, pausedProjects: 1, containers: 4, activeOperations: 2,
    activeInstances: 1, drainingInstances: 1, activeReadOnlyWorkspaces: 1,
  });
  const { rows, ...counts } = report.flowPlugins;
  assert.deepEqual(counts, {
    total: 17, global: 2, repository: 11, container: 3, 'unknown-scope': 1,
    known: 16, unknownId: 1, badJson: 1, orphanScope: 3, unconsumedOverride: 2,
    scopeMismatch: 1, nonCanonicalScope: 1, unclassifiedCount: 5,
  });
  assert.equal(new Set(rows.map(row => JSON.stringify([row.id, row.scope]))).size, counts.total);
  const flagged = key => rows.filter(row => row[key]).map(row => [row.id, row.scope]);
  assert.deepEqual(flagged('badJson'), [['agent-stop-guard', repoScope('paused')]]);
  assert.deepEqual(flagged('unconsumedOverride'), [
    ['project-git-hooks', containerScope('active', 'gone')],
    ['agent-pretool-guard', containerScope('active', 'single-pr-default')],
  ]);
  assert.deepEqual(flagged('orphanScope'), [
    ['project-git-hooks', containerScope('active', 'gone')],
    ['agent-pretool-guard', repoScope('removed')], ['issue-review', repoScope('removed')],
  ]);
  assert.deepEqual(report.pretoolDisabled.map(row => [
    row.kind, row.projectState, row.activeOperations, row.activeInstances, row.drainingInstances,
  ]), [
    ['container', 'active', 1, 1, 1], ['unknown-scope', 'missing', 0, 0, 0],
    ['repository', 'active', 1, 1, 1], ['repository', 'paused', 1, 0, 0], ['repository', 'removed', 0, 0, 0],
  ]);
  assert.deepEqual(report.issueReview.map(row => [row.scope, row.status, row.enabled]), [
    ['global', 'profile-only', null], [repoScope('active'), 'aligned', false], [repoScope('legacy'), 'legacy-only', true],
    [repoScope('paused'), 'diverged', false], [repoScope('removed'), 'enabled-only', false],
  ]);
  assert.deepEqual(report.guardFloors.map(row => [row.repository, row.containerId, row.status]), [
    ['acme/active', 'secondary', 'matches-declared'],
    ['acme/active', 'single-pr-default', 'independent-tightening'],
    ['acme/paused', 'single-pr-default', 'matches-declared'],
    ['acme/removed', 'single-pr-default', 'conflict'],
  ]);

  const byPlugin = (target, id) => target.plugins.find(row => row.id === id);
  const [active, legacy, paused, removed] = report.projects;
  assert.equal(active.reviewSettings.source, 'repository');
  assert.equal(legacy.reviewSettings.source, 'legacy-flow-plugin');
  assert.equal(paused.reviewSettings.model, 'different');
  assert.equal(active.clarificationChannel.value, 'main-agent');
  assert.equal(active.clarificationChannel.value,
    readHookRegistry(filename, active.repository, 'requirement-clarification').value.interactionChannel);
  assert.equal(active.readOnlyAcceptancePretool.enabled, true);
  assert.equal(removed.plugins.find(row => row.id === 'agent-pretool-guard').hook.source, 'project-not-registered');
  const clarification = byPlugin(active, 'requirement-clarification');
  assert.equal(clarification.facade.enabled, true);
  assert.equal(clarification.hook.enabled, false);
  assert.equal(clarification.injection.enabled, true);
  assert.equal(byPlugin(paused, 'agent-stop-guard').hook.source, 'invalid-row');

  const [secondary, primary] = active.containers;
  assert.equal(primary.activeInstances, 1);
  assert.equal(secondary.activeInstances, 0);
  assert.equal(byPlugin(primary, 'project-git-hooks').gitHookDemand.demandsHook, false);
  assert.equal(byPlugin(secondary, 'project-git-hooks').gitHookDemand.demandsHook, true);
  assert.equal(byPlugin(primary, 'project-git-hooks').injection.enabled, true);
  const listed = await listFlowPlugins({ filename, repository: active.repository });
  for (const plugin of active.plugins) {
    assert.equal(plugin.facade.enabled, listed.plugins.find(row => row.id === plugin.id).enabled, plugin.id);
    if (plugin.hook) {
      assert.equal(plugin.hook.enabled, readHookRegistry(filename, active.repository, plugin.id).value.pluginEnabled, plugin.id);
    }
    assert.equal(byPlugin(primary, plugin.id).facade.enabled, await isFlowPluginEnabled(plugin.id, {
      filename, repository: active.repository, containerId: primary.containerId,
    }), plugin.id);
  }
});
