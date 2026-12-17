import { checkUnavailableControl, liveWorkbenchControl } from './fixtures/workbench-control.mjs';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import ExperimentRecords from '@xieshu-v2/experiment-records';
import * as workbench from '@xieshu-v2/experiment-workbench';
import * as governancePlugin from '@xieshu-v2/document-governance';
import * as repoGovernancePlugin from '@xieshu-v2/repo-governance';
import * as projectAdmin from '@xieshu-v2/project-admin';
import * as containerConfig from '@xieshu-v2/container-config';
import { execFile } from 'node:child_process';
import { chmod } from 'node:fs/promises';
import { promisify } from 'node:util';
import { itemLabel, hookRuntimeDetail } from '../packages/project-admin/client/injection.js';
import { approveIssue } from '../src/control/issue-approval.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { setSetting } from './fixtures/config-settings.mjs';

const execFileAsync = promisify(execFile);

test('用户级注入清单和仅含 ID 的回执都能显示启动器、授权和通信事件名称', () => {
  assert.equal(itemLabel({id: 'hook-launcher'}), '用户级 Hook 启动器');
  assert.equal(itemLabel({id: 'skill-claude'}), 'Claude xieshu-flow Skill');
  assert.equal(itemLabel({id: 'governance-skill-codex'}), 'Codex xieshu-governance Skill');
  assert.equal(itemLabel({id: 'user-codex-hook-trust'}), 'Codex 用户级 Hook 授权');
  assert.equal(itemLabel({id: 'agent-pretool-guard'}), '工具执行前护栏开关');
  assert.equal(itemLabel({id: 'user-pretool-hook-claude'}), 'Claude PreToolUse 护栏');
  assert.equal(itemLabel({id: 'user-pretool-hook-codex'}), 'Codex PreToolUse 护栏');
  assert.equal(itemLabel({id: 'user-pretool-hook-antigravity'}), 'Antigravity PreToolUse 护栏');
  const events = [
    ['sessionstart', '会话开始'], ['userpromptsubmit', '提交用户提示词'],
    ['stop', '停止响应'], ['sessionend', '会话结束'],
  ];
  for (const [event, label] of [['sessionstart', '会话开始'], ['preinvocation', '调用前'], ['pretooluse', '工具调用前'], ['stop', '停止响应']]) {
    assert.equal(itemLabel({id: 'user-communication-hook-antigravity-' + event}), 'Antigravity 任务通信 · ' + label);
  }
  for (const [agent, terminalEvent] of [['Claude', ['stopfailure', '停止失败']], ['Codex', ['interrupt', '中断']]]) {
    for (const [event, label] of [...events, terminalEvent]) {
      const id = 'user-communication-hook-' + agent.toLowerCase() + '-' + event;
      assert.equal(itemLabel({id}), agent + ' 任务通信 · ' + label);
    }
  }
});

