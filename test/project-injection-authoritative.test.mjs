import { putSetting, setSetting } from './fixtures/config-settings.mjs';
import {
  admit, checkBashLauncherUninstall, codexPromptApproval, exec, fixture, gitHook, injectionLease,
  interruptedProjectUninstall, issue, item, killedApply, legacyRelativeClarificationCommand, locate,
  pluginIds, promptEventKey, recoverRepoInjectionCLI, repository, taskId,
} from './fixtures/project-injection.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, openSync } from 'node:fs';
import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { manageClarificationHooks, runClarificationHook } from '../src/control/clarification-hook.mjs';
import { pretoolHookDefinition } from '../src/control/pretool-guard-hook.mjs';
import { codexHookTrust, readCodexHookTrust } from '../src/control/codex-hook-trust.mjs';
import { projectInjection } from '../src/control/project-injection.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { hasActiveRepoStopGuard, manageStopGuardHooks } from '../src/control/stop-guard-hook.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
test('同一安装面的容器需求独立回读，最后一个需求退出后才卸载', async t => {
  const f = await fixture(t);
  const {projectId} = f.update(store => store.projectIdentity(repository));
  f.update(store => store.putContainer({projectId, containerId: 'second', businessType: 'single-pr', name: 'second'}));
  await setSetting('gitHooks.installationRequested', true, {filename: f.filename, repository, containerId: 'second'});
  await setSetting('gitHooks.installationRequested', false, {filename: f.filename, repository});
  const install = await f.injection('apply');
  assert.equal(gitHook(install.readback).status, 'pass');
  assert.equal(f.update(store => store.projectConfig(projectId)).document.gitHooks.installationRequested, false);
  const installed = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
  const retained = await f.injection('apply', {uninstall: true});
  assert.deepEqual(gitHook(retained).demanders, [{repository, containerId: 'second'}]);
  assert.equal(gitHook(retained).status, 'retained');
  assert.equal((await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim(), installed);
  f.update(store => store.deleteContainer(projectId, 'second'));
  const removed = await f.injection('apply', {uninstall: true});
  assert.equal(gitHook(removed).change, 'remove');
  await assert.rejects(stat(installed), {code: 'ENOENT'});
});

test('authoritative injection updates only project config and keeps the writer Floor when uninstalling', async t => {
  const f = await fixture(t);
  const floor = 'agent-pretool-guard';
  const item = (report, id) => report.items.find(row => row.id === id);
  const {projectId} = f.update(store => {
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    return store.projectIdentity(repository);
  });
  const db = new DatabaseSync(f.filename);
  t.after(() => db.close());
  db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
    INSERT INTO flow_plugins VALUES('agent-pretool-guard', 'repository:${repository}', '{"enabled":false}');`);
  for (const verb of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER freeze_${verb} BEFORE ${verb} ON flow_plugins
      BEGIN SELECT RAISE(ABORT, 'flow_plugins frozen'); END`);
  }
  const install = await f.injection('plan');
  assert.equal(item(install, floor).status, 'pass');
  assert.equal(item(install, floor).change, 'skip');
  const installed = await f.injection('apply', {planId: install.planId});
  assert.equal(gitHook(installed.readback).status, 'pass');
  assert.ok(installed.results.every(row => row.status === 'applied'), JSON.stringify(installed.results));
  assert.equal(f.update(store => store.projectConfig(projectId)).document.clarification.enabled, true);
  assert.ok(db.prepare("SELECT count(*) AS n FROM change_stream WHERE entity_kind='project-config'").get().n > 0);

  f.update(store => {
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
    store.putContainerConfigOverride(projectId, 'single-pr-default', {set: {'gitHooks.installationRequested': true}},
      {expectedRevision: 0});
  });
  db.exec('DROP TABLE flow_plugins');
  const retained = await f.injection('apply', {uninstall: true});
  assert.equal(gitHook(retained).status, 'retained');
  assert.equal(item(retained, floor).change, 'skip');
  assert.deepEqual(f.update(store => store.projectConfig(projectId)).document, {
    schemaVersion: 1, admission: {requireApprovedRevision: true}, clarification: {enabled: false}, gitHooks: {installationRequested: false},
    guards: {stop: {enabled: false}},
  });
  const shared = await f.injection('plan', {user: true, uninstall: true});
  assert.match(shared.blockers.flatMap(row => row.reasons).join(), /容器需求共享 Git Hook/);
  f.update(store => store.putContainerConfigOverride(projectId, 'single-pr-default',
    {unset: ['gitHooks']}, {expectedRevision: 1}));
  const removed = await f.injection('apply', {uninstall: true});
  assert.ok(removed.results.some(row => row.id === 'git-hooks' && row.status === 'applied'));
  const user = await f.injection('apply', {user: true, uninstall: true});
  assert.deepEqual(user.blockers, []);
  assert.ok(user.results.length > 0);
  assert.ok(user.results.every(row => row.status === 'applied'));
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='flow_plugins'").get(), undefined);
  f.update(store => store.save({...store.get(repository), state: 'removed'}));
  assert.equal(item(await f.injection('status'), floor).status, 'disabled');
});

