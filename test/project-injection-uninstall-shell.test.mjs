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
test('共享卸载遇到重复的 Codex 声明字段时保留原文和启动器', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  const options = {user: true, uninstall: true};
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const originalLauncher = await readFile(launcher);
  const {hooks} = JSON.parse(await readFile(file, 'utf8'));
  for (const values of [[hooks, {}], [{}, hooks]]) {
    const invalid = '{"hooks":' + JSON.stringify(values[0]) + ',"hooks":' + JSON.stringify(values[1]) + '}';
    await writeFile(file, invalid);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    assert.equal(item(plan, 'user-clarification-hook-codex').change, 'skip');
    await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(await readFile(file, 'utf8'), invalid);
    assert.deepEqual(await readFile(launcher), originalLauncher);
    assert.equal(item(await f.injection('status', {user: true}), 'cli').status, 'missing');
    await f.injection('apply', {user: true});
    assert.equal(await readFile(file, 'utf8'), invalid);
  }

  const unreadableEvent = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'unsupported', command: launcher}]}]}});
  await writeFile(file, unreadableEvent);
  const held = await f.injection('plan', options);
  assert.ok(item(held, 'hook-launcher').skipReason.includes(file));
  await f.injection('apply', {...options, planId: held.planId});
  assert.equal(await readFile(file, 'utf8'), unreadableEvent);
  assert.deepEqual(await readFile(launcher), originalLauncher);

  const customReference = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: launcher}]}]}});
  await writeFile(file, customReference);
  const retained = await f.injection('plan', options);
  assert.ok(item(retained, 'hook-launcher').skipReason.includes(file));
  await f.injection('apply', {...options, planId: retained.planId});
  assert.equal(await readFile(file, 'utf8'), customReference);
  assert.deepEqual(await readFile(launcher), originalLauncher);

  const legacy = JSON.stringify({hooks, keep: true});
  await writeFile(file, legacy);
  const safe = await f.injection('plan', options);
  assert.equal(item(safe, 'hook-launcher').change, 'remove');
  await f.injection('apply', {...options, planId: safe.planId});
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {keep: true});
  await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  await f.injection('apply', {user: true});

  const thirdPartyOnly = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: 'true'}]}]}});
  await writeFile(file, thirdPartyOnly);
  const retry = await f.injection('plan', options);
  assert.equal(item(retry, 'hook-launcher').change, 'remove');
  await f.injection('apply', {...options, planId: retry.planId});
  assert.equal(await readFile(file, 'utf8'), thirdPartyOnly);
  await assert.rejects(readFile(launcher), {code: 'ENOENT'});
});

test('共享卸载保留含无效第三方处理器的混合配置和引用的启动器', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const originalLauncher = await readFile(launcher);
  const {hooks: {UserPromptSubmit}} = JSON.parse(await readFile(file, 'utf8'));
  const options = {user: true, uninstall: true};
  for (const command of ['"$HOME/.local/bin/xieshu-hook" custom', 'xieshu-hook custom']) {
    const hooks = {UserPromptSubmit, Stop: [{hooks: [{type: 'unsupported', command}]}]};
    const mixed = JSON.stringify({hooks});
    await writeFile(file, mixed);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'user-clarification-hook-codex').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.equal(await readFile(file, 'utf8'), mixed);
    assert.deepEqual(await readFile(launcher), originalLauncher);

    // After repair the managed hook can go, but the third party still uses the launcher.
    hooks.Stop[0].hooks[0].type = 'command';
    await writeFile(file, JSON.stringify({hooks}));
    const repaired = await f.injection('plan', options);
    assert.equal(item(repaired, 'user-clarification-hook-codex').change, 'remove');
    assert.equal(item(repaired, 'hook-launcher').change, 'skip');
    await f.injection('apply', {...options, planId: repaired.planId});
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {hooks: {Stop: hooks.Stop}});
    assert.deepEqual(await readFile(launcher), originalLauncher);
  }
});

