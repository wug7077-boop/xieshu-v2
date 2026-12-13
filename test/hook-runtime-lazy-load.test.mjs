import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoHookConfigMaybePresent } from '../src/control/session-hook-runtime.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const forbiddenColdModules = [
  '/src/control/session-hook-config.mjs',
  '/src/control/codex-hook-trust.mjs',
  '/src/control/codex-hook-file.mjs',
  '/node_modules/smol-toml/',
];

function createTempRepo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-lazy-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const tree = path.join(dir, 'tree');
  mkdirSync(source, { recursive: true });
  const git = (cwd, args) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  git(source, ['init', '-b', 'main']);
  git(source, ['remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
  writeFileSync(path.join(source, 'README.md'), 'demo\n');
  git(source, ['add', 'README.md']);
  git(source, ['commit', '-m', 'init']);
  git(source, ['worktree', 'add', '-b', 'feat/demo', tree, 'main']);
  return { dir, source, tree };
}

function traceLoadedModules(scriptCode, { env = {}, cwd = repoRoot } = {}) {
  const harness = `
    import module from 'node:module';
    const loaded = new Set();
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const res = nextResolve(specifier, context);
        if (res?.url) loaded.add(res.url);
        return res;
      },
    });
    const result = await (async () => { ${scriptCode} })();
    process.stdout.write(JSON.stringify({ result, loaded: [...loaded] }));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', harness], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: env.HOME ?? tmpdir(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...env,
    },
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

test('repoHookConfigMaybePresent 仅在磁盘存在对应仓级配置时返回 true 且对异常路径安全返回 false', t => {
  const { dir, tree } = createTempRepo(t);
  assert.equal(repoHookConfigMaybePresent(tree, 'claude'), false);
  assert.equal(repoHookConfigMaybePresent(tree, 'codex'), false);
  assert.equal(repoHookConfigMaybePresent(tree, 'antigravity'), false);
  assert.equal(repoHookConfigMaybePresent(tree, 'unknown'), false);
  assert.equal(repoHookConfigMaybePresent('', 'claude'), false);

  // 普通文件冒充 .claude / .codex 目录时安全返回 false，不抛 ENOTDIR
  writeFileSync(path.join(tree, '.claude'), 'not-a-dir');
  writeFileSync(path.join(tree, '.codex'), 'not-a-dir');
  assert.equal(repoHookConfigMaybePresent(tree, 'claude'), false);
  assert.equal(repoHookConfigMaybePresent(tree, 'codex'), false);

  // 真实仓级配置文件/目录存在时返回 true
  const tree2 = path.join(dir, 'tree2');
  mkdirSync(path.join(tree2, '.claude'), { recursive: true });
  writeFileSync(path.join(tree2, '.claude/settings.json'), '{}');
  mkdirSync(path.join(tree2, '.agents'), { recursive: true });
  writeFileSync(path.join(tree2, '.agents/hooks.json'), '{}');
  mkdirSync(path.join(tree2, '.codex'), { recursive: true });
  assert.equal(repoHookConfigMaybePresent(tree2, 'claude'), true);
  assert.equal(repoHookConfigMaybePresent(tree2, 'antigravity'), true);
  assert.equal(repoHookConfigMaybePresent(tree2, 'codex'), true);
});

test('三类运行时 Hook 在无仓级配置的用户态常规路径下不加载 session-hook-config / codex-hook-trust / smol-toml', t => {
  const { dir, tree } = createTempRepo(t);
  const stopUrl = pathToFileURL(path.join(repoRoot, 'src/control/stop-guard-runtime.mjs')).href;
  const clarUrl = pathToFileURL(path.join(repoRoot, 'src/control/clarification-hook-runtime.mjs')).href;
  const commUrl = pathToFileURL(path.join(repoRoot, 'src/control/communication-hook-runtime.mjs')).href;

  for (const agent of ['claude', 'codex', 'antigravity']) {
    const stopTrace = traceLoadedModules(`
      const { runStopGuardHook } = await import(${JSON.stringify(stopUrl)});
      return runStopGuardHook({
        stdinText: JSON.stringify({ cwd: ${JSON.stringify(tree)}, session_id: 's1' }),
        agent: ${JSON.stringify(agent)},
        scope: 'user',
        env: process.env,
        cwd: ${JSON.stringify(tree)},
      });
    `, { env: { HOME: dir }, cwd: tree });
    assert.equal(stopTrace.result.action, 'allow');
    for (const forbidden of forbiddenColdModules) {
      assert.equal(stopTrace.loaded.some(u => u.includes(forbidden)), false, `stop-guard(${agent}) unexpectedly loaded ${forbidden}`);
    }
  }

  const clarTrace = traceLoadedModules(`
    const { runClarificationHook } = await import(${JSON.stringify(clarUrl)});
    return runClarificationHook({
      stdinText: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: ${JSON.stringify(tree)}, prompt: 'hello', session_id: 's1' }),
      agent: 'codex',
      scope: 'user',
      env: process.env,
      cwd: ${JSON.stringify(tree)},
    });
  `, { env: { HOME: dir }, cwd: tree });
  assert.equal(clarTrace.result.decision.action, 'skip');
  for (const forbidden of forbiddenColdModules) {
    assert.equal(clarTrace.loaded.some(u => u.includes(forbidden)), false, `clarification unexpectedly loaded ${forbidden}`);
  }

  // communication-hook 在无凭据/未绑定会话路径下既不加载 session-hook-config/smol-toml，也不加载 communication-http/node:http
  const commTrace = traceLoadedModules(`
    const { runCommunicationHook } = await import(${JSON.stringify(commUrl)});
    return runCommunicationHook({
      agent: 'codex',
      eventName: 'Stop',
      scope: 'user',
      payload: { hook_event_name: 'Stop', cwd: ${JSON.stringify(tree)}, session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      env: process.env,
    });
  `, { env: { HOME: dir }, cwd: tree });
  assert.deepEqual(commTrace.result.output, {});
  for (const forbidden of [...forbiddenColdModules, '/src/control/communication-http.mjs', 'node:http']) {
    assert.equal(commTrace.loaded.some(u => u.includes(forbidden)), false, `communication unmanaged unexpectedly loaded ${forbidden}`);
  }
});

test('存在仓级 Hook 配置时运行时按需动态加载 session-hook-config 并正常核验让位', t => {
  const { dir, tree } = createTempRepo(t);
  mkdirSync(path.join(tree, '.claude'), { recursive: true });
  writeFileSync(path.join(tree, '.claude/settings.json'), JSON.stringify({ hooks: {} }));

  const stopUrl = pathToFileURL(path.join(repoRoot, 'src/control/stop-guard-runtime.mjs')).href;
  const trace = traceLoadedModules(`
    const { runStopGuardHook } = await import(${JSON.stringify(stopUrl)});
    return runStopGuardHook({
      stdinText: JSON.stringify({ cwd: ${JSON.stringify(tree)}, session_id: 's1' }),
      agent: 'claude',
      scope: 'user',
      env: process.env,
      cwd: ${JSON.stringify(tree)},
    });
  `, { env: { HOME: dir }, cwd: tree });
  assert.equal(trace.result.action, 'allow');
  assert.equal(trace.loaded.some(u => u.includes('/src/control/session-hook-config.mjs')), true);
});
