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
  assert.equal(item(plan, 'clarification-hook-claude').change, 'skip');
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
  assert.equal(item(applied.readback, 'clarification-hook-claude').status, 'missing');
  assert.equal(item(applied.readback, 'clarification-hook-claude')?.scope, 'repository');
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
  const legacy = manageClarificationHooks('install', main, {statePath: filename});
  assert.equal(legacy.installed, true);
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

test('injection reports repository Hook trust independently of the user Hook and the install plan', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const repoHooks = path.join(f.main, '.codex/hooks.json');
  const userHooks = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const repoId = 'clarification-hook-codex';
  const userId = 'user-' + repoId;
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  const userTrust = await codexPromptApproval(userHooks);
  const repoTrust = await codexPromptApproval(repoHooks);
  const repoEntry = `[hooks.state."${repoHooks}:${promptEventKey}:0:0"]\n`;
  await writeFile(config, workspace + userTrust);
  assert.equal(item(await f.injection('status'), repoId).status, 'missing');
  const first = await f.injection('plan');
  assert.equal(item(first, repoId).status, 'missing');
  assert.equal(item(first, repoId).configurationStatus, 'pass');
  assert.equal(item(first, repoId).runtimeStatus, 'untrusted');
  assert.equal(item(first, repoId).change, 'skip');
  assert.equal(item(first, userId).status, 'pass');
  assert.equal(item(first, userId).runtimeStatus, 'trusted');
  for (const agent of ['claude', 'antigravity']) {
    const result = item(first, 'clarification-hook-' + agent);
    assert.equal(result.status, 'unknown');
    assert.equal(result.configurationStatus, 'pass');
    assert.equal(result.runtimeStatus, 'unknown');
  }

  for (const [toml, status, runtimeStatus] of [
    [workspace + userTrust + repoTrust, 'pass', 'trusted'],
    [workspace + userTrust + repoEntry + 'trusted_hash = "old"\n', 'drifted', 'modified'],
    [workspace + userTrust + repoTrust + 'enabled = false\n', 'disabled', 'disabled'],
    [userTrust + repoTrust, 'unknown', 'unknown'],
    [workspace.replace('"trusted"', '"untrusted"') + userTrust + repoTrust, 'missing', 'untrusted'],
    ['[malformed\n', 'unknown', 'unknown'],
  ]) {
    await writeFile(config, toml);
    const report = await f.injection('plan');
    assert.equal(item(report, repoId).status, status);
    assert.equal(item(report, repoId).runtimeStatus, runtimeStatus);
    assert.equal(item(report, repoId).change, 'skip');
    assert.equal(report.planId, first.planId);
    assert.equal(await readFile(config, 'utf8'), toml);
  }
});

test('project injection reads a Codex zero limit from the declaration and rechecks each scope independently', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const original = JSON.parse(await readFile(repoFile, 'utf8'));
  const handler = original.hooks.UserPromptSubmit[0].hooks[0];
  handler.additionalContextLimit = 0;
  const normalized = {event_name: promptEventKey, hooks: [{additionalContextLimit: 0,
    async: false, command: handler.command, timeout: handler.timeout, type: 'command'}]};
  const hash = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  const userGrant = `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n` + await codexPromptApproval(userFile);
  const repoGrant = `[hooks.state.${JSON.stringify(repoFile + ':' + promptEventKey + ':0:0')}]\ntrusted_hash="sha256:${hash}"\n`;
  await writeFile(trustFile, userGrant + repoGrant);
  for (const token of ['0', '-0']) {
    const raw = JSON.stringify(original).replace('"additionalContextLimit":0', '"additionalContextLimit":' + token);
    await writeFile(repoFile, raw);
    const plan = await f.injection('plan');
    const repo = item(plan, 'clarification-hook-codex');
    assert.equal(repo.status, 'pass');
    assert.equal(repo.runtimeStatus, 'trusted');
    assert.equal(await readFile(repoFile, 'utf8'), raw);
    await writeFile(trustFile, userGrant);
    const withoutGrant = await f.injection('plan');
    assert.equal(withoutGrant.planId, plan.planId);
    const untrusted = item(withoutGrant, 'clarification-hook-codex');
    assert.equal(untrusted.status, 'missing');
    assert.equal(untrusted.runtimeStatus, 'untrusted');
    assert.equal(item(withoutGrant, 'user-clarification-hook-codex').runtimeStatus, 'trusted');
    assert.equal(await readFile(trustFile, 'utf8'), userGrant);
    await writeFile(trustFile, userGrant + repoGrant);
  }
});

