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

for (const expansion of ['$_', '{team,other}', '{team,\\\nother}', '班组@2/{team,other}']) {
  test('共享卸载 CLI 核对 Bash 展开 ' + expansion.replace('\n', '换行') + ' 的实际目标', async t => {
    await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
      const expression = path.join(f.directory, expansion);
      const targetDirectory = path.dirname(expression);
      await mkdir(targetDirectory, {recursive: true});
      const target = path.join(targetDirectory, 'team');
      if (dependent) await symlink(launcher, target);
      else await writeFile(target, '#!/bin/sh\nprintf "%s" "$1"\n', {mode: 0o755});
      const lastArgument = expansion === '$_';
      const command = lastArgument
        ? 'TOOL=/usr/bin/true; true "' + target + '"; printf -v TOOL %s "$_"; /usr/bin/timeout 3 "$TOOL" clarification --agent claude'
        : '/usr/bin/timeout 3 ' + expression;
      // The second brace word becomes the launcher's unrecognized subcommand (exit 64).
      const expected = dependent ? (lastArgument ? [0, '{}'] : [64, ''])
        : [0, lastArgument ? 'clarification' : path.join(targetDirectory, 'other')];
      return {command, expected};
    });
  });
}

test('共享卸载 CLI 核对 Bash 续行拼接的变量名和 timeout 目标', async t => {
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    const tools = path.join(f.directory, 'tools');
    if (!dependent) {
      await writeFile(path.join(tools, path.basename(launcher)), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {mode: 0o755});
    }
    const command = 'TO\\\nOL=xieshu-hook; /usr/bin/timeout 3 "${TOOL:-/usr/bin/true}" /tmp/{one,\\\ntwo}';
    return {command, searchPath: tools + path.delimiter + path.dirname(launcher),
      expected: dependent ? [64, ''] : [0, '/tmp/one\n/tmp/two']};
  });
});

test('共享卸载 CLI 核对 Bash 命令哈希变量的普通赋值', async t => {
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    // Bash exposes the command hash table as an associative array. A scalar assignment sets key 0.
    const command = dependent
      ? 'BASH_C\\\nMDS="' + launcher + '"; 0 clarification --agent claude'
      : 'TO\\\nOL=/usr/bin/true; "$TOOL" clarification --agent claude';
    return {command, searchPath: '/usr/bin:/bin', expected: dependent ? [0, '{}'] : [0, '']};
  });
});

test('共享卸载 CLI 核对 cat 从当前目录读取的文件操作数', async t => {
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    const file = path.join(f.home, 'team-hook');
    if (dependent) await symlink(launcher, file);
    else await writeFile(file, 'independent\n');
    const operand = dependent ? 'team-hook' : '"' + file + '"';
    const command = 'TO\\\nOL=/usr/bin/cat; /usr/bin/timeout 3 "$TOOL" ' + operand;
    return {command, searchPath: '/usr/bin:/bin',
      expected: dependent ? installed => [0, installed.toString('utf8').trim()] : [0, 'independent']};
  });
});

test('共享卸载 CLI 区分叫作 basename 的 cat 与系统 basename', async t => {
  const tools = await mkdtemp(path.join(os.tmpdir(), 'xieshu-cat-alias-'));
  t.after(() => rm(tools, {recursive: true, force: true}));
  const alias = path.join(tools, 'basename');
  await symlink('/usr/bin/cat', alias);
  // Some multicall distributions dispatch or reject the invocation by basename.
  const probe = spawnSync(alias, [], {input: 'cat probe\n', encoding: 'utf8'});
  if (probe.status !== 0 || probe.stdout !== 'cat probe\n') {
    return t.skip('本机系统 cat 不以异名执行文件读取');
  }
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    await symlink(launcher, path.join(f.home, 'team-hook'));
    const program = dependent ? alias : '/usr/bin/basename';
    return {command: '/usr/bin/timeout 3 "' + program + '" team-hook', searchPath: '/usr/bin:/bin',
      expected: dependent ? installed => [0, installed.toString('utf8').trim()] : [0, 'team-hook']};
  });
});

