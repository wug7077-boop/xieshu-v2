import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';

const repository = 'example/hook-baseline';
const workflowId = 'issue-hook-baseline';
const sessionId = '44444444-4444-4444-8444-444444444444';
const warmup = 8;
const lockHoldMs = 60;
const stagedFile = 'outside.txt';

async function prepareFixture(scratch, product) {
  const main = path.join(scratch, 'repo');
  const tree = path.join(scratch, 'delivery');
  const registry = path.join(scratch, 'registry.sqlite');
  await mkdir(main);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(main, 'init', '-qb', 'main');
  git(main, 'config', 'user.name', 'Hook Baseline');
  git(main, 'config', 'user.email', 'baseline@example.invalid');
  git(main, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  git(main, 'commit', '--allow-empty', '-qm', 'Initial fixture');
  git(main, 'worktree', 'add', '-qb', 'xieshu/' + workflowId, tree);
  await writeFile(path.join(tree, stagedFile), 'staged change outside the allowed scope\n');
  git(tree, 'add', '--', stagedFile);

  const moduleUrl = relative => pathToFileURL(path.join(product, relative)).href;
  const { openProjectStore } = await import(moduleUrl('src/control/project-store.mjs'));
  const legacyFlowPlugins = path.join(product, 'src/control/flow-plugins.mjs');
  const useLegacyFlowPlugins = existsSync(legacyFlowPlugins);
  const store = openProjectStore(registry);
  try {
    store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
    store.putClarificationTopic({
      repository, sessionId, topic: 'baseline-topic', draft: { title: 'Baseline topic' }, needsClarification: true,
    });
    if (!useLegacyFlowPlugins) {
      const { projectId } = store.projectIdentity(repository);
      const current = store.projectConfig(projectId);
      store.putProjectConfig(projectId, {
        set: { 'guards.stop.enabled': true, 'clarification.enabled': true },
      }, { expectedRevision: current.revision });
    }
  } finally {
    store.close();
  }
  if (useLegacyFlowPlugins) {
    const { setFlowPluginEnabled } = await import(pathToFileURL(legacyFlowPlugins).href);
    await setFlowPluginEnabled('agent-stop-guard', true, { filename: registry, repository });
    await setFlowPluginEnabled('requirement-clarification', true, { filename: registry, repository });
  }

  const { openWriterClaims } = await import(moduleUrl('src/agents/writer-claims.mjs'));
  const { bindWorktreeScope } = await import(moduleUrl('src/domain/path-policy.mjs'));
  const claims = await openWriterClaims(main);
  try {
    const claim = {
      repository, gitDir: git(tree, 'rev-parse', '--absolute-git-dir'), workspaceIdentity: 'wt2:hook-baseline',
      workflowId, sliceId: 'delivery', operationId: 'fixture-writer', scopeDigest: 'a'.repeat(64),
      binding: {
        role: 'delivery', baseSha: git(tree, 'rev-parse', 'HEAD'),
        pathPolicy: bindWorktreeScope(repository, workflowId, ['allowed.txt']),
      },
    };
    assert.equal(claims.acquire(claim).status, 'acquired');
    assert.equal(claims.beginLaunch(claim).status, 'launch');
    assert.equal(claims.confirmLaunch(claim, sessionId).status, 'confirmed');
  } finally {
    claims.close();
  }
  const common = git(main, 'rev-parse', '--absolute-git-dir');
  process.env.XIESHU_PROJECT_STATE = registry;
  return { main, tree, registry, claims: path.join(common, 'xieshu-v2', 'writer-claims.sqlite'), common };
}

function gitOutcome({ status, stderr }) {
  if (status === 0) return 'allow';
  assert.equal(status, 1, stderr);
  const decision = JSON.parse(stderr.split('\n').find(line => line.startsWith('{')) ?? '{}');
  if (decision.status === 'blocked' && decision.outside?.includes(stagedFile)) return 'scope-block';
  if (decision.status === 'blocked' && decision.rule === 'staged-diff') return 'claims-unavailable';
  throw new Error('Unexpected Git Hook output: ' + stderr);
}

async function hotGit(url, tree, sample) {
  const cwd = process.cwd();
  const argv = process.argv;
  const exitCode = process.exitCode;
  const write = process.stderr.write;
  let stderr = '';
  try {
    process.chdir(tree);
    process.argv = [process.execPath, fileURLToPath(url), 'pre-commit'];
    process.exitCode = undefined;
    process.stderr.write = chunk => { stderr += chunk.toString(); return true; };
    await import(url.href + '?sample=' + sample);
    return gitOutcome({ status: process.exitCode ?? 0, stderr });
  } finally {
    process.stderr.write = write;
    process.exitCode = exitCode;
    process.argv = argv;
    process.chdir(cwd);
  }
}

async function prepareHooks(fixture, product) {
  const load = name => import(pathToFileURL(path.join(product, 'src/control', name + '.mjs')).href);
  const { runStopGuardHook } = await load('stop-guard-hook');
  const { pretoolHookOutput } = await load('pretool-guard-hook');
  const { runClarificationHook } = await load('clarification-hook');
  const stopInput = JSON.stringify({ cwd: fixture.tree, session_id: sessionId, last_assistant_message: 'Missing candidate' });
  const pretoolInput = JSON.stringify({
    cwd: fixture.tree, hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: { command: 'cat ' + JSON.stringify(path.join(fixture.common, 'xieshu-v2', 'git-hooks', 'push-token')) },
  });
  const clarificationInput = JSON.stringify({
    cwd: fixture.main, hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt: 'Export a report',
  });
  const pretoolOutcome = output => output.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'pass';
  const clarificationOutcome = output => output.hookSpecificOutput?.additionalContext ? 'inject' : 'skip';
  const gitFile = path.join(product, 'src/agents/git-hook-check.mjs');
  const gitUrl = pathToFileURL(gitFile);

  function cold(args, cwd, input) {
    const result = spawnSync(process.execPath, args, { cwd, input, encoding: 'utf8', timeout: 20_000 });
    if (result.error) throw result.error;
    return result;
  }
  function cli(name, agent, cwd, input, outcome) {
    return () => {
      const result = cold([path.join(product, 'bin', name + '.mjs'), '--agent', agent], cwd, input);
      assert.equal(result.status, 0, result.stderr);
      return outcome(JSON.parse(result.stdout));
    };
  }

  return [
    {
      name: 'stop-guard-hook', expected: 'block',
      cold: cli('stop-guard-hook', 'codex', fixture.tree, stopInput, output => output.decision ?? 'allow'),
      hot: async () => (await runStopGuardHook({ stdinText: stopInput, agent: 'codex' })).action,
    },
    {
      name: 'pretool-guard-hook', expected: 'deny',
      cold: cli('pretool-guard-hook', 'claude', fixture.tree, pretoolInput, pretoolOutcome),
      hot: () => pretoolOutcome(JSON.parse(pretoolHookOutput('claude', pretoolInput))),
    },
    {
      name: 'git-hook-check', expected: 'scope-block',
      cold: () => gitOutcome(cold([gitFile, 'pre-commit'], fixture.tree, '')),
      hot: sample => hotGit(gitUrl, fixture.tree, sample),
    },
    {
      name: 'clarification-hook', expected: 'inject',
      cold: cli('clarification-hook', 'claude', fixture.main, clarificationInput, clarificationOutcome),
      hot: async () => clarificationOutcome((await runClarificationHook({ stdinText: clarificationInput, agent: 'claude' })).output),
    },
  ];
}

async function measure(n, invoke) {
  const durations = [];
  const outcomes = {};
  for (let sample = 0; sample < n; sample++) {
    const { ms, outcome } = await invoke();
    durations.push(ms);
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  durations.sort((a, b) => a - b);
  const percentile = p => Number(durations[Math.ceil(n * p) - 1].toFixed(3));
  return { n, p50Ms: percentile(0.50), p95Ms: percentile(0.95), p99Ms: percentile(0.99), outcomes };
}

async function timed(invoke) {
  const startedAt = performance.now();
  const outcome = await invoke();
  return { startedAt, ms: performance.now() - startedAt, outcome };
}

function withDatabase(filename, action) {
  const db = new DatabaseSync(filename, { timeout: 10_000 });
  try {
    return action(db);
  } finally {
    db.close();
  }
}

function prepareLockTable(filename) {
  withDatabase(filename, db => {
    assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
    db.exec('CREATE TABLE baseline_lock_probe (sample INTEGER); INSERT INTO baseline_lock_probe VALUES (0)');
  });
}

function updateLockTable(db) {
  db.exec('UPDATE baseline_lock_probe SET sample = sample + 1');
}

async function contested(worker, filename, lock, invoke) {
  const ready = once(worker, 'message');
  worker.postMessage({ filename, lock });
  const [locked] = await ready;
  assert.equal(locked.state, 'locked');
  const released = once(worker, 'message');
  const [measurement, release] = await Promise.allSettled([timed(invoke), released]);
  if (measurement.status === 'rejected') throw measurement.reason;
  if (release.status === 'rejected') throw release.reason;
  const [committed] = release.value;
  assert.equal(committed.state, 'committed');
  const { startedAt } = measurement.value;
  return {
    ...measurement.value,
    overlapped: locked.lockedAt <= startedAt && startedAt < committed.releasingAt,
  };
}

async function measureContention(samples, invoke) {
  let overlapped = 0;
  let missedOverlap = 0;
  const summary = await measure(samples, async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await invoke();
      if (result.overlapped) {
        overlapped++;
        return result;
      }
      missedOverlap++;
    }
    throw new Error('contention overlap retries exhausted after 5 consecutive missed windows');
  });
  return { ...summary, overlapped, missedOverlap };
}

