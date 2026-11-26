import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
