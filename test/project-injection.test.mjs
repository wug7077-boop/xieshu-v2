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
test('基础项目不把未配置的单 PR 和依赖检查列为注入缺失', async t => {
  const f = await fixture(t, {acceptanceOnly: true});
  const report = await f.injection('status', {snapshot: {checks: [
    {name: '项目接入', status: 'pass'},
    {name: '项目 CI', status: 'unconfigured'},
    {name: '项目依赖', status: 'unconfigured'},
  ]}});
  assert.equal(item(report, 'onboarding').status, 'pass');
  assert.equal(item(report, 'ci'), undefined);
  assert.equal(item(report, 'dependency-ci'), undefined);
});

test('apply leaves the registry available to independent SQLite writers while external work is pending', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const run = async (...args) => {
    entered.resolve();
    await release.promise;
    return f.run(...args);
  };
  const applying = f.injection('apply', {run});
  await entered.promise;
  const independent = new DatabaseSync(f.filename, {timeout: 100});
  try {
    independent.exec('BEGIN IMMEDIATE');
    independent.exec('ROLLBACK');
  } finally {
    independent.close();
    release.resolve();
    await applying;
  }
  assert.deepEqual(f.update(store => Object.keys(store).filter(key => key.startsWith('transaction'))), ['transaction']);
});

test('concurrent applies recheck the same confirmed plan after the first finishes', async t => {
  const f = await fixture(t);
  const {planId} = await f.injection('plan');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = f.injection('apply', {planId, run: async (...args) => {
    entered.resolve();
    await release.promise;
    return f.run(...args);
  }});
  await entered.promise;
  const second = f.injection('apply', {planId});
  release.resolve();
  const [applied, stale] = await Promise.all([first, second]);
  assert.ok(applied.results.length > 0);
  assert.ok(applied.results.every(row => row.status === 'applied'));
  assert.equal(stale.expired, true);
  assert.deepEqual(stale.results, []);
  assert.deepEqual(stale.readback, applied.readback);
});

test('a rejected plan rebuild releases the registry injection lock', async t => {
  const f = await fixture(t);
  await assert.rejects(f.injection('apply', {repository: 'example/missing'}), /项目尚未登记/);
  const retried = await f.injection('apply');
  assert.ok(retried.results.some(row => row.status === 'applied'));
});

test('an uninstall excludes admissions already checking health and new admissions until its Git writes finish', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const healthEntered = Promise.withResolvers();
  const healthRelease = Promise.withResolvers();
  const inFlight = admit(f, 'first', async () => {
    healthEntered.resolve();
    await healthRelease.promise;
    return {checks: []};
  });
  await healthEntered.promise;
  const gitEntered = Promise.withResolvers();
  const gitRelease = Promise.withResolvers();
  const uninstall = f.injection('apply', {uninstall: true, run: async (program, args, cwd) => {
    if (program === 'git' && args.includes('--unset-all')) {
      gitEntered.resolve();
      await gitRelease.promise;
    }
    return f.run(program, args, cwd);
  }});
  try {
    // Race against completion so a broken fixture fails instead of hanging.
    assert.equal(await Promise.race([gitEntered.promise, uninstall]), undefined);
    healthRelease.resolve();
    await assert.rejects(inFlight, /uninstall-active/);
    await assert.rejects(admit(f, 'second'), /uninstall-active/);
    const database = new DatabaseSync(f.filename, {timeout: 100});
    try {
      database.exec('BEGIN IMMEDIATE');
      database.exec('UPDATE injection_leases SET created_at = 1, updated_at = 1');
      database.exec('COMMIT');
    } finally { database.close(); }
    const lease = injectionLease(f);
    assert.equal(lease.owner_pid, process.pid);
    assert.equal(lease.state, 'active');
    assert.equal(lease.intent, 'uninstall');
    assert.equal(lease.repository, repository);
    for (const recoverStaleLease of [true, false]) {
      await assert.rejects(f.injection('apply', {recoverStaleLease}), /injection-busy/);
    }
    assert.deepEqual(injectionLease(f), lease);
    assert.equal(f.update(store => store.operations(repository).some(row => ['first', 'second'].includes(row.id))), false);
  } finally {
    healthRelease.resolve();
    gitRelease.resolve();
    await inFlight.catch(() => {});
    await uninstall;
  }
  const report = await uninstall;
  assert.deepEqual(report.results.filter(row => row.status === 'failed'), []);
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'first'));
});

