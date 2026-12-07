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
import { inspectConfig } from '../src/control/config-inspect.mjs';
import { isFlowPluginEnabled, listFlowPlugins } from '../src/control/flow-plugins.mjs';
import { readHookRegistry } from '../src/control/hook-registry-read.mjs';
import { containerPluginScope, openProjectStore } from '../src/control/project-store.mjs';

const cli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
const exec = promisify(execFile);
const repoScope = name => 'repository:acme/' + name;
const containerScope = (name, id) => containerPluginScope('acme/' + name, id);
const floor = { deny: ['.github/workflows/', 'secrets/'], allow: ['docs/a', 'docs/b'] };
const readCli = async (args, options) => JSON.parse((await exec(process.execPath, [cli, 'config', 'inspect', ...args], options)).stdout);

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
    return { size, mtimeMs, sha256, files, schema, cursor };
  } finally { db.close(); }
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
  assert.equal(report.flowPlugins.total, 0);
  assert.equal(report.flowPlugins.unclassifiedCount, 0);
  const [legacy] = report.projects;
  assert.equal(legacy.projectId, null);
  assert.deepEqual(legacy.containers, []);
  assert.equal(legacy.plugins.length, 10);
  assert.equal(legacy.plugins.find(row => row.id === 'project-git-hooks').gitHookDemand.demandsHook, true);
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
  assert.equal(report.changeSequence, before.cursor);
  assert.ok(report.triggers.includes('stream_containers_UPDATE'));
  assert.deepEqual(report.inFlight, {
    activeProjects: 2, pausedProjects: 1, containers: 4, activeOperations: 2,
    activeInstances: 1, drainingInstances: 1, activeReadOnlyWorkspaces: 1,
  });
  const { rows, ...counts } = report.flowPlugins;
  assert.deepEqual(counts, {
    total: 17, global: 2, repository: 11, container: 3, 'unknown-scope': 1,
    known: 16, unknownId: 1, badJson: 1, orphanScope: 3, unconsumedOverride: 1,
    scopeMismatch: 1, nonCanonicalScope: 1, unclassifiedCount: 5,
  });
  assert.equal(new Set(rows.map(row => JSON.stringify([row.id, row.scope]))).size, counts.total);
  const flagged = key => rows.filter(row => row[key]).map(row => [row.id, row.scope]);
  assert.deepEqual(flagged('badJson'), [['agent-stop-guard', repoScope('paused')]]);
  assert.deepEqual(flagged('unconsumedOverride'), [['agent-pretool-guard', containerScope('active', 'single-pr-default')]]);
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
