#!/usr/bin/env node
/**
 * Manual-only, zero-side-effect cold-start latency benchmark for Xieshu V2 Hooks.
 *
 * Uses only temporary directories, temporary SQLite databases, isolated Git
 * repositories/worktrees, isolated process environments, and ephemeral loopback
 * ports (127.0.0.1:0). Never reads or writes real user credentials, global/XDG
 * Git configs, templates, or running services.
 *
 * Usage:
 *   node scripts/benchmark-hook-cold-start.mjs [--rounds 3] [--samples 30] [--json /tmp/out.json]
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { nativeTurnStore } from '../src/control/communication-native-turn.mjs';
import { applyGlobalTrigger, hookLauncherPath } from '../src/control/global-trigger.mjs';
import { hasTable, readHookDatabase, readHookRegistry } from '../src/control/hook-registry-read.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { putSetting } from '../test/fixtures/config-settings.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const SAFE_BASE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM'];

/**
 * Construct a strictly isolated child environment that never inherits user HOME,
 * XDG configs, GIT_DIR/GIT_WORK_TREE/GIT_CONFIG_*, templates, or real credentials.
 */
export function buildIsolatedEnv({
  home,
  tmpDir,
  emptyGitConfig,
  emptyTemplateDir,
  extra = {},
  sourceEnv = process.env,
}) {
  const env = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    if (typeof sourceEnv[key] === 'string' && sourceEnv[key].length > 0) {
      env[key] = sourceEnv[key];
    }
  }
  const xdgConfig = path.join(home, '.config');
  const xdgData = path.join(home, '.local', 'share');
  const xdgCache = path.join(home, '.cache');
  const xdgState = path.join(home, '.local', 'state');
  return {
    ...env,
    HOME: home,
    TMPDIR: tmpDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    XDG_STATE_HOME: xdgState,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyGitConfig,
    GIT_TEMPLATE_DIR: emptyTemplateDir,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Bench',
    GIT_AUTHOR_EMAIL: 'bench@example.invalid',
    GIT_COMMITTER_NAME: 'Bench',
    GIT_COMMITTER_EMAIL: 'bench@example.invalid',
    ...extra,
  };
}

async function withIsolatedProcessEnv(isolatedEnv, action) {
  const snapshot = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, isolatedEnv);
  try {
    return await action();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, snapshot);
  }
}

