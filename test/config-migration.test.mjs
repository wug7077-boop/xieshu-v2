import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { listAgentProfiles, setAgentProfile } from '../src/control/agent-profiles.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { inspectConfig } from '../src/control/config-inspect.mjs';
import { issueReviewMaxRounds } from '../src/control/config-read.mjs';
import { archivedContainerScope as containerPluginScope, putArchivedSetting, seedConfigArchive } from './fixtures/config-archive.mjs';
import { cutoverConfig, retireConfig, shadowMigrateConfig, verifyCutoverConfig } from '../src/control/config-migration.mjs';
import { containerConfigMigrationKey, openProjectStore, singlePrPathFloor } from '../src/control/project-store.mjs';
import { workbenchCommands } from '../src/control/workbench-commands.mjs';

const main = 'acme/primary';
const aligned = 'acme/aligned';
const paused = 'acme/paused';
const containerId = 'single-pr-default';
const v1 = {schemaVersion: 1};
const declaration = {deny: ['.github/workflows/', 'private/'], allow: ['docs/a', 'docs/b']};
const now = () => '2030-01-01T00:00:00.000Z';

function registry(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'xieshu-config-migration-'));
  t.after(() => rmSync(directory, {force: true, recursive: true}));
  const filename = path.join(directory, 'registry.sqlite');
  const store = openProjectStore(filename);
  const add = (repository, state = 'active', guardFloor) => store.save({state, profile: {
    repository, baseBranch: 'main', workflow: 'check.yml', job: 'checks', allowedPaths: ['docs/a', 'docs/b'],
    ...(guardFloor && {guardFloor}),
  }}).projectId;
  const plugin = (id, enabled, repository, extra = {}) => putArchivedSetting(filename, {
    id, scope: repository ? 'repository:' + repository : 'global', enabled, updatedAt: now(), ...extra,
  });
  const read = action => {
    const db = new DatabaseSync(filename);
    try { return action(db); } finally { db.close(); }
  };
  read(seedConfigArchive);
  return {filename, store, add, plugin, read};
}

function snapshot(read) {
  return read(db => Object.fromEntries(
    ['flow_plugins', 'projects', 'containers', 'agent_profiles', 'global_config', 'project_config',
      'container_config_overrides', 'config_migrations', 'change_stream'].map(table =>
      [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
  ));
}

function archiveTriggers(read) {
  return read(db => db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='flow_plugins' ORDER BY name")
    .all().map(row => row.name));
}

const triggerNames = prefix => ['DELETE', 'INSERT', 'UPDATE'].map(operation => prefix + '_flow_plugins_' + operation);

test('offline cutover, process restart and read-only verification', t => {
  const {filename, store, add, plugin, read} = registry(t);
  const projectId = add(main, 'active', declaration);
  plugin('issue-review', true, main, {agent: 'codex', model: 'test-model', maxReviewRounds: 7});
  plugin('issue-review', false, aligned, {agent: 'claude'});
  const alignedId = add(aligned);
  const original = store.container(projectId, containerId);
  store.putContainer({...original, config: {...original.config, guardFloor: {
    ...declaration, deny: [...declaration.deny, 'restricted/'], allow: ['docs/a'],
  }}});
  store.close();
  assert.equal(shadowMigrateConfig(filename, {now}).status, 'ok');
  assert.ok(snapshot(read).agent_profiles.every(row => JSON.parse(row.data).shadowMigration === containerConfigMigrationKey));
  plugin('orca-issue-display-name', false);
  const archived = snapshot(read).flow_plugins;

  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ['bin/project.mjs', 'config', ...args, '--state', filename, '--json'], {encoding: 'utf8'}));
  const bytes = readFileSync(filename);
  const preflight = cli('cutover');
  assert.equal(preflight.status, 'ready', JSON.stringify(preflight.conflicts));
  assert.equal(preflight.phase, 'shadow');
  assert.equal(preflight.changed, false);
  assert.deepEqual(readFileSync(filename), bytes);

  const cutover = cli('cutover', '--apply');
  assert.equal(cutover.status, 'ok', JSON.stringify(cutover.conflicts));
  assert.equal(cutover.phase, 'cutover-frozen');
  assert.equal(cutover.changed, true);
  assert.equal(cutover.summary.migratedFloors, 1);
  assert.equal(cutover.summary.promotedReviewProfiles, 2);
  assert.equal(cutover.summary.totalRows, archived.length);
  assert.deepEqual(archiveTriggers(read), triggerNames('freeze'));
  assert.deepEqual(snapshot(read).flow_plugins, archived);

  // The cutover child process has exited. Force registry initialization on restart.
  read(db => db.exec('DROP INDEX change_stream_repository_seq'));
  const reopened = openProjectStore(filename);
  t.after(() => reopened.close());
  assert.equal(reopened.configAuthorityPhase(), 'cutover-frozen');
  assert.equal(reopened.agentProfile('repository:' + main, 'review').model, 'test-model');
  assert.equal(reopened.agentProfile('repository:' + aligned, 'review').agent, 'claude');
  assert.deepEqual(reopened.container(projectId, containerId).config.guardFloor, declaration);
  assert.deepEqual(reopened.containerConfigOverride(projectId, containerId).document.guardFloor.allow, ['docs/a']);
  assert.deepEqual(reopened.projectConfig(alignedId).document.review, {dispatchEnabled: false});
  assert.equal(reopened.globalConfig().document.orca.worktreeDisplayName, false);
  assert.deepEqual(archiveTriggers(read), triggerNames('freeze'));
  assert.deepEqual(issueReviewMaxRounds(reopened, main), {maxReviewRounds: 7, source: 'explicit'});
  const committed = readFileSync(filename);
  const verified = cli('verify-cutover');
  assert.equal(verified.status, 'ok', JSON.stringify(verified.conflicts));
  assert.deepEqual(verified.integrityCheck, ['ok']);
  assert.deepEqual(verified.foreignKeyViolations, []);
  assert.deepEqual(verified.shadowProfiles, []);
  assert.deepEqual(verified.freezeTriggers.sort(), triggerNames('freeze'));
  assert.deepEqual(verified.streamTriggers, []);
  assert.equal(verified.journalMode, 'delete');
  assert.equal(verified.sourceDigest, cutover.sourceDigest);
  assert.equal(cli('cutover', '--apply').changed, false);
  assert.deepEqual(readFileSync(filename), committed);
  assert.deepEqual(readdirSync(path.dirname(filename)), ['registry.sqlite']);
});

