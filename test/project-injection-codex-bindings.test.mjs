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
import { manageCommunicationHooks } from '../src/control/communication-hook.mjs';
import { manageClarificationHooks, runClarificationHook } from '../src/control/clarification-hook.mjs';
import { pretoolHookDefinition } from '../src/control/pretool-guard-hook.mjs';
import { codexHookTrust, readCodexHookTrust } from '../src/control/codex-hook-trust.mjs';
import { projectInjection } from '../src/control/project-injection.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { hasActiveRepoStopGuard, manageStopGuardHooks } from '../src/control/stop-guard-hook.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
test('portable Codex Stop health follows the registry used by the running linked-worktree hook', async t => {
  const f = await fixture(t, {linkedSource: true});
  const root = fileURLToPath(new URL('../', import.meta.url));
  // Run the installed command from the linked checkout so its default registry is isolated too.
  await cp(path.join(root, 'src'), path.join(f.target, 'src'), {recursive: true});
  for (const name of ['packages', 'node_modules']) await symlink(path.join(root, name), path.join(f.target, name));
  for (const directory of [f.main, f.target]) {
    await cp(path.join(root, 'bin/stop-guard-hook.mjs'), path.join(directory, 'bin/stop-guard-hook.mjs'));
    await manageStopGuardHooks('install', directory, {agents: ['codex'], env: f.env});
  }
  const mainFile = path.join(f.main, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await manageStopGuardHooks('install', undefined, {user: true, agents: ['codex'], homeDir: f.home,
    statePath: f.filename, env: f.env});
  const userFile = path.join(f.home, '.codex/hooks.json');
  const trustBoth = async () => writeFile(config, `[projects.${JSON.stringify(f.main)}]\ntrust_level = "trusted"\n` +
    await codexPromptApproval(mainFile, 0, 'Stop') + await codexPromptApproval(userFile, 0, 'Stop'));
  await trustBoth();
  const {command} = JSON.parse(await readFile(mainFile, 'utf8')).hooks.Stop[0].hooks[0];
  const userCommand = JSON.parse(await readFile(userFile, 'utf8')).hooks.Stop[0].hooks[0].command;
  const claims = await openWriterClaims(f.main);
  const claim = {repository, gitDir: (await f.git(f.target, 'rev-parse', '--absolute-git-dir')).trim(),
    workspaceIdentity: f.tree.identity.key, workflowId: taskId, sliceId: 'delivery',
    operationId: 'portable-stop-fixture', scopeDigest: 'a'.repeat(64)};
  try {
    claims.acquire(claim);
    claims.beginLaunch(claim);
    claims.confirmLaunch(claim, 'stop-session');
  } finally {
    claims.close();
  }

  const defaultFile = path.join(f.main, '.git/xieshu-v2/projects/registry.sqlite');
  const other = openProjectStore(defaultFile);
  other.close();
  const inputFile = path.join(f.directory, 'stop-event.json');
  await writeFile(inputFile, JSON.stringify({cwd: f.target, session_id: 'stop-session', last_assistant_message: 'done'}));
  const blocks = (installed, env, cwd = f.target, shell = '/bin/sh') => {
    // A hook can return before reading the event. Give each invocation its own file offset.
    const input = openSync(inputFile, 'r');
    try {
      const output = execFileSync(shell, ['-c', installed], {cwd, env, stdio: [input, 'pipe', 'pipe'], encoding: 'utf8'});
      return Boolean(output.trim()) && JSON.parse(output).decision === 'block';
    } finally {
      closeSync(input);
    }
  };
  for (const selected of [f.filename, defaultFile, undefined, 'relative.sqlite', path.join(f.directory, 'missing.sqlite')]) {
    const env = {...f.env};
    if (selected !== undefined) env.XIESHU_PROJECT_STATE = selected;
    const active = selected === f.filename;
    assert.equal(blocks(command, env), active, 'repository Stop for ' + selected);
    assert.equal(blocks(userCommand, env), !active, 'user Stop for ' + selected);
    const row = item(await f.injection('status', {env}), 'stop-hook-codex');
    assert.deepEqual([row.status, row.runtimeStatus, row.runtimePath],
      [active ? 'pass' : 'drifted', active ? 'trusted' : 'unknown', mainFile], String(selected));
  }

  const gitOnly = path.join(f.directory, 'git-only');
  await mkdir(gitOnly);
  await symlink(await locate('git'), path.join(gitOnly, 'git'));
  const noNode = {...f.env, PATH: gitOnly, XIESHU_PROJECT_STATE: f.filename};
  await t.test('the user launcher keeps checking when the repository shell cannot run node', async t => {
    const denied = path.join(f.directory, 'not-executable');
    const directory = path.join(f.directory, 'directory-only');
    await mkdir(denied);
    await writeFile(path.join(denied, 'node'), '', {mode: 0o644});
    await mkdir(path.join(directory, 'node'), {recursive: true});
    // In both PATH spellings, the link changes which parent directory the kernel visits for '..'.
    const withNode = path.join(f.directory, 'with-node');
    const withoutNode = path.join(f.directory, 'without-node');
    await mkdir(path.join(withNode, 'child'), {recursive: true});
    await mkdir(path.join(withoutNode, 'child'), {recursive: true});
    await symlink(process.execPath, path.join(withNode, 'node'));
    const intoWith = path.join(withoutNode, 'into-with');
    const intoWithout = path.join(withNode, 'into-without');
    await symlink(path.join(withNode, 'child'), intoWith);
    await symlink(path.join(withoutNode, 'child'), intoWithout);
    const relativeTools = path.relative(f.target, path.join(f.directory, 'tools'));
    await symlink(process.execPath, path.join(f.target, 'node'));
    for (const [name, searchPath, available] of [
      ['missing', gitOnly, false],
      ['non-executable file and directory', [denied, directory, gitOnly].join(path.delimiter), false],
      ['executable after unusable entries', [directory, denied, relativeTools, gitOnly].join(path.delimiter), true],
      ['empty component searches the shell cwd', path.delimiter + gitOnly, true],
      ['absolute symlink before .. reaches a missing node', intoWithout + '/..' + path.delimiter + gitOnly, false],
      ['absolute symlink before .. reaches an executable node', intoWith + '/..' + path.delimiter + gitOnly, true],
      ['relative symlink before .. reaches a missing node', path.relative(f.target, intoWithout) + '/..' + path.delimiter + gitOnly, false],
      ['relative symlink before .. reaches an executable node', path.relative(f.target, intoWith) + '/..' + path.delimiter + gitOnly, true],
    ]) {
      await t.test(name, async () => {
        const env = {...noNode, PATH: searchPath};
        const shellFindsNode = execFileSync('/bin/sh', ['-c', 'command -v node >/dev/null && printf yes || printf no'],
          {cwd: f.target, env, encoding: 'utf8'}) === 'yes';
        assert.equal(shellFindsNode, available);
        const row = item(await f.injection('status', {env}), 'stop-hook-codex');
        const decisions = {repositoryBlocks: blocks(command, env), userBlocks: blocks(userCommand, env)};
        assert.deepEqual({config: row.configurationStatus, runtime: row.runtimeStatus, status: row.status, ...decisions},
          {config: 'pass', runtime: available ? 'trusted' : 'unknown', status: available ? 'pass' : 'unknown',
            repositoryBlocks: available, userBlocks: !available});
      });
    }
    const broken = path.join(f.directory, 'broken-shim');
    const ordinary = path.join(f.directory, 'node-install/bin');
    const opaque = path.join(f.directory, 'opaque-shim');
    const unrelated = path.join(f.directory, 'unrelated-program');
    const truncated = path.join(f.directory, 'truncated-elf');
    for (const directory of [broken, ordinary, opaque, unrelated, truncated]) await mkdir(directory, {recursive: true});
    await writeFile(path.join(broken, 'node'), '#!' + path.join(f.directory, 'removed-interpreter') + '\n', {mode: 0o755});
    await cp(process.execPath, path.join(ordinary, 'node'), {mode: constants.COPYFILE_FICLONE});
    await symlink('/usr/bin/true', path.join(unrelated, 'node'));
    await writeFile(path.join(truncated, 'node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]), {mode: 0o755});
    const marker = path.join(f.directory, 'shim-invocation');
    await writeFile(path.join(opaque, 'node'), '#!/bin/sh\nprintf x >> "' + marker + '"\nprintf "{}\n"\n', {mode: 0o755});
    for (const [name, dirs, shell] of [
      ['missing shebang interpreter', [broken], '/bin/sh'],
      ['separate native Node installation', [ordinary], '/bin/sh'],
      ['missing interpreter before working Node in sh', [broken, ordinary], '/bin/sh'],
      ['missing interpreter before working Node in bash', [broken, ordinary], '/bin/bash'],
      ['working Node before broken shim', [ordinary, broken], '/bin/sh'],
      ['different ELF executable named node shadows the actual Node', [unrelated, ordinary], '/bin/sh'],
      ['ELF magic alone does not identify Node', [truncated], '/bin/sh'],
      ['opaque script intercepts Node', [opaque, ordinary], '/bin/sh'],
    ]) await t.test(name, async () => {
      const env = {...noNode, SHELL: shell, PATH: [...dirs, gitOnly].join(path.delimiter)};
      const runsNode = name !== 'opaque script intercepts Node' && spawnSync(shell, ['-c', 'node -p 42'],
        {cwd: f.target, env, encoding: 'utf8'}).stdout.trim() === '42';
      assert.equal(execFileSync(shell, ['-c', 'command -v node'], {cwd: f.target, env, encoding: 'utf8'}).trim(),
        path.join(dirs[0], 'node'));
      const row = item(await f.injection('status', {env}), 'stop-hook-codex');
      await assert.rejects(readFile(marker), {code: 'ENOENT'}); // health must not invoke the shim
      const repositoryBlocks = blocks(command, env, f.target, shell);
      const userBlocks = blocks(userCommand, env, f.target, shell);
      assert.deepEqual({config: row.configurationStatus, runtime: row.runtimeStatus, repositoryBlocks, userBlocks}, {
        config: 'pass', runtime: runsNode ? 'trusted' : 'unknown', repositoryBlocks: runsNode, userBlocks: !runsNode,
      });
      if (name === 'opaque script intercepts Node') assert.equal(await readFile(marker, 'utf8'), 'x');
    });
    const customShell = {...noNode, SHELL: '/bin/sh', PATH: [broken, ordinary, gitOnly].join(path.delimiter)};
    assert.equal(blocks(command, customShell, f.target, '/bin/bash'), false);
    assert.equal(blocks(userCommand, customShell, f.target, '/bin/bash'), true,
      'a live user launcher uses the actual Hook shell even when SHELL indicates a different login shell');
    const partial = {HOME: f.home, XIESHU_PROJECT_STATE: f.filename};
    assert.equal(item(await f.injection('status', {env: partial}), 'stop-hook-codex').runtimeStatus, 'trusted');
    const defaultPath = execFileSync('/bin/sh', ['-c', 'printf %s "$PATH"'], {env: partial, encoding: 'utf8'});
    assert.equal(hasActiveRepoStopGuard(f.target, 'codex', f.filename, {env: partial}),
      hasActiveRepoStopGuard(f.target, 'codex', f.filename, {env: {...partial, PATH: defaultPath}}),
      'a live session with no PATH uses the shell default');
  });

  // With no override a shared default can also do the work.
  await rm(defaultFile);
  await symlink(f.filename, defaultFile);
  assert.equal(blocks(command, f.env), true);
  assert.equal(blocks(userCommand, f.env), false);

  // The payload still names the linked tree when the shell is outside Git.
  assert.equal(blocks(command, f.env, f.directory), false);
  assert.equal(blocks(userCommand, f.env, f.directory), true);

  // The previous portable command also resolves the checkout with Git.
  const mainDefinition = JSON.parse(await readFile(mainFile, 'utf8'));
  const legacy = command.replace('root=$(git ', `root=''; if [ -z "$root" ]; then root=$(git `)
    .replace('2>/dev/null); if', '2>/dev/null); fi; if');
  mainDefinition.hooks.Stop[0].hooks[0].command = legacy;
  await writeFile(mainFile, JSON.stringify(mainDefinition));
  await trustBoth();
  assert.equal(blocks(legacy, f.env), true);
  assert.equal(blocks(userCommand, f.env), false);
  assert.equal(blocks(legacy, noNode), false);
  assert.equal(blocks(userCommand, noNode), true);
  const different = {...f.env, XIESHU_PROJECT_STATE: path.join(f.directory, 'not-registered.sqlite')};
  assert.equal(blocks(legacy, different), false);
  assert.equal(blocks(userCommand, different), true);

  // An old bound launcher did not save the session registry before overwriting it.
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  await writeFile(launcher, (await readFile(launcher, 'utf8')).replace(/^export XIESHU_HOOK_PARENT_PROJECT_STATE=.*\n/m, ''));
  assert.equal(blocks(userCommand, different), true);

  // An explicit directory binding still establishes the same registry through an older user launcher.
  await rm(mainFile);
  await manageStopGuardHooks('install', f.main, {agents: ['codex'], statePath: f.filename, env: f.env});
  await trustBoth();
  const bound = JSON.parse(await readFile(mainFile, 'utf8')).hooks.Stop[0].hooks[0].command;
  assert.equal(blocks(bound, different, f.directory), true);
  assert.equal(blocks(userCommand, different, f.directory), false);
  assert.equal(blocks(bound, noNode, f.directory), false);
  assert.equal(blocks(userCommand, noNode, f.directory), true);
});

test('an implicit Codex binding is healthy only if the control checkout uses the same default registry', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const control = path.join(f.directory, 'shared-control');
  const external = path.join(f.directory, 'external-control');
  await f.git(f.main, 'worktree', 'add', '--quiet', '--detach', control);
  await f.git(f.directory, 'init', '--quiet', '--template=', external);
  const externalRegistry = path.join(external, '.git/xieshu-v2/projects/registry.sqlite');
  await mkdir(path.dirname(externalRegistry), {recursive: true});
  await writeFile(externalRegistry, '');
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const linkedHooks = path.join(f.target, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(config));
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;

  for (const [root, status, runtimeStatus] of [[control, 'pass', 'trusted'], [external, 'drifted', 'unknown']]) {
    await mkdir(path.join(root, 'bin'));
    await writeFile(path.join(root, 'bin/clarification-hook.mjs'), '');
    await rm(mainHooks, {force: true});
    await rm(linkedHooks, {force: true});
    for (const cwd of [f.main, f.target]) await manageClarificationHooks('install', cwd, {controlRoot: root, env: f.env});
    await writeFile(config, workspace + await codexPromptApproval(mainHooks));
    const result = item(await f.injection('status', {root}), 'clarification-hook-codex');
    assert.equal(result.status, status);
    assert.equal(result.runtimeStatus, runtimeStatus);
    assert.equal(result.runtimePath, mainHooks);
  }

  const externalStore = openProjectStore(externalRegistry);
  try { externalStore.put(f.registration); } finally { externalStore.close(); }
  const controlDefault = item(await f.injection('status', {root: external, filename: externalRegistry}), 'clarification-hook-codex');
  assert.equal(controlDefault.status, 'pass');
  assert.equal(controlDefault.runtimeStatus, 'trusted');
  const equivalentRegistry = `${path.dirname(externalRegistry)}/./${path.basename(externalRegistry)}`;
  const equivalent = item(await f.injection('status', {root: external, filename: equivalentRegistry}), 'clarification-hook-codex');
  assert.equal(equivalent.status, 'pass');
  assert.equal(equivalent.runtimeStatus, 'trusted');
});

test('a standalone release does not report an implicit Codex Stop binding as usable', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const root = path.join(f.directory, 'standalone');
  await mkdir(path.join(root, 'bin'), {recursive: true});
  await writeFile(path.join(root, 'bin/stop-guard-hook.mjs'), '');
  for (const cwd of [f.main, f.target]) await manageStopGuardHooks('install', cwd, {controlRoot: root, env: f.env});
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const userConfig = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(userConfig));
  await writeFile(userConfig, `[projects."${f.main}"]\ntrust_level = "trusted"\n` + await codexPromptApproval(mainHooks, 0, 'Stop'));
  const result = item(await f.injection('status', {root}), 'stop-hook-codex');
  assert.equal(result.status, 'drifted');
  assert.equal(result.runtimeStatus, 'unknown');
  assert.equal(result.runtimePath, mainHooks);
});