test('an accepted operation blocks uninstall before writes and leaves no lease', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  assert.ok(await admit(f, 'first'));
  const removal = await f.injection('apply', {uninstall: true, run: (...args) => {
    assert.equal(injectionLease(f), undefined);
    return f.run(...args);
  }});
  assert.match(removal.blockers[0].reasons.join(' '), /在途/);
  assert.deepEqual(removal.results, []);
  assert.equal(gitHook(removal.readback).status, 'pass');
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'second'));
});

test('SIGKILL during uninstall keeps admission closed until explicit recovery repairs and verifies Git hooks', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const ownerPid = await killedApply(f, true);
  const lock = path.join(f.main, '.git', 'xieshu-v2', 'git-hooks.lock');
  assert.equal((await stat(lock)).isDirectory(), true);
  await assert.rejects(admit(f, 'after-crash'), /uninstall-recovery-required/);
  await assert.rejects(f.injection('apply'), /uninstall-recovery-required/);
  assert.equal(injectionLease(f).owner_pid, ownerPid);
  assert.equal(injectionLease(f).state, 'recovery-required');
  assert.equal((await stat(lock)).isDirectory(), true);
  const recovery = await recoverRepoInjectionCLI(f);
  assert.deepEqual(recovery.results.filter(row => row.status === 'failed'), []);
  assert.equal(gitHook(recovery.readback).status, 'pass');
  await assert.rejects(stat(lock), {code: 'ENOENT'});
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'after-crash'));
});

test('uninstall write failure requires recovery and a live owner cannot be replaced', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const removal = await f.injection('apply', {uninstall: true, run: async (program, args, cwd) => {
    if (program === 'git' && args.includes('--unset-all')) throw new Error('fixture Git write failed');
    return f.run(program, args, cwd);
  }});
  assert.ok(removal.results.some(row => row.id === 'git-hooks' && row.status === 'failed' &&
    row.reason.includes('fixture Git write failed')));
  const lease = injectionLease(f);
  assert.equal(lease.state, 'recovery-required');
  assert.equal(lease.owner_pid, process.pid);
  await assert.rejects(admit(f, 'after-write-failure'), /uninstall-recovery-required/);
  await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
  assert.deepEqual(injectionLease(f), lease);
});

test('explicit recovery keeps the uninstall fence when source readback fails after reinstall', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  await killedApply(f, true);
  let installed = false;
  await assert.rejects(f.injection('apply', {recoverStaleLease: true, run: async (program, args, cwd) => {
    if (installed && program !== 'git') throw new Error('fixture source unavailable during readback');
    const value = await f.run(program, args, cwd);
    if (program === 'git' && args.includes('--replace-all')) installed = true;
    return value;
  }}), /uninstall-recovery-required/);
  assert.equal(installed, true);
  assert.equal(gitHook(await f.injection('status')).status, 'pass');
  assert.equal(injectionLease(f).state, 'recovery-required');
  await assert.rejects(admit(f, 'after-failed-readback'), /uninstall-recovery-required/);
});