test('a precommit error rolls back final deltas, profile promotion, freeze DDL and the phase', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('issue-review', true, main, {agent: 'codex', model: 'reviewer'});
  store.close();
  assert.equal(shadowMigrateConfig(filename, {now}).status, 'ok');
  read(db => {
    db.exec(`
      INSERT INTO flow_plugins VALUES('orca-issue-display-name','global','{"enabled":false}');
      CREATE TRIGGER reject_cutover BEFORE UPDATE OF phase ON config_migrations
      WHEN NEW.phase='cutover-frozen' BEGIN SELECT RAISE(ABORT, 'injected-precommit-failure'); END
    `);
  });
  const before = snapshot(read);
  const result = cutoverConfig(filename, {apply: true, now});
  assert.equal(result.status, 'blocked', JSON.stringify(result.conflicts));
  assert.ok(result.conflicts.some(row => row.message === 'injected-precommit-failure'));
  assert.deepEqual(snapshot(read), before);
  assert.deepEqual(archiveTriggers(read), triggerNames('stream'));

  const reopened = openProjectStore(filename);
  t.after(() => reopened.close());
  assert.equal(reopened.configAuthorityPhase(), 'shadow');
  assert.equal(snapshot(read).flow_plugins.some(row => row.id === 'orca-issue-display-name' && !JSON.parse(row.data).enabled), true);
  read(db => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('frozen archive rejects SQLite writes and removed HTTP writes leave history intact', async t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  const scope = 'repository:' + main;
  plugin('issue-review', true, main, {agent: 'codex', model: 'reviewer'});
  assert.equal(cutoverConfig(filename, {apply: true, now}).status, 'ok');
  t.after(() => store.close());
  const control = await listenCommunication(communicationService(store), {port: 0, workbenchCommands: workbenchCommands(store)});
  t.after(() => control.close());
  const {file} = grantAccess(store, {
    repository: main, role: 'workbench', api: control.url,
    env: {XIESHU_COMMUNICATION_HOME: path.dirname(filename)},
  });
  const {token} = JSON.parse(readFileSync(file, 'utf8'));
  const before = snapshot(read);
  const receiptCount = () => read(db => db.prepare('SELECT COUNT(*) AS total FROM command_receipts').get().total);
  const previousReceipts = receiptCount();
  const digest = verifyCutoverConfig(filename).sourceDigest;
  read(db => {
    for (const sql of [
      "INSERT INTO flow_plugins VALUES('new-plugin', 'global', '{}')",
      "UPDATE flow_plugins SET data='{}' WHERE id='issue-review'",
      "DELETE FROM flow_plugins WHERE id='issue-review'",
    ]) assert.throws(() => db.exec(sql), /flow_plugins_frozen/);
  });
  const result = await fetch(control.url + '/v1/flow-plugins/configure', {
    method: 'POST',
    headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
    body: JSON.stringify({repository: main, id: 'issue-review', model: 'legacy-http', operationKey: 'legacy-http'}),
  });
  assert.ok([404, 405].includes(result.status), await result.text());
  assert.equal(receiptCount(), previousReceipts);
  assert.deepEqual(snapshot(read), before);
  assert.equal(verifyCutoverConfig(filename).sourceDigest, digest);
});

test('verification and repeated cutover reject a replaced freeze trigger and archive drift', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('issue-review', true, main);
  store.close();
  assert.equal(cutoverConfig(filename, {apply: true, now}).status, 'ok');
  read(db => db.exec(`
    DROP TRIGGER freeze_flow_plugins_UPDATE;
    UPDATE flow_plugins SET data='{"enabled":false}';
    CREATE TRIGGER freeze_flow_plugins_UPDATE BEFORE UPDATE ON flow_plugins BEGIN SELECT 1; END
  `));
  const bytes = readFileSync(filename);
  for (const result of [verifyCutoverConfig(filename), cutoverConfig(filename, {apply: true})]) {
    assert.equal(result.status, 'blocked');
    assert.equal(result.changed, false);
    assert.deepEqual(result.conflicts.map(row => row.reason), ['incorrect-freeze-trigger', 'flow-plugins-archive-drift']);
  }
  assert.deepEqual(readFileSync(filename), bytes);
});

test('cutover refreshes earlier shadow values from the final legacy edits and resets', t => {
  const {filename, store, add, plugin} = registry(t);
  const projectId = add(main);
  plugin('orca-issue-display-name', false);
  plugin('issue-review', true, main, {agent: 'codex', model: 'old-review', maxReviewRounds: 7});
  assert.equal(shadowMigrateConfig(filename, {now}).status, 'ok');
  plugin('orca-issue-display-name', true);
  plugin('issue-review', true, main, {agent: 'codex', model: 'new-review', maxReviewRounds: 8});
  let plan = cutoverConfig(filename);
  assert.equal(plan.status, 'ready', JSON.stringify(plan.conflicts));
  assert.equal(plan.checks.find(row => row.scope === main && row.field === 'review.maxReviewRounds').after, 8);
  plugin('issue-review', false, main);
  plan = cutoverConfig(filename, {apply: true, now});
  assert.equal(plan.status, 'ok', JSON.stringify(plan.conflicts));
  assert.deepEqual(store.projectConfig(projectId).document.review, {dispatchEnabled: false});
  assert.equal(store.globalConfig().document.orca.worktreeDisplayName, true);
  assert.equal(store.agentProfile('repository:' + main, 'review'), null);
  assert.equal(verifyCutoverConfig(filename).status, 'ok');
  store.close();
});

test('cutover detects edits to its tracked shadow targets', t => {
  const {filename, store, add, plugin} = registry(t);
  add(main);
  plugin('orca-issue-display-name', false);
  assert.equal(shadowMigrateConfig(filename, {now}).status, 'ok');
  store.putGlobalConfig({set: {'orca.worktreeDisplayName': true}}, {expectedRevision: 1});
  const before = readFileSync(filename);
  const result = cutoverConfig(filename, {apply: true, now});
  assert.equal(result.status, 'blocked');
  assert.ok(result.conflicts.some(row => row.reason === 'shadow-target-drift'));
  assert.deepEqual(readFileSync(filename), before);
  store.close();
});

test('cutover reconciles unchanged rows carried across earlier-format shadow rehearsals', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('orca-issue-display-name', false);
  assert.equal(shadowMigrateConfig(filename, {now}).status, 'ok');
  const earlierFormat = () => read(db => db.exec("UPDATE config_migrations SET summary_json=json_remove(summary_json, '$.shadowDocuments')"));
  earlierFormat();
  plugin('issue-revision-admission', true, main);
  assert.equal(shadowMigrateConfig(filename, {now: () => '2030-01-02T00:00:00.000Z'}).status, 'ok');
  earlierFormat();
  assert.equal(store.globalConfig().updatedAt, now());
  plugin('orca-issue-display-name', true);
  const result = cutoverConfig(filename, {apply: true, now});
  assert.equal(result.status, 'ok', JSON.stringify(result.conflicts));
  assert.equal(store.globalConfig().document.orca.worktreeDisplayName, true);
  store.close();
});

test('earlier-format shadow markers do not authorize removing independent container overrides', t => {
  const {filename, store, add, plugin, read} = registry(t);
  const id = add(main);
  store.putContainerConfigOverride(id, containerId, {set: {'candidates.dualCandidate': true}},
    {expectedRevision: 0, updatedAt: '2029-12-31T00:00:00.000Z'});
  plugin('dual-candidate', true, main);
  assert.equal(shadowMigrateConfig(filename, {now}).status, 'ok');
  read(db => db.exec("UPDATE config_migrations SET summary_json=json_remove(summary_json, '$.shadowDocuments')"));
  plugin('dual-candidate', false, main);
  const before = readFileSync(filename);
  const result = cutoverConfig(filename, {apply: true, now});
  assert.equal(result.status, 'blocked');
  assert.ok(result.unexplainedDifferences.some(row => row.field === 'dual-candidate.containerEffective' &&
    row.before === false && row.after === true));
  assert.deepEqual(readFileSync(filename), before);
  assert.equal(store.containerConfigOverride(id, containerId).document.candidates.dualCandidate, true);
  store.close();
});