test('a JSON-disabled Codex handler keeps its position while TOML controls its runtime state', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const scripts = path.join(f.target, 'bin');
  await mkdir(scripts);
  await writeFile(path.join(scripts, 'clarification-hook.mjs'), '');
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await manageClarificationHooks('install', f.target, {env: f.env});
  await f.injection('apply', {user: true});
  const userFile = path.join(f.home, '.codex/hooks.json');
  const mainFile = path.join(f.main, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  await writeFile(trustFile, workspace + await codexPromptApproval(mainFile) + await codexPromptApproval(userFile));
  for (const cwd of [f.main, f.target]) {
    const file = path.join(cwd, '.codex/hooks.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.hooks.UserPromptSubmit[0].hooks[0].enabled = false;
    await writeFile(file, JSON.stringify(config));
  }
  for (const stale of [false, true]) {
    if (stale) {
      for (const cwd of [f.main, f.target]) {
        const file = path.join(cwd, '.codex/hooks.json');
        const config = JSON.parse(await readFile(file, 'utf8'));
        config.hooks.UserPromptSubmit[0].hooks[0].command += ' # previous release';
        await writeFile(file, JSON.stringify(config));
      }
    }
    const result = item(await f.injection('plan'), 'clarification-hook-codex');
    assert.equal(result.status, 'disabled');
    assert.equal(result.configurationStatus, 'disabled');
    assert.equal(result.runtimeStatus, stale ? 'unknown' : 'trusted');
    assert.equal(result.change, 'skip');
  }

  for (const cwd of [f.main, f.target]) {
    const file = path.join(cwd, '.codex/hooks.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.hooks.UserPromptSubmit.push(config.hooks.UserPromptSubmit[0]);
    await writeFile(file, JSON.stringify(config));
  }
  const duplicatesReport = await f.injection('plan');
  const duplicates = item(duplicatesReport, 'clarification-hook-codex');
  assert.equal(duplicates.configurationStatus, 'drifted');
  assert.equal(duplicates.runtimeStatus, 'unknown');
  assert.equal(duplicates.change, 'skip');

  const disabledPositions = [0, 1].map(index =>
    `[hooks.state."${mainFile}:${promptEventKey}:${index}:0"]\nenabled = false\n`).join('');
  await writeFile(trustFile, workspace + disabledPositions + await codexPromptApproval(userFile));
  const inactive = await f.injection('plan');
  assert.equal(item(inactive, 'clarification-hook-codex').runtimeStatus, 'disabled');
  assert.equal(inactive.planId, duplicatesReport.planId);

  const userConfig = JSON.parse(await readFile(userFile, 'utf8'));
  const handler = userConfig.hooks.UserPromptSubmit[0].hooks[0];
  handler.enabled = false;
  await writeFile(userFile, JSON.stringify(userConfig));
  const user = item(await f.injection('plan', {user: true}), 'user-clarification-hook-codex');
  assert.equal(user.status, 'disabled');
  assert.equal(user.configurationStatus, 'disabled');
  assert.equal(user.runtimeStatus, 'trusted');
  assert.equal(user.change, 'skip');
  handler.command += ' # previous release';
  await writeFile(userFile, JSON.stringify(userConfig));
  const modified = item(await f.injection('plan', {user: true}), 'user-clarification-hook-codex');
  assert.equal(modified.runtimeStatus, 'modified');
  assert.equal(modified.change, 'skip');
});

test('an explicitly installed Codex binding accepts a registry path alias for the same file', async t => {
  const f = await fixture(t, {linkedSource: true});
  const registryAlias = `${path.dirname(f.filename)}/./${path.basename(f.filename)}`;
  const control = path.join(f.directory, 'release');
  const controlAlias = path.join(f.directory, 'active-release');
  await mkdir(path.join(control, 'bin'), {recursive: true});
  await writeFile(path.join(control, 'bin/clarification-hook.mjs'), '');
  await symlink(control, controlAlias);
  for (const cwd of [f.main, f.target]) {
    await manageClarificationHooks('install', cwd, {controlRoot: controlAlias, statePath: registryAlias, env: f.env});
  }
  const config = path.join(f.home, '.codex/config.toml');
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  await mkdir(path.dirname(config));
  await writeFile(config, `[projects."${f.main}"]\ntrust_level = "trusted"\n` + await codexPromptApproval(mainHooks));
  const alias = item(await f.injection('status', {root: control}), 'clarification-hook-codex');
  assert.equal(alias.status, 'pass');
  assert.equal(alias.runtimeStatus, 'trusted');
  assert.equal(alias.runtimePath, mainHooks);

  const script = path.join(control, 'bin/clarification-hook.mjs');
  await chmod(script, 0);
  if (await access(script, constants.R_OK).then(() => false, () => true)) {
    const unreadable = item(await f.injection('status', {root: control}), 'clarification-hook-codex');
    assert.equal(unreadable.status, 'drifted');
    assert.equal(unreadable.runtimeStatus, 'unknown');
  } else {
    t.diagnostic('当前用户拥有绕过文件权限的能力');
  }
});

test('a portable Codex symlink uses the registry of the resolved entry point', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const external = path.join(f.directory, 'external-release');
  await f.git(f.directory, 'init', '--quiet', '--template=', external);
  const externalRegistry = path.join(external, '.git/xieshu-v2/projects/registry.sqlite');
  await mkdir(path.dirname(externalRegistry), {recursive: true});
  await writeFile(externalRegistry, '');
  const script = path.join(external, 'bin/clarification-hook.mjs');
  await mkdir(path.dirname(script));
  await writeFile(script, '');
  for (const cwd of [f.main, f.target]) {
    await mkdir(path.join(cwd, 'bin'));
    await symlink(script, path.join(cwd, 'bin/clarification-hook.mjs'));
    await manageClarificationHooks('install', cwd, {env: f.env});
  }
  const config = path.join(f.home, '.codex/config.toml');
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  await mkdir(path.dirname(config));
  await writeFile(config, `[projects."${f.main}"]\ntrust_level = "trusted"\n` + await codexPromptApproval(mainHooks));
  const userHook = () => runClarificationHook({agent: 'codex', scope: 'user', cwd: f.target,
    filename: f.filename, env: f.env, stdinText: JSON.stringify({
      cwd: f.target, hook_event_name: 'UserPromptSubmit', prompt: '核对登记库',
    })});
  assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
  const drifted = item(await f.injection('plan'), 'clarification-hook-codex');
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.runtimeStatus, 'unknown');
  assert.equal(drifted.change, 'skip');

  await rm(externalRegistry);
  const fallback = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(fallback.status, 'pass');
  assert.equal(fallback.runtimeStatus, 'trusted');
  assert.equal((await userHook()).decision.reason, 'active-repository-hook');
});

