import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const exec = promisify(execFile);
const repo = 'fixture/journal';
const registryModule = new URL('../src/control/project-store.mjs', import.meta.url).href;
const claimsModule = new URL('../src/agents/writer-claims.mjs', import.meta.url).href;
const mode = db => db.prepare('PRAGMA journal_mode').get().journal_mode;
const childArgs = (code, ...args) => ['--input-type=module', '-e', code, ...args];

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-sqlite-journal-'));
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, {recursive: true, force: true});
  });
  return dir;
}

function registry(dir) {
  const filename = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(filename);
  store.save({profile: {repository: repo, baseBranch: 'main'}, state: 'active'});
  store.close();
  return filename;
}

function raw(filename, action, readOnly = false) {
  const db = new DatabaseSync(filename, {readOnly, timeout: 5000});
  try { return action(db); }
  finally { db.close(); }
}

function registryRead(filename) {
  const store = openProjectStore(filename, {readOnly: true});
  try { return store.get(repo); }
  finally { store.close(); }
}

test('deployed registry cold read: DELETE works without sidecars in 0700, 0500 and 0555; clean WAL requires writable directory', {
  skip: process.getuid?.() === 0 || process.platform === 'win32' ? 'requires non-root POSIX directory permissions' : false,
}, t => {
  const dir = scratch(t);
  const filename = registry(dir);
  for (const journal of ['delete', 'wal']) {
    assert.equal(raw(filename, db => db.prepare('PRAGMA journal_mode = ' + journal).get().journal_mode), journal);
    for (const permissions of [0o500, 0o555, 0o700]) {
      const label = journal + ' at ' + permissions.toString(8);
      assert.equal(existsSync(filename + '-wal') || existsSync(filename + '-shm'), false, 'cold first connection');
      chmodSync(dir, permissions);
      try {
        if (journal === 'wal' && permissions !== 0o700) {
          assert.throws(() => registryRead(filename), error => [1544, 14].includes(error.errcode), label);
        } else {
          assert.equal(registryRead(filename)?.state, 'active', label);
        }
      } finally { chmodSync(dir, 0o700); }
    }
  }
  // A writable control-end open restores the deployed choice on the isolated WAL fixture.
  openProjectStore(filename).close();
  assert.equal(raw(filename, mode, true), 'delete');
});

test('registry DELETE and WAL both serialize competing short writes; SIGKILL recovery preserves committed state', async t => {
  for (const journal of ['delete', 'wal']) {
    await t.test(journal, async t => {
      const dir = scratch(t);
      const filename = registry(dir);
      raw(filename, db => {
        if (journal === 'wal') assert.equal(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode, 'wal');
        db.exec(`CREATE TABLE test_counter (value INTEGER);
          INSERT INTO test_counter VALUES (0);
          CREATE TABLE test_payload (value BLOB);
          INSERT INTO test_payload VALUES (zeroblob(524288));`);
      });
      const write = `
        import { DatabaseSync } from 'node:sqlite';
        import { openProjectStore } from ${JSON.stringify(registryModule)};
        const [file, journal, index, repo] = process.argv.slice(1);
        const db = new DatabaseSync(file, {timeout: 5000});
        const store = journal === 'delete' && openProjectStore(file);
        try {
          const write = db.prepare('UPDATE test_counter SET value=value+1');
          for (let i=0; i<25; i++) {
            db.exec('BEGIN IMMEDIATE');
            write.run();
            db.exec('COMMIT');
            if (store) store.transaction(() => store.putOperation(repo, {id: index + '/' + i}));
            db.prepare('SELECT value FROM test_counter').get();
          }
        } finally { if (store) store.close(); db.close(); }
      `;
      await Promise.all(Array.from({length: 4}, (_, index) =>
        exec(process.execPath, childArgs(write, filename, journal, String(index), repo))));
      assert.equal(raw(filename, db => db.prepare('SELECT value FROM test_counter').get().value, true), 100);
      if (journal === 'delete') {
        const store = openProjectStore(filename, {readOnly: true});
        try { assert.equal(store.operations(repo).length, 100); }
        finally { store.close(); }
      }
      const crash = spawnSync(process.execPath, childArgs(`
        import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(process.argv[1], {timeout: 5000});
        db.exec("PRAGMA cache_size=8; BEGIN IMMEDIATE; UPDATE test_counter SET value=-1; " +
          "UPDATE test_payload SET value=randomblob(524288)");
        process.kill(process.pid, 'SIGKILL');
      `, filename), {encoding: 'utf8', timeout: 10_000});
      assert.equal(crash.signal, 'SIGKILL', crash.stderr);
      const sidecar = filename + (journal === 'wal' ? '-wal' : '-journal');
      assert.ok(statSync(sidecar).size > 512, 'crash left an SQLite recovery file');
      if (journal === 'delete' && process.getuid?.() > 0) {
        chmodSync(dir, 0o500);
        try { assert.throws(() => registryRead(filename), error => error.errcode === 776, 'hot journal fails closed'); }
        finally { chmodSync(dir, 0o700); }
      }
      raw(filename, db => {
        assert.equal(db.prepare('SELECT value FROM test_counter').get().value, 100);
        assert.equal(db.prepare('SELECT value=zeroblob(524288) AS intact FROM test_payload').get().intact, 1);
        assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      });
      assert.equal(existsSync(sidecar), false);
    });
  }
});

