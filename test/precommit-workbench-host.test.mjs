import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as projectAdmin from '@xieshu-v2/project-admin';
import * as precommit from '@xieshu-v2/precommit-workbench';
import { registerNavigation, withNavigation } from '@xieshu-v2/workbench-shell';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../src/domain/path-policy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mount = '/xieshu/precommit/';
const projects = '/xieshu/projects/';
const pilot = 'test/xieshu-v2-pilot';
const tunnel = 'test/dsh-tunnel-view';

async function host(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-precommit-host-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(temp, {recursive:true, force:true});
  });
  await ctx.plugin(WebServer, {host:'127.0.0.1', port:0});
  return {temp, ctx, origin:ctx.webServer.getOrigin()};
}

function seed(filename) {
  const store = openProjectStore(filename);
  try {
    for (const repository of [pilot, tunnel]) {
      const profile = {repository, baseBranch:'main', workflow:'ci.yml', job:'candidate-test', allowedPaths:['README.md']};
      store.put({profile, state:'active', receipts:[]});
    }
  } finally { store.close(); }
}

test('precommit smoke compatibility API operates only its own fixture and toggles real Git commits', async (t) => {
  const { ctx, origin, temp } = await host(t);
  const config = { repository: root, statePath: path.join(temp, 'unused.sqlite') };
  const instance = await ctx.plugin(precommit, config);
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
  assert.equal((await fetch(origin + projects)).status, 404);
  assert.deepEqual(await (await fetch(origin + mount + 'api/projects')).json(), []);
  const page = await (await fetch(origin + mount)).text();
  assert.match(page, /<h1>门禁管理<\/h1>/);
  assert.doesNotMatch(page, /提交前检查试验|data-smoke-action/);
  assert.doesNotMatch(await (await fetch(origin + mount + 'precommit.js')).text(), /api\/precommit-smoke/);
  assert.match(page, /aria-current="page">.*门禁管理/);
  assert.doesNotMatch(page, /href="\/xieshu\/projects\/"/);
  assert.doesNotMatch(page, /gate-diagnostics/);
  for (const stage of ['提交前', '候选推送前', '合并前']) {
    assert.match(page, new RegExp(`<h2[^>]*>${stage}`));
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
  await ctx.plugin(precommit, config);
  assert.equal(await (await fetch(endpoint)).json(), null);
  await assert.rejects(readFile(config.statePath), { code: 'ENOENT' });
});

test('gate readback works with optional delivery and diagnostic services on the same host', async t => {
  const {ctx, origin, temp} = await host(t);
  const statePath = path.join(temp, 'registry.sqlite');
  seed(statePath);
  const registry = openProjectStore(statePath);
  const workflowId = issueTaskId(pilot, 55);
  const policy = bindPathPolicy(pilot, workflowId,
    parsePathPolicy(pilot, {rules:[{id:'project.deploy',path:'deployment.yml'}]}));
  for (const [id, type, managed] of [[workflowId, 'issueTaskIntake', {pathPolicy:policy}],
    [issueTaskId(pilot, 56), 'parallelSliceCollection', {}]]) {
    registry.putOperation(pilot, {repository:pilot, id:id + '-intake', workflowId:id + '-intake', type, managed});
  }
  registry.close();
  await ctx.plugin(precommit, {repository:root, statePath});
  const json = async (route, params) => (await fetch(origin + mount + 'api/' + route + '?' + new URLSearchParams(params))).json();
  const from = {repository:pilot};
  const context = await json('gate-context', from);
  assert.equal(context.registry, statePath);
  assert.equal(context.pathPolicy, null);
  assert.equal(context.job, 'candidate-test');
  assert.deepEqual(context.tasks, [
    {issue:55, workflowId, policy:{state:'pinned', ...policy}},
    {issue:56, workflowId:issueTaskId(pilot, 56), sliceCollection:true, policy:{state:'off'}},
  ]);
  assert.equal((await json('gate-deliveries', from)).status, 'unavailable');
  const runId = 'b038a843-64fa-4abe-8480-3be84c6d7d21';
  const record = {workflowId, runId, repository:pilot, issue:55, evidenceSource:'live',
    gateEvidence:{ci:{eventId:12, status:'passed'}}};
  const delivery = await ctx.plugin(ctx => ctx.provide('deliveryRecords', {
    listWithStatus: async () => ({deliveries:[record, {...record, repository:tunnel}], liveStatus:{status:'available'}}),
    read: async () => record,
  }));
  assert.deepEqual((await json('gate-deliveries', from)).runs, [{workflowId, runId, issue:55}]);
  assert.equal((await json('gate-run', {...from, workflowId, runId})).gateEvidence.ci.status, 'passed');
  assert.equal((await json('gate-run', {repository:tunnel, workflowId, runId})).status, 'missing');
  assert.equal((await json('gate-run', {...from, workflowId})).error, '门禁查询参数与当前选择不符');
  await delivery.dispose();
  assert.equal((await json('gate-run', {...from, workflowId, runId})).status, 'unavailable');

  const sliceId = 'slice-pr-release-1';
  const sourceWorkflowId = issueTaskId(pilot, 56);
  const sourceRunId = 'b038a843-64fa-4abe-8480-3be84c6d7d22';
  const sliceSha = 'b'.repeat(40);
  const child = {...record, workflowId:sliceId, slicePrChild:true, slicePathScope:'frozen',
    sourceWorkflowId, sourceRunId, sourceSlices:[{id:'A', sha:sliceSha}]};
  const slice = {id:'A', candidateSha:sliceSha, candidateEventId:37, allowedPaths:['src/gate.mjs']};
  let source = {repository:pilot, workflowId:sourceWorkflowId, runId:sourceRunId, sliceCollection:true, slices:[slice]};
  const sliceDelivery = await ctx.plugin(ctx => ctx.provide('deliveryRecords', {
    read: async (id, run) => {
      if (id === sliceId && run === runId) return child;
      assert.equal(id, sourceWorkflowId);
      assert.equal(run, sourceRunId);
      return source;
    },
  }));
  const readScope = () => json('gate-run', {...from, workflowId:sliceId, runId});
  assert.deepEqual((await readScope()).frozenPaths, [
    {id:'A', candidateEventId:37, allowedPaths:['src/gate.mjs']},
  ]);
  source = {...source, slices:[{...slice, candidateSha:'c'.repeat(40)}]};
  assert.equal((await readScope()).frozenPaths, undefined);
  await sliceDelivery.dispose();

  const href = '/xieshu/gate-diagnostics/';
  const diagnostics = await ctx.plugin({
    inject: ['webServer'],
    apply(ctx) {
      const navigation = registerNavigation(ctx, 'gate-diagnostics');
      ctx.effect(() => ctx.webServer.register({kind:'prefix', path:href.slice(0, -1), handler(_req, res) {
        res.end(withNavigation('<body><!-- workbench-navigation:gate-diagnostics --></body>', navigation()));
      }}));
    },
  });
  const gate = () => fetch(origin + mount).then(res => res.text());
  assert.match(await gate(), /href="\/xieshu\/gate-diagnostics\/"/);
  assert.match(await (await fetch(origin + href)).text(), /aria-current="page">.*门禁诊断/);
  await diagnostics.dispose();
  assert.doesNotMatch(await gate(), /gate-diagnostics/);
  assert.equal((await fetch(origin + href)).status, 404);
});

test('precommit workbench binds pre-commit operations to a registered Orca linked worktree', async (t) => {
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
  const config = {repository: root, statePath};
  await ctx.plugin(projectAdmin, config);
  assert.doesNotMatch(await (await fetch(origin + projects)).text(), /href="\/xieshu\/precommit\/"/);
  const instance = await ctx.plugin(precommit, {...config, projectNavigation:true});
  assert.match(await (await fetch(origin + projects)).text(), /href="\/xieshu\/precommit\/"/);
  assert.match(await (await fetch(origin + mount)).text(), /href="\/xieshu\/projects\/"/);
  assert.equal((await fetch(origin + projects + 'api/precommit-worktree')).status, 404);
  assert.deepEqual(await (await fetch(origin + mount + 'api/projects')).json(), [
    {repository:tunnel, state:'active'}, {repository:pilot, state:'active'},
  ]);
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
  await instance.dispose();
  assert.equal((await fetch(endpoint)).status, 404);
  assert.equal((await fetch(origin + mount)).status, 404);
  assert.doesNotMatch(await (await fetch(origin + projects)).text(), /href="\/xieshu\/precommit\/"/);
  const blocked = git(fixture.target, 'commit', '-m', 'reject bad staged');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout + blocked.stderr, /trailing whitespace/);
  ok(fixture.sibling, 'commit', '-m', 'unmanaged sibling');
  await ctx.plugin(precommit, {...config, projectNavigation:true});
  const recovered = await (await get({repository:pilot, identity:tree.identity.key})).json();
  assert.equal(recovered.effective, 'enabled');
  assert.equal(recovered.hooksPath, enabled.hooksPath);
  const disabled = await change('disable', 'disabled');
  assert.equal(disabled.hooksPath, enabled.hooksPath);
  ok(fixture.target, 'commit', '-m', 'allow when disabled');
  const reenabled = await change('enable', 'enabled');
  assert.equal(reenabled.hooksPath, enabled.hooksPath);
  await change('uninstall', 'uninstalled');
  assert.equal(git(fixture.target, 'config', '--get', 'core.hooksPath').status, 1);
});