test('Codex 运行时文字与配置异常分别呈现', () => {
  for (const [runtimeStatus, label] of [
    ['trusted', '已信任'], ['untrusted', '待信任'], ['modified', '待重新信任'],
    ['disabled', '已停用'], ['unknown', '待核实'],
  ]) {
    assert.equal(hookRuntimeDetail({configurationStatus: 'conflict', runtimeStatus}), label);
  }
  assert.equal(hookRuntimeDetail({configurationStatus: 'pass', runtimeStatus: 'trusted'}), undefined);
});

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
  const repositories = origin + mount + 'api/repositories';
  const governance = origin + mount + 'api/governance?repository=example%2Funknown';
  const legacyList = origin + legacy + 'api/projects';
  const oldDetail = origin + legacy + 'projects?repo=test%2Fdsh-tunnel-view';
  assert.equal(ctx.get('experimentRecords'), undefined);
  assert.equal((await fetch(list)).status, 404);

  const first = await ctx.plugin(projectAdmin, config);
  const home = await (await fetch(origin + mount)).text();
  assert.match(home, /项目列表/);
  assert.match(home, /<aside class="wb-nav">/);
  assert.match(home, /href="\/xieshu\/projects\/" aria-current="page"/);
  const shellCss = await fetch(origin + mount + 'shell.css');
  assert.equal(shellCss.status, 200);
  assert.match(shellCss.headers.get('content-type') ?? '', /text\/css/);
  assert.doesNotMatch(home, /id="governance-link"|id="panel-governance"/);
  assert.equal((await fetch(governance)).status, 404);
  assert.doesNotMatch(home, /href="\/xieshu\/experiments\/"/);
  assert.equal((await fetch(origin + mount + 'projects.css')).status, 200);
  assert.equal((await fetch(origin + mount + 'projects.js')).status, 200);
  assert.equal((await fetch(origin + mount + 'injection.js')).status, 200);
  assert.equal((await fetch(origin + mount + 'issue-finalization.js')).status, 200);
  assert.doesNotMatch(home, /id="issue-finalization-card"/);
  const issues = await (await fetch(origin + mount + 'issues')).text();
  assert.match(issues, /id="issue-finalization-card"/);
  assert.match(issues, /id="container-config-note"/);
  assert.doesNotMatch(issues, /id="container-config-link"/);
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
  for (const url of [list, repositories, legacyList, oldDetail, governance])
    assert.equal((await fetch(url)).status, 404);
  await ctx.plugin(ExperimentRecords, { repository: temp, roots: [temp] });
  await ctx.plugin(workbench);
  const combined = await ctx.plugin(projectAdmin, {
    ...config,
  });
  const combinedPage = await (await fetch(origin + mount)).text();
  assert.match(combinedPage, /href="\/xieshu\/experiments\/"/);
  assert.doesNotMatch(combinedPage, /href="\/xieshu\/ci\/"/);
  assert.equal((await fetch(origin + legacy)).status, 200);
  // 组合工作台在同一来源提供真实交付页和项目接入名单。
  assert.equal((await fetch(origin + legacy + 'deliveries')).status, 200);
  assert.deepEqual(await (await fetch(repositories)).json(), [tunnel, pilot]);
  assert.deepEqual(await (await fetch(list)).json(), registered);
  await combined.dispose();
  for (const url of [list, repositories])
    assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(origin + legacy)).status, 200);
});

test('injection accepts only fixed local commands and preserves blocked or failed CLI receipts', async (t) => {
  const { ctx, origin, temp } = await host(t);
  await mkdir(path.join(temp, 'bin'));
  await writeFile(path.join(temp, 'bin/project.mjs'), `
    import { appendFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    appendFileSync('calls', JSON.stringify(args) + '\\n');
    if (args[1] === 'apply') {
      console.log(JSON.stringify({args, expired:true, results:[], blockers:[{reasons:['writer claim']}]}));
      process.exitCode = 1;
    } else console.log(JSON.stringify({args}));
  `);
  await ctx.plugin(projectAdmin, { repository: temp });
  const endpoint = origin + mount + 'api/projects';
  const post = (body, headers = {}) => fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const plan = {action: 'injection-plan', scope: 'project', mode: 'uninstall', repository: tunnel};
  const apply = {...plan, action: 'injection-apply', confirmed: true, planId};
  for (const [headers, status] of [
    [{ Origin: 'null' }, 403],
    [{ Origin: 'http://example.invalid' }, 403],
    [{ 'Content-Type': 'text/plain' }, 415],
  ]) assert.equal((await post(apply, headers)).status, status);
  const wrongHost = await new Promise((resolve, reject) => {
    const req = httpRequest(endpoint, {
      method: 'POST', headers: { Host: 'example.invalid', Origin: origin, 'Content-Type': 'application/json' },
    }, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject);
    req.end(JSON.stringify(apply));
  });
  assert.equal(wrongHost, 403);
  assert.equal((await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(apply),
  })).status, 403);
  const {confirmed, ...unconfirmed} = apply;
  for (const body of [
    unconfirmed, {...apply, confirmed: 'true'}, {...apply, scope: 'all'},
    {...apply, repository: '--user'}, {...apply, mode: '--help'}, {...apply, planId: 'x'},
    {...apply, scope: 'user'}, {action: 'injection-apply', confirmed: true, scope: 'user', mode: 'uninstall'},
  ]) assert.equal((await post(body)).status, 400);
  await assert.rejects(access(path.join(temp, 'calls')), { code: 'ENOENT' });

  const status = {action: 'injection-status', scope: 'project', repository: tunnel};
  const sharedPlan = {action: 'injection-plan', scope: 'user', mode: 'uninstall'};
  const commands = [
    [status, ['injection', 'status', tunnel]],
    [{action: 'injection-status', scope: 'user'}, ['injection', 'status', '--user']],
    [plan, ['injection', 'plan', tunnel, '--uninstall']],
    [sharedPlan, ['injection', 'plan', '--user', '--uninstall']],
    [apply, ['injection', 'apply', tunnel, '--uninstall', '--plan-id', planId]],
    [{...sharedPlan, action: 'injection-apply', confirmed: true, planId},
      ['injection', 'apply', '--user', '--uninstall', '--plan-id', planId]],
  ];
  for (const [body, args] of commands) {
    const response = await post(body);
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.deepEqual(receipt.args, args);
    if (body.action === 'injection-apply') {
      assert.equal(receipt.expired, true);
      assert.deepEqual(receipt.results, []);
      assert.deepEqual(receipt.blockers[0].reasons, ['writer claim']);
    }
  }
  const calls = await readFile(path.join(temp, 'calls'), 'utf8');
  assert.deepEqual(calls.trim().split('\n').map(line => JSON.parse(line)), commands.map(([, args]) => args));
});