for (const source of ['Codex TOML', 'Claude', 'Antigravity']) {
  test('共享卸载保留 ' + source + ' 第三方 Hook 所用的启动器', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    f.env.CODEX_HOME = path.join(f.home, 'codex-profile');
    f.env.CLAUDE_CONFIG_DIR = path.join(f.home, 'claude-profile');
    await f.injection('apply', {user: true});
    const toml = path.join(f.env.CODEX_HOME, 'config.toml');
    const options = {user: true, uninstall: true};
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const originalLauncher = await readFile(launcher);
    const cleanPlan = await f.injection('plan', options);
    assert.equal(item(cleanPlan, 'hook-launcher').change, 'remove');

    const command = {
      'Codex TOML': 'hook=$HOME/.local/bin/xieshu-hook; exec "$hook" clarification --agent codex',
      Claude: 'hook="${HOME}/.local/bin/xieshu-hook"; exec "$hook" custom',
      Antigravity: 'hook=xieshu-hook; exec "$hook" custom',
    }[source];
    const thirdParty = {type: 'command', command};
    const file = {'Codex TOML': toml, Claude: path.join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'),
      Antigravity: path.join(f.home, '.gemini/config/hooks.json')}[source];
    let tomlText;
    if (source === 'Codex TOML') {
      tomlText = '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
      await writeFile(file, tomlText);
    } else {
      const settings = JSON.parse(await readFile(file, 'utf8'));
      if (source === 'Claude') settings.hooks.Stop.push({hooks: [thirdParty]});
      else settings.custom = {Stop: [thirdParty]};
      await writeFile(file, JSON.stringify(settings));
    }
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    assert.equal(item(plan, 'cli').change, 'remove');
    assert.equal((await f.injection('apply', {...options, planId: cleanPlan.planId})).expired, true);
    if (tomlText) {
      tomlText += '\n[hooks.state."third-party"]\ntrusted_hash = "fixture"\n';
      await writeFile(toml, tomlText);
      assert.equal((await f.injection('plan', options)).planId, plan.planId);
    }
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(applied.results.filter(row => row.status === 'failed').length, 0);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.deepEqual(await readFile(launcher), originalLauncher);
    if (tomlText) assert.equal(await readFile(file, 'utf8'), tomlText);
    else {
      const kept = JSON.parse(await readFile(file, 'utf8'));
      if (source === 'Claude') assert.deepEqual(kept.hooks.Stop, [{hooks: [thirdParty]}]);
      else assert.deepEqual(kept.custom.Stop, [thirdParty]);
    }
    await rm(file);
    const retry = await f.injection('plan', options);
    assert.equal(item(retry, 'hook-launcher').change, 'remove');
    await f.injection('apply', {...options, planId: retry.planId});
    await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
}

test('共享卸载区分启动器别名、变量目录和已知独立的同名程序', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const dir = path.join(f.directory, 'other');
  await mkdir(dir);
  const other = path.join(dir, 'xieshu-hook');
  const toml = path.join(f.home, '.codex/config.toml');
  const options = {user: true, uninstall: true};

  const setCommand = command => writeFile(toml,
    '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n');
  const launcherStep = async () => item(await f.injection('plan', options), 'hook-launcher');
  await setCommand('bin="$HOME/.local/bin"; hook="$bin/xieshu-hook"; exec "$hook" custom');
  assert.equal((await launcherStep()).change, 'skip');
  await setCommand('hook=xieshu-hook-helper; exec "$hook"');
  assert.equal((await launcherStep()).change, 'remove');
  await setCommand('hook=${XIESHU_HOOK_BIN:-other-xieshu-hook}; exec "$hook"');
  assert.equal((await launcherStep()).change, 'remove');

  await symlink(launcher, other);
  await setCommand('exec "' + other + '" custom');
  assert.equal((await launcherStep()).change, 'skip');
  await rm(other);
  await writeFile(other, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  assert.equal((await launcherStep()).change, 'remove');
  await setCommand('exec "' + other + '" || xieshu-hook custom');
  assert.equal((await launcherStep()).change, 'skip');
});

test('共享卸载按内核的逐段路径解析识别软链后的父目录', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const actual = path.join(f.directory, 'actual');
  const leaf = path.join(actual, 'leaf');
  await mkdir(leaf, {recursive: true});
  const alias = path.join(f.directory, 'entry');
  await symlink(leaf, alias);
  await symlink(launcher, path.join(actual, 'team-hook'));
  await writeFile(path.join(f.directory, 'team-hook'), '#!/bin/sh\necho independent\n', {mode: 0o755});
  const dir = alias + '/..';
  const config = path.join(f.home, '.claude/settings.json');
  const options = {user: true, uninstall: true};
  for (const command of ['exec "' + dir + '/team-hook" clarification --agent claude',
    'PATH="' + dir + '"; exec team-hook clarification --agent claude']) {
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    assert.equal(execFileSync('/bin/sh', ['-c', command], {
      cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim(), '{}');
    assert.equal(item(await f.injection('plan', options), 'hook-launcher').change, 'skip', command);
  }
});

test('共享卸载按 shell 的工作目录与 AND 列表中的可能路径核对启动器', async t => {
  const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  for (const operator of [':-', '-']) {
    const scenarios = [
      ['PWD after cd', ({b, target}) => 'cd "' + b + '"; PATH="$PWD/tools"; /usr/bin/timeout 3 ' + target, 'B', 'skip'],
      ['OLDPWD after cd', ({b, target}) => 'cd "' + b + '"; PATH="$OLDPWD/tools"; /usr/bin/timeout 3 ' + target, 'A', 'skip'],
      ['conditional relative PATH and launcher', ({b, target}) => 'cd "' + b + '" && PATH=./tools /usr/bin/timeout 3 ' + target, 'B', 'skip'],
      ['conditional relative PATH and absolute independent program', ({b, target}) =>
        'cd "' + b + '" && PATH=./tools /usr/bin/timeout 3 ' + target, 'B', 'remove'],
      ['skipped conditional assignment before a subsequent command', ({a, b, target}) =>
        'PATH="' + a + '/tools"; false && PATH="' + b + '/tools"; /usr/bin/timeout 3 ' + target, 'A', 'skip'],
    ];
    for (const [name, statement, targetDirectory, change] of scenarios) await t.test(name + ' ' + operator, async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      const a = path.join(f.directory, 'A');
      const b = path.join(f.directory, 'B');
      for (const directory of [a, b]) await mkdir(path.join(directory, 'tools'), {recursive: true});
      const env = {...f.env, PWD: a, OLDPWD: b, XIESHU_PROJECT_STATE: f.filename};
      const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {cwd: a, env})).stdout);
      await cli('apply', '--user');
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const bytes = await readFile(launcher);
      await symlink(launcher, path.join(f.directory, targetDirectory, 'tools/team-hook'));
      const target = '"${TEAM_HOOK' + operator + (change === 'skip' ? 'team-hook' : '/usr/bin/true') + '}"';
      const command = statement({a, b, target}) + ' clarification --agent claude';
      const config = path.join(f.home, '.claude/settings.json');
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, raw);
      const invoke = () => {
        const result = spawnSync('/bin/sh', ['-c', command], {cwd: a, env, input: '', encoding: 'utf8'});
        return [result.status, result.stdout.trim()];
      };
      const expected = [0, change === 'skip' ? '{}' : ''];
      assert.deepEqual(invoke(), expected);
      const plan = await cli('plan', '--user', '--uninstall');
      const step = item(plan, 'hook-launcher');
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      assert.equal(await readFile(config, 'utf8'), raw);
      assert.deepEqual({change: step.change, invokedAfter: invoke()}, {change, invokedAfter: expected});
      if (change === 'skip') {
        assert.ok(step.skipReason.includes(config));
        assert.deepEqual(await readFile(launcher), bytes);
      } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
    });
  }
});