test('only tracked shadow fields follow a changed legacy container setting', async t => {
  for (const olderFormat of [false, true]) await t.test(olderFormat ? 'ambiguous old override' : 'tracked projection', t => {
    const {filename, store, add, plugin, read} = registry(t);
    const id = add(main);
    const scope = containerPluginScope(main, containerId);
    if (olderFormat) store.putContainerConfigOverride(id, containerId, {set: {'gitHooks.installationRequested': true}},
      {expectedRevision: 0, updatedAt: '2029-12-31T00:00:00.000Z'});
    plugin('project-git-hooks', true, main, {scope});
    assert.equal(shadowMigrateConfig(filename, {now}).status, 'ok');
    if (olderFormat) read(db => db.exec("UPDATE config_migrations SET summary_json=json_remove(summary_json, '$.shadowDocuments')"));
    plugin('project-git-hooks', false, main, {scope});
    const result = cutoverConfig(filename, {apply: true, now});
    assert.equal(result.status, olderFormat ? 'blocked' : 'ok', JSON.stringify(result.conflicts));
    if (olderFormat) assert.ok(result.conflicts.some(row => row.reason === 'existing-shadow-override'));
    assert.equal(store.containerConfigOverride(id, containerId).document.gitHooks.installationRequested, olderFormat);
    store.close();
  });
});

test('release verification tolerates reserialization of equivalent container declarations on open', t => {
  const {filename, store, add, read} = registry(t);
  const id = add(main, 'active', declaration);
  const row = store.container(id, containerId);
  const {guardFloor, ...otherConfig} = row.config;
  store.putContainer({...row, config: {
    guardFloor: {...guardFloor, deny: [...guardFloor.deny].reverse(), allow: [...guardFloor.allow].reverse()},
    ...otherConfig,
  }});
  store.close();
  const declared = () => read(db => db.prepare('SELECT config_json FROM containers WHERE project_id=? AND container_id=?')
    .get(id, containerId).config_json);
  const before = declared();
  assert.equal(cutoverConfig(filename, {apply: true, now}).status, 'ok');
  openProjectStore(filename).close();
  assert.notEqual(declared(), before);
  assert.deepEqual(JSON.parse(declared()), row.config);
  const result = verifyCutoverConfig(filename);
  assert.equal(result.status, 'ok', JSON.stringify(result.conflicts));
  const repeated = cutoverConfig(filename, {apply: true, now});
  assert.deepEqual([repeated.status, repeated.changed], ['ok', false]);
  read(db => db.prepare("UPDATE containers SET config_json=json_set(config_json, '$.guardFloor.deny[#]', 'restricted/') WHERE project_id=? AND container_id=?")
    .run(id, containerId));
  assert.ok(verifyCutoverConfig(filename).conflicts.some(row => row.reason === 'cutover-target-drift'));
});

test('cutover normalizes a stored floor equal to the inherited platform floor', t => {
  const {filename, store, add} = registry(t);
  const id = add(main, 'active', {});
  const row = store.container(id, containerId);
  store.putContainer({...row, config: {...row.config, guardFloor: {deny: ['.github/workflows/']}}});
  store.close();
  const applied = cutoverConfig(filename, {apply: true, now});
  assert.equal(applied.status, 'ok', JSON.stringify(applied.conflicts));
  assert.equal(applied.summary.migratedFloors, 0);
  const reopened = openProjectStore(filename);
  try { assert.deepEqual(reopened.container(id, containerId).config.guardFloor, {}); }
  finally { reopened.close(); }
  const before = readFileSync(filename);
  const verified = verifyCutoverConfig(filename);
  assert.equal(verified.status, 'ok', JSON.stringify(verified.conflicts));
  const repeated = cutoverConfig(filename, {apply: true, now});
  assert.deepEqual([repeated.status, repeated.changed], ['ok', false]);
  assert.deepEqual(readFileSync(filename), before);
});

test('release verification rejects lost target rows even when SQLite and the archive are intact', t => {
  const {filename, store, add, plugin, read} = registry(t);
  const id = add(main);
  plugin('issue-revision-admission', true, main);
  store.close();
  assert.equal(cutoverConfig(filename, {apply: true, now}).status, 'ok');
  read(db => db.prepare('DELETE FROM project_config WHERE project_id=?').run(id));
  const before = readFileSync(filename);
  const verified = verifyCutoverConfig(filename);
  assert.equal(verified.status, 'blocked');
  assert.deepEqual(verified.foreignKeyViolations, []);
  assert.deepEqual(verified.integrityCheck, ['ok']);
  assert.ok(verified.conflicts.some(row => row.reason === 'cutover-target-drift'));
  assert.equal(cutoverConfig(filename, {apply: true}).status, 'blocked');
  assert.deepEqual(readFileSync(filename), before);
});

test('cutover rejects malformed source keys and noncanonical shadow profile scopes without writing', t => {
  const {filename, store, add, read} = registry(t);
  add(main);
  store.putAgentProfile({scope: 'repository:bad', role: 'review', agent: 'codex', shadowMigration: containerConfigMigrationKey});
  store.close();
  const before = readFileSync(filename);
  for (const apply of [false, true]) {
    const report = cutoverConfig(filename, {apply});
    assert.equal(report.status, 'blocked');
    assert.ok(report.conflicts.some(row => row.reason === 'invalid-agent-profile' && row.scope === 'repository:bad'));
  }
  assert.deepEqual(readFileSync(filename), before);

  const corrupt = path.join(path.dirname(filename), 'malformed.sqlite');
  const db = new DatabaseSync(corrupt);
  try {
    db.exec('CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare("INSERT INTO projects VALUES(X'61',?)").run(JSON.stringify({profile: {repository: main, baseBranch: 'main'}, state: 'active'}));
  } finally { db.close(); }
  const corruptBefore = readFileSync(corrupt);
  const report = cutoverConfig(corrupt, {apply: true});
  assert.equal(report.status, 'blocked');
  assert.equal(report.conflicts[0].reason, 'cutover-preflight-failed');
  assert.deepEqual(readFileSync(corrupt), corruptBefore);
  assert.equal(read(db => db.prepare('SELECT count(*) AS n FROM config_migrations').get().n), 0);
});

test('cutover preflight blocks active PreTool branch B and rechecks source and targets under the write lock', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('agent-pretool-guard', false, main);
  const before = readFileSync(filename);
  const blocked = cutoverConfig(filename, {apply: true, now});
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.pretoolBranch, 'B');
  assert.deepEqual(readFileSync(filename), before);

  plugin('agent-pretool-guard', true, main);
  for (const mutate of [
    () => plugin('agent-stop-guard', false, main),
    () => store.putGlobalConfig({set: {'orca.worktreeDisplayName': false}}, {expectedRevision: 0, updatedAt: now()}),
  ]) {
    const result = cutoverConfig(filename, {apply: true, now: () => {
      mutate();
      return now();
    }});
    assert.equal(result.status, 'blocked');
    assert.deepEqual(result.conflicts, [{reason: 'snapshot-changed'}]);
    assert.equal(store.configAuthorityPhase(), 'legacy');
    assert.deepEqual(archiveTriggers(read), triggerNames('stream'));
  }
  store.close();
});