test('an abandoned user uninstall blocks project admission until the user scope is explicitly recovered', async t => {
  const f = await fixture(t);
  const script = `
    import { openProjectStore } from './src/control/project-store.mjs';
    const store = openProjectStore(process.argv[1]);
    store.acquireInjectionLease({intent: 'uninstall'});
    process.kill(process.pid, 'SIGKILL');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.filename], {encoding: 'utf8'});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  await assert.rejects(admit(f, 'after-user-crash'), /uninstall-recovery-required/);
  await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
  assert.equal(injectionLease(f).repository, null);
  const {stdout} = await exec(process.execPath, ['bin/project.mjs', 'injection', 'apply', '--user', '--recover-stale-lease'],
    {env: {...f.env, XIESHU_PROJECT_STATE: f.filename}});
  assert.equal(item(JSON.parse(stdout).readback, 'cli').status, 'pass');
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'after-user-crash'));
});

test('a dead install owner can be replaced by an ordinary idempotent apply', async t => {
  const f = await fixture(t);
  const ownerPid = await killedApply(f, false);
  assert.equal(injectionLease(f).owner_pid, ownerPid);
  assert.equal(injectionLease(f).intent, 'install');
  const install = await f.injection('apply');
  assert.equal(gitHook(install.readback).status, 'pass');
  assert.equal(injectionLease(f), undefined);
});

test('用户级注入升级旧命令，切换发布与登记库只更新两个启动器', async t => {
  const f = await fixture(t);
  const roots = [path.join(f.directory, 'release-A'), path.join(f.directory, 'release-B')];
  for (const root of roots) {
    await mkdir(root);
    await symlink(new URL('../bin/', import.meta.url), path.join(root, 'bin'));
  }
  const [codex, claude, gemini] = ['.codex/hooks.json', '.claude/settings.json', '.gemini/config/hooks.json']
    .map(file => path.join(f.home, file));
  const readConfigs = () => Promise.all([codex, claude, gemini].map(file => readFile(file)));
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const oldScript = path.join(roots[0], 'bin/clarification-hook.mjs');
  const fallback = "printf '%s\\n' '{}'";
  const legacy = {type: 'command', timeout: 10, command: `: xieshu-clarification-hook; if [ -f '${oldScript}' ]; then ` +
    `XIESHU_PROJECT_STATE='${f.filename}' node '${oldScript}' --agent codex --scope user || ${fallback}; else ${fallback}; fi`};
  const custom = {type: 'command', command: 'echo user-owned'};
  await mkdir(path.dirname(codex));
  await writeFile(codex, JSON.stringify({hooks: {UserPromptSubmit: [{hooks: [custom, legacy]}]}, keep: true}));
  const first = {user: true, root: roots[0]};
  const plan = await f.injection('plan', first);
  assert.equal(item(plan, 'user-clarification-hook-codex').status, 'drifted');
  assert.equal(item(plan, 'user-clarification-hook-codex').change, 'update');
  assert.equal(plan.items.filter(row => row.id.startsWith('user-communication-hook-') && row.change === 'install').length, 14);
  const installed = await f.injection('apply', {...first, planId: plan.planId});
  assert.ok(installed.results.every(row => row.status === 'applied'));
  assert.equal((await stat(launcher)).mode & 0o777, 0o755);
  const original = await readConfigs();
  const [codexConfig, claudeConfig, geminiConfig] = original.map(bytes => JSON.parse(bytes));
  for (const contents of original) {
    assert.ok(!contents.includes(roots[0]));
    assert.ok(!contents.includes(f.filename));
  }
  function check(handler, key, agent, timeout) {
    assert.equal(handler.type, 'command');
    assert.ok(handler.command.includes(launcher), handler.command);
    assert.ok(handler.command.includes(` ${key} --agent ${agent} --scope user`), handler.command);
    assert.equal(handler.timeout, timeout);
  }
  const common = {SessionStart: ['communication'], UserPromptSubmit: ['clarification', 'communication'],
    Stop: ['stop-guard', 'communication'], SessionEnd: ['communication'], PreToolUse: ['pretool-guard']};
  for (const [agent, config, ending] of [['codex', codexConfig, 'Interrupt'], ['claude', claudeConfig, 'StopFailure']]) {
    const expected = {...common, [ending]: ['communication']};
    assert.deepEqual(Object.keys(config.hooks).sort(), Object.keys(expected).sort());
    for (const [event, keys] of Object.entries(expected)) {
      const handlers = config.hooks[event].flatMap(group => group.hooks).filter(h => h.command !== custom.command);
      assert.equal(handlers.length, keys.length);
      for (const key of keys) {
        const handler = handlers.find(h => h.command.includes(` ${key} --agent `));
        assert.ok(handler, `${agent} ${event} ${key}`);
        check(handler, key, agent, [ending, 'SessionEnd'].includes(event) ? 3 : 10);
      }
    }
  }
  assert.deepEqual(Object.keys(geminiConfig).sort(), ['xieshu-clarification', 'xieshu-communication', 'xieshu-pretool-guard', 'xieshu-stop-guard']);
  assert.deepEqual(Object.keys(geminiConfig['xieshu-communication']).sort(), ['PreInvocation', 'PreToolUse', 'SessionStart', 'Stop']);
  for (const [event, entries] of Object.entries(geminiConfig['xieshu-communication'])) {
    assert.equal(entries.length, 1);
    if (event === 'PreToolUse') {
      assert.equal(entries[0].matcher, 'schedule');
      assert.equal(entries[0].hooks.length, 1);
      check(entries[0].hooks[0], 'communication', 'antigravity', 10);
    } else {
      check(entries[0], 'communication', 'antigravity', 10);
    }
  }
  assert.equal(geminiConfig['xieshu-pretool-guard'].PreToolUse.length, 1);
  assert.equal(geminiConfig['xieshu-pretool-guard'].PreToolUse[0].matcher, pretoolHookDefinition.matchers.antigravity);
  check(geminiConfig['xieshu-pretool-guard'].PreToolUse[0].hooks[0], 'pretool-guard', 'antigravity', 10);
  check(geminiConfig['xieshu-clarification'].PreInvocation[0], 'clarification', 'antigravity', 10);
  check(geminiConfig['xieshu-stop-guard'].Stop[0], 'stop-guard', 'antigravity', 10);

  const second = {user: true, root: roots[1], filename: path.join(f.directory, 'next-registry.sqlite')};
  const updated = await f.injection('apply', second);
  assert.deepEqual(updated.results.map(({id, change, status}) => [id, change, status]).sort(),
    [['cli', 'update', 'applied'], ['hook-launcher', 'update', 'applied']]);
  assert.deepEqual(await readConfigs(), original);
  for (const id of ['cli', 'hook-launcher']) {
    const text = await readFile(item(updated.readback, id).path, 'utf8');
    assert.ok(text.includes(roots[1]) && text.includes(second.filename));
  }
  assert.deepEqual((await f.injection('apply', second)).results, []);

  const end = codexConfig.hooks.SessionEnd[0].hooks[0];
  end.timeout = 10;
  await writeFile(codex, JSON.stringify(codexConfig));
  const repair = await f.injection('plan', second);
  assert.equal(item(repair, 'user-communication-hook-codex-sessionend').status, 'drifted');
  assert.equal((await f.injection('apply', {...second, planId: repair.planId})).results.length, 1);
  assert.deepEqual(await readConfigs(), original);
  const removed = await f.injection('apply', {...second, uninstall: true});
  assert.ok(removed.results.every(row => row.status === 'applied'));
  assert.equal(removed.results.filter(row => row.id.startsWith('user-communication-hook-') && row.change === 'remove').length, 14);
  assert.deepEqual(JSON.parse(await readFile(codex)), {hooks: {UserPromptSubmit: [{hooks: [custom]}]}, keep: true});
  for (const file of [claude, gemini, launcher]) await assert.rejects(readFile(file), {code: 'ENOENT'});
});

test('用户级启动器与已有文件冲突时保留三端 Hook 配置', async t => {
  const f = await fixture(t);
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  await mkdir(path.dirname(launcher), {recursive: true});
  await writeFile(launcher, 'user executable', {mode: 0o755});
  const codex = path.join(f.home, '.codex/hooks.json');
  await mkdir(path.dirname(codex));
  const untouched = '{"hooks":{},"keep":true}\n';
  await writeFile(codex, untouched);
  const plan = await f.injection('plan', {user: true});
  assert.equal(item(plan, 'hook-launcher').status, 'conflict');
  assert.equal(item(plan, 'user-communication-hook-codex-stop').change, 'skip');
  await f.injection('apply', {user: true, planId: plan.planId});
  assert.equal(await readFile(launcher, 'utf8'), 'user executable');
  assert.equal(await readFile(codex, 'utf8'), untouched);
  for (const file of ['.claude/settings.json', '.gemini/config/hooks.json']) {
    await assert.rejects(readFile(path.join(f.home, file)), {code: 'ENOENT'});
  }
});

test('外部管理的 Skill 目录链接标明冲突来源，注入计划不会沿链接写入', async t => {
  const f = await fixture(t);
  const dir = path.join(f.home, '.claude/skills');
  const external = path.join(f.directory, 'external-skill');
  await mkdir(dir, {recursive: true});
  await mkdir(external);
  const link = path.join(dir, 'xieshu-flow');
  await symlink(external, link);
  const plan = await f.injection('plan', {user: true});
  const skill = item(plan, 'skill-claude');
  assert.equal(skill.status, 'conflict');
  assert.equal(skill.reason, 'parent-symlink');
  assert.equal(skill.conflictPath, link);
  assert.equal(skill.change, 'skip');
  assert.match(skill.repair, /管理来源/);
  await f.injection('apply', {user: true, planId: plan.planId});
  assert.deepEqual(await readdir(external), []);
});

test('PATH 上的同名 xieshu 是显式冲突：如实报告，不被覆盖，移出 PATH 后可照常安装', async t => {
  const f = await fixture(t);
  const foreign = path.join(f.directory, 'foreign/bin');
  await mkdir(foreign, {recursive: true});
  const other = path.join(foreign, 'xieshu');
  const contents = '#!/bin/sh\necho foreign xieshu\n';
  await writeFile(other, contents, {mode: 0o755});
  const env = {...f.env, PATH: foreign + path.delimiter + f.env.PATH};
  const status = await f.injection('status', {env});
  assert.equal(item(status, 'cli').status, 'conflict');
  assert.equal(item(status, 'cli').conflictPath, other);
  const plan = await f.injection('plan', {env});
  assert.equal(item(plan, 'cli').change, 'skip');
  const applied = await f.injection('apply', {planId: plan.planId, env});
  assert.equal(item(applied.readback, 'cli').status, 'conflict');
  assert.equal(await readFile(other, 'utf8'), contents);
  assert.equal(item(await f.injection('status'), 'cli').status, 'missing');
  assert.equal(item(await f.injection('plan'), 'cli').change, 'install');
});

test('external Git hook paths stay in place and paused dependencies remain protected', async t => {
  const f = await fixture(t);
  const {main, target, tree, injection, git, registration, update} = f;
  const external = path.join(f.directory, 'external-hooks');
  await mkdir(external);
  const script = path.join(external, 'pre-commit');
  await writeFile(script, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  await git(main, 'config', '--local', 'core.hooksPath', external);
  const plan = await injection('plan');
  assert.equal(gitHook(plan).status, 'conflict');
  assert.equal(gitHook(plan).change, 'skip');
  assert.deepEqual((await injection('apply')).results.filter(row => row.status === 'failed'), []);
  assert.equal(await git(target, 'config', 'core.hooksPath'), external + '\n');
  assert.equal(await readFile(script, 'utf8'), '#!/bin/sh\nexit 0\n');

  update(store => store.put({...registration, state: 'paused'}));
  const paused = await injection('status', {user: true});
  assert.match(paused.sharedDependencies.projects[0].reasons.join(' '), /仍启用/);
  assert.equal((await injection('apply', {user: true, uninstall: true})).blockers.length, 1);

  const writer = await openWriterClaims(main);
  t.after(() => writer.close());
  const gitDir = (await git(target, 'rev-parse', '--absolute-git-dir')).trim();
  const claim = {repository, gitDir, workspaceIdentity: tree.identity.key, workflowId: taskId, sliceId: 'delivery',
    operationId: 'writer-fixture', scopeDigest: 'a'.repeat(64)};
  const removal = await injection('plan', {uninstall: true});
  assert.deepEqual(removal.blockers, []);
  writer.acquire(claim);
  const staleRemoval = await injection('apply', {uninstall: true, planId: removal.planId});
  assert.equal(staleRemoval.expired, true);
  assert.deepEqual(staleRemoval.results, []);
  assert.match(staleRemoval.blockers[0].reasons[0], /writer claim/);
  assert.equal(item(staleRemoval.readback, 'project-git-hooks').status, 'pass');
  assert.match((await injection('apply', {uninstall: true})).blockers[0].reasons[0], /writer claim/);
  writer.release(claim);
  await injection('apply', {uninstall: true});

  writer.acquire({...claim, operationId: 'writer-fixture-2'});
  const writerOnly = await injection('status', {user: true});
  assert.match(writerOnly.sharedDependencies.projects[0].reasons[0], /writer claim/);
  assert.equal((await injection('apply', {user: true, uninstall: true})).blockers.length, 1);
  writer.release({...claim, operationId: 'writer-fixture-2'});
  update(store => store.putOperation(repository, {id: 'in-flight', type: 'autoSinglePr', state: 'reserved'}));
  assert.match((await injection('status', {user: true})).sharedDependencies.projects[0].reasons[0], /在途/);
  assert.equal((await injection('apply', {user: true, uninstall: true})).blockers.length, 1);
  assert.equal(await git(target, 'config', 'core.hooksPath'), external + '\n');
});

test('project doctor and injection status expose the same manifest through the control CLI', async t => {
  const f = await fixture(t);
  const fakeBin = path.join(f.directory, 'bin');
  await mkdir(fakeBin);
  const sha = 'a'.repeat(40);
  const workflow = '.github/workflows/check.yml';
  const endpoints = {
    '': {full_name: repository, id: 10},
    'git/ref/heads/main': {ref: 'refs/heads/main', object: {type: 'commit', sha}},
    ['contents/' + workflow]: {type: 'file', encoding: 'base64', sha,
      content: Buffer.from('on: pull_request\njobs:\n  check: {}\n').toString('base64')},
    'actions/workflows/check.yml': {state: 'active', path: workflow},
    issues: [], pulls: [], 'actions/runs': {workflow_runs: []}, 'branches/main': {name: 'main'},
    'actions/workflows/check.yml/runs': {workflow_runs: []},
  };
  await writeFile(path.join(fakeBin, 'gh'), '#!/usr/bin/env node\n' +
    'const endpoints = ' + JSON.stringify(endpoints) + ';\n' +
    'const endpoint = process.argv[5].split("?")[0].split("/").slice(3).join("/");\n' +
    'console.log(JSON.stringify(endpoints[endpoint]));\n', {mode: 0o700});
  const repo = {id: 'source', kind: 'git', path: f.main,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}};
  await writeFile(path.join(fakeBin, 'orca'), '#!/usr/bin/env node\n' +
    'const result = process.argv.includes("repo") ? ' + JSON.stringify({repos: [repo]}) +
    ' : process.argv.includes("list") ? ' + JSON.stringify({worktrees: [f.tree]}) +
    ' : ' + JSON.stringify({worktree: f.tree}) + ';\nconsole.log(JSON.stringify({ok: true, result}));\n', {mode: 0o700});
  const codexHome = path.join(f.directory, 'codex-profile');
  const env = {...f.env, CODEX_HOME: codexHome, PATH: fakeBin + path.delimiter + f.env.PATH, XIESHU_PROJECT_STATE: f.filename,
    ORCA_CLI_COMMAND: path.join(fakeBin, 'orca')};
  const command = async (program, args, cwd) => {
    try {
      const {stdout} = await exec(program, args, {env, cwd});
      return {code: 0, result: JSON.parse(stdout)};
    } catch (error) {
      return {code: error.code, result: JSON.parse(error.stdout)};
    }
  };
  const cli = (...args) => command(process.execPath, ['bin/project.mjs', ...args]);
  const xieshu = (...args) => command(path.join(f.home, '.local/bin/xieshu'), args, f.target);
  await mkdir(codexHome);
  const hooks = path.join(codexHome, 'hooks.json');
  const config = path.join(codexHome, 'config.toml');
  const other = {type: 'command', command: 'echo other'};
  const old = {type: 'command', command: ': xieshu-stop-guard-hook; older entry'};
  await writeFile(hooks, JSON.stringify({hooks: {Stop: [{hooks: [other]}, {hooks: [other, old]}]}}));
  const toml = [
    '[hooks.state]', `[hooks.state."${hooks}:stop:0:0"]`, 'enabled = false',
    `[hooks.state."${hooks}:stop:1:1"]`, 'enabled = false',
    `[hooks.state."${hooks}:stop:2:0"]`, 'trusted_hash = "obsolete-fixture"',
    `[hooks.state."${f.main}/.codex/hooks.json:session_start:0:0"]`, 'enabled = false', '',
  ].join('\n');
  await writeFile(config, toml);
  assert.equal((await cli('injection', 'apply', '--user')).code, 0);
  const shared = await xieshu('injection', 'status', '--user');
  const trust = item(shared.result, 'user-codex-hook-trust');
  assert.equal(trust.path, config);
  assert.match(trust.repair, /Codex.*\/hooks.*允许/);
  assert.match(trust.reason, /缺少信任记录/);
  assert.match(trust.reason, /已禁用/);
  assert.match(trust.reason, /重新授权/);
  assert.equal(trust.records.length, 8);
  assert.deepEqual(trust.records.filter(row => row.event === 'Stop').map(row => [row.groupIndex, row.handlerIndex, row.status]),
    [[1, 1, 'disabled'], [2, 0, 'modified']]);
  assert.equal(trust.records.find(row => row.event === 'SessionStart').status, 'untrusted');
  const status = await cli('injection', 'status', repository);
  assert.equal(status.code, 0);
  const plan = await cli('injection', 'plan', repository);
  const expired = await cli('injection', 'apply', repository, '--uninstall', '--plan-id', plan.result.planId);
  assert.equal(expired.code, 1);
  assert.equal(expired.result.expired, true);
  assert.deepEqual(expired.result.results, []);
  assert.deepEqual(expired.result.readback, status.result);
  const doctor = await xieshu('doctor');
  assert.deepEqual(doctor.result.injection, status.result);
  assert.equal(item(doctor.result.injection, 'onboarding').status, 'pass');
  assert.equal(gitHook(doctor.result.injection).status, 'missing');
  assert.ok(doctor.result.injectionWarnings.every(warning => warning.repair));
  assert.deepEqual(doctor.result.injectionWarnings.find(warning => warning.id === trust.id), trust);
  assert.equal(await readFile(config, 'utf8'), toml);
  assert.deepEqual(doctor.result.project.health.checks
    .filter(check => check.blocking !== false && check.status !== 'pass').map(check => check.name), []);
  assert.equal(doctor.code, 0);
  const summary = await cli('doctor', repository, '--summary');
  assert.equal(summary.code, 0);
  assert.deepEqual(summary.result.injection, status.result);
  assert.equal('injectionWarnings' in summary.result, false);
  assert.equal(summary.result.project.health.checks.find(check => check.name === 'xieshu-daemon').blocking, false);
});

for (const status of ['conflict', 'unknown']) {
  test('用户卸载遇到 ' + status + ' 的 Hook 配置时保留共享启动器', {
    skip: status === 'unknown' && process.getuid?.() === 0 && 'root 可读取无权限文件',
  }, async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const file = path.join(f.home, '.codex/hooks.json');
    const original = await readFile(file, 'utf8');
    const external = path.join(f.directory, 'user-hooks.json');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const originalLauncher = await readFile(launcher, 'utf8');
    if (status === 'conflict') {
      await writeFile(external, original);
      await rm(file);
      await symlink(external, file);
    } else {
      await chmod(file, 0);
    }

    const options = {user: true, uninstall: true};
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'user-clarification-hook-codex').status, status);
    const launcherStep = item(plan, 'hook-launcher');
    assert.equal(launcherStep.change, 'skip');
    assert.ok(launcherStep.skipReason.includes(file));
    assert.equal(item(plan, 'cli').change, 'remove');
    const held = await f.injection('apply', {...options, planId: plan.planId});
    assert.deepEqual(item(held, 'hook-launcher'), launcherStep);
    assert.ok(!held.results.some(row => row.id === 'hook-launcher'));
    assert.equal(item(held.readback, 'cli').status, 'missing');
    assert.equal(await readFile(launcher, 'utf8'), originalLauncher);
    if (status === 'conflict') {
      assert.equal(await readFile(file, 'utf8'), original);
      await rm(file);
      await writeFile(file, original);
    } else {
      await chmod(file, 0o600);
      assert.equal(await readFile(file, 'utf8'), original);
    }

    const retry = await f.injection('plan', options);
    assert.equal(item(retry, 'hook-launcher').change, 'remove');
    const removed = await f.injection('apply', {...options, planId: retry.planId});
    assert.equal(removed.results.find(row => row.id === 'hook-launcher')?.status, 'applied');
    await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
}