test('共享卸载区分 shell 未引号参数的字段拆分与完整引号路径', async t => {
  const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const scenarios = [
    ['split with :-', alias => 'hook="' + alias + ' clarification"; hook=true ${hook:-unused} --agent claude', 'skip', '{}'],
    ['split with -', alias => 'hook="' + alias + ' clarification"; hook=true ${hook-unused} --agent claude', 'skip', '{}'],
    ['quoted executable with a space', alias => 'hook="' + alias + ' clarification"; hook=true "${hook:-unused}"', 'remove', 'quoted'],
    ['independent unquoted command and argument', alias => 'hook="' + alias + '-solo data"; ${hook:-unused}', 'remove', 'data'],
    ['wrapper arguments split from one parameter', alias => 'hook="3 ' + alias + ' clarification"; /usr/bin/timeout $hook --agent claude', 'skip', '{}'],
    ['nonstandard IFS', alias => 'IFS=:; hook="' + alias + ':clarification"; ${hook:-unused} --agent claude', 'skip', '{}'],
    ['pathname expansion after splitting', alias => 'hook="' + alias.replace('team-hook', 'tea?-hook') +
      ' clarification"; ${hook:-unused} --agent claude', 'skip', '{}'],
    ['concatenated command word', alias => 'dir="' + path.dirname(alias) + '"; ${dir}/team-hook clarification --agent claude', 'skip', '{}'],
  ];
  for (const [name, script, change, stdout] of scenarios) await t.test(name, async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {cwd: f.home, env})).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const bytes = await readFile(launcher);
    const alias = path.join(f.directory, 'tools/team-hook');
    await symlink(launcher, alias);
    await writeFile(alias + ' clarification', '#!/bin/sh\nprintf quoted\n', {mode: 0o755});
    await writeFile(alias + '-solo', '#!/bin/sh\nprintf %s "$1"\n', {mode: 0o755});
    const command = script(alias);
    const config = path.join(f.home, '.claude/settings.json');
    const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
    await writeFile(config, raw);
    const invoke = () => {
      const result = spawnSync('/bin/sh', ['-c', command], {cwd: f.home, env, input: '', encoding: 'utf8'});
      return [result.status, result.stdout.trim()];
    };
    assert.deepEqual(invoke(), [0, stdout]);
    const plan = await cli('plan', '--user', '--uninstall');
    const step = item(plan, 'hook-launcher');
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.equal(await readFile(config, 'utf8'), raw);
    assert.deepEqual({change: step.change, invokedAfter: invoke()}, {change, invokedAfter: [0, stdout]});
    if (change === 'skip') {
      assert.ok(step.skipReason.includes(config));
      assert.deepEqual(await readFile(launcher), bytes);
    } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
});