for (const [options, lines] of [['', 10], ['-n 1 -- ', 1]]) {
  test('共享卸载 CLI 保护 head 按工作目录读取的裸文件名 ' + options.trim(), async t => {
    await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
      const file = path.join(f.home, 'team-hook');
      if (dependent) await symlink(launcher, file);
      else await writeFile(file, 'first\nsecond\n');
      const operand = dependent ? 'team-hook' : '"' + file + '"';
      return {command: '/usr/bin/head ' + options + operand, searchPath: '/usr/bin:/bin',
        expected: installed => {
          const content = dependent ? installed.toString('utf8') : 'first\nsecond\n';
          return [0, content.split('\n').slice(0, lines).join('\n').trim()];
        }};
    });
  });
}

test('共享卸载按 shell 的引号、注释和成对反斜杠解释续行', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const config = path.join(f.home, '.claude/settings.json');
  const continued = '\\\n';
  const literal = path.join(f.home, '.local/bin', 'xieshu-' + continued + 'hook');
  await writeFile(literal, '#!/bin/sh\nprintf independent\n', {mode: 0o755});
  const run = '; /usr/bin/timeout 3 "${TOOL:-/usr/bin/true}" clarification --agent claude';
  for (const [prefix, change, output] of [
    ['TOOL="' + literal + '"', 'skip', '{}'],
    ["TOOL='" + literal + "'", 'remove', 'independent'],
    ['# comment' + continued + 'TOOL=xieshu-hook', 'skip', '{}'],
    ['printf %s \\' + continued + 'TOOL=xieshu-hook', 'skip', '\\{}'],
  ]) {
    const command = prefix + run;
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    assert.equal(execFileSync('/bin/bash', ['-c', command], {
      cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim(), output);
    const plan = await f.injection('plan', {user: true, uninstall: true});
    assert.equal(item(plan, 'hook-launcher').change, change, JSON.stringify(command));
  }
});

test('共享卸载区分文件访问、路径文本与重定向目标', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const alias = path.join(f.directory, 'team-hook');
  await symlink(launcher, alias);
  const operand = '"' + alias + '"';
  const file = path.join(f.home, '.claude/settings.json');
  const options = {user: true, uninstall: true};
  const shell = command => execFileSync('/bin/sh', ['-c', command], {
    cwd: f.home, env: {...f.env, INPUT_FILE: alias}, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  });
  const settings = command => JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
  for (const [command, expected] of [
    ['test -x ' + operand, 'skip'], ['[ -e ' + operand + ' ]', 'skip'], ['/bin/cat ' + operand + ' >/dev/null', 'skip'],
    [operand + ' clarification --agent claude >/dev/null', 'skip'], [operand + '>/dev/null clarification --agent claude', 'skip'],
    ['/usr/bin/true < ' + operand, 'skip'], ['/usr/bin/true < "$INPUT_FILE"', 'skip'],
    ['/usr/bin/basename ' + operand + ' >/dev/null', 'remove'], ['/usr/bin/true >/dev/null', 'remove'],
    ['/usr/bin/true>/dev/null', 'remove'], ['/usr/bin/dirname ' + operand + ' 2>> "/dev/null"', 'remove'],
    ['[ -e /dev/null ]', 'remove'], ['test sample = sample', 'remove'],
  ]) {
    await writeFile(file, settings(command));
    shell(command);
    assert.equal(item(await f.injection('plan', options), 'hook-launcher').change, expected, command);
  }
  const final = '/usr/bin/basename ' + operand + ' >/dev/null';
  await writeFile(file, settings(final));
  const plan = await f.injection('plan', options);
  await f.injection('apply', {...options, planId: plan.planId});
  await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  assert.equal(await readFile(file, 'utf8'), settings(final));
  assert.equal(shell(final), '');
});