test('a Codex positional disable remains visible after its command changes', async t => {
  const f = await fixture(t, {linkedSource: true});
  for (const cwd of [f.main, f.target]) await manageClarificationHooks('install', cwd, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const userHooks = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  for (const file of [mainHooks, userHooks]) {
    const existing = JSON.parse(await readFile(file, 'utf8'));
    existing.hooks.UserPromptSubmit[0].hooks[0].command += ' # previous release';
    await writeFile(file, JSON.stringify(existing));
  }
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  const approved = workspace + await codexPromptApproval(mainHooks);
  const oldUserApproval = `[hooks.state."${userHooks}:${promptEventKey}:0:0"]\ntrusted_hash = "old"\n`;
  await writeFile(config, approved + oldUserApproval);
  const before = await f.injection('plan');
  assert.equal(item(before, 'clarification-hook-codex').runtimeStatus, 'unknown');
  assert.equal(item(before, 'user-clarification-hook-codex').configurationStatus, 'drifted');
  assert.equal(item(before, 'user-clarification-hook-codex').runtimeStatus, 'modified');

  const disabled = approved + 'enabled = false\n' + `[hooks.state."${userHooks}:${promptEventKey}:0:0"]\nenabled = false\n`;
  await writeFile(config, disabled);
  const after = await f.injection('plan');
  const repo = item(after, 'clarification-hook-codex');
  assert.equal(repo.status, 'disabled');
  assert.equal(repo.configurationStatus, 'pass');
  assert.equal(repo.runtimeStatus, 'disabled');
  assert.equal(repo.runtimePath, mainHooks);
  assert.equal(repo.change, 'skip');
  const user = item(after, 'user-clarification-hook-codex');
  assert.equal(user.status, 'drifted');
  assert.equal(user.configurationStatus, 'drifted');
  assert.equal(user.runtimeStatus, 'disabled');
  assert.equal(after.planId, before.planId);
  assert.equal(await readFile(config, 'utf8'), disabled);
});

test('injection preserves a disabled Codex position during a matcher migration', async t => {
  const f = await fixture(t);
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const installed = JSON.parse(await readFile(file, 'utf8'));
  const groups = installed.hooks.PreToolUse;
  groups[0].matcher = 'OldMatcher';
  groups.push({matcher: 'Bash', hooks: [{type: 'command', command: 'echo user-hook'}]});
  const previous = JSON.stringify(installed);
  await writeFile(file, previous);
  const previousPlan = await f.injection('plan', {user: true});
  assert.equal(item(previousPlan, 'user-pretool-hook-codex').change, 'update');

  const disable = `[hooks.state."${file}:pre_tool_use:0:0"]\nenabled = false\n`;
  await writeFile(trustFile, disable);
  const nextPlan = await f.injection('plan', {user: true});
  const row = item(nextPlan, 'user-pretool-hook-codex');
  assert.equal(row.configurationStatus, 'drifted');
  assert.equal(row.runtimeStatus, 'disabled');
  assert.equal(row.change, 'skip');
  assert.equal(nextPlan.planId, previousPlan.planId);

  const applied = await f.injection('apply', {user: true, planId: previousPlan.planId});
  assert.equal(applied.expired, undefined);
  assert.ok(applied.results.every(result => result.id !== 'user-pretool-hook-codex'));
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), disable);

  const projectCli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const standalone = await exec(process.execPath, [projectCli, 'pretool-guard-hooks', 'install', '--user'], {
    cwd: f.directory, env: {...f.env, XIESHU_PROJECT_STATE: f.filename},
  });
  const direct = JSON.parse(standalone.stdout).agents.codex;
  assert.equal(direct.change, 'none');
  assert.match(direct.positionBlocker, /已停用/);
  assert.equal(await readFile(file, 'utf8'), previous);

  await rm(trustFile);
  groups[1].hooks[0].enabled = false;
  const thirdPartyDisabled = JSON.stringify(installed);
  await writeFile(file, thirdPartyDisabled);
  const thirdPartyPlan = await f.injection('plan', {user: true});
  assert.equal(item(thirdPartyPlan, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: thirdPartyPlan.planId});
  assert.equal(await readFile(file, 'utf8'), thirdPartyDisabled);

  delete groups[1].hooks[0].enabled;
  await writeFile(file, previous);
  const group = groups[1];
  const handler = group.hooks[0];
  const fingerprint = createHash('sha256').update(JSON.stringify({
    event_name: 'pre_tool_use', hooks: [{async: false, command: handler.command, timeout: 600, type: 'command'}], matcher: group.matcher,
  })).digest('hex');
  const approval = `[hooks.state."${file}:pre_tool_use:1:0"]\ntrusted_hash = "sha256:${fingerprint}"\n`;
  await writeFile(trustFile, approval);
  const approvedPosition = {filename: file, event: 'PreToolUse', group, handler, groupIndex: 1, handlerIndex: 0};
  assert.equal(codexHookTrust(readCodexHookTrust(trustFile), approvedPosition), 'trusted');
  const approvedPlan = await f.injection('plan', {user: true});
  assert.equal(approvedPlan.planId, previousPlan.planId);
  assert.equal(item(approvedPlan, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: approvedPlan.planId});
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), approval);

  const unreadable = '[incomplete';
  await writeFile(trustFile, unreadable);
  const unknownTrust = await f.injection('plan', {user: true});
  assert.equal(unknownTrust.planId, previousPlan.planId);
  assert.equal(item(unknownTrust, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: unknownTrust.planId});
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), unreadable);
});