test('共享卸载保留第三方通过异名绝对路径软链引用的启动器', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const options = {user: true, uninstall: true};
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const alias = path.join(f.directory, 'team-hook');
  const secondAlias = path.join(f.directory, 'team hook');
  const toml = path.join(f.home, '.codex/config.toml');
  const original = await readFile(launcher);
  await symlink(launcher, alias);
  await symlink(alias, secondAlias);
  const commandConfig = command => '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
  for (const command of ['exec "' + secondAlias + '" clarification --agent codex',
    'hook="' + secondAlias + '"; exec "$hook"', 'exec ' + alias]) {
    await writeFile(toml, commandConfig(command));
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(toml));
  }
  const plan = await f.injection('plan', options);
  const before = await readFile(toml);
  const result = await f.injection('apply', {...options, planId: plan.planId});
  assert.equal(item(result.readback, 'cli').status, 'missing');
  assert.deepEqual(await readFile(secondAlias), original);
  assert.deepEqual(await readFile(toml), before);
  await rm(alias);
  await writeFile(alias, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const retry = await f.injection('plan', options);
  assert.equal(item(retry, 'hook-launcher').change, 'remove');
});

test('共享卸载核对 timeout 的物理程序、选项和子命令参数', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const tools = path.join(f.directory, 'tools');
  const localTimeout = path.join(tools, 'timeout');
  // Some coreutils builds require the invoked file to keep the utility's name.
  const verifiedAlias = path.join(tools, 'system', 'timeout');
  await mkdir(path.dirname(verifiedAlias), {recursive: true});
  await symlink('/usr/bin/timeout', verifiedAlias);
  await symlink(launcher, path.join(tools, '3'));
  await symlink(launcher, path.join(tools, 'team-hook'));
  await writeFile(localTimeout, '#!/bin/sh\nexec "$1" clarification --agent claude\n', {mode: 0o755});
  const config = path.join(f.home, '.claude/settings.json');
  const options = {user: true, uninstall: true};
  for (const [statement, change, output] of [
    ['/usr/bin/timeout -vk.3s --signal 15 --foreground --preserve-status -- 2e0s /usr/bin/true', 'remove', ''],
    ['/usr/bin/timeout -sTERM --kill-after=0.25s --verbose 3 /usr/bin/printf %s team-hook', 'remove', 'team-hook'],
    ['/usr/bin/timeout 3 /usr/bin/dirname -- team/team-hook', 'remove', 'team'],
    ['"' + verifiedAlias + '" 3 /usr/bin/timeout --signal=TERM -k 1s 3 /usr/bin/true', 'remove', ''],
    ['/usr/bin/timeout 3 /usr/bin/env team-hook clarification --agent claude', 'skip', '{}'],
    ['"' + localTimeout + '" 3 /usr/bin/true', 'skip', '{}'],
    ['/usr/bin/timeout 3 "' + localTimeout + '" 3 /usr/bin/true', 'skip', '{}'],
    ['/usr/bin/timeout --unknown-option 3 /usr/bin/true', 'skip'],
    ['/usr/bin/timeout --kill-after=bad 3 /usr/bin/true', 'skip'],
    ['/usr/bin/timeout --signal=bad 3 /usr/bin/true', 'skip'],
    ['/usr/bin/timeout -k 3', 'skip'],
  ]) {
    const command = 'cd "' + f.directory + '"; PATH=./tools; ' + statement;
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    if (output !== undefined) assert.equal(execFileSync('/bin/sh', ['-c', command], {
      cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim(), output, statement);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, change, statement);
    if (change === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
  }
});

test('共享卸载区分有效的变量初始化、字面文本和未知 shell 展开', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const dir = path.join(f.directory, 'team tools');
  const alias = path.join(dir, 'team-hook');
  await mkdir(dir);
  await symlink(path.join(f.home, '.local/bin/xieshu-hook'), alias);
  const config = path.join(f.home, '.claude/settings.json');
  const runVariable = '/usr/bin/timeout 3 "${TEAM_HOOK:-/usr/bin/true}" clarification --agent claude';
  const runName = '/usr/bin/timeout 3 team-hook clarification --agent claude';
  for (const [script, change, stdout, shell = '/bin/sh'] of [
    ['prefix="' + f.directory + '/"; PATH="$prefix"\'team \'"tools":/usr/bin; ' + runName, 'skip', '{}'],
    ['PATH=' + dir.replace(' ', '\\ ') + ':/usr/bin; ' + runName, 'skip', '{}'],
    ['PATH="${UNKNOWN_DIR:-' + dir + '}":/usr/bin; ' + runName, 'skip', '{}'],
    [': \'${TEAM_HOOK:=' + alias + '}\'; ' + runVariable, 'remove', ''],
    [': "\\${TEAM_HOOK:=' + alias + '}"; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK=/usr/bin/true; : "${TEAM_HOOK:=' + alias + '}"; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK=; : "${TEAM_HOOK=' + alias + '}"; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK=; : "${TEAM_HOOK:=' + alias + '}"; ' + runVariable, 'skip', '{}'],
    ['printf %s "${TEAM_HOOK:=' + alias + '}" >/dev/null; ' + runVariable, 'skip', '{}'],
    ['TEAM_HOOK="' + alias + '" command :; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK="' + alias + '"; TEAM_HOOK=/usr/bin/true :; ' + runVariable, 'skip', '{}', '/bin/bash'],
  ]) {
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: script}]}]}}));
    assert.equal(execFileSync(shell, ['-c', script], {cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8'}).trim(), stdout, script);
    const plan = await f.injection('plan', {user: true, uninstall: true});
    assert.equal(item(plan, 'hook-launcher').change, change, script);
  }
});