test('cutover on a registry initially without an archive verifies its recorded absence', t => {
  const {filename, store, add, read} = registry(t);
  add(main);
  store.close();
  read(db => db.exec('DROP TABLE flow_plugins; DROP TABLE config_migrations'));
  const cutover = cutoverConfig(filename, {apply: true, now});
  assert.equal(cutover.status, 'ok', JSON.stringify(cutover.conflicts));
  assert.equal(cutover.summary.archivePresent, false);
  const verified = verifyCutoverConfig(filename);
  assert.equal(verified.status, 'ok', JSON.stringify(verified.conflicts));
  assert.deepEqual(verified.freezeTriggers, []);
  assert.equal(verified.sourceDigest, cutover.sourceDigest);

  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ['bin/project.mjs', 'config', 'retire', ...args, '--state', filename, '--json'], {encoding: 'utf8'}));
  const preflight = cli();
  assert.equal(preflight.status, 'ready', JSON.stringify(preflight.conflicts));
  assert.equal(cli('--apply').status, 'ok');
  assert.equal(cli('--apply').changed, false);
  assert.equal(archiveSchemaCount(read), 0);
});

test('retirement still blocks stray freeze triggers and a missing recorded archive', t => {
  const {filename, store, read} = registry(t);
  store.close();
  assert.equal(cutoverConfig(filename, {apply: true, now}).status, 'ok');
  read(db => db.exec(`CREATE TRIGGER freeze_flow_plugins_stray AFTER INSERT ON projects BEGIN SELECT 1; END`));
  const stray = retireConfig(filename);
  assert.equal(stray.status, 'blocked');
  assert.ok(stray.conflicts.some(row => row.reason === 'incorrect-freeze-trigger'));

  read(db => db.exec('DROP TRIGGER freeze_flow_plugins_stray; DROP TABLE flow_plugins'));
  const missingArchive = retireConfig(filename);
  assert.equal(missingArchive.status, 'blocked');
  assert.ok(missingArchive.conflicts.some(row => row.reason === 'flow-plugins-archive-drift'));
});

test('CLI dry run and two shadow commits reconcile all ten plugins, archived rows, reviews and Floors', t => {
  const {filename, store, add, plugin, read} = registry(t);
  const primary = add(main, 'active', declaration);
  const equal = add(aligned, 'active', declaration);
  const historical = add(paused, 'paused');
  const record = store.container(primary, containerId);
  store.putContainer({...record, config: {...record.config, guardFloor: {
    ...declaration, deny: ['restricted/', ...declaration.deny, 'restricted/'], allow: ['docs/a'], nodes: {'extra-check': true},
  }}});
  plugin('orca-issue-display-name', false);
  plugin('workbench-control', false);
  plugin('requirement-clarification', true, main);
  plugin('agent-stop-guard', false, main);
  plugin('project-git-hooks', true, main);
  plugin('project-git-hooks', false, main, {scope: containerPluginScope(main, containerId)});
  plugin('issue-revision-admission', true, main);
  plugin('dual-candidate', true, main);
  plugin('issue-review', true, main, {agent: 'codex', model: 'test-model'});
  plugin('issue-review', false, aligned, {agent: 'claude'});
  store.putAgentProfile({scope: 'repository:' + aligned, role: 'review', agent: 'claude', updatedAt: now()});
  plugin('issue-review', false, paused);
  plugin('agent-pretool-guard', true, main);
  plugin('agent-pretool-guard', false, paused);
  plugin('delivery-verification', false, main);
  plugin('worktree-git-hooks', false, main, {config: {}});
  store.close();

  const before = snapshot(read);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    'bin/project.mjs', 'config', 'shadow-migrate', '--state', filename, ...args,
  ], {encoding: 'utf8'}));
  const bytes = readFileSync(filename);
  const dry = cli('--dry-run');
  assert.equal(dry.status, 'ready', JSON.stringify(dry.conflicts));
  assert.deepEqual(readFileSync(filename), bytes);
  assert.equal(dry.pretoolBranch, 'A');
  assert.deepEqual(dry.archived.map(row => row.classification).sort(), ['paused-pretool-disabled', 'retired-unconsumed']);
  assert.deepEqual(dry.issueReview.map(row => row.status).sort(), ['aligned', 'enabled-only', 'legacy-only']);
  assert.ok(dry.checks.some(row => row.field === 'effectivePathFloor' && row.before === null && row.after === null));
  const first = cli();
  assert.equal(first.status, 'ok', JSON.stringify(first.conflicts));
  assert.equal(first.changed, true);
  assert.equal(first.phase, 'shadow');
  assert.equal(first.unclassifiedCount, 0);
  assert.equal(first.unexplainedDifferenceCount, 0);
  const applied = snapshot(read);
  const committedBytes = readFileSync(filename);
  const second = cli();
  assert.equal(second.status, 'ok');
  assert.equal(second.changed, false);
  assert.equal(first.sourceDigest, second.sourceDigest);
  assert.deepEqual(snapshot(read), applied);
  assert.deepEqual(readFileSync(filename), committedBytes);
  assert.deepEqual(applied.flow_plugins, before.flow_plugins);
  assert.deepEqual(applied.projects, before.projects);
  assert.deepEqual(applied.containers, before.containers);
  assert.deepEqual(applied.change_stream, before.change_stream);

  const reader = openProjectStore(filename, {readOnly: true});
  try {
    assert.deepEqual(reader.globalConfig().document, {...v1, orca: {worktreeDisplayName: false},
      interaction: {operatorChannel: 'main-agent'}});
    assert.deepEqual(reader.projectConfig(primary).document, {...v1, admission: {requireApprovedRevision: true},
      candidates: {dualCandidate: true}, clarification: {enabled: true}, gitHooks: {installationRequested: true},
      guards: {stop: {enabled: false}}, review: {dispatchEnabled: true}});
    assert.deepEqual(reader.containerConfigOverride(primary, containerId).document, {...v1,
      gitHooks: {installationRequested: false},
      guardFloor: {deny: [...declaration.deny, 'restricted/'], allow: ['docs/a'], nodes: {'extra-check': true}}});
    assert.equal(reader.containerConfigOverride(equal, containerId).revision, 0);
    assert.equal(reader.containerConfigOverride(historical, containerId).revision, 0);
    assert.equal(reader.agentProfile('repository:' + main, 'review').shadowMigration, containerConfigMigrationKey);
    assert.equal(JSON.parse(applied.agent_profiles.find(row => row.scope === 'repository:' + main).data).agent, 'codex');
    assert.equal(reader.agentProfile('repository:' + paused, 'review'), null);
    assert.equal(reader.configMigration(containerConfigMigrationKey).phase, 'shadow');
  } finally { reader.close(); }
  read(db => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('only changed Floor fields are persisted when a tightening inherits deny and nodes', t => {
  const {filename, store, add, read} = registry(t);
  const id = add(main, 'active', declaration);
  const record = store.container(id, containerId);
  store.putContainer({...record, config: {...record.config, guardFloor: {...declaration, allow: ['docs/a']}}});
  store.close();
  assert.equal(shadowMigrateConfig(filename).status, 'ok');
  assert.deepEqual(JSON.parse(snapshot(read).container_config_overrides[0].config_json), {guardFloor: {allow: ['docs/a']}});
});

for (const [fixture, setup, reason] of [
  ['enabled retired switch', ({plugin}) => plugin('worktree-git-hooks', true, main), 'invalid-retired-plugin'],
  ['retired switch with payload', ({plugin}) => plugin('worktree-git-hooks', false, main, {config: {install: 'yes'}}), 'invalid-retired-plugin'],
  ['retired switch with bad JSON', ({read}) => read(db => {
    db.exec('DROP TRIGGER stream_flow_plugins_INSERT');
    db.prepare('INSERT INTO flow_plugins VALUES(?,?,?)').run('worktree-git-hooks', 'repository:' + main, '{');
  }), 'invalid-retired-plugin'],
  ['diverged review', ({store, plugin}) => {
    plugin('issue-review', true, main, {agent: 'codex'});
    store.putAgentProfile({scope: 'repository:' + main, role: 'review', agent: 'claude'});
  }, 'issue-review-diverged'],
  ['active PreTool disabled', ({plugin}) => plugin('agent-pretool-guard', false, main), 'pretool-branch-b'],
  ['missing stored Floor', ({read}) => read(db => db.exec("UPDATE containers SET config_json='{}'")), 'missing-stored-floor'],
  ['weaker stored Floor', ({read}) => read(db => db.prepare('UPDATE containers SET config_json=?')
    .run(JSON.stringify({guardFloor: {deny: ['.github/workflows/'], allow: declaration.allow}}))), 'weaker-than-declared'],
  ['preexisting target differs from legacy default', ({store}) =>
    store.putGlobalConfig({set: {'orca.worktreeDisplayName': false}}, {expectedRevision: 0}), null],
]) {
  test(`${fixture} blocks without leaving schema or data changes`, t => {
    const data = registry(t);
    data.add(main, 'active', declaration);
    data.plugin('workbench-control', false);
    setup(data);
    data.store.close();
    const before = readFileSync(data.filename);
    const result = shadowMigrateConfig(data.filename);
    assert.equal(result.status, 'blocked');
    if (reason) assert.ok(result.conflicts.some(item => item.reason === reason), JSON.stringify(result.conflicts));
    else assert.ok(result.unexplainedDifferenceCount > 0);
    if (reason === 'pretool-branch-b') assert.equal(result.pretoolBranch, 'B');
    assert.deepEqual(readFileSync(data.filename), before);
  });
}

test('unclassified plugin blocks a cold database without backfilling identity or creating destinations', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('unknown-plugin', false, main);
  store.close();
  read(db => db.exec(`DROP TABLE container_config_overrides; DROP TABLE project_config;
    DROP TABLE global_config; DROP TABLE config_migrations; DELETE FROM containers;`));
  const before = readFileSync(filename);
  assert.equal(inspectConfig(filename).flowPlugins.unclassifiedCount, 1);
  const migration = shadowMigrateConfig(filename);
  assert.equal(migration.status, 'blocked');
  assert.equal(migration.unclassifiedCount, 1);
  assert.deepEqual(readFileSync(filename), before);
});

