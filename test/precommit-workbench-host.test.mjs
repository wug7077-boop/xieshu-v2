import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { admitProjectTask } from '../src/control/project-admission.mjs';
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
  for (const view of ['交付检查', '项目规则', '工作树 Hook']) {
    assert.match(page, new RegExp(`role="tab"[^>]*>${view}</button>`));
  }
  // 工作树 Hook 视图：两条本地规则各自的启停按钮、整树卸载与源仓工作树配置的开启入口。
  for (const marker of ['data-precommit-action="enable" data-rule="staged-diff"',
    'data-precommit-action="disable" data-rule="staged-diff"', 'data-precommit-action="enable" data-rule="block-direct-push"',
    'data-precommit-action="disable" data-rule="block-direct-push"', 'data-precommit-action="uninstall"',
    'data-worktree-config="on"', 'id="precommit-source-config"']) {
    assert.ok(page.includes(marker), marker);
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
  assert.deepEqual(context.pathAllowlist, {enabled:false, paths:['README.md']});
  assert.equal(context.job, 'candidate-test');
  assert.deepEqual(context.tasks, [
    {issue:55, workflowId, policy:{state:'pinned', ...policy}},
    {issue:56, workflowId:issueTaskId(pilot, 56), sliceCollection:true, policy:{state:'off'}},
  ]);
  assert.equal((await json('gate-deliveries', from)).status, 'unavailable');
  const runId = 'b038a843-64fa-4abe-8480-3be84c6d7d21';
  const binding = {branch: workflowId, workspaceFingerprint: '0f1e2d3c4b5a'};
  const record = {workflowId, runId, repository:pilot, issue:55, evidenceSource:'live', phase:'checking-ci', status:'RUNNING',
    binding, gateEvidence:{ci:{eventId:12, status:'passed'}}};
  const delivery = await ctx.plugin(ctx => ctx.provide('deliveryRecords', {
    listWithStatus: async () => ({deliveries:[record, {...record, repository:tunnel}], liveStatus:{status:'available'}}),
    read: async () => record,
  }));
  assert.deepEqual((await json('gate-deliveries', from)).runs, [{workflowId, runId, issue:55}]);
  // 可读状态与 Temporal 执行状态是两个字段；工作树只给出绑定指纹，不公开原始 identity。
  const run = await json('gate-run', {...from, workflowId, runId});
  assert.equal(run.status, 'available');
  assert.equal(run.executionStatus, 'RUNNING');
  assert.equal(run.phase, 'checking-ci');
  assert.deepEqual(run.binding, binding);
  assert.equal(run.gateEvidence.ci.status, 'passed');
  assert.equal('workspaceIdentity' in run.gateEvidence, false);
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

test('the gate page saves each project’s path allowlist on its own and new tasks pin the saved setting', async t => {
  const {ctx, origin, temp} = await host(t);
  const statePath = path.join(temp, 'registry.sqlite');
  seed(statePath);
  const config = {repository: root, statePath};
  const instance = await ctx.plugin(precommit, config);
  const endpoint = origin + mount + 'api/gate-allowlist';
  const post = (route, body, headers = {Origin: origin}) => fetch(route, {
    method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body),
  });
  const context = async repository => (await fetch(origin + mount + 'api/gate-context?' +
    new URLSearchParams({repository}))).json();
  const saved = {repository: pilot, enabled: true, paths: 'README.md', confirmed: true};

  // 未配置的项目以接入清单为初始白名单，开关关闭，登记不被改写。
  for (const repository of [pilot, tunnel]) {
    assert.deepEqual((await context(repository)).pathAllowlist, {enabled: false, paths: ['README.md']});
  }
  const page = await (await fetch(origin + mount)).text();
  assert.match(page, /id="gate-allowlist-paths"/);
  assert.match(page, /id="gate-allowlist-enabled"/);
  assert.match(page, /data-gate-allowlist="save"/);

  // 写入只接受当前页面的同源 JSON 与显式确认。
  assert.equal((await fetch(endpoint)).status, 405);
  assert.equal((await post(endpoint, saved, {})).status, 403);
  assert.equal((await post(endpoint, saved, {Origin: 'https://example.invalid'})).status, 403);
  assert.equal((await post(endpoint, saved, {Origin: origin, 'Content-Type': 'text/plain'})).status, 415);
  // 被拒绝的请求答复后不得继续执行写入。
  assert.deepEqual((await context(pilot)).pathAllowlist, {enabled: false, paths: ['README.md']});
  assert.equal((await post(endpoint, {...saved, confirmed: false})).status, 400);
  assert.equal((await post(endpoint, {...saved, worktree: root})).status, 400);
  assert.equal((await post(endpoint + '?identity=wt2:x', saved)).status, 400);
  assert.equal((await post(endpoint, {...saved, repository: 'example/unregistered'})).status, 422);

  // 坏路径和启用空名单被拒，原配置仍可回读。
  const invalid = await post(endpoint, {...saved, paths: 'README.md\n../outside.mjs'});
  assert.equal(invalid.status, 422);
  assert.match((await invalid.json()).error, /无效路径「\.\.\/outside\.mjs」/);
  const empty = await post(endpoint, {...saved, paths: ' \n'});
  assert.equal(empty.status, 422);
  assert.match((await empty.json()).error, /清单不能为空/);
  assert.deepEqual((await context(pilot)).pathAllowlist, {enabled: false, paths: ['README.md']});

  // 两个项目各自保存不同的清单并独立启停；一份 188 行的清单也能保存。
  const save = async (repository, enabled, paths) => {
    const response = await post(endpoint, {repository, enabled, paths, confirmed: true});
    const result = await response.json();
    assert.equal(response.status, 200, result?.error);
    return result;
  };
  const long = Array.from({length: 188}, (_, i) => 'legacy/module-' + i + '.mjs');
  const sorted = [...new Set(['zz/new.test.mjs', ...long, 'README.md'])].sort();
  assert.deepEqual(await save(pilot, true, ['zz/new.test.mjs', ...long, 'README.md', 'README.md'].join('\n')),
    {repository: pilot, state: 'active', pathAllowlist: {enabled: true, paths: sorted}});
  assert.deepEqual(await save(tunnel, false, 'docs/guide.md'),
    {repository: tunnel, state: 'active', pathAllowlist: {enabled: false, paths: ['docs/guide.md']}});
  assert.deepEqual((await context(pilot)).pathAllowlist, {enabled: true, paths: sorted});
  assert.deepEqual((await context(tunnel)).pathAllowlist, {enabled: false, paths: ['docs/guide.md']});

  // 工单开工时固定当时的设置：之后的编辑只影响新登记的工单，已登记的续办读回原快照。
  const health = {checkedAt: new Date().toISOString(), checks: []};
  const admit = (repository, issue, options = {}) => {
    const id = issueTaskId(repository, issue) + '-intake';
    return admitProjectTask({repository, baseBranch: 'main', workflow: 'ci.yml', job: 'candidate-test',
      allowedPaths: ['README.md']}, {id, workflowId: id, type: 'issueTaskIntake'}, {filename: statePath, health: async () => health, ...options});
  };
  // 60 号在 188 行清单启用时开工，之后关闭开关再换清单启用：已登记的范围不变，新登记的工单用新设置。
  const earlier = await admit(pilot, 60);
  await save(pilot, false, 'src/main.mjs\ntest/new.test.mjs');
  const later = await admit(pilot, 61);
  await save(pilot, true, 'docs/other.md');
  const newest = await admit(pilot, 63);
  assert.equal(earlier.pathPolicy.mode, 'strict');
  assert.deepEqual(earlier.pathPolicy.allowlist, sorted);
  assert.equal(later.pathPolicy.mode, 'open');
  assert.equal(newest.pathPolicy.mode, 'strict');
  assert.deepEqual(newest.pathPolicy.allowlist, ['docs/other.md']);
  assert.deepEqual((await admit(pilot, 60)).pathPolicy, earlier.pathPolicy);
  assert.deepEqual((await admit(pilot, 61)).pathPolicy, later.pathPolicy);
  const tunnelTask = await admit(tunnel, 62);
  assert.equal(tunnelTask.pathPolicy.mode, 'open');
  const tasks = project => (project.tasks ?? []).map(({issue, policy}) =>
    [issue, policy.state, policy.mode ?? null, policy.allowlist ?? null]);
  assert.deepEqual(tasks(await context(pilot)), [[60, 'pinned', 'strict', sorted], [61, 'pinned', 'open', null],
    [63, 'pinned', 'strict', ['docs/other.md']]]);
  assert.deepEqual(tasks(await context(tunnel)), [[62, 'pinned', 'open', null]]);

  // 宿主重启或刷新后回读的仍是登记中的配置。
  await instance.dispose();
  await ctx.plugin(precommit, config);
  assert.deepEqual((await context(pilot)).pathAllowlist, {enabled: true, paths: ['docs/other.md']});
  assert.deepEqual((await context(tunnel)).pathAllowlist, {enabled: false, paths: ['docs/guide.md']});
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
  // 与真实交付记录的工作树指纹同一算法，页面据此核对原 Run 的工作树。
  assert.equal(list.find(item => item.identity === tree.identity.key).workspaceFingerprint,
    createHash('sha256').update(tree.identity.key).digest('hex').slice(0, 12));
  assert(!list.some(item => [base.identity.key, foreign.identity.key].includes(item.identity)));
  assert.equal((await get({repository: pilot, root: fixture.sibling})).status, 400);
  assert.equal((await post('enable', {confirmed: false})).status, 400);
  assert.equal((await post('enable', {worktree: fixture.sibling})).status, 400);
  // 请求体只接受显式列出的键：未知字段，以及与动作不符或未知的 rule 都被拒，不调用控制端。
  for (const overrides of [{rule: 'unknown-rule'}, {rule: null}, {extra: 1}, {path: fixture.target}]) {
    assert.equal((await post('enable', overrides)).status, 400);
  }
  assert.equal((await post('uninstall', {rule: 'staged-diff'})).status, 400);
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
  // 源仓工作树配置：读取走只读入口；开启只接受同源 JSON 与显式确认，由受限控制端命令改源仓的本地 Git 配置。
  const configEndpoint = origin + mount + 'api/worktree-config';
  const readConfig = async () => (await fetch(configEndpoint + '?repository=' + encodeURIComponent(pilot))).json();
  const jsonHeaders = {'Content-Type': 'application/json', Origin: origin};
  const enableConfig = (body, headers = jsonHeaders) => fetch(configEndpoint, {method: 'POST', headers, body: JSON.stringify(body)});
  assert.deepEqual(await readConfig(), {repository: pilot, sourceRepo: fixture.main, worktreeConfig: false});
  assert.equal((await fetch(configEndpoint + '?repository=' + encodeURIComponent(pilot) + '&on=1')).status, 400);
  assert.equal((await fetch(configEndpoint, {method: 'PUT'})).status, 405);
  assert.equal((await enableConfig({repository: pilot})).status, 400);
  assert.equal((await enableConfig({repository: pilot, confirmed: true, rule: 'staged-diff'})).status, 400);
  assert.equal((await enableConfig({repository: pilot, confirmed: false})).status, 400);
  assert.equal((await enableConfig({repository: pilot, confirmed: true}, {...jsonHeaders, Origin: 'https://example.invalid'})).status, 403);
  assert.equal((await enableConfig({repository: pilot, confirmed: true}, {...jsonHeaders, 'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await fetch(configEndpoint + '?on=1', {method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({repository: pilot, confirmed: true})})).status, 400);
  assert.equal((await enableConfig({repository: 'example/unregistered', confirmed: true})).status, 422);
  assert.equal(ok(fixture.main, 'config', '--local', '--get', 'extensions.worktreeConfig'), 'false');
  const turnedOn = await enableConfig({repository: pilot, confirmed: true});
  assert.deepEqual(await turnedOn.json(), {repository: pilot, sourceRepo: fixture.main, worktreeConfig: true, changed: true});
  assert.deepEqual(await readConfig(), {repository: pilot, sourceRepo: fixture.main, worktreeConfig: true});
  const old = path.join(fixture.main, '.git', 'hooks', 'pre-commit');
  await mkdir(path.dirname(old), {recursive:true});
  await writeFile(old, '#!/bin/sh\nexit 41\n', {mode:0o700});
  const conflict = await (await get({repository: pilot, identity: tree.identity.key})).json();
  assert.equal(conflict.canEnable, false);
  assert.match(conflict.reason, /已有 hook/);
  assert.equal((await post('enable')).status, 422);
  assert.equal(await readFile(old, 'utf8'), '#!/bin/sh\nexit 41\n');
  await rm(old);

  // 项目白名单与工作树 Hook 互不影响：保存白名单不改 Hook 状态，Hook 操作不改白名单。
  const allowlist = async (enabled, paths) => {
    const response = await fetch(origin + mount + 'api/gate-allowlist', {method: 'POST',
      headers: {Origin: origin, 'Content-Type': 'application/json'},
      body: JSON.stringify({repository: pilot, enabled, paths, confirmed: true})});
    assert.equal(response.status, 200, (await response.json())?.error);
  };
  const gateAllowlist = async () => (await (await fetch(origin + mount + 'api/gate-context?repository=' +
    encodeURIComponent(pilot))).json()).pathAllowlist;
  const beforeHook = await (await get({repository: pilot, identity: tree.identity.key})).json();
  await allowlist(true, 'README.md\nsrc/new.mjs');
  assert.deepEqual(await (await get({repository: pilot, identity: tree.identity.key})).json(), beforeHook);
  const enabled = await change('enable', 'enabled');
  assert.deepEqual(await gateAllowlist(), {enabled: true, paths: ['README.md', 'src/new.mjs']});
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

  // 两条本地规则各自启停：只切换 block-direct-push 时 staged-diff 保持原状态。
  const ruleChange = async (action, rule) => {
    const response = await post(action, rule ? {rule} : {});
    const report = await response.json();
    assert.equal(response.status, 200, report?.error);
    return report;
  };
  const states = report => Object.fromEntries(Object.entries(report.rules).map(([id, state]) => [id, state.intended]));
  assert.deepEqual(states(await ruleChange('enable', 'block-direct-push')), {'staged-diff': 'enabled', 'block-direct-push': 'enabled'});
  const remote = path.join(temp, 'remote.git');
  ok(remote.slice(0, -'/remote.git'.length), 'init', '--bare', '--template=', remote);
  // 源仓的 origin 指向 GitHub 地址；直推冒烟另加一个指向本地裸仓的 remote。
  ok(fixture.target, 'remote', 'add', 'probe', remote);
  const push = () => git(fixture.target, 'push', 'probe', 'HEAD:refs/heads/probe');
  const refs = () => ok(remote, 'for-each-ref', '--format=%(refname)');
  const refused = push();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /不接受直接 git push/);
  assert.equal(refs(), '');
  assert.deepEqual(states(await ruleChange('disable', 'block-direct-push')), {'staged-diff': 'enabled', 'block-direct-push': 'disabled'});
  assert.equal(push().status, 0);
  assert.equal(refs(), 'refs/heads/probe');
  // 整树卸载同时移除两条规则；只启用推送阻断的树上，带空白问题的提交不再被拦。
  assert.deepEqual(states(await ruleChange('uninstall')), {'staged-diff': 'uninstalled', 'block-direct-push': 'uninstalled'});
  assert.equal(git(fixture.target, 'config', '--get', 'core.hooksPath').status, 1);
  assert.deepEqual(states(await ruleChange('enable', 'block-direct-push')),
    {'staged-diff': 'uninstalled', 'block-direct-push': 'enabled'});
  await writeFile(path.join(fixture.target, 'bad-only-push.txt'), 'bad \n');
  ok(fixture.target, 'add', '--', 'bad-only-push.txt');
  ok(fixture.target, 'commit', '-m', 'staged-diff is not installed');
  assert.equal(push().status, 1);
  assert.deepEqual(states(await ruleChange('uninstall')), {'staged-diff': 'uninstalled', 'block-direct-push': 'uninstalled'});
  assert.equal(git(fixture.target, 'config', '--get', 'core.hooksPath').status, 1);
  assert.deepEqual(await gateAllowlist(), {enabled: true, paths: ['README.md', 'src/new.mjs']});
  assert.deepEqual(await gateAllowlist(), {enabled: true, paths: ['README.md', 'src/new.mjs']});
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
