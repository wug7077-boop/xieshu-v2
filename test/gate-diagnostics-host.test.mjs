import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as precommit from '@xieshu-v2/precommit-workbench';
import * as projectAdmin from '@xieshu-v2/project-admin';
import * as diagnostics from '@xieshu-v2/gate-diagnostics';
import { gateController } from '../packages/gate-diagnostics/src/controller.mjs';
import { bindPathPolicy, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { smokeFixture } from '../src/control/gate-smoke.mjs';
import { stages } from '../packages/precommit-workbench/client/gate-rules.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const mount = '/xieshu/gate-diagnostics/';
const repository = 'test/gate-fixture';
const taskId = issueTaskId(repository, 17);
const identity = 'wt2:local:gate-target';

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd, ...args) => {
  const result = spawnSync('git', args, {cwd, env: gitEnv, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
};

async function host(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-gate-diagnostics-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(temp, {recursive: true, force: true});
  });
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  return {temp, ctx, origin: ctx.webServer.getOrigin()};
}

function seed(temp, fixture, policy) {
  const statePath = path.join(temp, 'registry.sqlite');
  const store = openProjectStore(statePath);
  try {
    const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md']};
    store.put({profile, state: 'active', onboardPlan: 'plan-gate', receipts: []});
    store.putOperation(repository, {id: taskId + '-intake', workflowId: taskId + '-intake', type: 'issueTaskIntake',
      onboardPlan: 'plan-gate', managed: {pathPolicy: policy}});
  } finally { store.close(); }
  return statePath;
}

function orcaStandIn(temp, fixture) {
  const binary = path.join(temp, 'orca-fixture');
  const repo = {id: 'local-gate', kind: 'git', path: fixture.main,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}};
  const tree = {id: 'local-gate::target', repoId: repo.id, projectId: 'github:' + repository,
    displayName: '目标树', path: fixture.target, linkedIssue: 17, branch: 'refs/heads/xieshu/' + taskId,
    identity: {key: identity}};
  const script = `#!/usr/bin/env node
const [area, action, selector, value] = process.argv.slice(2);
const repo = ${JSON.stringify(repo)};
const tree = ${JSON.stringify(tree)};
let result;
if (area === 'repo' && action === 'list') result = {repos: [repo]};
if (area === 'worktree' && action === 'show' && selector === '--worktree')
  result = {worktree: value === 'identity:${identity}' ? tree : null};
if (area === 'worktree' && action === 'list' && selector === '--repo' && value === 'id:local-gate')
  result = {worktrees: [tree]};
if (!result) process.exit(1);
console.log(JSON.stringify({ok: true, result}));
`;
  return writeFile(binary, script, {mode: 0o700}).then(() => binary);
}

async function digest(filename) {
  return createHash('sha256').update(await readFile(filename)).digest('hex');
}

