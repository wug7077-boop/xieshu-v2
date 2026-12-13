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

for (const operator of [':-', '-']) {
  for (const utility of ['basename', 'dirname']) {
    test('共享卸载 CLI 区分软链的执行与数据参数 ' + utility + ' ' + operator, async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
      const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
      const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
        cwd: f.home, env,
      })).stdout);
      await cli('apply', '--user');
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const installed = await readFile(launcher);
      const tools = path.join(f.directory, 'tools');
      const alias = path.join(tools, 'team-hook');
      const wrapper = path.join(tools, utility);
      await symlink(launcher, alias);
      await writeFile(wrapper, '#!/bin/sh\nexec "$1" clarification --agent claude\n', {mode: 0o755});
      const config = path.join(f.home, '.claude/settings.json');
      const run = script => execFileSync('/bin/sh', ['-c', script], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      const set = script => writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: script}]}]}}));
      const command = program => 'cd "' + f.directory + '"; PATH=./tools; /usr/bin/timeout 3 "${TEAM_HOOK' +
        operator + program + '}" "' + alias + '"';
      const pure = command('/usr/bin/' + utility);
      const data = utility === 'basename' ? 'team-hook' : tools;
      const execute = '"' + alias + '" clarification --agent claude';
      for (const [script, output] of [[execute, '{}'], [command(wrapper), '{}'],
        [pure + '; ' + execute, data + '\n{}']]) {
        await set(script);
        assert.equal(run(script), output);
        const plan = await cli('plan', '--user', '--uninstall');
        assert.equal(item(plan, 'hook-launcher').change, 'skip', script);
        assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      }
      // A redirect is interpreted by the shell, even when the executable only prints text.
      await set(pure + ' < "' + alias + '"');
      const hold = await cli('plan', '--user', '--uninstall');
      assert.equal(item(hold, 'hook-launcher').change, 'skip');
      const held = await cli('apply', '--user', '--uninstall', '--plan-id', hold.planId);
      assert.equal(item(held.readback, 'cli').status, 'missing');
      assert.deepEqual(await readFile(launcher), installed);

      await set(pure);
      const before = await readFile(config);
      assert.equal(run(pure), data);
      const safe = await cli('plan', '--user', '--uninstall');
      assert.equal(item(safe, 'hook-launcher').change, 'remove');
      await cli('apply', '--user', '--uninstall', '--plan-id', safe.planId);
      await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.deepEqual(await readFile(config), before);
      assert.equal(run(pure), data);
    });
  }

  test('共享卸载 CLI 区分系统 basename 的数据与同名包装程序的子命令 ' + operator, async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
      cwd: f.home, env,
    })).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const installed = await readFile(launcher);
    const tools = path.join(f.directory, 'tools');
    await symlink(launcher, path.join(tools, 'clarification'));
    const wrapper = path.join(tools, 'basename');
    await writeFile(wrapper, '#!/bin/sh\nexec "$1" clarification --agent claude\n', {mode: 0o755});
    const file = path.join(f.home, '.claude/settings.json');
    for (const [program, expected, output] of [[wrapper, 'skip', '{}'], ['basename', 'skip', '{}'],
      ['/usr/bin/basename', 'remove', 'clarification']]) {
      const command = 'cd "' + f.directory + '"; PATH=./tools; /usr/bin/timeout 3 "${TEAM_HOOK' +
        operator + program + '}" clarification';
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(file, raw);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), output);
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, expected, command);
      if (expected === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      if (expected === 'skip') assert.deepEqual(await readFile(launcher), installed);
      else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(file, 'utf8'), raw);
      assert.equal(invoke(), output);
    }
  });

  for (const scenario of ['包装程序', '临时赋值']) {
    test('共享卸载 CLI 保护' + scenario + '调用的 ' + operator + ' 默认程序', async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
      const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
      const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
        cwd: f.home, env,
      })).stdout);
      await cli('apply', '--user');
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const installed = await readFile(launcher);
      await symlink(launcher, path.join(f.directory, 'tools/team-hook'));
      const file = path.join(f.home, '.claude/settings.json');
      const candidate = '"${TEAM_HOOK' + operator + 'team-hook}"';
      const timeout = '"' + await locate('timeout') + '" 3 ';
      const statement = scenario === '包装程序' ? timeout + candidate :
        'hook=' + candidate + '; hook=true "$hook"';
      const command = 'cd "' + f.directory + '"; PATH=./tools; ' + statement + ' clarification --agent claude';
      const settings = command => JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      const raw = settings(command);
      await writeFile(file, raw);
      const invoke = script => execFileSync('/bin/sh', ['-c', script], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(command), '{}');
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, 'skip');
      assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      await assert.rejects(readFile(path.join(f.home, '.local/bin/xieshu')), {code: 'ENOENT'});
      assert.deepEqual(await readFile(launcher), installed);
      assert.equal(await readFile(file, 'utf8'), raw);
      assert.equal(invoke(command), '{}');

      const tools = path.join(f.directory, 'tools');
      await writeFile(path.join(tools, 'independent'), '#!/bin/sh\nprintf independent\n', {mode: 0o755});
      const control = 'PATH="' + tools + '"; ' + (scenario === '包装程序' ?
        timeout + '"${TEAM_HOOK' + operator + 'independent}"' : 'hook=independent; hook=team-hook "$hook"');
      await writeFile(file, settings(control));
      assert.equal(invoke(control), 'independent');
      const retry = await cli('plan', '--user', '--uninstall');
      assert.equal(item(retry, 'hook-launcher').change, 'remove');
      await cli('apply', '--user', '--uninstall', '--plan-id', retry.planId);
      await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(file, 'utf8'), settings(control));
      assert.equal(invoke(control), 'independent');
    });
  }

  for (const context of ['条件分支', '切换工作目录']) {
    test('共享卸载在' + context + '中保留 ' + operator + ' 默认值可调用的启动器', async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      await f.injection('apply', {user: true});
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const saved = await readFile(launcher);
      const tools = path.join(f.directory, 'tools');
      await symlink(launcher, path.join(tools, 'team-hook'));
      const env = {...f.env, PATH: tools + path.delimiter + f.env.PATH};
      const invocation = '"${TEAM_HOOK' + operator + 'team-hook}" clarification --agent claude';
      const command = context === '条件分支' ? 'if true; then exec ' + invocation + '; fi' :
        'cd "' + f.directory + '" && PATH=./tools ' + invocation;
      const config = path.join(f.home, '.claude/settings.json');
      const contents = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, contents);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), '{}');
      const options = {user: true, uninstall: true, env};
      const plan = await f.injection('plan', options);
      assert.equal(item(plan, 'hook-launcher').change, 'skip');
      assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      const applied = await f.injection('apply', {...options, planId: plan.planId});
      assert.equal(item(applied.readback, 'cli').status, 'missing');
      assert.deepEqual(await readFile(launcher), saved);
      assert.equal(await readFile(config, 'utf8'), contents);
      assert.equal(invoke(), '{}');
    });
  }

  test('共享卸载按 PATH 的首个可执行文件核对 ' + operator + ' 默认命令', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const installed = await readFile(launcher);
    const first = path.join(f.directory, 'first');
    const second = path.join(f.directory, 'second');
    await mkdir(first);
    await mkdir(second);
    const shadow = path.join(first, 'team-hook');
    await writeFile(shadow, '#!/bin/sh\nprintf "%s\\n" independent\n', {mode: 0o644});
    await symlink(launcher, path.join(second, 'team-hook'));
    const env = {...f.env, PATH: [first, second, f.env.PATH].join(path.delimiter)};
    const options = {user: true, uninstall: true, env};
    const config = operator === ':-' ? path.join(f.home, '.claude/settings.json') : path.join(f.home, '.codex/config.toml');
    const setCommand = command => {
      const handler = {type: 'command', command};
      return writeFile(config, operator === ':-' ? JSON.stringify({hooks: {Stop: [{hooks: [handler]}]}}) :
        '[[hooks.Stop]]\nhooks = [{type="command", command=' + JSON.stringify(command) + '}]\n');
    };
    const command = 'hook=${TEAM_HOOK' + operator + 'team-hook}; exec "$hook" clarification --agent claude';
    const invoke = (script = command, shellEnv = env) => execFileSync('/bin/sh', ['-c', script], {
      cwd: f.home, env: shellEnv, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim();
    const plan = async () => f.injection('plan', options);
    await setCommand(command);
    const original = await readFile(config);
    assert.equal(invoke(), '{}');
    const protect = await plan();
    assert.equal(item(protect, 'hook-launcher').change, 'skip');
    assert.ok(item(protect, 'hook-launcher').skipReason.includes(config));
    const applied = await f.injection('apply', {...options, planId: protect.planId});
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.deepEqual(await readFile(launcher), installed);
    assert.deepEqual(await readFile(config), original);
    assert.equal(invoke(), '{}');

    for (const [script, expected] of [
      ['exec team-hook custom', 'skip'],
      ['hook=team-hook; exec "$hook" custom', 'skip'],
      ['cd "' + f.directory + '"; PATH=./tools; exec team-hook custom', 'skip'],
      ['exec "team""-hook" custom', 'skip'],
      ['printf "%s" "$(team-hook clarification --agent claude)"', 'skip'],
      ["printf '%s' team-hook", 'remove'],
      ["printf '%s' '$(team-hook)'", 'remove'],
      ["printf '%s' 'if true; then team-hook; fi'", 'remove'],
      ['label=${TEAM_HOOK' + operator + 'team-hook}; printf "%s" "$label"', 'remove'],
    ]) {
      await setCommand(script);
      assert.equal(item(await plan(), 'hook-launcher').change, expected, script);
    }
    await chmod(shadow, 0o755);
    const reversed = {...f.env, PATH: [second, first, f.env.PATH].join(path.delimiter)};
    for (const [prefix, ambient, expected, output] of [
      ['PATH="' + second + ':$PATH"; ', env, 'skip', '{}'],
      ['PATH="' + first + '"; ', reversed, 'remove', 'independent'],
      ['PATH="' + second + '" /bin/true; ', env, 'remove', 'independent'],
      ['PATH="$(printf %s ' + second + ')"; ', env, 'skip', '{}'],
    ]) {
      const script = prefix + command;
      await setCommand(script);
      assert.equal(invoke(script, ambient), output);
      const observed = await f.injection('plan', {...options, env: ambient});
      assert.equal(item(observed, 'hook-launcher').change, expected, script);
    }
    await setCommand('PATH="$(printf %s ' + second + ')"; label=team-hook; printf "%s" "$label"');
    assert.equal(item(await plan(), 'hook-launcher').change, 'remove');
    await setCommand(command);
    assert.equal(invoke(), 'independent');
    const remove = await plan();
    assert.equal(item(remove, 'hook-launcher').change, 'remove');
    await f.injection('apply', {...options, planId: remove.planId});
    await assert.rejects(readFile(launcher), {code: 'ENOENT'});
    assert.deepEqual(await readFile(config), original);
    assert.equal(invoke(), 'independent');
  });

  test('共享卸载核对 shell 默认值 ' + operator + ' 中异名软链的实际目标', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const options = {user: true, uninstall: true};
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const alias = path.join(f.directory, 'team-hook');
    const spacedAlias = path.join(f.directory, 'team hook');
    const backslashAlias = path.join(f.directory, 'team\\hook');
    const toml = path.join(f.home, '.codex/config.toml');
    const installed = await readFile(launcher);
    await symlink(launcher, alias);
    await symlink(alias, spacedAlias);
    await symlink(alias, backslashAlias);

    const commandConfig = word => {
      const command = 'hook=${XIESHU_HOOK_BIN' + operator + word + '}; exec "$hook" clarification --agent codex';
      return '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
    };
    const planFor = async word => {
      await writeFile(toml, commandConfig(word));
      return f.injection('plan', options);
    };
    const plan = await planFor(alias);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(toml));
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.deepEqual(await readFile(alias), installed);
    assert.equal(await readFile(toml, 'utf8'), commandConfig(alias));

    const spellings = ['"' + spacedAlias + '"', "'" + spacedAlias + "'", spacedAlias, spacedAlias.replace(' ', '\\ '),
      '"' + backslashAlias + '"', backslashAlias.replace('\\', '\\\\')];
    for (const spelling of spellings) {
      assert.equal(item(await planFor(spelling), 'hook-launcher').change, 'skip', spelling);
    }
    // A value with further substitutions cannot be resolved statically.
    assert.equal(item(await planFor(f.directory + '/$HOOK_NAME'), 'hook-launcher').change, 'skip');
    await rm(alias);
    await writeFile(alias, '#!/bin/sh\nexit 0\n', {mode: 0o755});
    const other = path.join(f.directory, 'xieshu-hook');
    await symlink(alias, other);
    for (const spelling of [alias, other, ...spellings]) {
      assert.equal(item(await planFor(spelling), 'hook-launcher').change, 'remove', spelling);
    }
  });

  test('共享卸载保留 shell 默认值 ' + operator + ' 引用的启动器', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const options = {user: true, uninstall: true};
    const file = path.join(f.home, '.codex/config.toml');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const installed = await readFile(launcher);
    const command = 'hook=${XIESHU_HOOK_BIN' + operator + 'xieshu-hook}; exec "$hook" custom';
    const toml = '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
    await writeFile(file, toml);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    assert.equal(item(plan, 'cli').change, 'remove');
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(applied.results.some(row => row.status === 'failed'), false);
    assert.deepEqual(await readFile(launcher), installed);
    assert.equal(await readFile(file, 'utf8'), toml);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
  });
}