test('authoritative injection skips Git Hook installation for an acceptance-only project', async t => {
  const f = await fixture(t, {acceptanceOnly: true});
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
  });
  const plan = await f.injection('plan');
  assert.equal(gitHook(plan).status, 'disabled');
  assert.equal(gitHook(plan).change, 'skip');
  const applied = await f.injection('apply');
  assert.equal(gitHook(applied.readback).status, 'disabled');
  assert.ok(applied.results.every(row => row.status === 'applied'), JSON.stringify(applied.results));
});

test('authoritative acceptance-only recovery releases an interrupted uninstall without installing Git Hooks', async t => {
  const f = await fixture(t, {acceptanceOnly: true});
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
  });
  await f.injection('apply');
  const ownerPid = interruptedProjectUninstall(f, {'clarification.enabled': false});
  const db = new DatabaseSync(f.filename);
  try { db.exec('DROP TABLE IF EXISTS flow_plugins'); } finally { db.close(); }
  await assert.rejects(f.injection('apply'), /uninstall-recovery-required/);
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');

  const lock = path.join(f.main, '.git', 'xieshu-v2', 'git-hooks.lock');
  await mkdir(lock, {recursive: true});
  await symlink(String(ownerPid), path.join(lock, 'owner'));
  await writeFile(path.join(lock, 'uninstall'), '');
  const recovery = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(gitHook(recovery.readback).status, 'disabled');
  assert.equal(item(recovery.readback, 'requirement-clarification').status, 'pass');
  await assert.rejects(stat(lock), {code: 'ENOENT'});
  await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});
  assert.equal(injectionLease(f), undefined);
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
});