function stats(raw) {
  const sorted = raw.toSorted((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const at = p => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p50: Number(at(0.5).toFixed(2)),
    p95: Number(at(0.95).toFixed(2)),
    max: Number(sorted.at(-1).toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

function median(nums) {
  const sorted = nums.toSorted((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(2));
}

function runGit(cwd, env, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function spawnTimedSync(program, args, options = {}) {
  const start = performance.now();
  const result = spawnSync(program, args, { encoding: 'utf8', ...options });
  const ms = performance.now() - start;
  if (result.status !== 0) {
    throw new Error(`${program} ${args.join(' ')} failed (${result.status}): ${result.stderr}`);
  }
  return { ms, stdout: result.stdout };
}

async function spawnTimedAsync(program, args, { input, ...options } = {}) {
  const start = performance.now();
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options });
  const exit = once(child, 'close');
  child.stdin.end(input ?? '');
  const out = [];
  const err = [];
  for await (const chunk of child.stdout) out.push(chunk);
  for await (const chunk of child.stderr) err.push(chunk);
  const [code] = await exit;
  const ms = performance.now() - start;
  if (code !== 0) {
    throw new Error(`${program} ${args.join(' ')} failed (${code}): ${Buffer.concat(err).toString('utf8')}`);
  }
  return { ms, stdout: Buffer.concat(out).toString('utf8') };
}

export function createIsolatedFixture({ tmpRoot = os.tmpdir(), afterInit } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpRoot, 'xieshu-hook-bench-')));
  let store;
  try {
    const home = path.join(dir, 'home');
    const tmpDir = path.join(dir, 'tmp');
    const emptyTemplateDir = path.join(dir, 'empty-git-template');
    const emptyGitConfig = path.join(home, 'empty.gitconfig');
    const source = path.join(dir, 'source');
    const tree = path.join(dir, 'worktree');
    const registry = path.join(dir, 'registry.sqlite');
    const commHome = path.join(dir, 'comm-home');
    mkdirSync(home, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });
    mkdirSync(emptyTemplateDir, { recursive: true });
    mkdirSync(source, { recursive: true });
    mkdirSync(commHome, { recursive: true });
    writeFileSync(emptyGitConfig, '');

    const baseEnv = buildIsolatedEnv({ home, tmpDir, emptyGitConfig, emptyTemplateDir });

    const repository = 'acme/hook-bench';
    const workflowId = 'task-bench-1';
    const session = '11111111-1111-4111-8111-111111111111';

    runGit(source, baseEnv, 'init', '-b', 'main', '--template=' + emptyTemplateDir);
    runGit(source, baseEnv, 'remote', 'add', 'origin', `https://github.com/${repository}.git`);
    writeFileSync(path.join(source, 'README.md'), 'bench\n');
    runGit(source, baseEnv, 'add', 'README.md');
    runGit(source, baseEnv, 'commit', '-m', 'init');
    const baseSha = runGit(source, baseEnv, 'rev-parse', 'HEAD');
    runGit(source, baseEnv, 'worktree', 'add', '-b', 'bench-branch', tree, 'HEAD');
    writeFileSync(path.join(tree, 'work.txt'), 'candidate\n');
    runGit(tree, baseEnv, 'add', 'work.txt');
    runGit(tree, baseEnv, 'commit', '-m', 'candidate');
    const headSha = runGit(tree, baseEnv, 'rev-parse', 'HEAD');
    const gitDir = realpathSync(runGit(tree, baseEnv, 'rev-parse', '--path-format=absolute', '--git-dir'));
    const commonDir = realpathSync(runGit(tree, baseEnv, 'rev-parse', '--path-format=absolute', '--git-common-dir'));

    if (typeof afterInit === 'function') afterInit({ dir, baseEnv });

    store = openProjectStore(registry);
    store.put({
      state: 'active',
      profile: { repository, baseBranch: 'main', workflow: 'ci.yml', job: 'check', allowedPaths: ['*'] },
    });
    putSetting(store, 'guards.stop.enabled', true, { repository });
    const service = communicationService(store, { storePath: registry });
    const { threadId } = service.bind({ repository, issue: 42, session });

    const launcher = applyGlobalTrigger('hook-launcher', 'install', {
      home,
      controlRoot: root,
      filename: registry,
      env: baseEnv,
    });
    assert.equal(launcher.status, 'pass');
    const launcherBin = hookLauncherPath(home);

    return {
      dir,
      home,
      tmpDir,
      emptyGitConfig,
      emptyTemplateDir,
      baseEnv,
      source,
      tree,
      gitDir,
      commonDir,
      registry,
      commHome,
      repository,
      workflowId,
      session,
      threadId,
      baseSha,
      headSha,
      store,
      service,
      launcherBin,
      async setupWriterClaim() {
        return withIsolatedProcessEnv(baseEnv, async () => {
          const writer = await openWriterClaims(source);
          try {
            const claim = {
              repository,
              gitDir,
              workspaceIdentity: 'wt2:bench',
              workflowId,
              sliceId: 'delivery',
              operationId: 'delivery-bench-1',
              scopeDigest: 'a'.repeat(64),
              binding: {
                role: 'delivery',
                baseSha,
                pathPolicy: bindWorktreeScope(repository, workflowId, ['work.txt']),
              },
            };
            assert.equal(writer.acquire(claim).status, 'acquired');
            assert.equal(writer.beginLaunch(claim).status, 'launch');
            assert.equal(writer.confirmLaunch(claim, '22222222-2222-4222-8222-222222222222').status, 'confirmed');
            return { claim, claimsFile: path.join(commonDir, 'xieshu-v2', 'writer-claims.sqlite') };
          } finally {
            writer.close();
          }
        });
      },
      close() {
        try { store?.close(); } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    try { store?.close(); } catch { /* ignore cleanup close failure */ }
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function measureImportInFreshNode(moduleRelativePath, count, env, cwd) {
  const moduleUrl = pathToFileURL(path.join(root, moduleRelativePath)).href;
  const code = `const t0=performance.now(); await import(${JSON.stringify(moduleUrl)}); const t1=performance.now(); console.log((t1-t0).toFixed(3));`;
  const wall = [];
  const internalImport = [];
  for (let i = 0; i < count; i++) {
    const { ms, stdout } = spawnTimedSync(process.execPath, ['--input-type=module', '-e', code], { env, cwd });
    wall.push(ms);
    internalImport.push(Number.parseFloat(stdout.trim()));
  }
  return { wall: stats(wall), internalImport: stats(internalImport) };
}

async function measurePairedHook({ moduleRelativePath, exportName, callExpr, env, cwd, count }) {
  const moduleUrl = pathToFileURL(path.join(root, moduleRelativePath)).href;
  const code = [
    'const t0 = performance.now();',
    `const mod = await import(${JSON.stringify(moduleUrl)});`,
    'const t1 = performance.now();',
    `const out = await mod.${exportName}(${callExpr});`,
    'const t2 = performance.now();',
    'console.log(JSON.stringify({ importMs: t1 - t0, execMs: t2 - t1, insideMs: t2 - t0, ok: out !== undefined }));',
  ].join('\n');
  const wall = [];
  const startupGap = [];
  const importMs = [];
  const execMs = [];
  for (let i = 0; i < count; i++) {
    const { ms, stdout } = await spawnTimedAsync(process.execPath, ['--input-type=module', '-e', code], { env, cwd });
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    wall.push(ms);
    importMs.push(parsed.importMs);
    execMs.push(parsed.execMs);
    startupGap.push(Math.max(0, ms - parsed.insideMs));
  }
  return {
    wall: stats(wall),
    nodeBootAndExit: stats(startupGap),
    moduleImport: stats(importMs),
    hookExecution: stats(execMs),
  };
}

async function runSingleRound(roundIndex, samples, fixture, httpServer, claimInfo) {
  const loadBefore = os.loadavg().map(v => Number(v.toFixed(2)));
  const {
    baseEnv, tree, source, gitDir, registry, commHome, repository, workflowId,
    session, threadId, headSha, service, launcherBin,
  } = fixture;

  const commEnv = {
    ...baseEnv,
    ORCA_AGENT_SESSION_ID: session,
    XIESHU_COMMUNICATION_HOME: commHome,
    XIESHU_PROJECT_STATE: registry,
  };
  const guardEnv = {
    ...baseEnv,
    XIESHU_PROJECT_STATE: registry,
  };

  // 1. Process & runtime baseline
  const noHookGitVersion = [];
  const emptyNode = [];
  const emptyShExecNode = [];
  for (let i = 0; i < samples; i++) {
    noHookGitVersion.push(spawnTimedSync('git', ['--version'], { cwd: tree, env: baseEnv }).ms);
    emptyNode.push(spawnTimedSync(process.execPath, ['-e', ''], { cwd: tree, env: baseEnv }).ms);
    emptyShExecNode.push(spawnTimedSync('/bin/sh', ['-c', `exec '${process.execPath}' -e ''`], { cwd: tree, env: baseEnv }).ms);
  }

  // 2. Entry module cold load
  const imports = {
    'communication-hook': measureImportInFreshNode('src/control/communication-hook-runtime.mjs', samples, baseEnv, tree),
    'stop-guard-hook': measureImportInFreshNode('src/control/stop-guard-runtime.mjs', samples, baseEnv, tree),
    'pretool-guard-runtime': measureImportInFreshNode('src/control/pretool-guard-runtime.mjs', samples, baseEnv, tree),
  };

  // 3. Git worktree discovery commands
  const gitToplevel = [];
  const gitLinkedLocation = [];
  const gitOrigin = [];
  const gitHead = [];
  const gitStatus = [];
  for (let i = 0; i < samples; i++) {
    gitToplevel.push(spawnTimedSync('git', ['rev-parse', '--show-toplevel'], { cwd: tree, env: baseEnv }).ms);
    gitLinkedLocation.push(spawnTimedSync('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute',
      '--git-dir', '--git-common-dir', '--show-toplevel', '--symbolic-full-name', 'HEAD',
    ], { cwd: tree, env: baseEnv }).ms);
    gitOrigin.push(spawnTimedSync('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', 'remote', 'get-url', 'origin',
    ], { cwd: tree, env: baseEnv }).ms);
    gitHead.push(spawnTimedSync('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', '--verify', 'HEAD',
    ], { cwd: tree, env: baseEnv }).ms);
    gitStatus.push(spawnTimedSync('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1',
      '--untracked-files=all', '--ignore-submodules=none',
    ], { cwd: tree, env: baseEnv }).ms);
  }

  // 4. Loopback HTTP & local SQLite queries (in-process, warm Node)
  const client = communicationClient(httpServer.url, { token: httpServer.token, session, timeout: 2000 });
  const httpParked = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const { stop } = await client.activeThread();
    httpParked.push(performance.now() - t0);
    assert.equal(stop.driveState.state, 'WAITING_HUMAN');
  }

  const turnsParked = [];
  const parkedSnapshot = (await client.activeThread()).stop;
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const journal = nativeTurnStore(session, commEnv, { session_id: `bench-native-${roundIndex}` });
    try {
      journal.takeStartupDigest('claude');
      journal.current();
      journal.stopAttempt(threadId, parkedSnapshot, {});
    } finally {
      journal.close();
    }
    turnsParked.push(performance.now() - t0);
  }

  const gitDirKey = createHash('sha256').update(gitDir).digest('hex');
  const claimsRead = [];
  const registryStopRead = [];
  const registryPretoolRead = [];
  for (let i = 0; i < samples; i++) {
    let t0 = performance.now();
    const c = readHookDatabase(claimInfo.claimsFile, { timeout: 2000 }, db => {
      if (!hasTable(db, 'writer_operations')) return null;
      return db.prepare(`SELECT operation_id FROM writer_operations WHERE git_dir_key=? AND phase='confirmed'`).get(gitDirKey);
    });
    claimsRead.push(performance.now() - t0);
    assert.equal(c.status, 'ok');

    t0 = performance.now();
    const rStop = readHookRegistry(registry, repository, 'agent-stop-guard');
    registryStopRead.push(performance.now() - t0);
    assert.equal(rStop.value.pluginEnabled, true);

    t0 = performance.now();
    const rPre = readHookRegistry(registry, repository, 'agent-pretool-guard');
    registryPretoolRead.push(performance.now() - t0);
    assert.equal(rPre.value.pluginEnabled, true);
  }

  // 5a. E2E Communication Stop (Parked) + Paired Breakdown
  const commStopPayload = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: `bench-e2e-parked-${roundIndex}`,
    cwd: tree,
  });
  const e2eCommParked = [];
  for (let i = 0; i < samples; i++) {
    const { ms, stdout } = await spawnTimedAsync(launcherBin, ['communication', '--agent', 'claude', '--scope', 'user'], {
      cwd: tree,
      env: commEnv,
      input: commStopPayload,
    });
    assert.deepEqual(JSON.parse(stdout), {});
    e2eCommParked.push(ms);
  }
  const pairedCommParked = await measurePairedHook({
    moduleRelativePath: 'src/control/communication-hook-runtime.mjs',
    exportName: 'runCommunicationHook',
    callExpr: JSON.stringify({
      agent: 'claude',
      eventName: 'Stop',
      scope: 'user',
      payload: { hook_event_name: 'Stop', session_id: `bench-paired-parked-${roundIndex}`, cwd: tree },
    }),
    env: commEnv,
    cwd: tree,
    count: samples,
  });

  // Switch communication thread to RUNNABLE (pending workbench message)
  const msg = service.message(threadId, {
    operationKey: `bench-runnable-${roundIndex}-${randomUUID()}`,
    text: `基准测试待办 #${roundIndex}`,
  }, { role: 'user', entry: 'workbench' });

  const httpRunnable = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const { stop } = await client.activeThread();
    httpRunnable.push(performance.now() - t0);
    assert.equal(stop.driveState.state, 'RUNNABLE');
  }
  const runnableSnapshot = (await client.activeThread()).stop;
  const turnsRunnable = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const journal = nativeTurnStore(session, commEnv, { session_id: `bench-turns-runnable-${roundIndex}-${i}` });
    try {
      journal.takeStartupDigest('claude');
      journal.current();
      const action = journal.stopAttempt(threadId, runnableSnapshot, {});
      assert.equal(action.block, true);
    } finally {
      journal.close();
    }
    turnsRunnable.push(performance.now() - t0);
  }

  // 5b. E2E Communication Stop (Runnable / Blocked) + Paired Breakdown
  const commRunnablePayload = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: `bench-e2e-runnable-${roundIndex}`,
    cwd: tree,
  });
  const e2eCommRunnable = [];
  for (let i = 0; i < samples; i++) {
    const { ms, stdout } = await spawnTimedAsync(launcherBin, ['communication', '--agent', 'claude', '--scope', 'user'], {
      cwd: tree,
      env: commEnv,
      input: commRunnablePayload,
    });
    assert.equal(JSON.parse(stdout).decision, 'block');
    e2eCommRunnable.push(ms);
  }
  const pairedCommRunnable = await measurePairedHook({
    moduleRelativePath: 'src/control/communication-hook-runtime.mjs',
    exportName: 'runCommunicationHook',
    callExpr: JSON.stringify({
      agent: 'claude',
      eventName: 'Stop',
      scope: 'user',
      payload: { hook_event_name: 'Stop', session_id: `bench-paired-runnable-${roundIndex}`, cwd: tree },
    }),
    env: commEnv,
    cwd: tree,
    count: samples,
  });

  // Restore parked state for next round
  service.confirmRead(threadId, msg.sequence, { role: 'agent', session });

  // 5c. E2E Local Stop Guard (managed allow, managed block, unmanaged) + Paired Breakdown
  const stopScript = path.join(root, 'bin/stop-guard-hook.mjs');
  const stopAllowInput = JSON.stringify({
    session_id: `stop-allow-${roundIndex}`,
    cwd: tree,
    last_assistant_message: `完成\nXIESHU_CANDIDATE ${workflowId} ${headSha}`,
  });
  const stopBlockInput = JSON.stringify({
    session_id: `stop-block-${roundIndex}`,
    cwd: tree,
    last_assistant_message: '未写候选标记',
  });
  const stopUnmanagedInput = JSON.stringify({
    session_id: `stop-unmanaged-${roundIndex}`,
    cwd: source,
    last_assistant_message: '主树无关',
  });
  const e2eStopAllow = [];
  const e2eStopBlock = [];
  const e2eStopUnmanaged = [];
  for (let i = 0; i < samples; i++) {
    const a = spawnTimedSync(process.execPath, [stopScript, '--agent', 'claude', '--scope', 'directory'], {
      cwd: tree, env: guardEnv, input: stopAllowInput,
    });
    assert.deepEqual(JSON.parse(a.stdout), {});
    e2eStopAllow.push(a.ms);

    const b = spawnTimedSync(process.execPath, [stopScript, '--agent', 'claude', '--scope', 'directory'], {
      cwd: tree, env: guardEnv, input: stopBlockInput,
    });
    assert.equal(JSON.parse(b.stdout).decision, 'block');
    e2eStopBlock.push(b.ms);

    const u = spawnTimedSync(process.execPath, [stopScript, '--agent', 'claude', '--scope', 'directory'], {
      cwd: source, env: guardEnv, input: stopUnmanagedInput,
    });
    assert.deepEqual(JSON.parse(u.stdout), {});
    e2eStopUnmanaged.push(u.ms);
  }
  const pairedStopAllow = await measurePairedHook({
    moduleRelativePath: 'src/control/stop-guard-runtime.mjs',
    exportName: 'runStopGuardHook',
    callExpr: JSON.stringify({ stdinText: stopAllowInput, agent: 'claude', scope: 'directory' }),
    env: guardEnv,
    cwd: tree,
    count: samples,
  });

  // 5d. E2E PreTool Guard (managed allow, managed deny, unmanaged) + Paired Breakdown
  const pretoolScript = path.join(root, 'bin/pretool-guard-hook.mjs');
  const pretoolAllowInput = JSON.stringify({
    hook_event_name: 'PreToolUse',
    cwd: tree,
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
  });
  const pretoolDenyInput = JSON.stringify({
    hook_event_name: 'PreToolUse',
    cwd: tree,
    tool_name: 'Bash',
    tool_input: { command: 'git commit --no-verify -m nope' },
  });
  const pretoolUnmanagedInput = JSON.stringify({
    hook_event_name: 'PreToolUse',
    cwd: source,
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
  });
  const e2ePretoolAllow = [];
  const e2ePretoolDeny = [];
  const e2ePretoolUnmanaged = [];
  for (let i = 0; i < samples; i++) {
    const a = spawnTimedSync(process.execPath, [pretoolScript, '--agent', 'codex', '--scope', 'user'], {
      cwd: tree, env: guardEnv, input: pretoolAllowInput,
    });
    assert.deepEqual(JSON.parse(a.stdout), {});
    e2ePretoolAllow.push(a.ms);

    const d = spawnTimedSync(process.execPath, [pretoolScript, '--agent', 'codex', '--scope', 'user'], {
      cwd: tree, env: guardEnv, input: pretoolDenyInput,
    });
    assert.equal(JSON.parse(d.stdout).hookSpecificOutput.permissionDecision, 'deny');
    e2ePretoolDeny.push(d.ms);

    const u = spawnTimedSync(process.execPath, [pretoolScript, '--agent', 'codex', '--scope', 'user'], {
      cwd: source, env: guardEnv, input: pretoolUnmanagedInput,
    });
    assert.deepEqual(JSON.parse(u.stdout), {});
    e2ePretoolUnmanaged.push(u.ms);
  }
  const pairedPretoolAllow = await measurePairedHook({
    moduleRelativePath: 'src/control/pretool-guard-runtime.mjs',
    exportName: 'pretoolHookOutput',
    callExpr: `${JSON.stringify('codex')}, ${JSON.stringify(pretoolAllowInput)}`,
    env: guardEnv,
    cwd: tree,
    count: samples,
  });
  const pairedPretoolUnmanaged = await measurePairedHook({
    moduleRelativePath: 'src/control/pretool-guard-runtime.mjs',
    exportName: 'pretoolHookOutput',
    callExpr: `${JSON.stringify('codex')}, ${JSON.stringify(pretoolUnmanagedInput)}`,
    env: guardEnv,
    cwd: source,
    count: samples,
  });

  const loadAfter = os.loadavg().map(v => Number(v.toFixed(2)));
  return {
    round: roundIndex,
    loadBefore,
    loadAfter,
    baseline: {
      noHookGitVersion: stats(noHookGitVersion),
      emptyNode: stats(emptyNode),
      emptyShExecNode: stats(emptyShExecNode),
    },
    imports,
    git: {
      revParseToplevel: stats(gitToplevel),
      linkedLocation: stats(gitLinkedLocation),
      remoteOrigin: stats(gitOrigin),
      revParseHead: stats(gitHead),
      statusPorcelain: stats(gitStatus),
    },
    dataQueries: {
      httpActiveThreadParked: stats(httpParked),
      httpActiveThreadRunnable: stats(httpRunnable),
      sqliteTurnsParked: stats(turnsParked),
      sqliteTurnsRunnable: stats(turnsRunnable),
      sqliteClaimsRead: stats(claimsRead),
      sqliteRegistryStopRead: stats(registryStopRead),
      sqliteRegistryPretoolRead: stats(registryPretoolRead),
    },
    e2e: {
      commStopParked: stats(e2eCommParked),
      commStopRunnable: stats(e2eCommRunnable),
      localStopManagedAllow: stats(e2eStopAllow),
      localStopManagedBlock: stats(e2eStopBlock),
      localStopUnmanaged: stats(e2eStopUnmanaged),
      pretoolManagedAllow: stats(e2ePretoolAllow),
      pretoolManagedDeny: stats(e2ePretoolDeny),
      pretoolUnmanaged: stats(e2ePretoolUnmanaged),
    },
    paired: {
      commStopParked: pairedCommParked,
      commStopRunnable: pairedCommRunnable,
      localStopManagedAllow: pairedStopAllow,
      pretoolManagedAllow: pairedPretoolAllow,
      pretoolUnmanaged: pairedPretoolUnmanaged,
    },
  };
}

