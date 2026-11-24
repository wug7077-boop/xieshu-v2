import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import ExperimentRecords from '@xieshu-v2/experiment-records';
import * as workbench from '@xieshu-v2/experiment-workbench';
import * as projectAdmin from '@xieshu-v2/project-admin';
import { openProjectStore } from '../src/control/project-store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mount = '/xieshu/projects/';
const legacy = '/xieshu/experiments/';
const pilot = 'test/xieshu-v2-pilot';
const tunnel = 'test/dsh-tunnel-view';
const planId = 'a'.repeat(64);

async function host(t) {
  const temp = await mkdtemp(
    path.join(os.tmpdir(), 'xieshu-project-admin-host-'),
  );
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  return { temp, ctx, origin: ctx.webServer.getOrigin() };
}

function seed(filename) {
  const store = openProjectStore(filename);
  try {
    for (const [repository, pr] of [
      [pilot, 14],
      [tunnel, 2],
    ]) {
      const profile = {
        repository,
        baseBranch: 'main',
        workflow: 'ci.yml',
        job: 'candidate-test',
        allowedPaths: ['README.md'],
      };
      store.put({ profile, state: 'active', evidence: { pr }, receipts: [] });
      if (repository === pilot)
        store.putPlan({ id: planId, kind: 'onboard', profile });
    }
  } finally {
    store.close();
  }
}