test('serves only repository names without creating a registry, and accepts only same-origin reads', async (t) => {
  const { ctx, origin, temp } = await host(t);
  const statePath = path.join(temp, 'projects.sqlite');
  const url = origin + mount + 'api/repositories';
  await ctx.plugin(projectAdmin, { repository: root, statePath });

  const empty = await fetch(url);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), []);
  await assert.rejects(access(statePath), { code: 'ENOENT' });

  seed(statePath);
  const response = await fetch(url, { headers: { Origin: origin } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [tunnel, pilot]);
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(url, { headers: { Origin: 'https://example.invalid' } })).status, 403);
  const post = await fetch(url, { method: 'POST', headers: { Origin: origin } });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});

test('旧 /xieshu/governance/ 路由 308 跳转至治理中心，项目接入与治理中心组合时链接至 Tab 2', async (t) => {
  const { ctx, origin, temp } = await host(t);
  const config = { repository: root, statePath: path.join(temp, 'projects.sqlite') };
  seed(config.statePath);
  const url = origin + '/xieshu/governance/';
  const projectPage = origin + mount;
  const instance = await ctx.plugin(governancePlugin, config);
  assert.equal((await fetch(projectPage)).status, 404);
  const redirectRoot = await fetch(url, { redirect: 'manual' });
  assert.equal(redirectRoot.status, 308);
  assert.equal(redirectRoot.headers.get('location'), '/xieshu/repo-governance/');
  assert.equal((await fetch(url + 'api/governance-dispatch', { method: 'POST', headers: { Origin: origin }, body: '{}' })).status, 405);
  assert.equal((await fetch(url + 'governance.js')).status, 404);
  assert.equal((await fetch(url, { headers: { Origin: 'http://example.invalid' } })).status, 403);

  await ctx.plugin(projectAdmin, config);
  assert.doesNotMatch(await (await fetch(projectPage)).text(), /href="\/xieshu\/governance\/"/);
  assert.doesNotMatch(await (await fetch(projectPage)).text(), /id="governance-link"/);

  const rgInstance = await ctx.plugin(repoGovernancePlugin, config);
  const projectHtml = await (await fetch(projectPage)).text();
  assert.match(projectHtml, /id="governance-link" href="\/xieshu\/repo-governance\/\?tab=docs"/);
  const oldUrl = projectPage + '?tab=governance&repo=test%2Fdsh-tunnel-view';
  const redirect = await fetch(oldUrl, { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), '/xieshu/repo-governance/?tab=docs&repository=test%2Fdsh-tunnel-view');

  await instance.dispose();
  // repoGovernance still mounted -> /xieshu/governance/ stays 308
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 308);
  await rgInstance.dispose();
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 404);
  assert.doesNotMatch(await (await fetch(projectPage)).text(), /id="governance-link"/);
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
    if (process.argv[2] !== 'doctor') process.exit(2);
    writeFileSync('started', process.argv[3]);
    for (let i=0; i<200 && !existsSync('release'); i++) await delay(25);
    if (!existsSync('release')) process.exit(3);
    writeFileSync('done', 'inspected');
    console.log(JSON.stringify({state:'inspected'}));
  `,
  );
  const instance = await ctx.plugin(projectAdmin, { repository: temp });
  const endpoint = origin + mount + 'api/projects';
  const accepted = fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'doctor',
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
    assert.deepEqual(await (await accepted).json(), { state: 'inspected' });
    await disposing;
    assert.equal(await readFile(done, 'utf8'), 'inspected');
    assert.equal((await fetch(endpoint)).status, 404);
  } finally {
    await writeFile(release, '');
  }
});

test('旧文档治理派发与进度查询前端接口已退役，不触发控制端 CLI', async (t) => {
  const { ctx, origin, temp } = await host(t);
  await mkdir(path.join(temp, 'bin'));
  await writeFile(path.join(temp, 'bin/project.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync('calls', JSON.stringify(process.argv.slice(2)) + '\\n');
    console.log('{}');
  `);
  await ctx.plugin(projectAdmin, { repository: temp });
  await ctx.plugin(governancePlugin, { repository: temp });
  const repo = 'example/project';
  assert.equal((await fetch(origin + mount + 'api/governance-dispatch?repository=' + repo)).status, 404);
  assert.equal((await fetch(origin + '/xieshu/governance/api/governance-dispatch?repository=' + repo)).status, 404);
  const baseSha = 'b'.repeat(40);
  const response = await fetch(origin + mount + 'api/projects', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'governance-dispatch', repository: repo, planId, baseSha, confirmed: true }),
  });
  assert.equal(response.status, 400);
  await assert.rejects(readFile(path.join(temp, 'calls'), 'utf8'), { code: 'ENOENT' });
});

