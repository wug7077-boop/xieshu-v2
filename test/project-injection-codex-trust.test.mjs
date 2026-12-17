import { codexPromptApproval, fixture, gitHook, item, pluginIds, repository } from './fixtures/project-injection.mjs';
import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { manageClarificationHooks } from '../src/control/clarification-hook.mjs';

test('default injection previews, applies and reads back all layers idempotently; project uninstall releases even an active reference', async t => {
  const f = await fixture(t);
  const {target, main, injection, home, filename, git} = f;
  const custom = {type: 'command', command: 'echo user-owned'};
  const repoHooks = path.join(main, '.codex/hooks.json');
  const tracked = JSON.stringify({hooks: {Stop: [{hooks: [custom]}]}});
  await mkdir(path.dirname(repoHooks));
  await writeFile(repoHooks, tracked);
  await git(main, 'add', '.codex/hooks.json');
  const settings = path.join(home, '.claude/settings.json');
  await mkdir(path.dirname(settings));
  await writeFile(settings, JSON.stringify({hooks: {Stop: [{hooks: [custom]}]}, orca: {preserve: true}}));
  const userConflict = path.join(home, '.agents/skills/xieshu-flow/SKILL.md');
  await mkdir(path.dirname(userConflict), {recursive: true});
  const external = path.join(home, 'own-skill');
  await writeFile(external, 'user skill');
  await symlink(external, userConflict);
  const before = await readFile(filename);
  const status = await injection('status');
  const plan = await injection('plan');
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  assert.deepEqual(await readFile(filename), before, 'status and plan are read-only');
  assert.deepEqual(plan.items.map(({change, skipReason, ...state}) => state), status.items);
  assert.equal(item(status, 'ci').status, 'drifted');
  assert.equal(item(status, 'dependency-ci'), undefined);
  // 项目级 Git 钩子是一条仓级条目：不再有工作树私有配置，也不按工作树逐条列出。
  // 插件开关条目排在项目级 Git 钩子之前：同一次 apply 先启用开关，再安装钩子。
  const ids = plan.items.map(row => row.id);
  for (const plugin of pluginIds) assert.ok(ids.includes(plugin) && ids.indexOf(plugin) < ids.indexOf('git-hooks'));
  assert.ok(!plan.items.some(row => row.id === 'worktree-config' || row.id.startsWith('git-hooks:')));
  assert.equal(item(status, 'project-git-hooks').status, 'pass');
  assert.equal(gitHook(status).scope, 'repository');
  assert.equal(gitHook(status).status, 'missing');
  assert.match(gitHook(status).reason, /尚未安装项目级 Git 钩子/);
  assert.equal(item(status, 'requirement-clarification').status, 'disabled');
  assert.equal(item(status, 'skill-codex').status, 'conflict');
  assert.equal(item(plan, 'project-git-hooks').change, 'skip');
  assert.equal(gitHook(plan).change, 'install');
  assert.equal(item(plan, 'clarification-hook-claude'), undefined);
  assert.equal(item(plan, 'document-governance').change, 'skip');
  const wrongMode = await injection('apply', {uninstall: true, planId: plan.planId});
  assert.equal(wrongMode.expired, true);
  assert.deepEqual(wrongMode.results, []);
  assert.equal(gitHook(wrongMode.readback).status, 'missing');
  const applied = await injection('apply', {planId: plan.planId});
  assert.equal(applied.expired, undefined);
  assert.deepEqual(applied.results.filter(row => row.status === 'failed'), []);
  assert.equal(gitHook(applied.readback).status, 'pass');
  assert.equal(item(applied.readback, 'cli').status, 'pass');
  assert.equal(gitHook(applied.readback).scope, 'repository');
  // 安装落在源仓公共目录并以绝对路径生效；工作树私有配置与私有目录都不再写入。
  const common = (await git(main, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim();
  const hooksPath = path.join(common, 'xieshu-v2', 'git-hooks');
  assert.equal(await git(main, 'config', '--get', 'core.hooksPath'), hooksPath + '\n');
  assert.equal(await git(target, 'config', '--get', 'core.hooksPath'), hooksPath + '\n');
  assert.equal(gitHook(applied.readback).path, hooksPath);
  const targetGitDir = (await git(target, 'rev-parse', '--absolute-git-dir')).trim();
  await assert.rejects(readFile(path.join(targetGitDir, 'config.worktree')), {code: 'ENOENT'});
  assert.deepEqual((await readdir(targetGitDir)).filter(name => name.startsWith('xieshu')), []);
  assert.equal(item(applied.readback, 'clarification-hook-claude'), undefined);
  assert.equal(await readFile(repoHooks, 'utf8'), tracked);
  await assert.rejects(readFile(path.join(target, '.codex/hooks.json')), {code: 'ENOENT'});
  const appliedSettings = JSON.parse(await readFile(settings, 'utf8'));
  assert.deepEqual(appliedSettings.hooks.Stop[0].hooks, [custom]);
  assert.deepEqual(appliedSettings.orca, {preserve: true});
  assert.equal(await readFile(userConflict, 'utf8'), 'user skill');
  // 令牌权限过宽时条目为 drifted：修复计划重新安装，只收紧权限，令牌内容不变。
  const token = path.join(hooksPath, 'push-token');
  const secret = await readFile(token, 'utf8');
  await chmod(token, 0o644);
  const repair = await injection('plan');
  assert.deepEqual([gitHook(repair).status, gitHook(repair).change], ['drifted', 'install']);
  assert.match(gitHook(repair).reason, /令牌（push-token）须为 0600/);
  const tightened = await injection('apply', {planId: repair.planId});
  assert.deepEqual(tightened.results, [{id: 'git-hooks', scope: 'repository', change: 'install', status: 'applied'}]);
  assert.equal(gitHook(tightened.readback).status, 'pass');
  assert.deepEqual([await readFile(token, 'utf8'), (await stat(token)).mode & 0o777], [secret, 0o600]);
  assert.deepEqual((await injection('apply')).results, []);
  assert.throws(() => manageClarificationHooks('install', main, {statePath: filename}), /仅支持用户级/);
  const blocked = await injection('apply', {user: true, uninstall: true});
  assert.equal(blocked.blockers[0].repository, repository);
  assert.deepEqual(blocked.results, []);
  assert.equal(item(blocked.readback, 'hook-launcher').status, 'pass');
  const uninstalled = await injection('apply', {uninstall: true});
  assert.deepEqual(uninstalled.results.filter(row => row.status === 'failed'), []);
  assert.equal(gitHook(uninstalled.readback).status, 'disabled');
  assert.equal(item(uninstalled.readback, 'cli').status, 'pass');
  for (const id of pluginIds) assert.equal(item(uninstalled.readback, id).status,
    id === 'agent-pretool-guard' ? 'pass' : 'disabled');
  assert.equal(f.update(store => store.get(repository)).state, 'active');
  assert.equal(f.update(store => store.projectConfig(store.projectIdentity(repository).projectId)).document.admission.requireApprovedRevision, true);

  const referencesBefore = await readFile(filename);
  const userStatus = await injection('status', {user: true});
  assert.deepEqual(userStatus.sharedDependencies, {count: 0, projects: []});
  assert.deepEqual(uninstalled.readback.sharedDependencies, userStatus.sharedDependencies);
  assert.deepEqual(await readFile(filename), referencesBefore);
  const removal = await injection('plan', {user: true, uninstall: true});
  assert.equal(removal.blockers.length, 0);
  assert.equal((await injection('apply')).readback.sharedDependencies.count, 1, 'reinject restores reference');
  const staleRemoval = await injection('apply', {user: true, uninstall: true, planId: removal.planId});
  assert.equal(staleRemoval.expired, true);
  assert.deepEqual(staleRemoval.results, []);
  assert.equal(staleRemoval.blockers[0].repository, repository);
  assert.equal(item(staleRemoval.readback, 'cli').status, 'pass');
  await injection('apply', {uninstall: true});
  const sharedRemoval = await injection('apply', {user: true, uninstall: true});
  assert.deepEqual(sharedRemoval.blockers, []);
  assert.deepEqual(sharedRemoval.results.filter(row => row.status === 'failed'), []);
  assert.equal(item(sharedRemoval.readback, 'cli').status, 'missing');
  assert.equal(item(sharedRemoval.readback, 'hook-launcher').status, 'missing');
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), {hooks: {Stop: [{hooks: [custom]}]}, orca: {preserve: true}});
  assert.equal(await readFile(userConflict, 'utf8'), 'user skill');
});