test('a missing user-level Codex definition also reports unknown runtime state', async t => {
  const f = await fixture(t);
  const file = path.join(f.home, '.codex/hooks.json');
  await mkdir(path.dirname(file));
  await writeFile(file, JSON.stringify({hooks: {UserPromptSubmit: [{hooks: [{type: 'command', command: 'echo user-hook'}]}]}}));
  const result = item(await f.injection('status', {user: true}), 'user-clarification-hook-codex');
  assert.equal(result.status, 'missing');
  assert.equal(result.configurationStatus, 'missing');
  assert.equal(result.runtimeStatus, 'unknown');
});

test('standalone communication changes preserve approvals from the configured Codex home', async t => {
  const f = await fixture(t);
  const codexHome = path.join(f.directory, 'codex-home');
  await mkdir(codexHome);
  const projectCli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const hooks = action => exec(process.execPath, [projectCli, 'communication', action, f.target], {
    cwd: f.directory, env: {...f.env, CODEX_HOME: codexHome},
  });
  const legacy = () => manageCommunicationHooks('install', f.target, {env: {...f.env, CODEX_HOME: codexHome}});
  legacy();
  const file = path.join(f.target, '.codex/hooks.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  const group = config.hooks.Stop[0];
  const owned = group.hooks[0];
  const handler = {type: 'command', command: 'echo external-hook', timeout: 600};
  group.hooks = [owned, {...owned}, handler];
  const previous = JSON.stringify(config);
  await writeFile(file, previous);
  const trustFile = path.join(codexHome, 'config.toml');
  const approval = await codexPromptApproval(file, 0, 'Stop', 2);
  await writeFile(trustFile, approval);
  assert.equal(codexHookTrust(readCodexHookTrust(trustFile), {
    filename: file, event: 'Stop', group, handler, groupIndex: 0, handlerIndex: 2,
  }), 'trusted');

  await assert.rejects(hooks('install-hooks'), /已停止仓级安装/);
  const installed = legacy();
  const stop = installed.find(report => report.agents.codex?.event === 'Stop').agents.codex;
  assert.equal(stop.change, 'none');
  assert.match(stop.positionBlocker, /授权位置/);
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), approval);

  const uninstalled = JSON.parse((await hooks('uninstall-hooks')).stdout);
  const retained = uninstalled.find(report => report.agents.codex?.event === 'Stop').agents.codex;
  assert.equal(retained.change, 'none');
  assert.match(retained.positionBlocker, /授权位置/);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).hooks.Stop, config.hooks.Stop);
  assert.equal(await readFile(trustFile, 'utf8'), approval);
});