test('Codex health uses the main checkout definition when the registered source is a linked worktree', async t => {
  const f = await fixture(t, {linkedSource: true});
  for (const cwd of [f.main, f.target]) {
    await manageClarificationHooks('install', cwd, {statePath: f.filename, env: f.env});
  }
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const linkedHooks = path.join(f.target, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(config));
  const main = JSON.parse(await readFile(mainHooks, 'utf8'));
  main.hooks.UserPromptSubmit.unshift({hooks: [{type: 'command', command: 'echo other'}]});
  await writeFile(mainHooks, JSON.stringify(main));
  const mainTrust = await codexPromptApproval(mainHooks, 1);
  const linkedTrust = await codexPromptApproval(linkedHooks);
  const workspace = root => `[projects."${root}"]\ntrust_level = "trusted"\n`;

  await writeFile(config, workspace(f.main) + mainTrust);
  const first = await f.injection('plan');
  const row = item(first, 'clarification-hook-codex');
  assert.equal(row.status, 'pass');
  assert.equal(row.runtimeStatus, 'trusted');
  assert.equal(row.path, linkedHooks);
  assert.equal(row.runtimePath, mainHooks);

  await writeFile(config, workspace(f.target) + linkedTrust);
  const second = await f.injection('plan');
  const untrusted = item(second, 'clarification-hook-codex');
  assert.equal(untrusted.status, 'missing');
  assert.equal(untrusted.runtimeStatus, 'untrusted');
  assert.equal(untrusted.configurationStatus, 'pass');
  assert.equal(second.planId, first.planId);

  for (const absent of [{}, {disableAllHooks: true}]) {
    await writeFile(mainHooks, JSON.stringify(absent));
    const missing = item(await f.injection('status'), 'clarification-hook-codex');
    assert.equal(missing.status, 'unknown');
    assert.equal(missing.configurationStatus, 'pass');
    assert.equal(missing.runtimePath, mainHooks);
  }

  await writeFile(mainHooks, JSON.stringify({...main, disableAllHooks: true}));
  const invalidRoot = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(invalidRoot.runtimeStatus, 'unknown');
  assert.equal(invalidRoot.runtimePath, mainHooks);
});

test('Codex feature switch applies to trusted repository and user Hooks without changing the plan', async t => {
  const f = await fixture(t, {linkedSource: true});
  for (const root of [f.main, f.target]) {
    await manageClarificationHooks('install', root, {statePath: f.filename, env: f.env});
  }
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const workspaces = [f.main, f.target].map(root => `[projects."${root}"]\ntrust_level = "trusted"\n`).join('');
  const approvals = workspaces
    + await codexPromptApproval(repoFile) + await codexPromptApproval(userFile);
  await writeFile(config, approvals);
  const enabled = await f.injection('plan');
  const ids = ['clarification-hook-codex', 'user-clarification-hook-codex'];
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

test('Codex health reads legacy feature flags and invalid sibling approvals in both scopes', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const config = path.join(f.home, '.codex/config.toml');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(path.join(f.main, '.codex/hooks.json'))
    + await codexPromptApproval(path.join(f.home, '.codex/hooks.json'));
  const rows = ['clarification-hook-codex', 'user-clarification-hook-codex'];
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
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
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
  await writeFile(config, approvals.replace(JSON.stringify(f.main), JSON.stringify(alias))
    + await codexPromptApproval(path.join(f.main, '.codex/hooks.json')));
  assert.equal(item(await f.injection('status'), id).runtimeStatus, 'disabled');
  await rm(path.join(f.main, '.codex/config.toml'));
  const repo = 'clarification-hook-codex';
  const aliasFile = path.join(alias, '.codex/hooks.json');
  const userHook = () => runClarificationHook({agent: 'codex', scope: 'user', cwd: alias,
    filename: f.filename, env: f.env, stdinText: JSON.stringify({
      cwd: alias, hook_event_name: 'UserPromptSubmit', prompt: '核对仓级 Hook',
    })});
  const onlyPhysical = item(await f.injection('plan'), repo);
  assert.equal(onlyPhysical.runtimeStatus, 'untrusted');
  assert.equal(onlyPhysical.runtimePath, aliasFile);
  assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
  await writeFile(config, approvals + await codexPromptApproval(aliasFile));
  const ready = item(await f.injection('status'), repo);
  assert.equal(ready.status, 'pass');
  assert.equal(ready.runtimeStatus, 'trusted');
  assert.equal(ready.runtimePath, aliasFile);
  assert.equal((await userHook()).decision.reason, 'active-repository-hook');
});

test('Codex positional declarations retain their handler indices during inspection and uninstall', async t => {
  const f = await fixture(t, {sourceAlias: true});
  const alias = path.join(f.directory, 'registered-source');
  const file = path.join(alias, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const options = {agents: ['codex'], statePath: f.filename, env: f.env};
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
  const row = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(row.configurationStatus, 'pass');
  assert.equal(row.runtimeStatus, 'trusted');
  const result = await manageClarificationHooks('uninstall', f.main, options);
  assert.equal(result.agents.codex.change, 'none');
  assert.equal(await readFile(file, 'utf8'), positional);
});

test('Codex rejects an invalid sibling event for the entire repository or user Hook file', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(repoFile) + await codexPromptApproval(userFile);
  await writeFile(path.join(f.home, '.codex/config.toml'), approvals);
  const repoId = 'clarification-hook-codex';
  const userId = 'user-' + repoId;
  for (const [file, id, other] of [[repoFile, repoId, userId], [userFile, userId, repoId]]) {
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
      assert.equal(item(report, other).runtimeStatus, 'trusted', other);
    }
    await writeFile(file, original);
  }
});