test('诊断页面、真实健康与隔离冒烟都经插件自己的路由提供', async t => {
  const {temp, ctx, origin} = await host(t);
  const fixture = await smokeFixture();
  t.after(() => rm(fixture.root, {recursive: true, force: true}));
  git(fixture.main, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  git(fixture.target, 'branch', '-m', 'xieshu/' + taskId);
  const policy = bindPathPolicy(repository, taskId,
    parsePathPolicy(repository, {rules: [{id: 'project.private', path: 'private/'}]}));
  const statePath = seed(temp, fixture, policy);
  const binary = await orcaStandIn(temp, fixture);
  const overrides = {HOME: temp, CODEX_HOME: path.join(temp, '.codex'), CLAUDE_CONFIG_DIR: path.join(temp, '.claude')};
  const inherited = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  process.env.ORCA_CLI_COMMAND = binary;
  process.env.XIESHU_GATE_PROVIDER_DIRS = path.join(root, 'test/fixtures/gate-provider');
  t.after(() => {
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.ORCA_CLI_COMMAND;
    delete process.env.XIESHU_GATE_PROVIDER_DIRS;
  });

  const config = {repository: root, statePath};
  let instance = await ctx.plugin(diagnostics, config);
  const page = await fetch(origin + mount);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>门禁诊断<\/h1>/);
  assert.match(html, /aria-current="page"[^>]*>.*门禁诊断/);
  assert.doesNotMatch(html, /href="\/xieshu\/precommit\/"/);

  const catalog = await (await fetch(origin + mount + 'api/catalog')).json();
  const ids = catalog.gates.map(gate => gate.id);
  // 提交与直推两条规则改由项目级 Git 钩子承担：诊断只收窄为交卷自检与发布前门禁。
  assert.deepEqual(ids.toSorted(), ['agent-stop-guard', 'allowed-paths', 'failing-gate', 'fixture-gate', 'sensitive-path']);
  assert.equal(catalog.gates.find(gate => gate.id === 'fixture-gate').status, 'ready');
  assert.deepEqual(catalog.timings, {commit: '提交前', submit: '交卷前', publish: '候选推送前', merge: '合并前'});
  // 门禁管理页的规则索引与诊断目录使用同一组时机名称。
  const management = await readFile(new URL('../packages/precommit-workbench/client/index.html', import.meta.url), 'utf8');
  assert.match(management, /role="tablist"[^>]*aria-label="门禁管理视图"/);
  assert.deepEqual(stages, catalog.timings);
  const allowed = catalog.gates.find(gate => gate.id === 'allowed-paths');
  assert.equal(allowed.name, 'Allowed Paths · 路径范围检查');
  assert.equal(allowed.status, 'ready');
  assert.deepEqual(allowed.timings.map(use => use.label), ['候选推送前']);
  assert.deepEqual(allowed.capabilities, {health: true, smoke: true});
  assert.deepEqual(catalog.gates.map(gate => gate.timings.map(use => use.at)), [['submit'], ['publish'], ['publish'], ['commit'], ['commit']]);

  assert.deepEqual(await (await fetch(origin + mount + 'api/projects')).json(),
    [{repository, state: 'active', onboardPlan: 'plan-gate'}]);
  const worktrees = await (await fetch(origin + mount + 'api/worktrees?repository=' + repository)).json();
  assert.deepEqual(worktrees.map(tree => tree.identity), [identity]);

  const stateBefore = await digest(statePath);
  const configBefore = await digest(path.join(fixture.main, '.git/config'));
  const filesBefore = (await readdir(fixture.target)).sort();
  const health = await (await fetch(origin + mount + 'api/health?repository=' + repository +
    '&identity=' + encodeURIComponent(identity))).json();
  assert.equal(health.status, 'error', JSON.stringify(health));
  assert.notEqual(health.status, 'healthy');
  // 发布前门禁只读原交付 Run 的发布证据：历史读不到时为未知，不再附带本地 Hook 的安装状态。
  assert.equal(health.gates['sensitive-path'].status, 'unknown');
  assert.equal(health.gates['sensitive-path'].stages, undefined);
  // 模式引入前的登记只在发布前核对路径：发布历史读不到时为未知。
  assert.equal(health.gates['allowed-paths'].status, 'unknown');
  assert.equal(health.gates['allowed-paths'].evidence.mode, 'legacy');
  await ctx.plugin(precommit, config);
  await ctx.plugin(projectAdmin, config);
  const projectHealth = await (await fetch(origin + '/xieshu/projects/api/projects', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin},
    body: JSON.stringify({action: 'stop-guard', repository, identity}),
  })).json();
  {
    const report = projectHealth;
    assert.deepEqual(Object.keys(report.gates), ['agent-stop-guard']);
    assert.equal(report.identity, identity);
    const row = report.gates['agent-stop-guard'];
    const reference = health.gates['agent-stop-guard'];
    assert.equal(row.statusLabel, reference.statusLabel);
    assert.deepEqual(row.evidence, reference.evidence);
    assert.equal(row.detail, reference.detail);
    assert.equal(row.evidence.hooks.user.agents.codex.status, 'missing');
  }
  // 门禁管理页不再提供「工作树 Hook」视图及其读取入口：已下线的路由不代答。
  for (const route of ['api/stop-guard?repository=' + repository + '&identity=' + encodeURIComponent(identity),
    'api/worktree-config?repository=' + repository]) {
    assert.equal((await fetch(origin + '/xieshu/precommit/' + route)).status, 404, route);
  }
  assert.equal(health.gates['fixture-gate'].status, 'pending');
  assert.equal(health.gates['failing-gate'].status, 'error');
  assert.equal(health.gates['sensitive-path'].evidence.publication.status, 'unknown');
  assert.equal(await digest(statePath), stateBefore);
  assert.equal(await digest(path.join(fixture.main, '.git/config')), configBefore);
  assert.deepEqual((await readdir(fixture.target)).sort(), filesBefore);
  // 开工时固定为一般路径模式的工单：路径范围检查明确报告关闭，并标明不计入总状态。
  seed(temp, fixture, bindPathPolicy(repository, taskId, parsePathPolicy(repository, {rules: []}), {mode: 'open'}));
  const open = await (await fetch(origin + mount + 'api/health?repository=' + repository +
    '&identity=' + encodeURIComponent(identity))).json();
  assert.deepEqual([open.gates['allowed-paths'].status, open.gates['allowed-paths'].inactive,
    open.gates['allowed-paths'].stages], ['disabled', true, undefined]);
  assert.equal(open.status, health.status);

  const smokeOne = async id => (await fetch(origin + mount + 'api/smoke', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin}, body: JSON.stringify(id ? {id} : {}),
  })).json();
  const sensitive = await smokeOne('sensitive-path');
  assert.equal(sensitive.verdict, 'passed');
  assert.equal(sensitive.gates['sensitive-path'].cases.length, 3);
  const third = await smokeOne('fixture-gate');
  assert.equal(third.gates['fixture-gate'].verdict, 'passed');
  const all = await smokeOne();
  assert.equal(all.verdict, 'error');
  assert.equal(all.gates['sensitive-path'].verdict, 'passed');
  assert.equal(all.gates['failing-gate'].verdict, 'error');
  assert.equal(all.gates['allowed-paths'].verdict, 'passed');
  assert.equal(all.gates['agent-stop-guard'].verdict, 'passed');
  assert.equal((await smokeOne('allowed-paths')).verdict, 'passed');

  assert.equal((await fetch(origin + mount + 'api/catalog', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin}, body: '{}',
  })).status, 405);
  assert.equal((await fetch(origin + mount + 'api/smoke', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: 'https://example.invalid'}, body: '{}',
  })).status, 403);
  assert.equal((await fetch(origin + mount + 'api/smoke', {
    method: 'POST', headers: {'Content-Type': 'text/plain', Origin: origin}, body: '{}',
  })).status, 415);
  assert.equal((await fetch(origin + mount + 'api/smoke', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin},
    body: JSON.stringify({id: 'sensitive-path', path: '/tmp'}),
  })).status, 400);
  assert.equal((await fetch(origin + mount + 'api/worktrees?repository=' + repository + '&path=/tmp')).status, 400);
  assert.equal((await fetch(origin + mount + 'api/health?repository=../x&identity=' + encodeURIComponent(identity))).status, 400);
  assert.equal((await fetch(origin + mount + 'api/health?repository=' + repository + '&identity=' + encodeURIComponent(identity))).status, 200);
  // 只读入口不接收写入，冒烟只接收同源 POST，路由之间不互相代答。
  for (const route of ['api/catalog', 'api/projects', 'api/worktrees']) {
    assert.equal((await fetch(origin + mount + route, {
      method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin}, body: '{}',
    })).status, 405);
  }
  assert.equal((await fetch(origin + mount + 'api/smoke')).status, 405);

  // 卸载后路由消失，重新装配后恢复。
  await instance.dispose();
  assert.equal((await fetch(origin + mount)).status, 404);
  instance = await ctx.plugin(diagnostics, config);
  assert.equal((await fetch(origin + mount)).status, 200);
  await instance.dispose();
});