test('failed write rolls back earlier target rows, review backfill and change events', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('orca-issue-display-name', false);
  plugin('issue-review', true, main, {agent: 'codex'});
  store.close();
  read(db => db.exec(`CREATE TRIGGER fail_shadow BEFORE INSERT ON config_migrations
    BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END`));
  const before = snapshot(read);
  const result = shadowMigrateConfig(filename, {now});
  assert.equal(result.status, 'blocked');
  assert.match(result.conflicts.at(-1).message, /fixture interrupted/);
  assert.deepEqual(snapshot(read), before);
});

test('changed source or target between preflight and apply is rejected', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('issue-review', true, main);
  for (const change of [
    () => plugin('issue-review', false, main),
    () => store.putGlobalConfig({set: {'orca.worktreeDisplayName': true}}, {expectedRevision: 0}),
  ]) {
    const result = shadowMigrateConfig(filename, {now: () => { change(); return now(); }});
    assert.equal(result.status, 'blocked');
    assert.equal(result.conflicts.at(-1).reason, 'snapshot-changed');
    assert.equal(snapshot(read).config_migrations.length, 0);
    assert.equal(snapshot(read).project_config.length, 0);
  }
  store.close();
});

test('shadow migration never replaces a frozen or retired receipt', t => {
  const {filename, store, add} = registry(t);
  add(main);
  for (const phase of ['cutover-frozen', 'retired']) {
    store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase, updatedAt: now()});
    const result = shadowMigrateConfig(filename);
    assert.equal(result.status, 'blocked');
    assert.equal(result.conflicts[0].reason, 'migration-phase-frozen');
    assert.equal(store.configMigration(containerConfigMigrationKey).phase, phase);
  }
  store.close();
});

for (const [id, field, value, baseline] of [
  ['dual-candidate', 'candidates.dualCandidate', true, false],
  ['issue-revision-admission', 'admission.requireApprovedRevision', true, false],
  ['issue-review', 'review.dispatchEnabled', false, true],
]) {
  test(`a preexisting container override for ${id} must match the legacy effective setting`, t => {
    const {filename, store, add, read} = registry(t);
    const projectId = add(main);
    store.putContainerConfigOverride(projectId, containerId, {set: {[field]: value}}, {expectedRevision: 0});
    store.close();
    const before = readFileSync(filename);
    const result = shadowMigrateConfig(filename);
    assert.equal(result.status, 'blocked');
    assert.ok(result.unexplainedDifferences.some(diff =>
      diff.scope === JSON.stringify([main, containerId]) && diff.field === id + '.containerEffective' &&
      diff.before === baseline && diff.after === value));
    assert.deepEqual(readFileSync(filename), before);
    assert.equal(snapshot(read).config_migrations.length, 0);

    putArchivedSetting(filename, {id, scope: 'repository:' + main, enabled: value});
    assert.equal(shadowMigrateConfig(filename).status, 'ok');
    assert.equal(snapshot(read).container_config_overrides[0].revision, 1);
  });
}

for (const table of ['clarification_topics', 'investigation_decisions']) {
  test(`unreadable ${table} arriving after preflight invalidates the snapshot`, t => {
    const {filename, store, add, plugin, read} = registry(t);
    add(main);
    plugin('requirement-clarification', true, main);
    plugin('workbench-control', false);
    store.close();
    read(db => db.prepare(table === 'clarification_topics'
      ? 'INSERT INTO clarification_topics VALUES(?,?,?)'
      : 'INSERT INTO investigation_decisions VALUES(?,?)')
      .run(...(table === 'clarification_topics' ? [main, 'test-topic'] : ['test-decision']), '{}'));
    assert.equal(shadowMigrateConfig(filename, {apply: false}).status, 'ready');
    const apply = shadowMigrateConfig(filename, {now: () => {
      read(db => {
        // The fixture simulates a legacy row that bypassed the event trigger.
        db.exec(`DROP TRIGGER IF EXISTS stream_${table}_UPDATE`);
        db.prepare(`UPDATE ${table} SET data=?`).run('{broken');
      });
      return now();
    }});
    assert.equal(apply.status, 'blocked');
    assert.equal(apply.conflicts.at(-1).reason, 'snapshot-changed');
    const after = snapshot(read);
    assert.equal(after.config_migrations.length, 0);
    assert.equal(after.global_config.length, 0);
    assert.equal(after.project_config.length, 0);
    assert.equal(shadowMigrateConfig(filename, {apply: false}).status, 'blocked');
  });
}