test('项目暂停通过工作台 HTTP 写入项目登记，重试返回原回执', async t => {
  const { ctx, temp, origin } = await host(t);
  const statePath = path.join(temp, 'projects.sqlite');
  seed(statePath);
  const control = await liveWorkbenchControl(t, statePath, pilot);
  await ctx.plugin(projectAdmin, { repository: temp, ...control });
  const command = { action: 'pause', repository: pilot, confirmed: true, operationKey: 'pause-project' };
  const submit = () => fetch(origin + mount + 'api/projects', {
    method: 'POST', headers: { Origin: origin, 'content-type': 'application/json' }, body: JSON.stringify(command),
  });
  const first = await submit();
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.equal(result.state, 'paused');
  const store = openProjectStore(statePath);
  try { assert.equal(store.get(pilot).state, 'paused'); } finally { store.close(); }
  assert.deepEqual(await (await submit()).json(), result);
});

test('项目暂停在控制端超时或停机时返回 503 和原操作键，零子进程', async t => {
  await checkUnavailableControl(t, await host(t), projectAdmin, mount + 'api/projects',
    { action: 'pause', confirmed: true, repository: 'test/repo' }, '/v1/projects/pause');
});

async function installFakeGh(temp, fixturePath) {
  const binDir = path.join(temp, 'fake-bin');
  await mkdir(binDir, { recursive: true });
  const ghPath = path.join(binDir, 'gh');
  await writeFile(ghPath, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'api') {
  console.error('unexpected gh args: ' + args.join(' '));
  process.exit(1);
}
const endpoint = args.find(arg => arg.startsWith('repos/'));
const fixtures = JSON.parse(readFileSync(${JSON.stringify(fixturePath)}, 'utf8'));
if (!endpoint || !Object.hasOwn(fixtures, endpoint)) {
  console.error('HTTP 404: ' + args.join(' '));
  process.exit(1);
}
process.stdout.write(JSON.stringify(fixtures[endpoint]));
`);
  await chmod(ghPath, 0o755);
  return binDir;
}

test('项目列表淘汰旧巡检项并精简待处理记录，保留其他阻塞和原登记证据', async t => {
  const {ctx, origin, temp} = await host(t);
  const statePath = path.join(temp, 'projects.sqlite');
  seed(statePath);
  const store = openProjectStore(statePath);
  t.after(() => store.close());
  const blocked = {name: '项目接入', status: 'blocked', detail: '目标分支 workflow 内容已变化'};
  const daemon = {name: 'xieshu-daemon', status: 'unknown', blocking: false};
  const checkedAt = new Date().toISOString();
  store.put({...store.get(pilot), temporalAddress: 'legacy', health: {checkedAt, checks: [
    {name: 'Temporal', status: 'unknown'}, blocked,
  ]}});
  store.put({...store.get(tunnel), health: {checkedAt, checks: [daemon]}});
  const task = {workflowId: 'sample', type: 'issueTaskIntake', state: 'reserved'};
  store.putOperation(pilot, {...task, id: 'sample', address: 'legacy',
    intakeRequest: {body: 'x'.repeat(2 * 1024 * 1024)}});
  await ctx.plugin(projectAdmin, {repository: root, statePath});
  const response = await fetch(origin + mount + 'api/projects');
  assert.equal(response.status, 200);
  const [current, old] = await response.json();
  assert.equal(current.stale, false);
  assert.deepEqual(current.project.health.checks, [daemon]);
  assert.equal(old.stale, true);
  assert.deepEqual(old.project.health.checks, [blocked]);
  assert.equal('temporalAddress' in old.project, false);
  assert.deepEqual(old.outstanding, [task]);
  assert.deepEqual(old.resourceCheck,{live:0,terminal:0,unmatched:1});
  assert.deepEqual(old.plans, [{id: planId, kind: 'onboard'}]);
  assert.equal(store.get(pilot).health.checks.length, 2);
  assert.equal(store.operation(pilot, 'sample').intakeRequest.body.length, 2 * 1024 * 1024);
});

test('基础项目可从页面接入和恢复，不允许单 PR 项目绕过凭证或提交半组控制仓参数', async t => {
  const {ctx, origin, temp} = await host(t);
  const statePath = path.join(temp, 'projects.sqlite');
  const fixturePath = path.join(temp, 'gh.json');
  const binDir = await installFakeGh(temp, fixturePath);
  const repository = 'example/basic';
  await writeFile(fixturePath, JSON.stringify({
    ['repos/' + repository]: {id: 17, full_name: repository},
    ['repos/' + repository + '/git/ref/heads/main']: {ref: 'refs/heads/main', object: {type: 'commit', sha: 'b'.repeat(40)}},
  }));
  const previous = process.env.PATH;
  process.env.PATH = binDir + ':' + previous;
  t.after(() => { process.env.PATH = previous; });
  seed(statePath);
  await ctx.plugin(projectAdmin, {repository: root, statePath});
  const post = body => fetch(origin + mount + 'api/projects', {
    method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'},
    body: JSON.stringify({repository, ...body}),
  });
  const draft = {action: 'onboard', baseBranch: 'main'};
  assert.equal((await post({...draft, controlBranch: 'main'})).status, 400);
  const plan = await (await post(draft)).json();
  assert.deepEqual(plan.profile, {repository, baseBranch: 'main'});
  const apply = await post({action: 'apply', planId: plan.id, confirmed: true});
  assert.equal((await apply.json()).state, 'active');
  const store = openProjectStore(statePath);
  t.after(() => store.close());
  store.put({...store.get(repository), state: 'paused'});
  const verify = {action: 'verify', basic: true, confirmed: true};
  assert.equal((await post({...verify, pr: 1})).status, 400);
  assert.equal((await post({...verify, confirmed: false})).status, 400);
  assert.equal((await post({...verify, repository: pilot})).status, 422);
  assert.equal((await post({...verify, repository: pilot, basic: false})).status, 400);
  const resumed = await (await post(verify)).json();
  assert.equal(resumed.state, 'active');
  assert.equal('profilePath' in resumed, false);
  assert.equal(store.get(repository).state, 'active');
});

test('AC1-AC3: 工单定稿只读接口支持未接入预览、三态差异和剥离宿主会话回读', async t => {
  const { ctx, origin, temp } = await host(t);
  const fixturePath = path.join(temp, 'gh-fixtures.json');
  const binDir = await installFakeGh(temp, fixturePath);
  const previousPath = process.env.PATH;
  const previousSession = process.env.ORCA_AGENT_SESSION_ID;
  const boundSession = '11111111-1111-4111-8111-111111111111';
  process.env.PATH = `${binDir}:${previousPath ?? ''}`;
  process.env.ORCA_AGENT_SESSION_ID = boundSession;
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousSession === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
    else process.env.ORCA_AGENT_SESSION_ID = previousSession;
  });

  const unregisteredRepo = 'unregistered/preview-only';
  const managedRepo = 'example/finalization';
  const readyBody = '## 目标\n完成只读区\n## 范围\n项目接入页\n## 验收条件\n- AC1: 展示预览结果';
  const incompleteBody = '## 目标\n缺少验收条件\n## 范围\n项目接入页';
  const changedBody = '## 目标\n完成只读区\n## 范围\n项目接入页\n## 验收条件\n- AC1: 展示预览与差异结果';
  const issuePayload = (repo, number, title, body) => ({
    number, state: 'open', title,
    html_url: `https://github.com/${repo}/issues/${number}`,
    body,
  });
  await writeFile(fixturePath, JSON.stringify({
    [`repos/${unregisteredRepo}/issues/17`]: issuePayload(unregisteredRepo, 17, 'Ready issue', readyBody),
    [`repos/${unregisteredRepo}/issues/18`]: issuePayload(unregisteredRepo, 18, 'Incomplete issue', incompleteBody),
    [`repos/${managedRepo}/issues/21`]: issuePayload(managedRepo, 21, 'Managed issue', readyBody),
  }));

  const statePath = path.join(temp, 'uncreated-registry.sqlite');
  await ctx.plugin(projectAdmin, { repository: root, statePath });
  const endpoint = origin + mount + 'api/projects';
  const post = (body) => fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  // AC1: 未接入仓库预览返回与 bin/project.mjs issue-preview 一致的 ready / needs-attention 结构，且不创建登记库。
  for (const [issue, expectedStatus] of [[17, 'ready'], [18, 'needs-attention']]) {
    const response = await post({ action: 'issue-preview', repository: unregisteredRepo, issue });
    assert.equal(response.status, 200);
    const actual = await response.json();
    assert.equal(actual.status, expectedStatus);
    const { stdout } = await execFileAsync(process.execPath, [
      path.join(root, 'bin/project.mjs'), 'issue-preview', unregisteredRepo, String(issue),
    ], { cwd: root, env: { ...process.env, XIESHU_PROJECT_STATE: statePath } });
    assert.deepEqual(actual, JSON.parse(stdout));
  }
  await assert.rejects(access(statePath), { code: 'ENOENT' });

  // AC3 (无决定) + AC2 (未批准): 尚无定稿决定时 readback 返回 null，diff 返回 unapproved。
  const emptyReadback = await post({ action: 'issue-readback', repository: managedRepo, issue: 21 });
  assert.equal(emptyReadback.status, 200);
  assert.equal(await emptyReadback.json(), null);

  const unapprovedDiff = await post({ action: 'issue-diff', repository: managedRepo, issue: 21 });
  assert.equal(unapprovedDiff.status, 200);
  const unapproved = await unapprovedDiff.json();
  assert.equal(unapproved.status, 'unapproved');
  assert.equal(unapproved.current.status, 'ready');

  // 写入项目登记、绑定会话线程并批准当前版本。
  const store = openProjectStore(statePath);
  try {
    store.put({
      profile: { repository: managedRepo, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md'] },
      state: 'active',
      receipts: [],
    });
    store.putCommunicationThread({
      threadId: issueTaskId(managedRepo, 21),
      repository: managedRepo,
      issue: 21,
      task: null,
      sessionId: boundSession,
      boundAt: '2026-12-01T00:00:00.000Z',
      readSequence: 0,
    });
  } finally {
    store.close();
  }
  const approved = await approveIssue(managedRepo, 21, unapproved.current.card.revision, 'decision-419-v1', {
    filename: statePath,
    request: async () => issuePayload(managedRepo, 21, 'Managed issue', readyBody),
  });

  // 对照：直接运行 CLI 且带宿主 ORCA_AGENT_SESSION_ID 会附带 conversation 字段。
  const directCli = await execFileAsync(process.execPath, [
    path.join(root, 'bin/project.mjs'), 'issue-readback', managedRepo, '21',
  ], { cwd: root, env: { ...process.env, XIESHU_PROJECT_STATE: statePath } });
  assert.ok('conversation' in JSON.parse(directCli.stdout));

  // AC3 (有决定且剥离宿主会话): 工作台回读返回 decisionId、revision、card，绝不附带 conversation。
  const decidedReadback = await post({ action: 'issue-readback', repository: managedRepo, issue: 21 });
  assert.equal(decidedReadback.status, 200);
  const readback = await decidedReadback.json();
  assert.equal(readback.decisionId, approved.decisionId);
  assert.equal(readback.revision, approved.revision);
  assert.deepEqual(readback.card, approved.card);
  assert.equal('conversation' in readback, false);

  // AC2 (已批准未变): diff 返回 matches。
  const matchedDiff = await post({ action: 'issue-diff', repository: managedRepo, issue: 21 });
  assert.equal(matchedDiff.status, 200);
  const matched = await matchedDiff.json();
  assert.equal(matched.status, 'matches');
  assert.deepEqual(matched.differences, []);

  // AC2 (已批准后正文改动): diff 返回 changed 与逐字段差异。
  await writeFile(fixturePath, JSON.stringify({
    [`repos/${managedRepo}/issues/21`]: issuePayload(managedRepo, 21, 'Managed issue', changedBody),
  }));
  const changedDiff = await post({ action: 'issue-diff', repository: managedRepo, issue: 21 });
  assert.equal(changedDiff.status, 200);
  const changed = await changedDiff.json();
  assert.equal(changed.status, 'changed');
  assert.ok(changed.differences.some(row =>
    row.field === 'acceptanceItems.AC1'
    && row.approved === '展示预览结果'
    && row.current === '展示预览与差异结果'));
});