test('卸载会等待在途冒烟结束，隔离夹具照常清理', async () => {
  const controller = gateController({repository: root, statePath: path.join(os.tmpdir(), 'unused-gate-state.sqlite')});
  const inflight = controller.smoke('sensitive-path');
  await controller.dispose();
  // 在途的隔离冒烟照常收尾并给出结论；卸载后不再接受新的诊断。
  assert.equal((await inflight).verdict, 'passed');
  await assert.rejects(async () => controller.catalog(), /正在停止/);
});

test('api/smoke and api/health reject PUT, DELETE, and PATCH with 405 and Allow header', async t => {
  const invoked = [];
  const fakeController = {
    catalog: async () => ({}),
    projects: async () => ({}),
    worktrees: async () => ({}),
    health: async () => { invoked.push('health'); return { ok: true }; },
    smoke: async () => { invoked.push('smoke'); return { ok: true }; },
  };
  const { createServer } = await import('node:http');
  const { createHandler } = await import('../packages/gate-diagnostics/src/http.mjs');
  let handler;
  const server = createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  handler = createHandler(origin, fakeController);
  t.after(() => new Promise(resolve => server.close(resolve)));

  for (const [route, expectedAllow] of [['api/smoke', 'POST'], ['api/health', 'GET, HEAD, POST']]) {
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const res = await fetch(`${origin}${mount}${route}`, {
        method,
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(route === 'api/smoke' ? { id: 'sensitive-path' } : {}),
      });
      assert.equal(res.status, 405, `${method} ${route}`);
      assert.equal(res.headers.get('allow'), expectedAllow, `${method} ${route}`);
    }
  }
  assert.deepEqual(invoked, []);
});