test('Codex feature switch applies to user Hooks in trusted workspaces without changing the plan', async t => {
  const f = await fixture(t, {linkedSource: true});
  for (const root of [f.main, f.target]) await mkdir(path.join(root, '.codex'), {recursive: true});
  await f.injection('apply', {user: true});
  const userFile = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const workspaces = [f.main, f.target].map(root => `[projects."${root}"]\ntrust_level = "trusted"\n`).join('');
  const approvals = workspaces
    + await codexPromptApproval(userFile);
  await writeFile(config, approvals);
  const enabled = await f.injection('plan');
  const ids = ['user-clarification-hook-codex'];
  for (const id of ids) assert.equal(item(enabled, id).runtimeStatus, 'trusted');

  const disabled = '[features]\nhooks = false\n' + approvals;
  await writeFile(config, disabled);
  const report = await f.injection('plan');
  for (const id of ids) {
    const row = item(report, id);
    assert.equal(row.configurationStatus, 'pass');
    assert.equal(row.runtimeStatus, 'disabled', id);
    assert.equal(row.status, 'disabled');
    assert.notEqual(row.advisory, true, id + ' must affect the project health summary');
  }
  assert.equal(report.planId, enabled.planId);
  assert.equal(await readFile(config, 'utf8'), disabled);

  const override = '[features]\nhooks = true\n';
  await writeFile(path.join(f.main, '.codex/config.toml'), override);
  const mainOnly = await f.injection('plan');
  for (const id of ids) assert.equal(item(mainOnly, id).runtimeStatus, 'disabled', id);
  await writeFile(path.join(f.target, '.codex/config.toml'), override);
  const linked = await f.injection('plan');
  for (const id of ids) assert.equal(item(linked, id).runtimeStatus, 'trusted', id);
  assert.equal(linked.planId, enabled.planId);
  const user = await f.injection('status', {user: true});
  assert.equal(item(user, 'user-clarification-hook-codex').runtimeStatus, 'disabled');
});