test('Codex health and clarification fallback recognize a trusted legacy relative command in the registered checkout', async t => {
  const f = await fixture(t, {defaultRegistry: true});
  const entry = 'bin/clarification-hook.mjs';
  const script = path.join(f.main, entry);
  await mkdir(path.dirname(script));
  await writeFile(script, '');
  await manageClarificationHooks('install', f.main, {agents: ['codex'], env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const json = JSON.parse(await readFile(repoFile, 'utf8'));
  json.hooks.UserPromptSubmit[0].hooks[0].command = legacyRelativeClarificationCommand(entry);
  await writeFile(repoFile, JSON.stringify(json));
  const config = path.join(f.home, '.codex/config.toml');
  const workspace = `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n`;
  const userGrant = await codexPromptApproval(userFile);
  const repoGrant = await codexPromptApproval(repoFile);
  const check = async (status, runtimeStatus, yieldToRepo) => {
    const report = await f.injection('status');
    const repo = item(report, 'clarification-hook-codex');
    assert.equal(repo.status, status);
    assert.equal(repo.runtimeStatus, runtimeStatus);
    assert.equal(item(report, 'user-clarification-hook-codex').runtimeStatus, 'trusted');
    const {decision} = await runClarificationHook({agent: 'codex', scope: 'user', cwd: f.main,
      filename: f.filename, env: f.env, stdinText: JSON.stringify({
        cwd: f.main, hook_event_name: 'UserPromptSubmit', prompt: '核对旧仓级入口',
      })});
    assert.equal(decision.reason === 'active-repository-hook', yieldToRepo);
  };
  await writeFile(config, workspace + userGrant + repoGrant);
  await check('pass', 'trusted', true);
  await writeFile(config, workspace + userGrant);
  await check('missing', 'untrusted', false);
  await writeFile(config, workspace + userGrant + repoGrant);
  await rm(script);
  await check('drifted', 'unknown', false);

  const release = path.join(f.directory, 'other-release');
  await f.git(f.directory, 'init', '--quiet', '--template=', release);
  const foreignRegistry = path.join(release, '.git/xieshu-v2/projects/registry.sqlite');
  await mkdir(path.dirname(foreignRegistry), {recursive: true});
  await writeFile(foreignRegistry, '');
  const otherScript = path.join(release, entry);
  await mkdir(path.dirname(otherScript));
  await writeFile(otherScript, '');
  await symlink(otherScript, script);
  await check('drifted', 'unknown', false);
});

test('Codex health and user fallback agree when portable clarification commands inherit the registry', async t => {
  const f = await fixture(t);
  const entry = 'bin/clarification-hook.mjs';
  const script = path.join(f.main, entry);
  await mkdir(path.dirname(script));
  await writeFile(script, '');
  await manageClarificationHooks('install', f.main, {agents: ['codex'], env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const userGrant = await codexPromptApproval(path.join(f.home, '.codex/hooks.json'));
  const workspace = `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n`;
  const json = JSON.parse(await readFile(repoFile, 'utf8'));
  const handler = json.hooks.UserPromptSubmit[0].hooks[0];
  const check = async (inherited, expected) => {
    const env = {...f.env, XIESHU_PROJECT_STATE: inherited};
    const report = await f.injection('status', {env});
    const row = item(report, 'clarification-hook-codex');
    assert.deepEqual([row.status, row.runtimeStatus], expected ? ['pass', 'trusted'] : ['drifted', 'unknown']);
    assert.equal(item(report, 'user-clarification-hook-codex').runtimeStatus, 'trusted');
    const {decision} = await runClarificationHook({agent: 'codex', scope: 'user', cwd: f.main,
      env: {...f.env, XIESHU_PROJECT_STATE: f.filename, XIESHU_HOOK_PARENT_PROJECT_STATE: inherited},
      stdinText: JSON.stringify({cwd: f.main, hook_event_name: 'UserPromptSubmit', prompt: '核对登记库'}),
    });
    assert.equal(decision.reason === 'active-repository-hook', expected);
  };
  const other = path.join(f.directory, 'other.sqlite');
  await writeFile(other, '');
  for (const command of [legacyRelativeClarificationCommand(entry), handler.command]) {
    handler.command = command;
    await writeFile(repoFile, JSON.stringify(json));
    await writeFile(config, workspace + userGrant + await codexPromptApproval(repoFile));
    await check(f.filename, true);
    await check(other, false);
    await check(path.join(f.directory, 'missing.sqlite'), false);
    await check('relative.sqlite', false);
    await check('', false);
  }
  await rm(script);
  await check(f.filename, false);
});

test('Codex health and user Hook fallback agree on the default registry across installation modes', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const scripts = path.join(f.target, 'bin');
  await mkdir(scripts);
  await writeFile(path.join(scripts, 'clarification-hook.mjs'), '');
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const linkedHooks = path.join(f.target, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(config));
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  const userHook = () => runClarificationHook({agent: 'codex', scope: 'user', cwd: f.target,
    filename: f.filename, env: f.env, stdinText: JSON.stringify({
      cwd: f.target, hook_event_name: 'UserPromptSubmit', prompt: '核对仓级 Hook',
    })});

  for (const [mode, statePath] of [['portable', undefined], ['explicit default registry', f.filename]]) {
    await rm(linkedHooks, {force: true});
    await manageClarificationHooks('install', f.target, {statePath, env: f.env});
    await writeFile(config, workspace + await codexPromptApproval(mainHooks));
    assert.equal((await userHook()).decision.reason, 'active-repository-hook');
    const ready = item(await f.injection('status'), 'clarification-hook-codex');
    assert.equal(ready.status, 'pass', mode);
    assert.equal(ready.configurationStatus, 'pass', mode);
    assert.equal(ready.runtimeStatus, 'trusted', mode);
    assert.equal(ready.runtimePath, mainHooks);

    await writeFile(config, workspace + await codexPromptApproval(linkedHooks));
    assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
    const untrusted = item(await f.injection('status'), 'clarification-hook-codex');
    assert.equal(untrusted.status, 'missing', mode);
    assert.equal(untrusted.runtimeStatus, 'untrusted', mode);
  }

  const original = await readFile(mainHooks, 'utf8');
  const main = JSON.parse(original);
  await writeFile(config, workspace + await codexPromptApproval(mainHooks));
  main.hooks.PostToolUse = 1;
  await writeFile(mainHooks, JSON.stringify(main));
  assert.equal(item(await f.injection('status'), 'clarification-hook-codex').runtimeStatus, 'unknown');
  assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
  await writeFile(mainHooks, original);

  await rm(linkedHooks);
  await manageClarificationHooks('install', f.target, {statePath: path.join(f.directory, 'other.sqlite'), env: f.env});
  await writeFile(config, workspace + await codexPromptApproval(mainHooks));
  const drifted = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.configurationStatus, 'drifted');
  assert.equal(drifted.runtimeStatus, 'trusted');
  assert.equal(drifted.runtimePath, mainHooks);

  await writeFile(linkedHooks, '{invalid');
  const conflict = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.configurationStatus, 'conflict');
  assert.equal(conflict.runtimeStatus, 'trusted');
  assert.equal(conflict.runtimePath, mainHooks);
});

test('Codex health requires a usable executable and the correct custom registry', async t => {
  const f = await fixture(t, {linkedSource: true});
  const scripts = path.join(f.directory, 'control/bin');
  const root = path.dirname(scripts);
  await mkdir(scripts, {recursive: true});
  const stopScript = path.join(scripts, 'stop-guard-hook.mjs');
  await writeFile(stopScript, '');
  await writeFile(path.join(scripts, 'clarification-hook.mjs'), '');
  await manageClarificationHooks('install', f.main, {controlRoot: root, statePath: f.filename, env: f.env});
  await manageClarificationHooks('install', f.target, {controlRoot: root, env: f.env});
  for (const cwd of [f.main, f.target]) {
    await manageStopGuardHooks('install', cwd, {controlRoot: root, statePath: f.filename, env: f.env});
  }
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const userConfig = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(userConfig));
  await writeFile(userConfig, `[projects."${f.main}"]\ntrust_level = "trusted"\n` +
    await codexPromptApproval(mainHooks) + await codexPromptApproval(mainHooks, 0, 'Stop'));

  const before = await f.injection('status', {root});
  const unbound = item(before, 'clarification-hook-codex');
  assert.equal(unbound.status, 'drifted');
  assert.equal(unbound.runtimeStatus, 'trusted');
  assert.equal(unbound.runtimePath, mainHooks);
  assert.equal(item(before, 'stop-hook-codex').status, 'pass');

  await rm(stopScript);
  const missingExecutable = item(await f.injection('status', {root}), 'stop-hook-codex');
  assert.equal(missingExecutable.status, 'drifted');
  assert.equal(missingExecutable.runtimeStatus, 'unknown');
  assert.equal(missingExecutable.runtimePath, mainHooks);
});