test('a Git Hook demand read becoming unavailable after preflight invalidates the snapshot', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('workbench-control', false);
  store.close();
  assert.equal(shadowMigrateConfig(filename, {apply: false}).status, 'ready');
  const result = shadowMigrateConfig(filename, {now: () => {
    read(db => db.prepare('INSERT INTO operations VALUES(?,?,?)').run(main, 'bad-operation', 'null'));
    return now();
  }});
  assert.equal(result.status, 'blocked');
  assert.equal(result.conflicts.at(-1).reason, 'snapshot-changed');
  assert.equal(snapshot(read).config_migrations.length, 0);
  assert.equal(shadowMigrateConfig(filename, {apply: false}).status, 'blocked');
});

test('removed projects and tombstoned containers retain mappable settings while their owners exist', t => {
  const {filename, store, add, plugin, read} = registry(t);
  const removed = add(main, 'removed');
  const active = add(aligned);
  plugin('issue-review', false, main);
  const scope = containerPluginScope(aligned, containerId);
  plugin('project-git-hooks', false, aligned, {scope});
  store.close();
  read(db => db.prepare("UPDATE containers SET state='tombstone' WHERE project_id=? AND container_id=?")
    .run(active, containerId));

  const before = snapshot(read);
  const result = shadowMigrateConfig(filename);
  assert.equal(result.status, 'ok', JSON.stringify(result.conflicts));
  assert.equal(result.unexplainedDifferenceCount, 0);
  assert.ok(result.rows.some(row => row.scope === scope && row.classification === 'mapped'));
  assert.deepEqual(result.checks.find(row => row.field === 'project-git-hooks.demand' && row.scope === aligned),
    {scope: aligned, field: 'project-git-hooks.demand', before: false, after: false});
  const applied = snapshot(read);
  assert.deepEqual(applied.flow_plugins, before.flow_plugins);
  assert.deepEqual(applied.projects, before.projects);
  assert.deepEqual(applied.containers, before.containers);
  const shadow = openProjectStore(filename, {readOnly: true});
  try {
    assert.equal(shadow.projectConfig(removed).document.review.dispatchEnabled, false);
    assert.equal(shadow.containerConfigOverride(active, containerId).document.gitHooks.installationRequested, false);
  } finally { shadow.close(); }
  assert.equal(shadowMigrateConfig(filename).changed, false);
  assert.deepEqual(snapshot(read), applied);
});

test('known settings still block when their project or default container owner is absent', t => {
  const {filename, store, add, plugin, read} = registry(t);
  const projectId = add(main);
  plugin('issue-review', false, 'acme/missing');
  const scope = containerPluginScope(main, containerId);
  plugin('project-git-hooks', false, main, {scope});
  store.close();
  read(db => db.prepare('DELETE FROM containers WHERE project_id=?').run(projectId));
  const before = readFileSync(filename);
  const result = shadowMigrateConfig(filename);
  assert.equal(result.status, 'blocked');
  for (const missing of ['repository:acme/missing', scope]) {
    assert.ok(result.conflicts.some(row => row.scope === missing && row.reason === 'missing-config-owner'));
  }
  assert.deepEqual(readFileSync(filename), before);
});

test('CLI reports an invalid legacy single-PR profile as a structured conflict', t => {
  const {filename, store, add, read} = registry(t);
  const projectId = add(main);
  store.close();
  read(db => db.prepare("UPDATE projects SET data=json_set(data, '$.profile.workflow', 1) WHERE repository=?").run(main));
  const before = readFileSync(filename);
  for (const flags of [['--dry-run'], []]) {
    const cli = spawnSync(process.execPath, ['bin/project.mjs', 'config', 'shadow-migrate', '--state', filename, ...flags],
      {encoding: 'utf8'});
    assert.equal(cli.status, 1);
    assert.ok(cli.stdout, cli.stderr);
    const result = JSON.parse(cli.stdout);
    assert.equal(result.status, 'blocked');
    assert.equal(result.changed, false);
    assert.ok(result.conflicts.some(row => row.projectId === projectId && row.containerId === containerId &&
      row.reason === 'invalid-floor-or-declaration'));
    assert.deepEqual(readFileSync(filename), before);
  }
});

test('a renamed source after preflight returns snapshot-changed without recreating the path', t => {
  const {filename, store, add, plugin} = registry(t);
  add(main);
  plugin('workbench-control', false);
  store.close();
  const moved = filename + '.moved';
  const original = readFileSync(filename);
  const result = shadowMigrateConfig(filename, {now: () => {
    renameSync(filename, moved);
    return now();
  }});
  assert.equal(result.status, 'blocked');
  assert.equal(result.conflicts.at(-1).reason, 'snapshot-changed');
  assert.equal(existsSync(filename), false);
  assert.deepEqual(readFileSync(moved), original);
});

test('shadow review archive inspection preserves legacy evidence and explicit profile edits take precedence', async t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('issue-review', true, main, {agent: 'codex', model: 'legacy-model'});
  store.close();

  const review = async () => (await listAgentProfiles({filename, repository: main})).profiles.find(row => row.role === 'review');
  const original = inspectConfig(filename).projects[0].reviewSettings;
  assert.equal(original.source, 'legacy-flow-plugin');
  const first = shadowMigrateConfig(filename);
  assert.equal(first.status, 'ok');
  assert.equal(first.phase, 'shadow');
  assert.deepEqual(inspectConfig(filename).projects[0].reviewSettings, original);
  assert.equal(JSON.parse(snapshot(read).agent_profiles[0].data).agent, 'codex');
  const second = shadowMigrateConfig(filename);
  assert.equal(second.status, 'ok');
  assert.equal(second.changed, false);
  assert.equal(second.sourceDigest, first.sourceDigest);

  await setAgentProfile({role: 'review', repository: main, agent: 'claude'}, {filename, now});
  assert.equal((await review()).effective.source, 'repository');
  assert.equal((await review()).effective.agent, 'claude');
});

test('a legacy acceptance Git Hook override is a contract conflict during planning', async t => {
  const {filename, store, add, plugin, read} = registry(t);
  const projectId = add(main);
  store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
  const scope = containerPluginScope(main, 'acceptance');
  putArchivedSetting(filename, {id: 'project-git-hooks', scope, enabled: false});
  plugin('workbench-control', false);
  store.close();

  const before = readFileSync(filename);
  const dryRun = shadowMigrateConfig(filename, {apply: false});
  assert.equal(dryRun.status, 'blocked');
  assert.equal(dryRun.unclassifiedCount, 0);
  assert.deepEqual(dryRun.rows.find(row => row.scope === scope), {id: 'project-git-hooks', scope, classification: 'conflict'});
  assert.deepEqual(dryRun.conflicts.filter(row => row.scope === scope), [{
    id: 'project-git-hooks', scope, reason: 'unsupported-container-override',
    projectId, containerId: 'acceptance', businessType: 'acceptance', field: 'gitHooks.installationRequested',
    resolution: 'manual-cleanup-before-cutover', message: '该遗留容器覆盖不在 C0 允许字段内，须在切权前人工清理',
  }]);
  assert.ok(!dryRun.checks.some(row => row.scope === scope && row.expectedDifference === 'acceptance-container-cutover'));
  assert.deepEqual(shadowMigrateConfig(filename, {now: () => assert.fail('规划阻断后不应进入写入')}), dryRun);
  assert.deepEqual(readFileSync(filename), before);
  const after = snapshot(read);
  assert.equal(after.global_config.length, 0);
  assert.equal(after.container_config_overrides.length, 0);
  assert.equal(after.config_migrations.length, 0);
});