test('authoritative recovery preserves external Git Hooks when no Git Hook is demanded', async t => {
  for (const scenario of ['external hooksPath', 'default hooks directory', 'orphaned fingerprint', 'mixed hooksPath']) {
    await t.test(scenario, async t => {
      const f = await fixture(t, {acceptanceOnly: true});
      f.update(store => {
        const {projectId} = store.projectIdentity(repository);
        store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
        store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
      });
      await f.injection('apply');
      const gitDirectory = path.join(f.main, '.git');
      const stateDirectory = path.join(gitDirectory, 'xieshu-v2');
      const managedDirectory = path.join(stateDirectory, 'git-hooks');
      const externalDirectory = path.join(f.directory, 'external-hooks');
      const file = path.join(scenario === 'default hooks directory' ? path.join(gitDirectory, 'hooks') : externalDirectory, 'pre-commit');
      const content = '#!/bin/sh\n# User-owned Git hook\nexit 0\n';
      await mkdir(path.dirname(file), {recursive: true});
      await writeFile(file, content);
      await chmod(file, 0o755);
      const configured = [];
      if (scenario !== 'default hooks directory') configured.push(externalDirectory);
      if (scenario === 'mixed hooksPath') configured.push(managedDirectory);
      for (const value of configured) await f.git(f.main, 'config', '--local', '--add', 'core.hooksPath', value);

      const ownerPid = interruptedProjectUninstall(f, {'clarification.enabled': false});
      const lock = path.join(stateDirectory, 'git-hooks.lock');
      if (scenario === 'external hooksPath') {
        await mkdir(lock, {recursive: true});
        await symlink(String(ownerPid), path.join(lock, 'owner'));
        await writeFile(path.join(lock, 'uninstall'), '');
      }
      const receipt = path.join(stateDirectory, 'git-hooks-fingerprint.json');
      const invalidReceipt = JSON.stringify({hooksPath: managedDirectory, manifestSha256: '0'.repeat(64)});
      if (scenario === 'orphaned fingerprint') {
        await mkdir(stateDirectory, {recursive: true});
        await writeFile(receipt, invalidReceipt);
      }
      assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');
      if (scenario === 'external hooksPath') {
        const setInstance = state => f.update(store => store.putInstance({projectId: store.projectIdentity(repository).projectId,
          containerId: 'acceptance', instanceId: 'busy-acceptance', state}));
        setInstance('active');
        await assert.rejects(recoverRepoInjectionCLI(f), /uninstall-recovery-required/);
        assert.equal(injectionLease(f).state, 'recovery-required');
        assert.equal(await readFile(path.join(lock, 'uninstall'), 'utf8'), '');
        setInstance('closed');
      }
      if (scenario === 'orphaned fingerprint' || scenario === 'mixed hooksPath') {
        await assert.rejects(recoverRepoInjectionCLI(f), /uninstall-recovery-required/);
        assert.equal(injectionLease(f).state, 'recovery-required');
        if (scenario === 'orphaned fingerprint') assert.equal(await readFile(receipt, 'utf8'), invalidReceipt);
      } else {
        const recovered = await recoverRepoInjectionCLI(f);
        assert.ok(recovered.results.some(row => row.id === 'git-hooks' && row.change === 'remove' && row.status === 'applied'));
        assert.equal(gitHook(recovered.readback).status, 'disabled');
        await assert.rejects(stat(lock), {code: 'ENOENT'});
        await assert.rejects(stat(managedDirectory), {code: 'ENOENT'});
        assert.equal(injectionLease(f), undefined);
        assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
      }
      assert.equal(await readFile(file, 'utf8'), content);
      assert.equal((await stat(file)).mode & 0o777, 0o755);
      if (configured.length) assert.equal(await f.git(f.main, 'config', '--get-all', 'core.hooksPath'), configured.join('\n') + '\n');
      else await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});
    });
  }
});

test('recovery finishes a partially removed Git Hook once the container withdraws its last demand', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
  const receipt = path.join(f.main, '.git', 'xieshu-v2', 'git-hooks-fingerprint.json');
  await killedApply(f, true);
  // Recover a partial removal started before file hashes were recorded.
  await writeFile(path.join(path.dirname(directory), 'git-hooks.lock', 'uninstall'), '');
  // Simulate interruption after unlinking one of the fingerprinted files.
  await rm(path.join(directory, 'pre-commit'));
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    store.putContainerConfigOverride(projectId, 'single-pr-default',
      {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
  });
  const recovered = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(gitHook(recovered.readback).status, 'disabled');
  await assert.rejects(stat(directory), {code: 'ENOENT'});
  await assert.rejects(stat(receipt), {code: 'ENOENT'});
  assert.equal(injectionLease(f), undefined);
});