test('disposal waits for an accepted pre-commit command to finish', async (t) => {
  const {ctx, origin, temp} = await host(t);
  const started = path.join(temp, 'started');
  const release = path.join(temp, 'release');
  await mkdir(path.join(temp, 'bin'));
  await writeFile(path.join(temp, 'bin', 'project.mjs'), `
import {existsSync, writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
writeFileSync(${JSON.stringify(started)}, '');
while (!existsSync(${JSON.stringify(release)})) await delay(10);
console.log(JSON.stringify({intended:'enabled', effective:'enabled'}));
`);
  const instance = await ctx.plugin(precommit, {repository:temp});
  const endpoint = origin + mount + 'api/precommit-worktree';
  const response = fetch(endpoint, {
    method:'POST',
    headers:{Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({action:'enable', repository:pilot, identity:'wt2:local:wait', confirmed:true}),
  });
  let disposed = false;
  try {
    const {setTimeout: delay} = await import('node:timers/promises');
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await readFile(started).then(() => true, () => false)) break;
      await delay(20);
    }
    await readFile(started);
    const stopping = instance.dispose().then(() => { disposed = true; });
    const next = await fetch(endpoint + '?repository=' + encodeURIComponent(pilot));
    assert([404, 503].includes(next.status));
    assert.equal(disposed, false);
    await writeFile(release, '');
    const accepted = await response;
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), {intended:'enabled', effective:'enabled'});
    await stopping;
    assert.equal((await fetch(endpoint)).status, 404);
  } finally {
    await writeFile(release, '');
    await response.catch(() => {});
  }
});