function summarizeAcrossRounds(rounds) {
  const summarizeMetric = getter => {
    const p50s = rounds.map(r => getter(r).p50);
    const p95s = rounds.map(r => getter(r).p95);
    return {
      p50Median: median(p50s),
      p50Min: Math.min(...p50s),
      p50Max: Math.max(...p50s),
      p95Median: median(p95s),
      p95Min: Math.min(...p95s),
      p95Max: Math.max(...p95s),
      p95ByRound: p95s,
    };
  };
  return {
    baseline: {
      noHookGitVersion: summarizeMetric(r => r.baseline.noHookGitVersion),
      emptyNode: summarizeMetric(r => r.baseline.emptyNode),
      emptyShExecNode: summarizeMetric(r => r.baseline.emptyShExecNode),
    },
    imports: {
      communicationHookWall: summarizeMetric(r => r.imports['communication-hook'].wall),
      communicationHookInternal: summarizeMetric(r => r.imports['communication-hook'].internalImport),
      stopGuardWall: summarizeMetric(r => r.imports['stop-guard-hook'].wall),
      stopGuardInternal: summarizeMetric(r => r.imports['stop-guard-hook'].internalImport),
      pretoolRuntimeWall: summarizeMetric(r => r.imports['pretool-guard-runtime'].wall),
      pretoolRuntimeInternal: summarizeMetric(r => r.imports['pretool-guard-runtime'].internalImport),
    },
    git: {
      revParseToplevel: summarizeMetric(r => r.git.revParseToplevel),
      linkedLocation: summarizeMetric(r => r.git.linkedLocation),
      remoteOrigin: summarizeMetric(r => r.git.remoteOrigin),
      revParseHead: summarizeMetric(r => r.git.revParseHead),
      statusPorcelain: summarizeMetric(r => r.git.statusPorcelain),
    },
    dataQueries: {
      httpActiveThreadParked: summarizeMetric(r => r.dataQueries.httpActiveThreadParked),
      httpActiveThreadRunnable: summarizeMetric(r => r.dataQueries.httpActiveThreadRunnable),
      sqliteTurnsParked: summarizeMetric(r => r.dataQueries.sqliteTurnsParked),
      sqliteTurnsRunnable: summarizeMetric(r => r.dataQueries.sqliteTurnsRunnable),
      sqliteClaimsRead: summarizeMetric(r => r.dataQueries.sqliteClaimsRead),
      sqliteRegistryStopRead: summarizeMetric(r => r.dataQueries.sqliteRegistryStopRead),
      sqliteRegistryPretoolRead: summarizeMetric(r => r.dataQueries.sqliteRegistryPretoolRead),
    },
    e2e: {
      commStopParked: summarizeMetric(r => r.e2e.commStopParked),
      commStopRunnable: summarizeMetric(r => r.e2e.commStopRunnable),
      localStopManagedAllow: summarizeMetric(r => r.e2e.localStopManagedAllow),
      localStopManagedBlock: summarizeMetric(r => r.e2e.localStopManagedBlock),
      localStopUnmanaged: summarizeMetric(r => r.e2e.localStopUnmanaged),
      pretoolManagedAllow: summarizeMetric(r => r.e2e.pretoolManagedAllow),
      pretoolManagedDeny: summarizeMetric(r => r.e2e.pretoolManagedDeny),
      pretoolUnmanaged: summarizeMetric(r => r.e2e.pretoolUnmanaged),
    },
    paired: {
      commStopParked: {
        wall: summarizeMetric(r => r.paired.commStopParked.wall),
        nodeBootAndExit: summarizeMetric(r => r.paired.commStopParked.nodeBootAndExit),
        moduleImport: summarizeMetric(r => r.paired.commStopParked.moduleImport),
        hookExecution: summarizeMetric(r => r.paired.commStopParked.hookExecution),
      },
      commStopRunnable: {
        wall: summarizeMetric(r => r.paired.commStopRunnable.wall),
        nodeBootAndExit: summarizeMetric(r => r.paired.commStopRunnable.nodeBootAndExit),
        moduleImport: summarizeMetric(r => r.paired.commStopRunnable.moduleImport),
        hookExecution: summarizeMetric(r => r.paired.commStopRunnable.hookExecution),
      },
      localStopManagedAllow: {
        wall: summarizeMetric(r => r.paired.localStopManagedAllow.wall),
        nodeBootAndExit: summarizeMetric(r => r.paired.localStopManagedAllow.nodeBootAndExit),
        moduleImport: summarizeMetric(r => r.paired.localStopManagedAllow.moduleImport),
        hookExecution: summarizeMetric(r => r.paired.localStopManagedAllow.hookExecution),
      },
      pretoolManagedAllow: {
        wall: summarizeMetric(r => r.paired.pretoolManagedAllow.wall),
        nodeBootAndExit: summarizeMetric(r => r.paired.pretoolManagedAllow.nodeBootAndExit),
        moduleImport: summarizeMetric(r => r.paired.pretoolManagedAllow.moduleImport),
        hookExecution: summarizeMetric(r => r.paired.pretoolManagedAllow.hookExecution),
      },
      pretoolUnmanaged: {
        wall: summarizeMetric(r => r.paired.pretoolUnmanaged.wall),
        nodeBootAndExit: summarizeMetric(r => r.paired.pretoolUnmanaged.nodeBootAndExit),
        moduleImport: summarizeMetric(r => r.paired.pretoolUnmanaged.moduleImport),
        hookExecution: summarizeMetric(r => r.paired.pretoolUnmanaged.hookExecution),
      },
    },
  };
}