test('Codex health reads legacy feature flags and invalid sibling approvals for user Hooks', async t => {
  const f = await fixture(t);
  await f.injection('apply', {user: true});
  const config = path.join(f.home, '.codex/config.toml');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(path.join(f.home, '.codex/hooks.json'));
  const rows = ['user-clarification-hook-codex'];
  await writeFile(config, approvals);
  const initial = await f.injection('plan');
  for (const id of rows) assert.equal(item(initial, id).runtimeStatus, 'trusted');
  for (const [setting, runtime] of [
    ['[features]\ncodex_hooks = false\n', 'disabled'],
    ['[hooks.state.other]\nenabled = "false"\n', 'unknown'],
  ]) {
    const text = approvals + setting;
    await writeFile(config, text);
    const report = await f.injection('plan');
    for (const id of rows) {
      assert.equal(item(report, id).runtimeStatus, runtime, id);
      assert.equal(item(report, id).status, runtime, id);
    }
    assert.equal(report.planId, initial.planId);
    assert.equal(await readFile(config, 'utf8'), text);
  }
});

test('workspace feature overrides use the real path of an Orca source alias', async t => {
  const f = await fixture(t, {sourceAlias: true});
  await f.injection('apply', {user: true});
  const config = path.join(f.home, '.codex/config.toml');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(path.join(f.home, '.codex/hooks.json'));
  await writeFile(config, approvals);
  await mkdir(path.join(f.main, '.codex'), {recursive: true});
  await writeFile(path.join(f.main, '.codex/config.toml'), '[features]\nhooks = false\n');
  const id = 'user-clarification-hook-codex';
  assert.equal(item(await f.injection('status'), id).runtimeStatus, 'disabled');
  assert.equal(item(await f.injection('status', {user: true}), id).runtimeStatus, 'trusted');

  const alias = path.join(f.directory, 'registered-source');
  await writeFile(config, approvals.replace(JSON.stringify(f.main), JSON.stringify(alias)));
  assert.equal(item(await f.injection('status'), id).runtimeStatus, 'disabled');
});

test('Codex positional declarations retain their handler indices during inspection and uninstall', async t => {
  const f = await fixture(t, {sourceAlias: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const options = {user: true, homeDir: f.home, agents: ['codex'], statePath: f.filename, env: f.env};
  await manageClarificationHooks('install', f.main, options);
  const declared = JSON.parse(await readFile(file, 'utf8'));
  const handlers = declared.hooks.UserPromptSubmit[0].hooks;
  handlers.push({type: 'command', command: 'true', timeout: 7});
  await writeFile(file, JSON.stringify(declared));
  await mkdir(path.dirname(config), {recursive: true});
  await writeFile(config, `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n`
    + await codexPromptApproval(file) + await codexPromptApproval(file, 0, 'UserPromptSubmit', 1));
  const positional = JSON.stringify([null, {UserPromptSubmit: [[null, handlers]]}]);
  await writeFile(file, positional);
  const row = item(await f.injection('status'), 'user-clarification-hook-codex');
  assert.equal(row.configurationStatus, 'pass');
  assert.equal(row.runtimeStatus, 'trusted');
  const result = await manageClarificationHooks('uninstall', f.main, options);
  assert.equal(result.agents.codex.change, 'none');
  assert.equal(await readFile(file, 'utf8'), positional);
});

test('Codex rejects an invalid sibling event for the entire user Hook file', async t => {
  const f = await fixture(t);
  await f.injection('apply', {user: true});
  const userFile = path.join(f.home, '.codex/hooks.json');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(userFile);
  await writeFile(path.join(f.home, '.codex/config.toml'), approvals);
  const id = 'user-clarification-hook-codex';
  const file = userFile;
  {
    const original = await readFile(file, 'utf8');
    const config = JSON.parse(original);
    config.hooks.Stop = 'invalid';
    const invalidEvent = JSON.stringify(config);
    config.hooks.Stop = [{hooks: [{type: 'command', command: 'true', timeout: 72147}]}];
    const invalidTimeout = JSON.stringify(config).replace('"timeout":72147', '"timeout":1e0');
    const invalidDescription = JSON.stringify({...JSON.parse(original), description: String.fromCharCode(0xd800)});
    const invalidBytes = Buffer.concat([
      Buffer.from(original.trimEnd().slice(0, -1) + ',"description":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ]);
    for (const text of [invalidEvent, invalidTimeout, invalidDescription, invalidBytes]) {
      await writeFile(file, text);
      const report = await f.injection('status');
      assert.equal(item(report, id).runtimeStatus, 'unknown', id);
      assert.notEqual(item(report, id).advisory, true, id + ' file rejection affects project health');
    }
    await writeFile(file, original);
  }
});