test('default shadow rehearsal reports an unreadable registry as JSON without modifying it', t => {
  const {filename, store} = registry(t);
  store.close();
  const bytes = Buffer.from('not a SQLite registry');
  writeFileSync(filename, bytes);
  const directory = path.dirname(filename);
  for (const flags of [[], ['--state', filename], ['--dry-run']]) {
    const cli = spawnSync(process.execPath, ['bin/project.mjs', 'config', 'shadow-migrate', ...flags], {
      encoding: 'utf8', env: {...process.env, XIESHU_PROJECT_STATE: filename, TMPDIR: directory},
    });
    assert.equal(cli.status, 1);
    assert.ok(cli.stdout, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), {
      path: filename, exists: true, status: 'unreadable', error: 'ERR_SQLITE_ERROR', changed: false,
    });
    assert.deepEqual(readFileSync(filename), bytes);
    assert.deepEqual(readdirSync(directory), ['registry.sqlite']);
  }
});

test('shadow Git Hook demand predicts the runtime effect of a standalone container declaration', t => {
  const {filename, store} = registry(t);
  t.after(() => store.close());
  const {projectId} = store.save({state: 'active', profile: {repository: main}});
  const containerId = 'standalone-task';
  store.putContainer({projectId, containerId, businessType: 'standalone-task', name: 'standalone',
    config: {gitHooks: {installationRequested: false}}});
  const legacy = inspectConfig(filename).projects[0].plugins.find(row => row.id === 'project-git-hooks').gitHookDemand.demandsHook;
  const draft = shadowMigrateConfig(filename, {apply: false});
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'cutover-frozen'});
  const effective = store.gitHookDemand(main).demanders.length > 0;
  assert.deepEqual([legacy, effective], [true, false]);
  for (const scope of [main, JSON.stringify([main, containerId])]) {
    const field = 'project-git-hooks.demand';
    assert.deepEqual(draft.unexplainedDifferences.find(row => row.scope === scope && row.field === field),
      {scope, field, before: legacy, after: effective});
  }
  assert.equal(draft.status, 'blocked');
});

test('ordinary acceptance demand drop is an explained cutover delta, including the project aggregate', t => {
  const {filename, store} = registry(t);
  t.after(() => store.close());
  const projectId = store.save({state: 'active', profile: {repository: main}}).projectId;
  store.deleteContainer(projectId, containerId);
  store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
  putArchivedSetting(filename, {id: 'project-git-hooks', scope: 'repository:' + main, enabled: true, updatedAt: now()});

  const draft = shadowMigrateConfig(filename, {apply: false});
  assert.equal(draft.status, 'ready', JSON.stringify(draft.unexplainedDifferences));
  assert.equal(draft.unexplainedDifferenceCount, 0);
  for (const scope of [main, JSON.stringify([main, 'acceptance'])]) {
    assert.ok(draft.checks.some(row => row.scope === scope && row.field === 'project-git-hooks.demand' &&
      row.before === true && row.after === false && row.expectedDifference === 'acceptance-container-cutover'));
  }
  const applied = JSON.parse(execFileSync(process.execPath, [
    'bin/project.mjs', 'config', 'shadow-migrate', '--state', filename,
  ], {encoding: 'utf8'}));
  assert.equal(applied.status, 'ok');
  assert.equal(applied.changed, true);
});

test('acceptance demand drop is explained alongside an unchanged writable container demand', t => {
  const {filename, store} = registry(t);
  t.after(() => store.close());
  const projectId = store.save({state: 'active', profile: {repository: main}}).projectId;
  store.putContainer({projectId, containerId, businessType: 'single-pr', name: 'writer'});
  store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
  putArchivedSetting(filename, {id: 'project-git-hooks', scope: 'repository:' + main, enabled: true, updatedAt: now()});

  const draft = shadowMigrateConfig(filename, {apply: false});
  assert.equal(draft.status, 'ready', JSON.stringify(draft.unexplainedDifferences));
  assert.equal(draft.unexplainedDifferenceCount, 0);
  const acceptanceScope = JSON.stringify([main, 'acceptance']);
  const writerScope = JSON.stringify([main, containerId]);
  assert.ok(draft.checks.some(row => row.scope === acceptanceScope && row.field === 'project-git-hooks.demand' &&
    row.before === true && row.after === false && row.expectedDifference === 'acceptance-container-cutover'));
  assert.ok(draft.checks.some(row => row.scope === writerScope && row.field === 'project-git-hooks.demand' &&
    row.before === true && row.after === true));
  assert.ok(draft.checks.some(row => row.scope === main && row.field === 'project-git-hooks.demand' &&
    row.before === true && row.after === true));
});

test('acceptance explanation does not hide a writable-container demand mismatch', t => {
  const {filename, store} = registry(t);
  t.after(() => store.close());
  const projectId = store.save({state: 'active', profile: {repository: main}}).projectId;
  store.putContainer({projectId, containerId, businessType: 'single-pr', name: 'writer',
    config: {gitHooks: {installationRequested: false}}});
  store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
  putArchivedSetting(filename, {id: 'project-git-hooks', scope: 'repository:' + main, enabled: true, updatedAt: now()});

  const draft = shadowMigrateConfig(filename, {apply: false});
  const writerScope = JSON.stringify([main, containerId]);
  assert.equal(draft.status, 'blocked');
  assert.deepEqual(draft.unexplainedDifferences.filter(row => row.field === 'project-git-hooks.demand'), [
    {scope: writerScope, field: 'project-git-hooks.demand', before: true, after: false},
    {scope: main, field: 'project-git-hooks.demand', before: true, after: false},
  ]);
  assert.ok(draft.checks.some(row => row.scope === JSON.stringify([main, 'acceptance']) &&
    row.field === 'project-git-hooks.demand' && row.expectedDifference === 'acceptance-container-cutover'));
});

function archiveSchemaCount(read) {
  return read(db => db.prepare(`SELECT count(*) AS total FROM sqlite_schema
    WHERE name='flow_plugins' OR tbl_name='flow_plugins'
      OR name GLOB 'freeze_flow_plugins_*' OR name GLOB 'stream_flow_plugins_*'`).get().total);
}

test('fresh registries start retired and writable reopens preserve the absent archive and absent Floor', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'xieshu-fresh-retired-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const filename = path.join(directory, 'registry.sqlite');
  for (let restart = 0; restart < 3; restart++) {
    const store = openProjectStore(filename);
    const project = store.save({state: 'active', profile: {
      repository: main, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['docs/a'],
    }});
    assert.equal(store.configAuthorityPhase(), 'retired');
    assert.equal(singlePrPathFloor(store, project), undefined);
    store.close();
    const db = new DatabaseSync(filename, {readOnly: true});
    try { assert.equal(archiveSchemaCount(action => action(db)), 0); }
    finally { db.close(); }
    assert.equal(retireConfig(filename, {apply: true}).changed, false);
    assert.equal(retireConfig(filename).status, 'ok');
  }
});