test('recovery cleans Git Hook uninstall remnants after all managed files are gone', async t => {
  for (const scenario of ['receipt and directories', 'directories only', 'invalid receipt']) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      await f.injection('apply');
      const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
      const receipt = path.join(path.dirname(directory), 'git-hooks-fingerprint.json');
      const lock = path.join(path.dirname(directory), 'git-hooks.lock');
      const marker = path.join(lock, 'uninstall');
      f.update(store => {
        const {projectId} = store.projectIdentity(repository);
        store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
        store.putContainerConfigOverride(projectId, 'single-pr-default',
          {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
      });
      await killedApply(f, true);
      const {files} = JSON.parse(await readFile(marker, 'utf8'));
      for (const [file] of files) await rm(path.join(directory, file));
      await rm(path.join(directory, 'push-token'));
      assert.ok((await stat(directory)).isDirectory());
      await assert.rejects(admit(f, 'after-hook-files-removed'), /uninstall-recovery-required/);
      await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});

      if (scenario === 'invalid receipt') {
        await writeFile(receipt, JSON.stringify({hooksPath: directory, manifestSha256: '0'.repeat(64)}));
        await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
        await Promise.all([stat(directory), stat(receipt), stat(marker)]);
        assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');
        return;
      }
      if (scenario === 'directories only') await rm(receipt);
      else assert.ok((await stat(receipt)).isFile());

      const recovered = await recoverRepoInjectionCLI(f);
      assert.ok(recovered.results.some(row => row.id === 'git-hooks' && row.status === 'applied'));
      assert.equal(gitHook(recovered.readback).status, 'disabled');
      for (const file of [directory, receipt, lock]) await assert.rejects(stat(file), {code: 'ENOENT'});
      assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
      assert.ok(await admit(f, 'after-hook-files-removed'));
    });
  }
});

test('a graceful partial Git Hook uninstall failure preserves its evidence for explicit recovery', {
  skip: process.getuid?.() === 0 || process.platform === 'win32' ? 'requires non-root POSIX directory permissions' : false,
}, async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
  const protectedDir = path.join(directory, 'src', 'agents');
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    store.putContainerConfigOverride(projectId, 'single-pr-default',
      {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
  });
  await chmod(protectedDir, 0o500);
  let failed;
  try {
    const repoList = await f.run('orca', ['repo', 'list']);
    const {stdout} = await exec(process.execPath, ['--input-type=module', '-e', `
      import {command} from './src/agents/native-orca.mjs';
      import {projectInjection} from './src/control/project-injection.mjs';
      const [options, repoList] = JSON.parse(process.argv[1]);
      const result = await projectInjection('apply', {...options, run: (program, args, cwd) =>
        program === 'git' ? command(program, args, cwd) : repoList});
      console.log(JSON.stringify(result));
    `, JSON.stringify([{repository, filename: f.filename, home: f.home, snapshot: {checks: []}, uninstall: true},
      repoList])], {env: f.env, timeout: 60000});
    failed = JSON.parse(stdout);
  } finally { await chmod(protectedDir, 0o700); }
  assert.match(failed.results.find(row => row.id === 'git-hooks')?.reason, /EACCES/);
  assert.equal(injectionLease(f).state, 'recovery-required');
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');
  const lock = path.join(path.dirname(directory), 'git-hooks.lock');
  assert.ok((await stat(path.join(lock, 'uninstall'))).isFile());
  await assert.rejects(stat(path.join(directory, 'pre-commit')), {code: 'ENOENT'});
  const recovered = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(gitHook(recovered.readback).status, 'disabled');
  await assert.rejects(stat(directory), {code: 'ENOENT'});
  await assert.rejects(stat(lock), {code: 'ENOENT'});
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
});

test('authoritative injection applies the confirmed plan without overwriting a default container declaration', async t => {
  const f = await fixture(t);
  const containerId = 'single-pr-default';
  const {projectId} = f.update(store => {
    const owner = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    const row = store.container(owner.projectId, containerId);
    store.putContainer({...row, config: {...row.config, gitHooks: {installationRequested: false}}});
    return owner;
  });
  const plan = await f.injection('plan');
  assert.equal(gitHook(plan).change, 'skip');
  const confirmed = await f.injection('apply', {planId: plan.planId});
  assert.equal(confirmed.expired, undefined);
  assert.equal(gitHook(confirmed.readback).status, 'disabled');
  const unconfirmed = await f.injection('apply');
  assert.equal(gitHook(unconfirmed.readback).status, 'disabled');
  assert.ok(!unconfirmed.results.some(row => row.id === 'git-hooks'));
  assert.equal(f.update(store => {
    store.save(store.get(repository));
    return store.container(projectId, containerId).config.gitHooks?.installationRequested;
  }), false);
  await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});
});