test('共享卸载 CLI 核对 Bash printf 的变量写入和普通文本', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
  const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
    cwd: f.home, env,
  })).stdout);
  const bin = path.join(f.home, '.local/bin');
  const launcher = path.join(bin, 'xieshu-hook');
  const alias = path.join(f.directory, 'team hook');
  await symlink(launcher, alias);
  await symlink(launcher, path.join(f.directory, 'tools/0'));
  const independent = path.join(f.directory, 'independent');
  await writeFile(independent, '#!/bin/sh\nprintf independent\n', {mode: 0o755});
  const file = path.join(f.home, '.claude/settings.json');
  const run = '; /usr/bin/timeout 3 "$TEAM_HOOK" clarification --agent claude';
  const invoke = (shell, command) => execFileSync(shell, ['-c', command], {
    cwd: f.home, env, input: '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  const shWrites = invoke('/bin/sh', 'value=no; printf -v value %s yes 2>/dev/null; echo "$value"') === 'yes';
  for (const [command, expected, shell, output] of [
    ['TEAM_HOOK=/usr/bin/true; printf -v TEAM_HOOK %s "' + alias + '"' + run, 'skip', '/bin/bash', '{}'],
    ['BASH_TEAM_HOOK=/usr/bin/true; printf -v BASH_TEAM_HOOK %s "' + independent + '"' +
      run.replace('TEAM_HOOK', 'BASH_TEAM_HOOK'), 'remove', '/bin/bash', 'independent'],
    ['TEAM_HOOK="' + alias + '"; printf -v TEAM_HOOK %s "' + independent + '"' + run, 'skip', '/bin/sh', shWrites ? 'independent' : '{}'],
    ['TEAM_HOOK=/usr/bin/true; printf -v TEAM_HOOK %b "' + alias + '"' + run, 'skip', '/bin/bash', '{}'],
    ['TEAM_HOOK=/usr/bin/true; printf %n TEAM_HOOK' + run, 'skip', '/bin/bash', '{}'],
    ['TEAM_HOOK=/usr/bin/true; declare -n DEST=TEAM_HOOK; printf -v DEST %s "' + alias + '"' + run, 'skip', '/bin/bash', '{}'],
    ['PATH="' + path.dirname(process.execPath) + '"; printf -v BASH_CMDS %s "' + alias + '"; 0 clarification --agent claude', 'skip', '/bin/bash', '{}'],
    ['printf -- %s "' + alias + '"', 'remove', '/bin/bash', alias],
  ]) {
    await cli('apply', '--user');
    const installed = await readFile(launcher);
    const raw = Buffer.from(JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    await writeFile(file, raw);
    assert.equal(invoke(shell, command), output);
    const plan = await cli('plan', '--user', '--uninstall');
    assert.equal(item(plan, 'hook-launcher').change, expected, command);
    if (expected === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    await assert.rejects(readFile(path.join(bin, 'xieshu')), {code: 'ENOENT'});
    assert.deepEqual(await readFile(file), raw);
    if (expected === 'skip') assert.deepEqual(await readFile(launcher), installed);
    else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
    assert.equal(invoke(shell, command), output);
  }
});

for (const scenario of ['分段 PATH', '参数赋值', '失效解释器', '冒号前缀赋值', '多个独立目标']) {
  test('共享卸载 CLI 核对 shell ' + scenario + ' 的实际目标', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
      cwd: f.home, env,
    })).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const bytes = await readFile(launcher);
    const shared = path.join(f.directory, 'team tools');
    const independent = path.join(f.directory, 'other tools');
    await mkdir(shared);
    await mkdir(independent);
    await symlink(launcher, path.join(shared, 'team-hook'));
    await writeFile(path.join(independent, 'team-hook'), '#!/bin/sh\nprintf independent\n', {mode: 0o755});
    const config = path.join(f.home, '.claude/settings.json');
    const first = path.join(f.directory, 'tools');
    let cases = [[shared, 'skip', '{}'], [independent, 'remove', 'independent']];
    if (scenario === '失效解释器') {
      await writeFile(path.join(first, 'team-hook'), '#!' + path.join(first, 'missing') + '\n', {mode: 0o755});
    } else if (scenario === '多个独立目标') {
      await symlink('/usr/bin/true', path.join(first, 'team-hook'));
      cases = [[independent, 'remove', '']];
    }
    for (const [dir, change, output] of cases) {
      const program = path.join(dir, 'team-hook');
      const run = '/usr/bin/timeout 3 "${TEAM_HOOK:-/usr/bin/true}"';
      const scripts = {
        '分段 PATH': 'PATH=' + f.directory + '/"' + path.basename(dir) + '":/usr/bin; /usr/bin/timeout 3 team-hook',
        '参数赋值': ': "${TEAM_HOOK:=' + program + '}"; ' + run,
        '多个独立目标': 'PATH="' + first + ':' + dir + '"; /usr/bin/timeout 3 team-hook',
        '失效解释器': 'PATH="' + first + '":' + f.directory + '/"' + path.basename(dir) + '":"' + shared +
          '":/usr/bin; /usr/bin/timeout 3 team-hook',
        '冒号前缀赋值': 'TEAM_HOOK="' + program + '" :; TEAM_HOOK="' + path.join(shared, 'team-hook') +
          '" /usr/bin/true; ' + run,
      };
      const command = scripts[scenario] + ' clarification --agent claude';
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, raw);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), output);
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, change, command);
      if (change === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(applied.readback, 'cli').status, 'missing');
      if (change === 'skip') assert.deepEqual(await readFile(launcher), bytes);
      else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(config, 'utf8'), raw);
      assert.equal(invoke(), output);
    }
  });
}
