import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildIsolatedEnv, createIsolatedFixture } from '../scripts/benchmark-hook-cold-start.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const benchmarkScript = path.join(root, 'scripts/benchmark-hook-cold-start.mjs');
const benchmarkModuleUrl = pathToFileURL(benchmarkScript).href;

function setupPoisonedSandbox(t) {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), 'bench-isolation-sandbox-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const fakeHome = path.join(sandbox, 'fake-home');
  const fakeXdg = path.join(sandbox, 'fake-xdg');
  const fakeHooks = path.join(sandbox, 'poison-hooks');
  const fakeTemplates = path.join(sandbox, 'poison-templates');
  const fakeTmp = path.join(sandbox, 'isolated-tmp');
  const marker = path.join(sandbox, 'poison-hook-ran.marker');

  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(path.join(fakeXdg, 'git'), { recursive: true });
  mkdirSync(fakeHooks, { recursive: true });
  mkdirSync(path.join(fakeTemplates, 'hooks'), { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });

  const hookBody = `#!/bin/sh\nprintf 'poisoned\\n' > '${marker}'\nexit 91\n`;
  for (const file of [
    path.join(fakeHooks, 'pre-commit'),
    path.join(fakeTemplates, 'hooks', 'pre-commit'),
  ]) {
    writeFileSync(file, hookBody);
    chmodSync(file, 0o755);
  }
  const gitConfigBody = `[core]\n\thooksPath = ${fakeHooks}\n`;
  writeFileSync(path.join(fakeHome, '.gitconfig'), gitConfigBody);
  writeFileSync(path.join(fakeXdg, 'git', 'config'), gitConfigBody);

  const poisonedEnv = {
    PATH: process.env.PATH,
    LANG: process.env.LANG ?? 'C.UTF-8',
    HOME: fakeHome,
    TMPDIR: fakeTmp,
    XDG_CONFIG_HOME: fakeXdg,
    GIT_DIR: path.join(sandbox, 'nonexistent-git-dir'),
    GIT_WORK_TREE: path.join(sandbox, 'nonexistent-worktree'),
    GIT_CONFIG_GLOBAL: path.join(fakeHome, '.gitconfig'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: fakeHooks,
    GIT_TEMPLATE_DIR: fakeTemplates,
    XIESHU_PROJECT_STATE: path.join(sandbox, 'nonexistent-registry.sqlite'),
    XIESHU_COMMUNICATION_HOME: path.join(sandbox, 'nonexistent-comm'),
    GH_TOKEN: 'fake-poison-secret-token',
  };
  return { sandbox, fakeTmp, marker, poisonedEnv };
}

test('buildIsolatedEnv strips inherited Git, XDG, Orca, Xieshu, and credential variables', () => {
  const env = buildIsolatedEnv({
    home: '/tmp/iso-home',
    tmpDir: '/tmp/iso-tmp',
    emptyGitConfig: '/tmp/iso-home/empty.gitconfig',
    emptyTemplateDir: '/tmp/iso-template',
    sourceEnv: {
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      HOME: '/home/real-user',
      XDG_CONFIG_HOME: '/home/real-user/.config',
      GIT_DIR: '/some/real/.git',
      GIT_WORK_TREE: '/some/real',
      GIT_CONFIG_GLOBAL: '/home/real-user/.gitconfig',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/evil/hooks',
      GIT_TEMPLATE_DIR: '/evil/templates',
      GH_TOKEN: 'secret-gh-token',
      GITHUB_TOKEN: 'secret-github-token',
      ORCA_AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111',
      XIESHU_PROJECT_STATE: '/real/registry.sqlite',
      XIESHU_COMMUNICATION_HOME: '/real/comm',
    },
  });
  assert.equal(env.HOME, '/tmp/iso-home');
  assert.equal(env.TMPDIR, '/tmp/iso-tmp');
  assert.equal(env.XDG_CONFIG_HOME, '/tmp/iso-home/.config');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_CONFIG_GLOBAL, '/tmp/iso-home/empty.gitconfig');
  assert.equal(env.GIT_TEMPLATE_DIR, '/tmp/iso-template');
  for (const forbidden of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
    'GH_TOKEN', 'GITHUB_TOKEN', 'ORCA_AGENT_SESSION_ID', 'XIESHU_PROJECT_STATE', 'XIESHU_COMMUNICATION_HOME',
  ]) {
    assert.equal(Object.hasOwn(env, forbidden), false, `隔离环境不得继承 ${forbidden}`);
  }
});