test('source writer-claims remains DELETE under concurrent opens, writer transactions and hook reads', async t => {
  const dir = scratch(t);
  execFileSync('git', ['init', '-q', dir]);
  const filename = path.join(dir, '.git/xieshu-v2/writer-claims.sqlite');
  const store = await openWriterClaims(dir);
  store.close();
  assert.equal(raw(filename, mode, true), 'delete');
  const common = path.join(dir, '.git');
  const gitDirs = ['left', 'right', 'third'].map(name => path.join(common, 'worktrees', name));
  for (const gitDir of gitDirs) mkdirSync(gitDir, {recursive: true});
  const writer = `
    import assert from 'node:assert/strict';
    import { openWriterClaims } from ${JSON.stringify(claimsModule)};
    const [root, gitDir, key, registryFilename] = process.argv.slice(1);
    const store = await openWriterClaims(root, {registryFilename});
    try {
      for (let i=0; i<20; i++) {
        const claim = {repository: 'fixture/journal', gitDir, workspaceIdentity: 'wt2:'+key,
          operationId: key+'/'+i, workflowId: key, sliceId: 'delivery', scopeDigest: 'a'.repeat(64)};
        assert.equal(store.acquire(claim).status, 'acquired');
        assert.equal(store.release(claim, store.inspect(claim).holder).status, 'released');
      }
    } finally { store.close(); }
  `;
  const hook = fileURLToPath(new URL('../src/agents/git-hook-check.mjs', import.meta.url));
  await Promise.all([
    ...gitDirs.map((gitDir, index) => exec(process.execPath, childArgs(writer, dir, gitDir, String(index), path.join(dir, 'isolated.sqlite')))),
    ...Array.from({length: 5}, () => exec(process.execPath, [hook, 'pre-commit'], {cwd: dir, timeout: 10_000})),
  ]);
  raw(filename, db => {
    assert.equal(mode(db), 'delete');
    assert.equal(db.prepare("SELECT count(*) AS n FROM writer_operations WHERE phase='released'").get().n, 60);
  }, true);
});

test('cold missing config tables read as empty and a writable reopen creates only schema', {
  skip: process.getuid?.() === 0 || process.platform === 'win32' ? 'requires non-root POSIX directory permissions' : false,
}, t => {
  const dir = scratch(t);
  const filename = registry(dir);
  const tables = ['global_config', 'project_config', 'container_config_overrides', 'config_migrations'];
  raw(filename, db => {
    db.exec(tables.map(table => 'DROP TABLE ' + table).join(';'));
    db.prepare('INSERT INTO flow_plugins VALUES(?,?,?)')
      .run('orca-issue-display-name', 'global', '{"enabled":false}');
  });
  chmodSync(dir, 0o555);
  try {
    const store = openProjectStore(filename, {readOnly: true});
    try {
      for (const record of [store.globalConfig(), store.projectConfig('fixture'), store.containerConfigOverride('fixture', 'child')]) {
        assert.deepEqual(record, {document: {schemaVersion: 1}, revision: 0, updatedAt: null});
      }
      assert.deepEqual(store.containerConfigOverrides('fixture'), []);
      assert.equal(store.configMigration('container-config-v1'), null);
    } finally { store.close(); }
    assert.equal(existsSync(filename + '-wal') || existsSync(filename + '-shm') || existsSync(filename + '-journal'), false);
  } finally { chmodSync(dir, 0o700); }
  const updated = openProjectStore(filename);
  try {
    assert.equal(updated.foreignKeysEnabled(), true);
    assert.equal(updated.configMigration('container-config-v1'), null);
    assert.equal(updated.globalConfig().revision, 0);
    assert.equal(updated.flowPlugin('orca-issue-display-name', 'global').enabled, false);
  } finally { updated.close(); }
  raw(filename, db => {
    assert.equal(mode(db), 'delete');
    for (const table of tables) assert.ok(db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(table));
    for (const table of ['project_config', 'container_config_overrides']) {
      assert.ok(db.prepare(`PRAGMA foreign_key_list(${table})`).all().every(row => row.on_delete === 'RESTRICT'));
    }
    assert.throws(() => db.exec("INSERT INTO global_config VALUES('bad',1,0,'{}','now')"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO global_config VALUES('global',0,0,'{}','now')"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO global_config VALUES('global',1,-1,'{}','now')"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO global_config VALUES('global',1,0,'[]','now')"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO config_migrations VALUES('v1','other',NULL,'{}','now')"), /CHECK/);
  }, false);
});

test('authoritative local Hook reads from cold 0500 and 0555 directories without WAL/SHM', {
  skip: process.getuid?.() === 0 || process.platform === 'win32' ? 'requires non-root POSIX directory permissions' : false,
}, async t => {
  const {readHookRegistry} = await import('../src/control/hook-registry-read.mjs');
  const dir = scratch(t);
  const filename = registry(dir);
  const store = openProjectStore(filename);
  store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
  store.close();
  raw(filename, db => db.exec('DROP TABLE flow_plugins'));
  assert.equal(raw(filename, mode, true), 'delete');
  for (const permissions of [0o500, 0o555]) {
    chmodSync(dir, permissions);
    try {
      for (const [plugin, enabled] of [
        ['agent-pretool-guard', true], ['agent-stop-guard', true], ['requirement-clarification', false],
      ]) {
        const result = readHookRegistry(filename, repo, plugin);
        assert.equal(result.status, 'ok', plugin);
        assert.equal(result.value.pluginEnabled, enabled, plugin);
      }
      assert.equal(existsSync(filename + '-wal') || existsSync(filename + '-shm'), false);
    } finally { chmodSync(dir, 0o700); }
  }
});
