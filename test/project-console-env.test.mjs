import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { projectCommandEnv, projectCommands, validateRepository } from '@xieshu-v2/project-console';
import { isValidRepository } from '../src/domain/project.mjs';
import { gateController } from '../packages/gate-diagnostics/src/controller.mjs';
import { precommitWorkbench } from '../packages/precommit-workbench/src/controller.mjs';
import { projectAdmin } from '../packages/project-admin/src/controller.mjs';

test('project CLI inherits runtime variables and configured overrides only', async t => {
  const repository = await mkdtemp(path.join(tmpdir(), 'project-env-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  await mkdir(path.join(repository, 'bin'));
  await writeFile(path.join(repository, 'bin/project.mjs'), `
    const {
      ORCA_CLI_COMMAND, GIT_AUTHOR_NAME, XIESHU_GATE_PROVIDER_DIRS,
      GITHUB_TOKEN, GH_TOKEN, GH_HOST, XIESHU_OPERATOR_CREDENTIAL, XIESHU_COMMUNICATION_HOME,
      XIESHU_PUSH_TOKEN, XIESHU_WORKBENCH_CREDENTIAL,
      ORCA_AGENT_SESSION_SPAWN_TOKEN, ORCA_AGENT_LAUNCH_TOKEN, ORCA_TERMINAL_HANDLE,
      ORCA_AGENT_SESSION_ID, ORCA_WORKTREE_ID, ORCA_STRUCTURED_SESSION,
      NODE_AUTH_TOKEN, GIT_SERVICE_TOKEN, GH_UPLOAD_TOKEN, NODE_UNRELATED_VALUE,
      UNRELATED_SERVICE_TOKEN, AWS_SECRET_ACCESS_KEY,
      TEMPORAL_ADDRESS, XIESHU_DAEMON_API, XIESHU_PROJECT_STATE,
    } = process.env;
    console.log(JSON.stringify({
      argv: process.argv.slice(2),
      ORCA_CLI_COMMAND, GIT_AUTHOR_NAME, XIESHU_GATE_PROVIDER_DIRS,
      GITHUB_TOKEN, GH_TOKEN, GH_HOST, XIESHU_OPERATOR_CREDENTIAL, XIESHU_COMMUNICATION_HOME,
      XIESHU_PUSH_TOKEN, XIESHU_WORKBENCH_CREDENTIAL,
      ORCA_AGENT_SESSION_SPAWN_TOKEN, ORCA_AGENT_LAUNCH_TOKEN, ORCA_TERMINAL_HANDLE,
      ORCA_AGENT_SESSION_ID, ORCA_WORKTREE_ID, ORCA_STRUCTURED_SESSION,
      NODE_AUTH_TOKEN, GIT_SERVICE_TOKEN, GH_UPLOAD_TOKEN, NODE_UNRELATED_VALUE,
      UNRELATED_SERVICE_TOKEN, AWS_SECRET_ACCESS_KEY,
      TEMPORAL_ADDRESS, XIESHU_DAEMON_API, XIESHU_PROJECT_STATE,
    }));
  `);
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env = {
    ...previous,
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    GITHUB_TOKEN: 'fixture-github-token',
    GH_TOKEN: 'fixture-gh-token',
    GH_HOST: 'github.com',
    GH_UPLOAD_TOKEN: 'fixture-gh-upload-secret',
    NODE_AUTH_TOKEN: 'fixture-npm-publish-secret',
    NODE_UNRELATED_VALUE: 'fixture-node-extra',
    GIT_SERVICE_TOKEN: 'fixture-git-service-secret',
    XIESHU_OPERATOR_CREDENTIAL: '/tmp/fixture-operator.json',
    XIESHU_COMMUNICATION_HOME: '/tmp/fixture-comm-home',
    XIESHU_PUSH_TOKEN: 'fixture-push-token',
    XIESHU_WORKBENCH_CREDENTIAL: '/tmp/fixture-workbench.json',
    ORCA_AGENT_SESSION_SPAWN_TOKEN: 'fixture-spawn-token',
    ORCA_AGENT_LAUNCH_TOKEN: 'fixture-launch-token',
    ORCA_TERMINAL_HANDLE: 'term_fixture_1',
    ORCA_AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111',
    ORCA_WORKTREE_ID: 'wt::/tmp/fixture',
    ORCA_STRUCTURED_SESSION: '1',
    UNRELATED_SERVICE_TOKEN: 'fixture-secret',
    AWS_SECRET_ACCESS_KEY: 'fixture-aws-secret',
    TEMPORAL_ADDRESS: 'inherited',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: 'inherited',
  };
  const statePath = path.join(repository, 'store');

  // 1) project-console：doctor 需要 GitHub 与操作员沟通凭据，但推送/会话/工作台令牌及无关变量均被滤除；
  //    gate-diagnose 等本机命令既不透传 GitHub 凭据，也不透传操作员沟通凭据和任何敏感令牌。
  const consoleCommands = projectCommands({ repository, statePath });
  t.after(consoleCommands.dispose);
  assert.deepEqual(await consoleCommands.run(['doctor', 'test/repo']), {
    argv: ['doctor', 'test/repo'],
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    GITHUB_TOKEN: 'fixture-github-token',
    GH_TOKEN: 'fixture-gh-token',
    GH_HOST: 'github.com',
    XIESHU_OPERATOR_CREDENTIAL: '/tmp/fixture-operator.json',
    XIESHU_COMMUNICATION_HOME: '/tmp/fixture-comm-home',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });
  assert.deepEqual(await consoleCommands.run(['injection', 'status', 'test/repo']), {
    argv: ['injection', 'status', 'test/repo'],
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    GITHUB_TOKEN: 'fixture-github-token',
    GH_TOKEN: 'fixture-gh-token',
    GH_HOST: 'github.com',
    XIESHU_OPERATOR_CREDENTIAL: '/tmp/fixture-operator.json',
    XIESHU_COMMUNICATION_HOME: '/tmp/fixture-comm-home',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });
  assert.deepEqual(await consoleCommands.run(['injection', 'status', '--user']), {
    argv: ['injection', 'status', '--user'],
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });
  assert.deepEqual(await consoleCommands.run(['gate-diagnose', 'projects']), {
    argv: ['gate-diagnose', 'projects'],
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });
  // 工单定稿只读命令显式剔除全部 ORCA_* 变量（含 ORCA_AGENT_SESSION_ID / ORCA_CLI_COMMAND），
  // issue-preview / issue-diff 保留 GitHub 读取环境变量，issue-readback 不带 GitHub 或操作员凭据。
  for (const command of ['issue-preview', 'issue-diff']) {
    assert.deepEqual(await consoleCommands.run([command, 'test/repo', '419']), {
      argv: [command, 'test/repo', '419'],
      GIT_AUTHOR_NAME: 'fixture-git',
      XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
      GITHUB_TOKEN: 'fixture-github-token',
      GH_TOKEN: 'fixture-gh-token',
      GH_HOST: 'github.com',
      XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
      XIESHU_PROJECT_STATE: statePath,
    });
  }
  assert.deepEqual(await consoleCommands.run(['issue-readback', 'test/repo', '419']), {
    argv: ['issue-readback', 'test/repo', '419'],
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });

  // 2) gate-diagnostics：沿用统一环境筛选，过滤无关变量、GitHub 凭据、操作员凭据及推送/会话令牌，保留配置覆盖。
  const gate = gateController({ repository, statePath });
  t.after(gate.dispose);
  assert.deepEqual(await gate.projects(), {
    argv: ['gate-diagnose', 'projects'],
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });

  // 3) precommit-workbench：沿用统一环境筛选，过滤无关变量、GitHub 凭据、操作员凭据及推送/会话令牌，保留 statePath 覆盖。
  const precommit = precommitWorkbench({ repository, statePath });
  t.after(precommit.dispose);
  assert.deepEqual(await precommit.projects(), {
    argv: ['gate-diagnose', 'projects'],
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });
  assert.deepEqual(await precommit.context('acme/demo'), {
    argv: ['gate-context', 'acme/demo'],
    ORCA_CLI_COMMAND: 'fixture-cli',
    GIT_AUTHOR_NAME: 'fixture-git',
    XIESHU_GATE_PROVIDER_DIRS: '/tmp/fixture-gates',
    XIESHU_DAEMON_API: 'http://127.0.0.1:4399',
    XIESHU_PROJECT_STATE: statePath,
  });

  // 纯环境筛选函数直接校验最小权限默认行为与令牌剥离。
  const filtered = projectCommandEnv({
    statePath,
    temporalAddress: 'explicit',
    allowGitHub: false,
    allowOperatorCredential: false,
    sourceEnv: {
      PATH: '/usr/bin',
      ORCA_CLI_COMMAND: 'orca',
      XIESHU_PUSH_TOKEN: 'drop-push',
      XIESHU_OPERATOR_CREDENTIAL: '/tmp/drop-op.json',
      XIESHU_WORKBENCH_CREDENTIAL: '/tmp/drop-wb.json',
      ORCA_AGENT_SESSION_SPAWN_TOKEN: 'drop-spawn',
      ORCA_AGENT_LAUNCH_TOKEN: 'drop-launch',
      NODE_AUTH_TOKEN: 'drop-npm',
      NODE_UNRELATED_VALUE: 'drop-node-extra',
      GIT_SERVICE_TOKEN: 'drop-git-token',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: 'Authorization: Bearer fake-fixture',
      GIT_CONFIG_KEY_1: 'safe.directory',
      GIT_CONFIG_VALUE_1: '/tmp/safe-repo',
      GIT_CONFIG_VALUE_OLD: 'drop-stray',
      GH_UPLOAD_TOKEN: 'drop-gh-upload',
      GITHUB_TOKEN: 'drop-gh',
      GH_HOST: 'github.com',
      UNRELATED: 'drop',
    },
  });
  assert.deepEqual(filtered, {
    PATH: '/usr/bin',
    ORCA_CLI_COMMAND: 'orca',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '/tmp/safe-repo',
    XIESHU_PROJECT_STATE: statePath,
  });

  // 全部行内 Git 参数均被滤除时，不输出空 GIT_CONFIG_COUNT。
  assert.deepEqual(projectCommandEnv({
    sourceEnv: {
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: 'Authorization: Bearer fake-fixture',
      GIT_CONFIG_VALUE_OLD: 'drop-stray',
    },
  }), { PATH: '/usr/bin' });
});

test('validateRepository 与领域规则 isValidRepository 对合法及非法仓库边界完全一致', () => {
  const cases = [
    'a/b',
    'owner/repo',
    'owner/repo.name_1-2',
    'a'.repeat(39) + '/repo',
    'a-b/repo',
    'owner/.hidden',
    'a'.repeat(40) + '/repo',
    'owner-/repo',
    '-owner/repo',
    'owner/.',
    'owner/..',
    'owner/a..b',
    'owner/..a',
    'owner/a..',
    'owner/repo/extra',
    'owner',
    '',
    null,
    undefined,
    123,
  ];
  for (const candidate of cases) {
    const expected = isValidRepository(candidate);
    if (expected) {
      assert.equal(validateRepository(candidate), candidate, String(candidate));
    } else {
      assert.throws(() => validateRepository(candidate), { status: 400 }, String(candidate));
    }
  }
});

test('AC2 三路保持输出上限、stdin、结构化失败回执、卸载排干语义且 4330 写入绝不回退本地 CLI', async t => {
  const repository = await mkdtemp(path.join(tmpdir(), 'project-cli-semantics-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  await mkdir(path.join(repository, 'bin'));
  const cliMarker = path.join(repository, 'cli-called');
  const started = path.join(repository, 'started');
  const release = path.join(repository, 'release');
  await writeFile(path.join(repository, 'bin/project.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const args = process.argv.slice(2);
    if (args[0] === 'gate-diagnose' && (args[1] === 'catalog' || args[1] === 'projects')) {
      // 输出 3 MiB JSON：高于 2 MiB、低于 8 MiB。
      process.stdout.write(JSON.stringify({ blob: 'x'.repeat(3 * 1024 * 1024) }) + '\\n');
    } else if (args[0] === 'doctor') {
      process.stdout.write(JSON.stringify({ ok: false, checks: [{ name: 'ci', status: 'fail' }] }) + '\\n');
      process.exitCode = 1;
    } else if (args[0] === 'injection' && args[1] === 'apply') {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      process.stdout.write(JSON.stringify({ applied: false, received: JSON.parse(Buffer.concat(chunks).toString('utf8')) }) + '\\n');
      process.exitCode = 1;
    } else if (args[0] === 'gate-diagnose' && args[1] === 'smoke') {
      writeFileSync(${JSON.stringify(started)}, 'ok');
      while (!existsSync(${JSON.stringify(release)})) await delay(10);
      process.stdout.write(JSON.stringify({ verdict: 'passed' }) + '\\n');
    } else {
      writeFileSync(${JSON.stringify(cliMarker)}, args.join(' '));
      process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
    }
  `);

  // 非法相对路径均拒绝
  assert.throws(() => projectCommands({ repository: 'relative/path' }), /绝对路径/);
  assert.throws(() => gateController({ repository: 'relative/path' }), /可信/);
  assert.throws(() => precommitWorkbench({ repository: 'relative/path' }), /可信/);

  // 1) 输出上限差异：gate-diagnostics 8 MiB 允许 3 MiB；project-console 与 precommit 2 MiB 拒绝 3 MiB。
  const gate = gateController({ repository });
  t.after(gate.dispose);
  const large = await gate.catalog();
  assert.equal(large.blob.length, 3 * 1024 * 1024);

  const consoleCommands = projectCommands({ repository });
  t.after(consoleCommands.dispose);
  await assert.rejects(() => consoleCommands.run(['gate-diagnose', 'catalog']), { status: 422 });

  const precommit = precommitWorkbench({
    repository,
    origin: 'http://127.0.0.1:4328',
    api: 'http://127.0.0.1:1',
    credentialFile: path.join(repository, 'missing-credential.json'),
  });
  t.after(precommit.dispose);
  await assert.rejects(() => precommit.projects(), { status: 422 });

  // 2) project-console 保留 doctor / injection apply(code=1) 的结构化失败回执与 stdin 传递。
  assert.deepEqual(await consoleCommands.run(['doctor', 'acme/demo']), {
    ok: false, checks: [{ name: 'ci', status: 'fail' }],
  });
  assert.deepEqual(await consoleCommands.run(['injection', 'apply', 'acme/demo'], { dryRun: true }), {
    applied: false, received: { dryRun: true },
  });

  // 3) precommit-workbench 已移除 allowlist；project-admin 的 pause 走 4330，失败时返回 503 并保留原操作键，绝不静默回退到本地 bin/project.mjs。
  assert.equal(precommit.allowlist, undefined);
  const admin = projectAdmin({
    repository,
    origin: 'http://127.0.0.1:4328',
    api: 'http://127.0.0.1:1',
    credentialFile: path.join(repository, 'missing-credential.json'),
  });
  t.after(admin.dispose);
  await assert.rejects(
    () => admin.execute(
      { action: 'pause', repository: 'acme/demo', confirmed: true, operationKey: 'keep-key-1' },
      'http://127.0.0.1:4328',
    ),
    error => error.status === 503 && error.operationKey === 'keep-key-1',
  );
  await assert.rejects(() => readFile(cliMarker, 'utf8'), { code: 'ENOENT' });

  // 4) 卸载排干：等待已受理在途任务结束（含同一调用栈立即 dispose 的精确时序），同时立即拒绝新任务。
  const precommitImmediate = precommitWorkbench({ repository });
  const accepted = precommitImmediate.context('acme/demo');
  const immediateDispose = precommitImmediate.dispose();
  assert.throws(() => precommitImmediate.projects(), { status: 503 });
  assert.deepEqual(await accepted, { ok: true });
  await immediateDispose;
  assert.throws(() => precommitImmediate.projects(), { status: 503 });

  const gateDrain = gateController({ repository });
  const inFlight = gateDrain.smoke();
  let disposed = false;
  let stopping;
  try {
    for (let i = 0; i < 100; i++) {
      if (await readFile(started).then(() => true, () => false)) break;
      await delay(10);
    }
    await readFile(started);
    stopping = gateDrain.dispose().then(() => { disposed = true; });
    assert.throws(() => gateDrain.projects(), { status: 503 });
    assert.equal(disposed, false);
    await writeFile(release, 'go');
    assert.deepEqual(await inFlight, { verdict: 'passed' });
    await stopping;
    assert.equal(disposed, true);
  } finally {
    await writeFile(release, 'go').catch(() => {});
    await Promise.allSettled([inFlight, stopping ?? gateDrain.dispose()]);
  }
});