test('authoritative recovery reinstalls the hooks demanded by a container with the project switch disabled', async t => {
  const f = await fixture(t);
  const {projectId} = f.update(store => {
    const owner = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
    store.putContainerConfigOverride(owner.projectId, 'single-pr-default',
      {set: {'gitHooks.installationRequested': true}}, {expectedRevision: 0});
    return owner;
  });
  await f.injection('apply');
  interruptedProjectUninstall(f, {'gitHooks.installationRequested': false});
  await assert.rejects(f.injection('apply'), /uninstall-recovery-required/);

  const recovery = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(item(recovery.readback, 'project-git-hooks').status, 'disabled');
  assert.equal(gitHook(recovery.readback).status, 'pass');
  assert.ok(recovery.results.some(row => row.id === 'git-hooks' && row.status === 'applied'));
  assert.equal(f.update(store => store.projectConfig(projectId).document.gitHooks.installationRequested), false);
  assert.equal(injectionLease(f), undefined);
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
});

test('recovery authenticates remaining files from an older Hook installation', async t => {
  for (const [scenario, change] of [
    ['verified older bytes are removed', null],
    ['changed remaining bytes block recovery', 'file'],
    ['rewriting the marker cannot override the installation receipt', 'marker'],
  ]) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      await f.injection('apply');
      const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
      const receipt = path.join(path.dirname(directory), 'git-hooks-fingerprint.json');
      const oldSource = path.join(directory, 'src/agents/git-hook-check.mjs');
      await writeFile(oldSource, '// Installed by an older release\n' + await readFile(oldSource, 'utf8'));
      await rm(path.join(directory, 'src/agents/path-scope-extensions.mjs'));
      const paths = ['pre-commit', 'pre-push', 'src/agents/git-hook-check.mjs', 'src/domain/path-policy.mjs',
        'src/domain/project.mjs', 'src/domain/issue-task.mjs'];
      const files = await Promise.all(paths.map(async name => [name,
        createHash('sha256').update(await readFile(path.join(directory, name))).digest('hex')]));
      const saved = {hooksPath: directory,
        manifestSha256: createHash('sha256').update(JSON.stringify(files)).digest('hex')};
      await writeFile(receipt, JSON.stringify(saved));
      f.update(store => {
        const {projectId} = store.projectIdentity(repository);
        store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
        store.putContainerConfigOverride(projectId, 'single-pr-default',
          {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
      });
      await killedApply(f, true);
      const marker = path.join(path.dirname(directory), 'git-hooks.lock', 'uninstall');
      assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), {schemaVersion: 1, ...saved, files});
      await rm(path.join(directory, 'pre-commit'));

      if (change) {
        const changed = '// Changed after the uninstall was interrupted\n';
        await writeFile(oldSource, changed);
        if (change === 'marker') {
          files.find(([name]) => name === 'src/agents/git-hook-check.mjs')[1] = createHash('sha256').update(changed).digest('hex');
          await writeFile(marker, JSON.stringify({schemaVersion: 1, ...saved, files}));
        }
        await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
        assert.equal(await readFile(oldSource, 'utf8'), changed);
        assert.equal(injectionLease(f).state, 'recovery-required');
        return;
      }
      const recovered = await f.injection('apply', {recoverStaleLease: true});
      assert.equal(gitHook(recovered.readback).status, 'disabled');
      await assert.rejects(stat(directory), {code: 'ENOENT'});
      await assert.rejects(stat(receipt), {code: 'ENOENT'});
      assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
    });
  }
});