for (const operator of ['', ':-', '-']) {
  test('共享卸载 CLI 识别系统 timeout 的时长和执行目标 ' + (operator || '直接调用'), async t => {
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
    await symlink(launcher, path.join(f.directory, 'tools/team-hook'));
    const config = path.join(f.home, '.claude/settings.json');
    for (const [target, expected, output] of [['team-hook', 'skip', '{}'], ['/usr/bin/true', 'remove', '']]) {
      const word = operator ? '"${TEAM_HOOK' + operator + target + '}"' : target;
      const command = 'cd "' + f.directory + '"; PATH=./tools; /usr/bin/timeout 3 ' + word + ' clarification --agent claude';
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, raw);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), output);
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, expected, command);
      if (expected === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      if (expected === 'skip') assert.deepEqual(await readFile(launcher), bytes);
      else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(config, 'utf8'), raw);
      assert.equal(invoke(), output);
    }
  });
}

test('共享卸载 CLI 按 /bin/sh 的词边界保留全角空格路径', async t => {
  for (const dependent of [true, false]) await t.test(dependent ? '启动器软链' : '同名独立程序', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args],
      {cwd: f.home, env})).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const original = await readFile(launcher);
    const program = path.join(f.directory, 'team\u3000hook');
    if (dependent) await symlink(launcher, program);
    else await writeFile(program, '#!/bin/sh\nprintf "%s %s %s" "$1" "$2" "$3"\n', {mode: 0o755});
    const command = '/usr/bin/timeout 3 ' + program + ' clarification --agent claude';
    const config = path.join(f.home, '.claude/settings.json');
    const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
    await writeFile(config, raw);
    const invoke = () => {
      const result = spawnSync('/bin/sh', ['-c', command], {cwd: f.home, env, input: '', encoding: 'utf8'});
      return [result.status, result.stdout.trim()];
    };
    const expected = [0, dependent ? '{}' : 'clarification --agent claude'];
    assert.deepEqual(invoke(), expected);
    const plan = await cli('plan', '--user', '--uninstall');
    const step = item(plan, 'hook-launcher');
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    await assert.rejects(readFile(path.join(f.home, '.local/bin/xieshu')), {code: 'ENOENT'});
    assert.equal(await readFile(config, 'utf8'), raw);
    assert.deepEqual({change: step.change, after: invoke()}, {change: dependent ? 'skip' : 'remove', after: expected});
    if (dependent) {
      assert.ok(step.skipReason.includes(config));
      assert.deepEqual(await readFile(launcher), original);
    } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
});

test('共享卸载区分 shell 的空白分隔符、参数拆分和重定向文件名', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const config = path.join(f.home, '.claude/settings.json');
  const prefix = path.join(f.directory, 'input');
  await writeFile(prefix, 'independent');
  const inspect = async (command, change, output) => {
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    assert.equal(execFileSync('/bin/sh', ['-c', command], {cwd: f.home, env: f.env, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']}).trim(), output);
    const step = item(await f.injection('plan', {user: true, uninstall: true}), 'hook-launcher');
    assert.equal(step.change, change, JSON.stringify(command));
    if (change === 'skip') assert.ok(step.skipReason.includes(config));
  };

  for (const char of ['\u3000', '\u00a0', '\r', '\v', '\f', '\u2028']) {
    const program = prefix + char + 'hook';
    await symlink(launcher, program);
    await inspect('/usr/bin/timeout 3 ' + program + ' clarification --agent claude', 'skip', '{}');
    await inspect('args="' + program + '\tclarification"; /usr/bin/timeout 3 $args --agent claude', 'skip', '{}');
    // The shorter path also exists. Opening it must not hide the full redirection target.
    await inspect('/usr/bin/true <' + program, 'skip', '');
    await inspect('/usr/bin/true <"' + prefix + '"' + char + 'hook', 'skip', '');
    await rm(program);
    await writeFile(program, 'independent');
    await inspect('/usr/bin/true <' + program, 'remove', '');
  }

  await inspect('/usr/bin/true\t' + launcher, 'remove', '');
  await inspect('/usr/bin/true\n' + launcher + ' clarification --agent claude', 'skip', '{}');
});