test('uninstall keeps the shared launcher when removal would move a third-party approval', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const original = await readFile(file, 'utf8');
  const originalLauncher = await readFile(launcher, 'utf8');
  const config = JSON.parse(original);
  const group = config.hooks.UserPromptSubmit[0];
  group.hooks.push({type: 'command', command: 'echo unrelated', timeout: 600});
  const withThirdParty = JSON.stringify(config);
  await writeFile(file, withThirdParty);
  const approval = await codexPromptApproval(file, 0, 'UserPromptSubmit', 1);
  await writeFile(trustFile, approval);

  const options = {user: true, uninstall: true};
  const plan = await f.injection('plan', options);
  assert.equal(item(plan, 'user-clarification-hook-codex').change, 'skip');
  assert.equal(item(plan, 'hook-launcher').change, 'skip');
  const held = await f.injection('apply', {...options, planId: plan.planId});
  assert.deepEqual(held.results, []);
  assert.equal(await readFile(file, 'utf8'), withThirdParty);
  assert.equal(await readFile(trustFile, 'utf8'), approval);
  assert.equal(await readFile(launcher, 'utf8'), originalLauncher);

  const disabled = `[hooks.state."${file}:${promptEventKey}:0:0"]\nenabled = false\n`;
  const ownedOnly = JSON.parse(original);
  ownedOnly.hooks.UserPromptSubmit = [ownedOnly.hooks.UserPromptSubmit[0]];
  await writeFile(file, JSON.stringify(ownedOnly));
  await writeFile(trustFile, disabled);
  assert.equal(item(await f.injection('plan', options), 'user-clarification-hook-codex').change, 'remove');
  await f.injection('apply', options);
  await assert.rejects(readFile(file, 'utf8'), {code: 'ENOENT'});
  assert.equal(await readFile(trustFile, 'utf8'), disabled);
});