test('CLI retires a frozen archive after legal set and unset operations in every configuration scope', t => {
  const {filename, store, add, plugin, read} = registry(t);
  const projectId = add(main);
  plugin('issue-review', true, main, {agent: 'codex', model: 'reviewer'});
  plugin('workbench-control', false);
  store.close();
  const cutover = cutoverConfig(filename, {apply: true, now});
  assert.equal(cutover.status, 'ok', JSON.stringify(cutover.conflicts));
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ['bin/project.mjs', 'config', ...args, '--state', filename, '--json'], {encoding: 'utf8'}));
  const retired = () => cli('retire', '--apply');
  assert.equal(verifyCutoverConfig(filename).status, 'ok');
  cli('unset', '--global', 'interaction.operatorChannel', '--expected-revision', '1', '--operation-key', 'global-unset');
  cli('set', '--global', 'orca.worktreeDisplayName=false', '--expected-revision', '2', '--operation-key', 'global-set');
  cli('unset', '--repository', main, 'review.dispatchEnabled', '--expected-revision', '1', '--operation-key', 'project-unset');
  cli('set', '--repository', main, 'review.maxReviewRounds=7', '--expected-revision', '2', '--operation-key', 'project-set');
  const container = ['--repository', main, '--container', containerId];
  cli('set', ...container, 'admission.requireApprovedRevision=true', '--expected-revision', '0', '--operation-key', 'container-set');
  cli('unset', ...container, 'admission.requireApprovedRevision', '--expected-revision', '1', '--operation-key', 'container-unset');
  cli('set', ...container, 'guardFloor={"deny":[".github/workflows/","private/"]}', '--expected-revision', '2', '--operation-key', 'floor-set');
  assert.ok(verifyCutoverConfig(filename).conflicts.some(row => row.reason === 'cutover-target-drift'));

  const frozen = openProjectStore(filename);
  assert.equal(frozen.configAuthorityPhase(), 'cutover-frozen');
  assert.equal(issueReviewMaxRounds(frozen, main).maxReviewRounds, 7);
  const oldFloor = singlePrPathFloor(frozen, frozen.get(main));
  assert.deepEqual(oldFloor, {deny: ['.github/workflows/', 'private/']});
  frozen.close();

  const before = readFileSync(filename);
  const {flow_plugins: archive, config_migrations: markers, ...effective} = snapshot(read);
  assert.equal(archive.length, 2);
  assert.equal(markers[0].phase, 'cutover-frozen');
  const preflight = cli('retire');
  assert.equal(preflight.status, 'ready', JSON.stringify(preflight.conflicts));
  assert.deepEqual(readFileSync(filename), before);
  const applied = retired();
  assert.equal(applied.status, 'ok');
  assert.equal(applied.phase, 'retired');
  assert.equal(applied.changed, true);
  assert.equal(applied.sourceDigest, cutover.sourceDigest);
  assert.ok(applied.summary.retiredAt);
  assert.equal(archiveSchemaCount(read), 0);
  read(db => {
    const marker = db.prepare('SELECT phase, source_digest FROM config_migrations').get();
    assert.deepEqual({...marker}, {phase: 'retired', source_digest: cutover.sourceDigest});
    for (const table of Object.keys(effective)) {
      assert.deepEqual(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(), effective[table], table);
    }
  });
  const committed = readFileSync(filename);
  assert.equal(retired().changed, false);
  assert.deepEqual(readFileSync(filename), committed);
  for (let restart = 0; restart < 3; restart++) {
    const store = openProjectStore(filename);
    assert.equal(store.configAuthorityPhase(), 'retired');
    assert.equal(store.projectIdentity(main).projectId, projectId);
    assert.deepEqual(singlePrPathFloor(store, store.get(main)), oldFloor);
    store.close();
    assert.equal(archiveSchemaCount(read), 0);
  }
});

for (const [reason, corrupt, suffix = ''] of [
  ['incorrect-freeze-trigger', db => db.exec('DROP TRIGGER freeze_flow_plugins_INSERT'), ' missing'],
  ['incorrect-freeze-trigger', db => db.exec(`CREATE TRIGGER freeze_flow_plugins_extra AFTER INSERT ON projects
    BEGIN SELECT 1; END`), ' extra'],
  ['legacy-stream-triggers-present', db => db.exec(`CREATE TRIGGER stream_flow_plugins_INSERT AFTER INSERT ON flow_plugins
    BEGIN SELECT 1; END`)],
  ['flow-plugins-archive-drift', db => db.exec(`UPDATE config_migrations SET source_digest='incorrect'`)],
  ['invalid-effective-config', db => db.exec(`UPDATE project_config SET config_json='{"review":{"dispatchEnabled":"yes"}}'`)],
  ['shadow-profiles-remain', db => db.exec(`UPDATE agent_profiles SET data=json_set(data,'$.shadowMigration','container-config-v1')`)],
  ['foreign-key-check', db => db.exec(`PRAGMA foreign_keys=OFF;
    INSERT INTO project_config VALUES('missing',1,1,'{}','fixture')`)],
  ['retirement-failed', db => db.exec(`CREATE TRIGGER reject_retirement BEFORE UPDATE OF phase ON config_migrations
    WHEN NEW.phase='retired' BEGIN SELECT RAISE(ABORT, 'fixture-retirement-write-failure'); END`)],
]) {
  test(`retirement conflict preserves the original archive and marker (${reason})${suffix}`, t => {
    const {filename, store, add, plugin, read} = registry(t);
    add(main);
    plugin('issue-review', true, main, {agent: 'codex', model: 'reviewer'});
    store.close();
    assert.equal(cutoverConfig(filename, {apply: true, now}).status, 'ok');
    read(corrupt);
    const bytes = readFileSync(filename);
    const result = retireConfig(filename, {apply: true, now});
    assert.equal(result.status, 'blocked', JSON.stringify(result.conflicts));
    assert.ok(result.conflicts.some(row => row.reason === reason), JSON.stringify(result.conflicts));
    assert.deepEqual(readFileSync(filename), bytes);
  });
}

test('retirement rechecks the snapshot before taking the write lock', t => {
  const {filename, store, add, plugin, read} = registry(t);
  add(main);
  plugin('workbench-control', false);
  store.close();
  assert.equal(cutoverConfig(filename, {apply: true, now}).status, 'ok');
  const result = retireConfig(filename, {apply: true, now: () => {
    read(db => db.exec(`UPDATE global_config SET config_json='{"orca":{"worktreeDisplayName":false}}'`));
    return now();
  }});
  assert.equal(result.status, 'blocked', JSON.stringify(result.conflicts));
  assert.deepEqual(result.conflicts, [{reason: 'snapshot-changed'}]);
  assert.equal(snapshot(read).config_migrations[0].phase, 'cutover-frozen');
  assert.deepEqual(archiveTriggers(read), triggerNames('freeze'));
  assert.equal(retireConfig(filename, {apply: true, now}).status, 'ok');
});

test('removed CLI command reports an unknown command even with former options', () => {
  for (const args of [['list'], ['--help'], ['configure', 'issue-review', '--max-review-rounds', '5']]) {
    const result = spawnSync(process.execPath, ['bin/project.mjs', 'flow-plugins', ...args], {encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /未知命令/);
  }
});
