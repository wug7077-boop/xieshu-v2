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
import * as projectAdmin from '@xieshu-v2/project-admin';
import { hookRuntimeDetail, itemLabel } from '../packages/project-admin/client/injection.js';
import { openProjectStore } from '../src/control/project-store.mjs';

test('用户级注入清单和仅含 ID 的回执都能显示启动器、授权和通信事件名称', () => {
  assert.equal(itemLabel({id: 'hook-launcher'}), '用户级 Hook 启动器');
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
  assert.match(home, /项目接入/);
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

test('治理独立装配，组合时保留项目链接，卸载后可从原登记恢复', async (t) => {
  const { ctx, origin, temp } = await host(t);
  const config = { repository: root, statePath: path.join(temp, 'projects.sqlite') };
  seed(config.statePath);
  const url = origin + '/xieshu/governance/';
  const projectPage = origin + mount;
  const instance = await ctx.plugin(governancePlugin, config);
  assert.equal((await fetch(projectPage)).status, 404);
  const page = await (await fetch(url)).text();
  assert.match(page, /href="\/xieshu\/governance\/" aria-current="page"/);
  assert.match(page, /id="dispatch-governance"/);
  assert.match(page, /<summary>文档治理全景图<\/summary>/);
  assert.match(page, /&lt;feature-slug&gt;/);
  assert.match(page, /research\/&lt;主题&gt;\.md/);
  const prompt = /<pre id="governance-prompt"[^>]*>([\s\S]*?)<\/pre>/.exec(page)[1];
  assert.match(prompt, /&lt;!-- xieshu:governance:start --&gt;/);
  assert.match(prompt, /### 证据引用/);
  assert.match(prompt, /&lt;!-- xieshu:governance:end --&gt;/);
  assert.doesNotMatch(page, /href="\/xieshu\/projects\/"/);
  for (const asset of ['shell.css', 'governance.css', 'governance.js'])
    assert.equal((await fetch(url + asset)).status, 200);
  const projects = async () => (await (await fetch(url + 'api/projects')).json()).map(row => row.project.profile.repository);
  assert.deepEqual(await projects(), [tunnel, pilot]);
  const dispatch = url + 'api/governance-dispatch';
  assert.equal(await (await fetch(dispatch + '?repository=' + tunnel)).json(), null);
  assert.equal((await fetch(url + 'api/governance?repository=example/unknown')).status, 422);
  const body = {action:'governance-dispatch', repository:tunnel, planId,baseSha:'b'.repeat(40)};
  const post = (source, data) => fetch(dispatch, {method:'POST',
    headers:{Origin:source, 'Content-Type':'application/json'}, body:JSON.stringify(data)});
  assert.equal((await post(origin, body)).status, 400);
  assert.equal((await post('http://example.invalid', {...body,confirmed:true})).status, 403);

  await ctx.plugin(projectAdmin, config);
  assert.match(await (await fetch(projectPage)).text(), /id="governance-link"/);
  const oldUrl = projectPage + '?tab=governance&repo=test%2Fdsh-tunnel-view';
  const redirect = await fetch(oldUrl, {redirect:'manual'});
  assert.equal(redirect.headers.get('location'), '/xieshu/governance/?repo=test%2Fdsh-tunnel-view');
  await instance.dispose();
  assert.equal((await fetch(url)).status, 404);
  assert.doesNotMatch(await (await fetch(projectPage)).text(), /id="governance-link"/);
  await ctx.plugin(governancePlugin, config);
  assert.deepEqual(await projects(), [tunnel, pilot]);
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

test('治理进度查询只回读，旧派发入口按原仓库、计划和基线转交一次', async (t) => {
  const { ctx, origin, temp } = await host(t);
  await mkdir(path.join(temp, 'bin'));
  await writeFile(path.join(temp, 'bin/project.mjs'), `
    import { appendFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    appendFileSync('calls', JSON.stringify(args) + '\\n');
    console.log(JSON.stringify({running:true, args}));
  `);
  await ctx.plugin(projectAdmin, { repository: temp });
  await ctx.plugin(governancePlugin, { repository: temp });
  const repo = 'example/project';
  const progress = origin + mount + 'api/governance-dispatch?repository=' + repo;
  assert.deepEqual((await (await fetch(progress)).json()).args, ['governance-progress', repo]);
  const baseSha = 'b'.repeat(40);
  const response = await fetch(origin + mount + 'api/projects', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action:'governance-dispatch', repository:repo, planId, baseSha, confirmed:true }),
  });
  assert.equal(response.status, 200);
  const expected = ['governance-dispatch', repo, planId, baseSha];
  assert.deepEqual((await response.json()).args, expected);
  const calls = await readFile(path.join(temp, 'calls'), 'utf8');
  assert.deepEqual(calls.trim().split('\n').map(line => JSON.parse(line)), [['governance-progress', repo], expected]);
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