export async function measureHooks({ scratch, product, samples }) {
  const fixture = await prepareFixture(scratch, product);
  const hooks = await prepareHooks(fixture, product);
  const uncontended = {};
  let sequence = 0;
  for (const hook of hooks) {
    const hot = () => hook.hot(++sequence);
    const cold = await measure(samples, () => timed(hook.cold));
    for (let index = 0; index < warmup; index++) await hot();
    const warm = await measure(samples, () => timed(hot));
    assert.deepEqual(cold.outcomes, { [hook.expected]: samples }, hook.name + ' cold outcome');
    assert.deepEqual(warm.outcomes, { [hook.expected]: samples }, hook.name + ' hot outcome');
    uncontended[hook.name] = { cold, hot: warm };
  }

  const contention = {};
  for (const filename of [fixture.registry, fixture.claims]) prepareLockTable(filename);
  const worker = new Worker(new URL(import.meta.url));
  try {
    for (const database of ['registry', 'claims']) {
      const filename = fixture[database];
      contention[database] = {};
      for (const lock of ['IMMEDIATE', 'EXCLUSIVE']) {
        const observers = {};
        for (const hook of hooks) {
          observers[hook.name] = await measureContention(samples, () => contested(worker, filename, lock, () => hook.hot(++sequence)));
        }
        observers['second-writer'] = await measureContention(samples, () => contested(worker, filename, lock, () => {
          withDatabase(filename, db => {
            db.exec('BEGIN IMMEDIATE');
            updateLockTable(db);
            db.exec('COMMIT');
          });
          return 'committed';
        }));
        contention[database][lock] = observers;
      }
    }
  } finally {
    await worker.terminate();
  }
  return {
    samples, warmup, lockHoldMs, percentileMethod: 'nearest-rank', journalMode: 'delete', uncontended, contention,
  };
}

if (!isMainThread) {
  parentPort.on('message', async ({ filename, lock }) => {
    const db = new DatabaseSync(filename, { timeout: 10_000 });
    try {
      db.exec('BEGIN ' + lock);
      updateLockTable(db);
      parentPort.postMessage({ state: 'locked', lockedAt: performance.now() });
      await setTimeout(lockHoldMs);
      const releasingAt = performance.now();
      db.exec('COMMIT');
      parentPort.postMessage({ state: 'committed', releasingAt });
    } finally {
      db.close();
    }
  });
}
