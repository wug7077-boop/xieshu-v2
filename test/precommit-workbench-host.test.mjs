import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
import { smokeFixture } from '../src/control/gate-smoke.mjs';
import { bindPathPolicy, bindWorktreeScope, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { checkUnavailableControl, liveWorkbenchControl } from './fixtures/workbench-control.mjs';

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

test('门禁管理页经可信控制端在已登记项目的源仓安装项目级 Git 钩子，只拦带任务绑定的受管任务树', async (t) => {
  const {ctx, origin, temp} = await host(t);
  const fixture = await smokeFixture();
  t.after(() => rm(fixture.root, {recursive:true, force:true}));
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
  await writeFile(binary, `#!/usr/bin/env node
const [area, action, selector, value] = process.argv.slice(2);
let result;
if (area === 'repo' && action === 'list') result = {repos: [${JSON.stringify(repo)}]};
if (area === 'worktree' && action === 'list' && selector === '--repo' && value === 'id:local-gate')
  result = {worktrees: ${JSON.stringify([tree, base, foreign])}};
if (!result) process.exit(1);
console.log(JSON.stringify({ok: true, result}));
`, {mode: 0o700});

  const fixtureEnv = {ORCA_CLI_COMMAND: binary, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'};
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
  const config = {repository: root, statePath, ...await liveWorkbenchControl(t, statePath, pilot)};
  await ctx.plugin(projectAdmin, config);
  assert.doesNotMatch(await (await fetch(origin + projects)).text(), /href="\/xieshu\/precommit\/"/);
  const instance = await ctx.plugin(precommit, {...config, projectNavigation:true});
  assert.match(await (await fetch(origin + projects)).text(), /href="\/xieshu\/precommit\/"/);
  assert.match(await (await fetch(origin + mount)).text(), /href="\/xieshu\/projects\/"/);
  assert.deepEqual(await (await fetch(origin + mount + 'api/projects')).json(), [
    {repository:tunnel, state:'active'}, {repository:pilot, state:'active'},
  ]);
  const list = await (await fetch(origin + mount + 'api/gate-trees?' + new URLSearchParams({repository: pilot}))).json();
  assert(list.some(item => item.identity === tree.identity.key));
  // 与真实交付记录的工作树指纹同一算法，页面据此核对原 Run 的工作树。
  assert.equal(list.find(item => item.identity === tree.identity.key).workspaceFingerprint,
    createHash('sha256').update(tree.identity.key).digest('hex').slice(0, 12));
  assert(!list.some(item => [base.identity.key, foreign.identity.key].includes(item.identity)));

  // 页面只剩交付检查与项目规则两个视图：工作树 Hook 视图、提交前检查试验入口与旧接口都不再提供。
  const page = await (await fetch(origin + mount)).text();
  assert.match(page, /<h1>门禁管理<\/h1>/);
  for (const view of ['交付检查', '项目规则']) {
    assert.match(page, new RegExp(`role="tab"[^>]*>${view}</button>`));
  }
  for (const marker of ['data-git-hooks="status"', 'data-git-hooks="install"', 'data-git-hooks="uninstall"',
    'id="git-hooks-notice"', 'data-gate-allowlist="save"']) {
    assert.ok(page.includes(marker), marker);
  }
  for (const stale of ['工作树 Hook', 'data-precommit-action', 'data-worktree-config', 'data-smoke-action',
    '提交前检查试验', 'id="precommit-source-config"']) {
    assert.ok(!page.includes(stale), stale);
  }
  assert.match(page, /aria-current="page">.*门禁管理/);
  assert.doesNotMatch(page, /gate-diagnostics/);
  assert.doesNotMatch(await (await fetch(origin + mount + 'precommit.js')).text(),
    /api\/precommit-smoke|api\/precommit-worktree|api\/worktree-config/);
  for (const route of ['api/precommit-smoke', 'api/precommit-worktree', 'api/worktree-config']) {
    // 旧接口读取时不存在，写入落到只读入口的统一拒绝。
    assert.equal((await fetch(origin + mount + route)).status, 404, route);
    assert.equal((await fetch(origin + mount + route, {method: 'POST', headers: {Origin: origin},
      body: '{}'})).status, 405, route);
  }

  // 读取只接受当前选择的项目；安装与卸载改源仓公共目录，只接受同源 JSON 与显式确认。
  const endpoint = origin + mount + 'api/git-hooks';
  const jsonHeaders = {'Content-Type': 'application/json', Origin: origin};
  const read = async () => (await fetch(endpoint + '?' + new URLSearchParams({repository: pilot}))).json();
  const post = (body, headers = jsonHeaders, query = '') => fetch(endpoint + query, {
    method: 'POST', headers, body: JSON.stringify(body)});
  const change = async action => {
    const response = await post({repository: pilot, action, confirmed: true});
    const report = await response.json();
    assert.equal(response.status, 200, report?.error);
    return report;
  };
  assert.equal((await fetch(endpoint)).status, 400);
  assert.equal((await fetch(endpoint + '?' + new URLSearchParams({repository: pilot, identity: tree.identity.key}))).status, 400);
  assert.equal((await fetch(endpoint, {method: 'PUT', headers: jsonHeaders, body: '{}'})).status, 405);
  const accepted = {repository: pilot, action: 'install', confirmed: true};
  const {Origin: _omittedOrigin, ...noOriginHeaders} = jsonHeaders;
  const missingOriginRes = await post(accepted, noOriginHeaders);
  assert.equal(missingOriginRes.status, 403);
  assert.match((await missingOriginRes.json()).error, /请从当前本机工作台操作/);
  assert.equal((await post(accepted, {...jsonHeaders, Origin: 'https://example.invalid'})).status, 403);
  assert.equal((await post(accepted, {...jsonHeaders, 'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await post(accepted, jsonHeaders, '?repository=' + encodeURIComponent(pilot))).status, 400);
  // 请求体只接受显式列出的键：缺确认、动作不符、未知字段与未登记的项目都被拒，不落到具体操作。
  for (const [body, status] of [[{repository: pilot, action: 'install'}, 400], [{...accepted, action: 'enable'}, 400],
    [{...accepted, action: 'status'}, 400], [{...accepted, identity: tree.identity.key}, 400],
    [{...accepted, worktree: fixture.target}, 400], [{...accepted, rule: 'staged-diff'}, 400],
    [{...accepted, repository: 'example/unregistered'}, 422], [{...accepted, repository: 'BAD REPO'}, 400]]) {
    assert.equal((await post(body)).status, status, JSON.stringify(body));
  }
  // 被拒绝的请求答复后源仓保持原状。
  assert.equal(git(fixture.main, 'config', '--get', 'core.hooksPath').status, 1);

  const hooksPath = path.join(fixture.main, '.git', 'xieshu-v2', 'git-hooks');
  const missing = await read();
  assert.equal(missing.status, 'missing');
  assert.equal(missing.sourceRepo, fixture.main);
  assert.equal(missing.hooksPath, hooksPath);
  assert.equal(missing.hooksPathSetting, null);
  assert.equal(missing.enabled, true);
  const installed = await change('install');
  assert.equal(installed.status, 'pass');
  assert.equal(installed.hooksPathSetting, hooksPath);
  assert.equal(ok(fixture.main, 'config', '--get', 'core.hooksPath'), hooksPath);
  // 状态只说明令牌是否存在，不把令牌内容交给页面。
  assert.equal(installed.token, true);
  const token = (await readFile(path.join(hooksPath, 'push-token'), 'utf8')).trim();
  assert.ok(token.length >= 32);
  assert.ok(!JSON.stringify(installed).includes(token));

  // 受管任务树：登记带任务绑定的 writer claim 后，提交由源仓里的钩子拦截。
  const workflowId = issueTaskId(pilot, 55);
  const claim = {repository: pilot, gitDir: path.join(fixture.main, '.git', 'worktrees', 'target'),
    workspaceIdentity: tree.identity.key, workflowId, sliceId: 'delivery', operationId: 'host-git-hooks-target',
    scopeDigest: 'a'.repeat(64), binding: {role: 'delivery', baseSha: ok(fixture.target, 'rev-parse', 'HEAD'),
      pathPolicy: bindWorktreeScope(pilot, workflowId, ['README.md'])}};
  const claims = await openWriterClaims(fixture.main);
  try {
    assert.equal(claims.acquire(claim).status, 'acquired');
    assert.equal(claims.beginLaunch(claim).status, 'launch');
    assert.equal(claims.confirmLaunch(claim, '00000000-0000-4000-8000-000000000055').status, 'confirmed');
  } finally { claims.close(); }
  for (const worktree of [fixture.target, fixture.sibling]) {
    await writeFile(path.join(worktree, 'bad.txt'), 'bad \n');
    ok(worktree, 'add', '--', 'bad.txt');
  }
  // 钩子属于源仓：工作台停止期间照常生效，重新载入后读到同一份安装。
  await instance.dispose();
  assert.equal((await fetch(endpoint)).status, 404);
  assert.equal((await fetch(origin + mount)).status, 404);
  assert.doesNotMatch(await (await fetch(origin + projects)).text(), /href="\/xieshu\/precommit\/"/);
  const blocked = git(fixture.target, 'commit', '-m', 'reject bad staged');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout + blocked.stderr, /超出该任务的允许范围/);
  assert.match(blocked.stdout + blocked.stderr, /trailing whitespace/);
  ok(fixture.sibling, 'commit', '-m', 'unmanaged sibling');
  await ctx.plugin(precommit, {...config, projectNavigation:true});
  assert.deepEqual(await read(), installed);

  const retained = await change('uninstall');
  assert.equal(retained.status, 'retained');
  assert.ok(retained.blockers.includes('仍有工作树 writer claim'));
  const releasing = await openWriterClaims(fixture.main);
  try { releasing.release(claim); } finally { releasing.close(); }
  const switchHooks = (repository, enabled) => {
    const store = openProjectStore(statePath);
    try { putSetting(store, 'gitHooks.installationRequested', enabled, {repository: repository}); }
    finally { store.close(); }
  };
  switchHooks(tunnel, false);
  switchHooks(pilot, false);
  const removed = await change('uninstall');
  assert.equal(removed.status, 'disabled');
  switchHooks(pilot, true);
  assert.equal(removed.hooksPathSetting, null);
  assert.equal(git(fixture.target, 'config', '--get', 'core.hooksPath').status, 1);
  await assert.rejects(readFile(path.join(hooksPath, 'pre-commit')), {code: 'ENOENT'});
  ok(fixture.target, 'commit', '-m', 'uninstalled accepts staged whitespace');

  // 源仓已有外部钩子时如实报告冲突并拒绝接管，外部钩子原样生效。
  const old = path.join(fixture.main, '.git', 'hooks', 'pre-commit');
  await mkdir(path.dirname(old), {recursive:true});
  const externalContents = '#!/bin/sh\necho fixture-existing-hook >&2\nexit 1\n';
  await writeFile(old, externalContents, {mode:0o700});
  const conflict = await read();
  assert.equal(conflict.status, 'conflict');
  assert.match(conflict.reason, /已有 hook 或 core\.hooksPath/);
  const refused = await post(accepted);
  assert.equal(refused.status, 422);
  assert.match((await refused.json()).error, /已有 hook/);
  assert.equal(await readFile(old, 'utf8'), externalContents);
  const external = git(fixture.target, 'commit', '--allow-empty', '-m', 'runs the external hook');
  assert.equal(external.status, 1);
  assert.match(external.stderr, /fixture-existing-hook/);
  await rm(old);

  // 项目白名单与项目级钩子互不影响：保存白名单不改钩子状态，钩子操作不改白名单。
  const gateAllowlist = async () => (await (await fetch(origin + mount + 'api/gate-context?repository=' +
    encodeURIComponent(pilot))).json()).pathAllowlist;
  const allowlist = async (enabled, paths) => {
    const response = await fetch(origin + mount + 'api/gate-allowlist', {method: 'POST',
      headers: {Origin: origin, 'Content-Type': 'application/json'},
      body: JSON.stringify({repository: pilot, enabled, paths, confirmed: true})});
    assert.equal(response.status, 200, (await response.json())?.error);
  };
  const beforeHooks = await read();
  await allowlist(true, 'README.md\nsrc/new.mjs');
  assert.deepEqual(await read(), beforeHooks);
  assert.equal((await change('install')).status, 'pass');
  assert.deepEqual(await gateAllowlist(), {enabled: true, paths: ['README.md', 'src/new.mjs']});
  switchHooks(pilot, false);
  assert.equal((await change('uninstall')).status, 'disabled');
  assert.deepEqual(await gateAllowlist(), {enabled: true, paths: ['README.md', 'src/new.mjs']});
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
  const config = {repository: root, statePath, ...await liveWorkbenchControl(t, statePath, pilot, tunnel)};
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
  assert.equal((await post(endpoint, {...saved, operationKey: 123})).status, 400);
  assert.equal((await post(endpoint + '?identity=wt2:x', saved)).status, 400);
  assert.equal((await post(endpoint, {...saved, repository: 'example/unregistered'})).status, 403);

  // 坏路径和启用空名单被拒，原配置仍可回读。
  const invalid = await post(endpoint, {...saved, paths: 'README.md\n../outside.mjs'});
  assert.equal(invalid.status, 422);
  assert.match((await invalid.json()).error, /无效路径「\.\.\/outside\.mjs」/);
  const empty = await post(endpoint, {...saved, paths: ' \n'});
  assert.equal(empty.status, 422);
  assert.match((await empty.json()).error, /清单不能为空/);
  assert.deepEqual((await context(pilot)).pathAllowlist, {enabled: false, paths: ['README.md']});

  const write = {...saved, operationKey: 'allowlist-save'};
  assert.equal((await post(endpoint, write)).status, 200);
  const conflict = await post(endpoint, {...write, enabled: false});
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), {error: '操作键已用于不同的命令或载荷',
    code: 'idempotency-payload-mismatch', operationKey: write.operationKey});

  // 两个项目各自保存不同的清单并独立启停；超过 64 KiB 的清单也能保存。
  const save = async (repository, enabled, paths) => {
    const response = await post(endpoint, {repository, enabled, paths, confirmed: true});
    const result = await response.json();
    assert.equal(response.status, 200, result?.error);
    return result;
  };
  const prefix = 'fixtures/long-project-path/'.repeat(5);
  const long = Array.from({length: 512}, (_, i) => prefix + 'module-' + i + '.mjs');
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
  // 60 号在大清单启用时开工，之后关闭开关再换清单启用：已登记的范围不变，新登记的工单用新设置。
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

test('a full 256 KiB legacy allowlist body fits with a UUID or a 512-character operation key', async t => {
  const {ctx, origin, temp} = await host(t);
  const statePath = path.join(temp, 'registry.sqlite');
  seed(statePath);
  await ctx.plugin(precommit, {repository: root, statePath, ...await liveWorkbenchControl(t, statePath, pilot)});
  const endpoint = origin + mount + 'api/gate-allowlist';
  const legacy = {repository: pilot, enabled: true, paths: 'README.md', confirmed: true};
  legacy.paths += ' '.repeat(262_144 - Buffer.byteLength(JSON.stringify(legacy)));
  assert.equal(Buffer.byteLength(JSON.stringify(legacy)), 262_144);

  const post = body => fetch(endpoint, {method: 'POST',
    headers: {Origin: origin, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  for (const operationKey of [randomUUID(), 'a'.repeat(512)]) {
    const response = await post({...legacy, operationKey});
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.deepEqual(result.pathAllowlist, {enabled: true, paths: ['README.md']});
  }
  const tooLong = await post({...legacy, operationKey: 'a'.repeat(513)});
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, 'invalid-identifier');
});

test('路径白名单在控制端超时、停机或配置错误时返回 503 和原操作键，零子进程', async t => {
  await checkUnavailableControl(t, await host(t), precommit, mount + 'api/gate-allowlist',
    {repository: pilot, enabled: true, paths: 'README.md', confirmed: true}, '/v1/projects/path-allowlist');
});

test('disposal waits for an accepted Git hooks command to finish', async (t) => {
  const {ctx, origin, temp} = await host(t);
  const started = path.join(temp, 'started');
  const release = path.join(temp, 'release');
  await mkdir(path.join(temp, 'bin'));
  await writeFile(path.join(temp, 'bin', 'project.mjs'), `
import {existsSync, writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
writeFileSync(${JSON.stringify(started)}, '');
while (!existsSync(${JSON.stringify(release)})) await delay(10);
console.log(JSON.stringify({status:'pass'}));
`);
  const instance = await ctx.plugin(precommit, {repository:temp});
  const endpoint = origin + mount + 'api/git-hooks';
  const response = fetch(endpoint, {
    method:'POST',
    headers:{Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({action:'install', repository:pilot, confirmed:true}),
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
    const next = await fetch(endpoint + '?' + new URLSearchParams({repository: pilot}));
    assert([404, 503].includes(next.status));
    assert.equal(disposed, false);
    await writeFile(release, '');
    const accepted = await response;
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), {status:'pass'});
    await stopping;
    assert.equal((await fetch(endpoint)).status, 404);
  } finally {
    await writeFile(release, '');
    await response.catch(() => {});
  }
});