test('AC4: 项目列表返回 issuePolicy 与 admission.requireApprovedRevision 生效值和来源，容器配置链接跟随装配状态', async t => {
  const { ctx, origin, temp } = await host(t);
  const statePath = path.join(temp, 'admission.sqlite');
  const defaultRepo = 'test/default-policy';
  const store = openProjectStore(statePath);
  try {
    store.put({
      profile: { repository: pilot, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md'] },
      state: 'active',
      issuePolicy: 'required',
      receipts: [],
    });
    store.put({
      profile: {
        repository: tunnel, baseBranch: 'main', workflow: 'ci.yml', job: 'checks',
        allowedPaths: ['README.md'], issueAdmission: 'required',
      },
      state: 'active',
      receipts: [],
    });
    store.put({
      profile: { repository: defaultRepo, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md'] },
      state: 'active',
      receipts: [],
    });
  } finally {
    store.close();
  }
  await setSetting('admission.requireApprovedRevision', true, {
    filename: statePath, repository: pilot, containerId: 'single-pr-default',
  });
  await setSetting('admission.requireApprovedRevision', true, {
    filename: statePath, repository: tunnel,
  });

  await ctx.plugin(projectAdmin, { repository: root, statePath });
  const rows = await (await fetch(origin + mount + 'api/projects')).json();
  const byRepo = new Map(rows.map(row => [row.project.profile.repository, row.admission]));
  assert.deepEqual(byRepo.get(pilot), {
    issuePolicy: { value: 'required', source: 'project' },
    requireApprovedRevision: { value: true, source: 'container' },
  });
  assert.deepEqual(byRepo.get(tunnel), {
    issuePolicy: { value: 'required', source: 'profile' },
    requireApprovedRevision: { value: true, source: 'project' },
  });
  assert.deepEqual(byRepo.get(defaultRepo), {
    issuePolicy: { value: 'off', source: 'default' },
    requireApprovedRevision: { value: false, source: 'default' },
  });

  const standalonePage = await (await fetch(origin + mount + 'issues')).text();
  assert.doesNotMatch(standalonePage, /id="container-config-link"/);
  assert.match(standalonePage, /id="container-config-note"/);
  // 排除项守卫：页面不出现第二个修订准入开关或定稿批准写操作。
  assert.doesNotMatch(standalonePage, /type="checkbox"|issue-approve|issue-policy-save/);

  const configFiber = await ctx.plugin(containerConfig, {});
  const linkedPage = await (await fetch(origin + mount + 'issues')).text();
  assert.match(linkedPage, /id="container-config-link"[^>]*href="\/xieshu\/config\/"/);
  await configFiber.dispose();
  assert.doesNotMatch(await (await fetch(origin + mount + 'issues')).text(), /id="container-config-link"/);
});

test('AC5: 工单只读查询在工单号非正整数、仓库格式非法或含额外字段时返回 400 且不调用 CLI', async t => {
  const { ctx, origin, temp } = await host(t);
  await mkdir(path.join(temp, 'bin'));
  await writeFile(path.join(temp, 'bin/project.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync('calls', JSON.stringify(process.argv.slice(2)) + '\\n');
    console.log(JSON.stringify({ ok: true }));
  `);
  await ctx.plugin(projectAdmin, { repository: temp });
  const endpoint = origin + mount + 'api/projects';
  const post = (body) => fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  for (const action of ['issue-preview', 'issue-diff', 'issue-readback']) {
    for (const issue of [0, -1, 1.5, '17', '', null, undefined, true, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await post({ action, repository: tunnel, issue })).status, 400, `${action} issue=${String(issue)}`);
    }
    for (const repository of [
      '', 'invalid-repo', '../bad/repo', 'a/b/c', '--help', null, undefined, 123,
      'owner/.', 'owner/..', 'owner/a..b', 'owner-/repo', '-owner/repo', 'a'.repeat(40) + '/repo',
    ]) {
      assert.equal((await post({ action, repository, issue: 17 })).status, 400, `${action} repo=${String(repository)}`);
    }
    assert.equal((await post({ action, repository: tunnel, issue: 17, extra: true })).status, 400);
  }
  await assert.rejects(access(path.join(temp, 'calls')), { code: 'ENOENT' });

  // 39 字符合法 GitHub owner 必须放行至对应只读 CLI 命令。
  const longOwnerRepo = 'a'.repeat(39) + '/repo';
  const ok = await post({ action: 'issue-preview', repository: longOwnerRepo, issue: 17 });
  assert.equal(ok.status, 200);
  const calls = await readFile(path.join(temp, 'calls'), 'utf8');
  assert.deepEqual(calls.trim().split('\n').map(line => JSON.parse(line)), [['issue-preview', longOwnerRepo, '17']]);
});

test('工作台按登记项目列出工单，确认决定复用原键，版本变化拒绝旧预览', async t => {
  const {ctx,origin,temp} = await host(t);
  const statePath = path.join(temp,'registry.sqlite');
  seed(statePath);
  const fixtures = path.join(temp,'github.json');
  const oldPath = process.env.PATH;
  process.env.PATH = await installFakeGh(temp,fixtures) + ':' + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  const issue = {number:17,title:'项目页',state:'open',html_url:'https://github.com/' + pilot + '/issues/17',
    body:'## 目标\n核对业务入口\n## 范围\n项目页面\n## 验收条件\n- 页面通过验收'};
  const save = () => writeFile(fixtures,JSON.stringify({
    ['repos/'+pilot+'/issues/17']:issue,
    ['repos/'+pilot+'/issues?state=all&sort=updated&per_page=50&page=1']:[{number:17,pr:false},{number:18,pr:true}],
  }));
  await save();
  await ctx.plugin(projectAdmin,{repository:root,statePath});
  const post = data => fetch(origin + mount + 'api/projects',{method:'POST',headers:{origin,'content-type':'application/json'},
    body:JSON.stringify({repository:pilot,...data})});
  assert.deepEqual(await (await post({action:'issue-list',page:1})).json(),{issues:[{number:17,pr:false}],more:false});
  assert.equal((await post({action:'issue-list',page:-1})).status,400);
  const preview = await (await post({action:'issue-preview',issue:17})).json();
  assert.equal(preview.status,'ready');
  const decision = {action:'confirm-revision',issue:17,revision:preview.card.revision,operationKey:crypto.randomUUID()};
  assert.equal((await post(decision)).status,400);
  decision.confirmed = true;
  const receipt = {decisionId:decision.operationKey,revision:decision.revision};
  assert.deepEqual(await (await post(decision)).json(),receipt);
  assert.deepEqual(await (await post(decision)).json(),receipt);
  issue.title = '新的目标';
  await save();
  assert.equal((await post({...decision,operationKey:crypto.randomUUID()})).status,422);
  assert.equal((await post({...decision,repository:'other/demo'})).status,400);
});