test('loads project administration alone and retains both registrations across disposal and reassembly', async (t) => {
  const { ctx, origin, temp } = await host(t);
  const statePath = path.join(temp, 'projects.sqlite');
  const config = { repository: root, statePath };
  seed(statePath);
  const list = origin + mount + 'api/projects';
  const governance = origin + mount + 'api/governance?repository=example%2Funknown';
  const legacyList = origin + legacy + 'api/projects';
  const oldDetail = origin + legacy + 'projects?repo=test%2Fdsh-tunnel-view';
  assert.equal(ctx.get('experimentRecords'), undefined);
  assert.equal((await fetch(list)).status, 404);

  const first = await ctx.plugin(projectAdmin, config);
  const home = await (await fetch(origin + mount)).text();
  assert.match(home, /项目接入/);
  assert.match(home, /<aside class="wb-nav">/);
  assert.match(home, /href="\/xieshu\/projects\/" aria-current="page"/);
  const shellCss = await fetch(origin + mount + 'shell.css');
  assert.equal(shellCss.status, 200);
  assert.match(shellCss.headers.get('content-type') ?? '', /text\/css/);
  assert.match(home, /role="tab" id="tab-governance" aria-controls="panel-governance"/);
  assert.match(home, /id="panel-governance" role="tabpanel" aria-labelledby="tab-governance" hidden/);
  assert.match(home, /id="governance-prompt-title">Agent 提示词/);
  assert.match(home, /id="copy-governance-prompt">复制提示词/);
  assert.match(home, /id="dispatch-governance" disabled>派 Agent 改造/);
  assert.match(home, /id="governance-dispatch-title">改造进度/);
  assert.equal((await fetch(governance)).status, 422);
  assert.equal((await fetch(governance, {method:'POST',headers:{Origin:origin}})).status, 405);
  assert.doesNotMatch(home, /href="\/xieshu\/experiments\/"/);
  assert.equal((await fetch(origin + mount + 'projects.css')).status, 200);
  assert.equal((await fetch(origin + mount + 'projects.js')).status, 200);
  const redirected = await fetch(oldDetail, { redirect: 'manual' });
  assert.equal(redirected.status, 308);
  assert.equal(
    redirected.headers.get('location'),
    mount + '?repo=test%2Fdsh-tunnel-view',
  );
  const registered = await (await fetch(list)).json();
  assert.deepEqual(
    registered.map((row) => [
      row.project.profile.repository,
      row.project.evidence.pr,
    ]),
    [
      [tunnel, 2],
      [pilot, 14],
    ],
  );
  assert.deepEqual(await (await fetch(legacyList)).json(), registered);

  const post = (headers, body) =>
    fetch(list, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const progress = origin + mount + 'api/governance-dispatch?repository=' + encodeURIComponent(tunnel);
  assert.equal(await (await fetch(progress)).json(),null);
  const dispatch = {action:'governance-dispatch',repository:tunnel, planId:'a'.repeat(64),baseSha:'b'.repeat(40)};
  assert.equal((await post({Origin:origin},dispatch)).status,400);
  assert.equal((await post({Origin:'http://example.invalid'},{...dispatch,confirmed:true})).status,403);
  const apply = {
    action: 'apply',
    repository: tunnel,
    planId,
    confirmed: true,
  };
  assert.equal((await post({}, apply)).status, 403);
  assert.equal(
    (await post({ Origin: 'https://example.invalid' }, apply)).status,
    403,
  );
  assert.equal(
    (await post({ Origin: origin }, { ...apply, confirmed: false })).status,
    400,
  );
  const mismatch = await post({ Origin: origin }, apply);
  assert.equal(mismatch.status, 422);
  assert.match((await mismatch.json()).error, /仓库与原计划不符/);

  await first.dispose();
  for (const url of [list, legacyList, oldDetail, governance])
    assert.equal((await fetch(url)).status, 404);
  await ctx.plugin(ExperimentRecords, { repository: temp, roots: [temp] });
  await ctx.plugin(workbench);
  const combined = await ctx.plugin(projectAdmin, {
    ...config,
    experimentNavigation: true,
  });
  const combinedPage = await (await fetch(origin + mount)).text();
  assert.match(combinedPage, /href="\/xieshu\/experiments\/"/);
  assert.match(combinedPage, /href="\/xieshu\/ci\/"/);
  assert.equal((await fetch(origin + legacy)).status, 200);
  // 组合工作台在同一来源提供真实交付页和项目接入名单。
  assert.equal((await fetch(origin + legacy + 'deliveries')).status, 200);
  assert.equal((await fetch(list)).status, 200);
  assert.deepEqual(await (await fetch(list)).json(), registered);
  await combined.dispose();
  assert.equal((await fetch(list)).status, 404);
  assert.equal((await fetch(origin + legacy)).status, 200);
});

test('project administration operates only its own fixture and toggles real Git commits', async (t) => {
  const { ctx, origin, temp } = await host(t);
  const config = { repository: root, statePath: path.join(temp, 'unused.sqlite') };
  const instance = await ctx.plugin(projectAdmin, config);
  const endpoint = origin + mount + 'api/precommit-smoke';
  const post = (body, headers = { Origin: origin }) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const change = async action => {
    const response = await post({ action });
    const result = await response.json();
    assert.equal(response.status, 200, result?.error);
    return result;
  };
  const page = await (await fetch(origin + mount)).text();
  assert.match(page, /提交前检查试验/);
  for (const action of ['init', 'status', 'enable', 'disable', 'uninstall']) {
    assert.match(page, new RegExp(`data-smoke-action="${action}"`));
  }
  assert.equal(await (await fetch(endpoint)).json(), null);
  assert.equal((await post({ action: 'init' }, {})).status, 403);
  assert.equal((await post({ action: 'init' }, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await post({ action: 'enable' })).status, 400);
  assert.equal((await post({ action: 'init', root: temp })).status, 400);
  assert.equal((await fetch(endpoint + '?root=' + encodeURIComponent(temp))).status, 400);
  assert.equal(await (await fetch(endpoint)).json(), null);

  const initial = await change('init');
  const { target, sibling } = initial;
  const fixtureRoot = path.dirname(target);
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  assert.deepEqual(await change('init'), initial);
  assert.deepEqual(await (await fetch(endpoint)).json(), initial);
  for (const action of ['enable', 'disable', 'uninstall']) {
    assert.equal((await post({ action, worktree: root })).status, 400);
  }
  assert.deepEqual(await (await fetch(endpoint)).json(), initial);

  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (cwd, ...args) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
  const ok = (cwd, ...args) => {
    const result = git(cwd, ...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  const stage = async (cwd, name, contents) => {
    await writeFile(path.join(cwd, name), contents);
    ok(cwd, 'add', '--', name);
  };
  const blocked = (diagnostic, ...paths) => {
    const head = ok(target, 'rev-parse', 'HEAD');
    const index = ok(target, 'write-tree');
    const result = git(target, 'commit', '-m', 'rejected', ...paths);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stdout + result.stderr, diagnostic);
    assert.equal(ok(target, 'rev-parse', 'HEAD'), head);
    assert.equal(ok(target, 'write-tree'), index);
  };
  const expectState = (report, state) =>
    assert.deepEqual([report.status.check, report.status.intended, report.status.effective],
      ['staged-diff', state, state]);

  expectState(initial, 'uninstalled');
  const enabled = await change('enable');
  expectState(enabled, 'enabled');
  const installedHook = path.join(enabled.status.hooksPath, 'pre-commit');
  const hookBefore = await readFile(installedHook, 'utf8');
  await stage(target, 'part.txt', 'clean\n');
  await stage(target, 'keep.txt', 'clean\n');
  await writeFile(path.join(target, 'part.txt'), 'bad unstaged \n');
  ok(target, 'commit', '-m', 'only unstaged content is bad');
  assert.equal(ok(target, 'show', 'HEAD:part.txt'), 'clean');
  assert.equal(await readFile(path.join(target, 'part.txt'), 'utf8'), 'bad unstaged \n');

  await stage(target, 'keep.txt', 'stay staged \n');
  blocked(/trailing whitespace/);
  await writeFile(path.join(target, 'part.txt'), 'clean partial\n');
  ok(target, 'commit', '-m', 'clean explicit path', '--', 'part.txt');
  assert.equal(ok(target, 'diff', '--cached', '--name-only'), 'keep.txt');
  await writeFile(path.join(target, 'part.txt'), 'bad partial \n');
  blocked(/part\.txt:1: trailing whitespace/, '--', 'part.txt');

  const disabled = await change('disable');
  expectState(disabled, 'disabled');
  assert.equal(disabled.status.hooksPathSetting, enabled.status.hooksPathSetting);
  assert.equal(await readFile(installedHook, 'utf8'), hookBefore);
  ok(target, 'commit', '-m', 'disabled accepts staged whitespace');
  const reenabled = await change('enable');
  expectState(reenabled, 'enabled');
  assert.equal(reenabled.status.hooksPathSetting, enabled.status.hooksPathSetting);
  await stage(target, 'conflict.txt', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> other\n');
  blocked(/leftover conflict marker/);
  await stage(sibling, 'bad.txt', 'bad sibling \n');
  ok(sibling, 'commit', '-m', 'sibling accepts bad staged diff');

  const uninstalled = await change('uninstall');
  expectState(uninstalled, 'uninstalled');
  assert.equal(uninstalled.status.hooksPathSetting, null);
  await assert.rejects(readFile(installedHook), { code: 'ENOENT' });
  ok(target, 'commit', '-m', 'uninstalled accepts staged conflict marker');
  await mkdir(uninstalled.status.hooksPath, { recursive: true });
  const externalHook = path.join(uninstalled.status.hooksPath, 'commit-msg');
  const externalContents = '#!/bin/sh\necho fixture-existing-hook >&2\nexit 1\n';
  await writeFile(externalHook, externalContents, { mode: 0o700 });
  const refused = await post({ action: 'enable' });
  assert.equal(refused.status, 422);
  assert.match((await refused.json()).error, /已有 hook/);
  assert.equal(await readFile(externalHook, 'utf8'), externalContents);
  blocked(/fixture-existing-hook/, '--allow-empty');

  await instance.dispose();
  assert.equal((await fetch(endpoint)).status, 404);
  await ctx.plugin(projectAdmin, config);
  assert.equal(await (await fetch(endpoint)).json(), null);
  await assert.rejects(readFile(config.statePath), { code: 'ENOENT' });
});

async function untilFile(pathname) {
  for (let i = 0; i < 100; i++) {
    try {
      return await readFile(pathname, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(25);
  }
  throw new Error('控制端尚未开始处理已接受的命令');
}

test('unloading closes project routes while an accepted command finishes in the controller', async (t) => {
  const { ctx, origin, temp } = await host(t);
  const started = path.join(temp, 'started');
  const release = path.join(temp, 'release');
  const done = path.join(temp, 'done');
  await mkdir(path.join(temp, 'bin'));
  await writeFile(
    path.join(temp, 'bin/project.mjs'),
    `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    if (process.argv[2] !== 'pause') process.exit(2);
    writeFileSync('started', process.argv[3]);
    for (let i=0; i<200 && !existsSync('release'); i++) await delay(25);
    if (!existsSync('release')) process.exit(3);
    writeFileSync('done', 'paused');
    console.log(JSON.stringify({state:'paused'}));
  `,
  );
  const instance = await ctx.plugin(projectAdmin, { repository: temp });
  const endpoint = origin + mount + 'api/projects';
  const accepted = fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'pause',
      repository: pilot,
      confirmed: true,
    }),
  });
  try {
    assert.equal(await untilFile(started), pilot);
    let disposed = false;
    const disposing = instance.dispose().then(() => {
      disposed = true;
    });
    await delay(30);
    assert.equal(disposed, false);
    assert.ok([404, 503].includes((await fetch(endpoint)).status));
    await writeFile(release, '');
    assert.deepEqual(await (await accepted).json(), { state: 'paused' });
    await disposing;
    assert.equal(await readFile(done, 'utf8'), 'paused');
    assert.equal((await fetch(endpoint)).status, 404);
  } finally {
    await writeFile(release, '');
  }
});

test('project administration binds pre-commit operations to a registered Orca linked worktree', async (t) => {
  const {ctx, origin, temp} = await host(t);
  const {precommitSmoke} = await import('../src/control/precommit-smoke.mjs');
  const fixture = await precommitSmoke('init');
  t.after(() => rm(fixture.root, {recursive: true, force: true}));
  const statePath = path.join(temp, 'managed.sqlite');
  seed(statePath);
  const binary = path.join(temp, 'orca-fixture');
  const repo = {id: 'local-gate', kind: 'git', path: fixture.main,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + pilot}};
  const tree = {id: 'local-gate::target', repoId: repo.id, projectId: 'github:' + pilot,
    displayName: '目标树', path: fixture.target, branch: 'refs/heads/target', identity: {key: 'wt2:local:gate-target'}};
  const base = {...tree, id: 'local-gate::base', path: fixture.main, branch: 'refs/heads/main',
    identity: {key: 'wt2:local:gate-base'}};
  const foreign = {...tree, repoId: 'other-repo', id: 'other-repo::foreign',
    identity: {key: 'wt2:local:gate-foreign'}};
  const mismatched = {...tree, id: 'local-gate::mismatch', path: fixture.sibling,
    identity: {key: 'wt2:local:gate-mismatch'}};
  await writeFile(binary, `#!/usr/bin/env node
const [area, action, selector, value] = process.argv.slice(2);
const trees = ${JSON.stringify([tree, base, foreign, mismatched])};
let result;
if (area === 'repo' && action === 'list') result = {repos: [${JSON.stringify(repo)}]};
if (area === 'worktree' && action === 'list' && selector === '--repo' && value === 'id:local-gate')
  result = {worktrees: trees};
if (area === 'worktree' && action === 'show' && selector === '--worktree')
  result = {worktree: trees.find(tree => value === 'identity:' + tree.identity.key)};
if (!result) process.exit(1);
console.log(JSON.stringify({ok: true, result}));
`, {mode: 0o700});

  const fixtureEnv = {
    ORCA_CLI_COMMAND: binary, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const [key, value] of Object.entries(fixtureEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const git = (cwd, ...args) => spawnSync('git', args, {cwd, encoding: 'utf8', env: process.env});
  const ok = (cwd, ...args) => {
    const result = git(cwd, ...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  ok(fixture.main, 'remote', 'add', 'origin', 'https://github.com/' + pilot);
  await ctx.plugin(projectAdmin, {repository: root, statePath});
  const endpoint = origin + mount + 'api/precommit-worktree';
  const query = values => endpoint + '?' + new URLSearchParams(values);
  const get = values => fetch(query(values));
  const body = {repository: pilot, identity: tree.identity.key, confirmed: true};
  const post = (action, overrides, requestOrigin = origin) => fetch(endpoint, {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: requestOrigin},
    body: JSON.stringify({...body, action, ...overrides}),
  });
  const change = async (action, state) => {
    const response = await post(action);
    const report = await response.json();
    assert.equal(response.status, 200, report?.error);
    assert.equal(report.intended, state);
    assert.equal(report.effective, state);
    return report;
  };

  const list = await (await get({repository: pilot})).json();
  assert(list.some(item => item.identity === tree.identity.key));
  assert(!list.some(item => [base.identity.key, foreign.identity.key].includes(item.identity)));
  assert.equal((await get({repository: pilot, root: fixture.sibling})).status, 400);
  assert.equal((await post('enable', {confirmed: false})).status, 400);
  assert.equal((await post('enable', {worktree: fixture.sibling})).status, 400);
  assert.equal((await post('enable', {}, 'https://example.invalid')).status, 403);
  assert.equal((await post('enable', {repository: 'example/unregistered'})).status, 422);
  for (const identity of [base.identity.key, foreign.identity.key, mismatched.identity.key]) {
    assert.equal((await post('enable', {identity})).status, 422);
  }

  ok(fixture.main, 'config', '--local', 'extensions.worktreeConfig', 'false');
  const unsupported = await (await get({repository: pilot, identity: tree.identity.key})).json();
  assert.equal(unsupported.effective, 'unavailable');
  assert.match(unsupported.reason, /extensions.worktreeConfig/);
  assert.equal((await post('enable')).status, 422);
  assert.equal(ok(fixture.main, 'config', '--local', '--get', 'extensions.worktreeConfig'), 'false');
  ok(fixture.main, 'config', '--local', 'extensions.worktreeConfig', 'true');
  const old = path.join(fixture.main, '.git', 'hooks', 'pre-commit');
  await mkdir(path.dirname(old), {recursive:true});
  await writeFile(old, '#!/bin/sh\nexit 41\n', {mode:0o700});
  const conflict = await (await get({repository: pilot, identity: tree.identity.key})).json();
  assert.equal(conflict.canEnable, false);
  assert.match(conflict.reason, /已有 hook/);
  assert.equal((await post('enable')).status, 422);
  assert.equal(await readFile(old, 'utf8'), '#!/bin/sh\nexit 41\n');
  await rm(old);

  const enabled = await change('enable', 'enabled');
  for (const worktree of [fixture.target, fixture.sibling]) {
    await writeFile(path.join(worktree, 'bad.txt'), 'bad \n');
    ok(worktree, 'add', '--', 'bad.txt');
  }
  const blocked = git(fixture.target, 'commit', '-m', 'reject bad staged');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout + blocked.stderr, /trailing whitespace/);
  ok(fixture.sibling, 'commit', '-m', 'unmanaged sibling');
  const disabled = await change('disable', 'disabled');
  assert.equal(disabled.hooksPath, enabled.hooksPath);
  ok(fixture.target, 'commit', '-m', 'allow when disabled');
  const reenabled = await change('enable', 'enabled');
  assert.equal(reenabled.hooksPath, enabled.hooksPath);
  await change('uninstall', 'uninstalled');
  assert.equal(git(fixture.target, 'config', '--get', 'core.hooksPath').status, 1);
});