export async function runBenchmark({ rounds = 3, samples = 30, jsonPath } = {}) {
  const fixture = createIsolatedFixture();
  let server;
  try {
    const claimInfo = await fixture.setupWriterClaim();
    server = await listenCommunication(fixture.service, {
      host: '127.0.0.1',
      port: 0,
      store: fixture.store,
    });
    const url = server.url;
    const commHomeEnv = { ...fixture.baseEnv, XIESHU_COMMUNICATION_HOME: fixture.commHome };
    grantAccess(fixture.store, {
      role: 'agent',
      repository: fixture.repository,
      threadId: fixture.threadId,
      session: fixture.session,
      api: url,
      env: commHomeEnv,
    });
    const cred = machineCredential('agent', fixture.session, commHomeEnv);
    assert.ok(cred?.token);

    const roundResults = [];
    for (let r = 1; r <= rounds; r++) {
      roundResults.push(await runSingleRound(r, samples, fixture, { url, token: cred.token }, claimInfo));
    }
    const candidate = (() => {
      try {
        return runGit(root, fixture.baseEnv, 'rev-parse', 'HEAD') +
          (runGit(root, fixture.baseEnv, '--no-optional-locks', 'status', '--porcelain') ? '+dirty' : '');
      } catch {
        return null;
      }
    })();
    const report = {
      candidate,
      collectedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? 'unknown',
        git: execFileSync('git', ['--version'], { encoding: 'utf8', env: fixture.baseEnv }).trim(),
      },
      config: { rounds, samplesPerRound: samples },
      note: '严禁把不同独立组的 P95 相减当作精确归因；同次调用内各阶段拆分请看 paired 字段。',
      summary: summarizeAcrossRounds(roundResults),
      rounds: roundResults,
    };

    if (jsonPath) {
      const target = path.resolve(jsonPath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
    }

    const fmt = row => `P50 med=${row.p50Median}ms [${row.p50Min}..${row.p50Max}] | P95 med=${row.p95Median}ms [${row.p95ByRound.join(', ')}]`;
    console.log(`=== Xieshu V2 Hook Cold-Start Benchmark (rounds=${rounds}, samples=${samples}) ===`);
    console.log(`Node ${report.environment.node} | ${report.environment.cpus} CPUs (${report.environment.cpuModel}) | HEAD ${candidate}`);
    for (const r of roundResults) {
      console.log(`Round ${r.round}: loadavg before=[${r.loadBefore.join(', ')}] after=[${r.loadAfter.join(', ')}]`);
    }
    console.log('\n[Baseline]');
    for (const [k, v] of Object.entries(report.summary.baseline)) console.log(`  ${k}: ${fmt(v)}`);
    console.log('\n[Entry Module Cold Load]');
    for (const [k, v] of Object.entries(report.summary.imports)) console.log(`  ${k}: ${fmt(v)}`);
    console.log('\n[Git Worktree Discovery]');
    for (const [k, v] of Object.entries(report.summary.git)) console.log(`  ${k}: ${fmt(v)}`);
    console.log('\n[Loopback HTTP & Local SQLite (Warm In-Process)]');
    for (const [k, v] of Object.entries(report.summary.dataQueries)) console.log(`  ${k}: ${fmt(v)}`);
    console.log('\n[End-to-End Cold-Start Hook CLI]');
    for (const [k, v] of Object.entries(report.summary.e2e)) console.log(`  ${k}: ${fmt(v)}`);
    console.log('\n[Paired Same-Invocation Breakdown]');
    for (const [hook, parts] of Object.entries(report.summary.paired)) {
      console.log(`  ${hook}:`);
      for (const [stage, row] of Object.entries(parts)) console.log(`    ${stage}: ${fmt(row)}`);
    }
    return report;
  } finally {
    try { await server?.close(); } finally {
      fixture.close();
    }
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const { values } = parseArgs({
    options: {
      rounds: { type: 'string', default: '3' },
      samples: { type: 'string', default: '30' },
      json: { type: 'string' },
    },
  });
  const rounds = Math.max(1, Number.parseInt(values.rounds, 10) || 3);
  const samples = Math.max(5, Number.parseInt(values.samples, 10) || 30);
  await runBenchmark({ rounds, samples, jsonPath: values.json });
}