test('createIsolatedFixture cleans up temporary worktree directory when initialization throws', t => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'bench-cleanup-test-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  let capturedDir = null;
  assert.throws(() => createIsolatedFixture({
    tmpRoot,
    afterInit({ dir }) {
      capturedDir = dir;
      assert.equal(existsSync(dir), true);
      throw new Error('simulated-init-failure');
    },
  }), /simulated-init-failure/);

  assert.ok(capturedDir);
  assert.equal(existsSync(capturedDir), false, '初始化异常必须清理已建的临时目录');
  assert.deepEqual(readdirSync(tmpRoot), [], '失败后不得遗留半套临时工作树');
});

test('fixture initialization and setupWriterClaim ignore poisoned global/XDG/env Git hooks and clean up', t => {
  const { fakeTmp, marker, poisonedEnv } = setupPoisonedSandbox(t);

  const probe = [
    `import { createIsolatedFixture } from ${JSON.stringify(benchmarkModuleUrl)};`,
    'const fixture = createIsolatedFixture();',
    'try {',
    '  const claim = await fixture.setupWriterClaim();',
    '  console.log(JSON.stringify({ ok: Boolean(claim?.claimsFile), dir: fixture.dir }));',
    '} finally {',
    '  fixture.close();',
    '}',
  ].join('\n');

  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: root,
    encoding: 'utf8',
    env: poisonedEnv,
    timeout: 15_000,
  });

  assert.equal(result.error, undefined, `隔离初始化子进程不得超时或异常: ${result.error?.message}`);
  assert.equal(result.status, 0, `隔离初始化应忽略外部全局配置并成功完成:\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(existsSync(parsed.dir), false, 'fixture.close() 必须清理临时目录');
  assert.equal(existsSync(marker), false, '外部虚构全局/XDG/模板 pre-commit 钩子绝对不得被执行');
  assert.deepEqual(
    readdirSync(fakeTmp).filter(name => name.startsWith('xieshu-hook-bench-')),
    [],
    '退出后不得在 TMPDIR 遗留临时工作树目录',
  );
});

const runManualSmoke = process.env.XIESHU_BENCH_SMOKE === '1';

test('manual smoke: benchmark CLI runs end-to-end under poisoned env and emits complete report', {
  skip: runManualSmoke ? false : '仅在 XIESHU_BENCH_SMOKE=1 时手动运行全路径基准 smoke，避免与全量单测并发采样',
}, t => {
  const { sandbox, fakeTmp, marker, poisonedEnv } = setupPoisonedSandbox(t);
  const outJson = path.join(sandbox, 'bench-out.json');

  const result = spawnSync(process.execPath, [
    benchmarkScript, '--rounds', '1', '--samples', '5', '--json', outJson,
  ], {
    cwd: root,
    encoding: 'utf8',
    env: poisonedEnv,
    timeout: 90_000,
  });

  assert.equal(result.error, undefined, `全路径基准 smoke 不得超时或异常: ${result.error?.message}`);
  assert.equal(result.status, 0, `基准脚本应忽略外部全局配置并成功完成:\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.equal(existsSync(marker), false, '外部虚构全局/XDG/模板 pre-commit 钩子绝对不得被执行');
  assert.deepEqual(
    readdirSync(fakeTmp).filter(name => name.startsWith('xieshu-hook-bench-')),
    [],
    '退出后不得在 TMPDIR 遗留临时工作树目录',
  );

  const rawJson = readFileSync(outJson, 'utf8');
  assert.equal(rawJson.includes('fake-poison-secret-token'), false, '输出报告不得包含外部凭据');
  const parsed = JSON.parse(rawJson);
  assert.equal(parsed.config.rounds, 1);
  assert.equal(parsed.config.samplesPerRound, 5);
  assert.ok(parsed.summary.baseline.emptyNode.p50Median > 0);
  assert.ok(parsed.summary.e2e.commStopParked.p95Median > 0);
  assert.ok(parsed.summary.e2e.commStopRunnable.p95Median > 0);
  assert.ok(parsed.summary.e2e.localStopManagedAllow.p95Median > 0);
  assert.ok(parsed.summary.e2e.pretoolManagedAllow.p95Median > 0);
  assert.ok(parsed.summary.e2e.pretoolUnmanaged.p95Median > 0);
  assert.ok(parsed.summary.paired.commStopRunnable.moduleImport.p50Median > 0);
});
