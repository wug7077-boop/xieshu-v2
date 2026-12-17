import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as projectAdmin from '@xieshu-v2/project-admin';
import { openProjectStore } from '../src/control/project-store.mjs';
import * as ciPanorama from '@xieshu-v2/ci-panorama';

function fakeGhRunner({ repository = 'example/repo', workflows = [] } = {}) {
  // 任意 owner/name 仓库都可读：添加未预置的新仓库时同样能通过验证。
  const repoMeta = (name) => ({
    full_name: name,
    name: name.split('/')[1],
    default_branch: 'main',
    html_url: 'https://github.com/' + name,
    description: null,
  });
  return async (endpoint) => {
    const meta = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(endpoint);
    if (meta) return repoMeta(meta[1]);
    const wfList = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/workflows$/.exec(endpoint);
    if (wfList) return { workflows: wfList[1] === repository ? workflows : [] };
    const list = new RegExp(`repos/[^/]+/[^/]+/actions/workflows/(\\d+)/runs\\?per_page=100`);
    const listed = list.exec(endpoint);
    if (listed) {
      const workflow = workflows.find((w) => String(w.id) === listed[1]) ?? workflows[0];
      return {
        total_count: workflow.__runs.length,
        workflow_runs: workflow.__runs,
      };
    }
    const oldest = /runs\?per_page=1&page=(\d+)$/.exec(endpoint);
    if (oldest) {
      const workflow = workflows.find((w) => new RegExp(`workflows/${w.id}/`).test(endpoint)) ?? workflows[0];
      const all = [...workflow.__runs].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      // 倒序列表的第 page 页首条 = 升序数组的倒数第 page 条。
      const index = all.length - Number(oldest[1]);
      return { workflow_runs: all.length ? [all[index]] : [] };
    }
    throw new Error('意外端点 ' + endpoint);
  };
}

const runs = [
  {
    id: 2, run_number: 2, event: 'pull_request', status: 'completed', conclusion: 'success',
    head_branch: 'feat/x', head_sha: 'b'.repeat(40), created_at: '2026-11-23T04:00:00Z',
    html_url: 'https://github.com/example/repo/actions/runs/2', display_title: 'ok',
  },
  {
    id: 1, run_number: 1, event: 'push', status: 'completed', conclusion: 'failure',
    head_branch: 'main', head_sha: 'a'.repeat(40), created_at: '2026-11-21T03:09:36Z',
    html_url: 'https://github.com/example/repo/actions/runs/1', display_title: 'broken',
  },
];

const workflows = [
  { id: 7, name: 'Checks', path: '.github/workflows/check.yml', state: 'active', __runs: runs },
];

test('CI panorama serves pages and APIs, manages the project list, and releases routes on unload', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-ci-panorama-test-'));
  const stateFile = path.join(dir, 'state', 'ci-projects.json');
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const origin = ctx.webServer.getOrigin();
  const url = origin + '/xieshu/ci/';
  assert.equal((await fetch(url)).status, 404);
  const ui = await ctx.plugin(ciPanorama, {
    projects: [{
      repository: 'example/repo',
      role: '产品仓',
      workflowNotes: {
        '.github/workflows/check.yml': {
          summary: 'PR 门禁：架构检查 + 全量测试。',
          items: ['check:architecture', 'npm test'],
        },
      },
    }],
    stateFile,
    cacheTtlSeconds: 0,
    ghRunner: fakeGhRunner({ workflows }),
  });
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  const pageBody = await page.text();
  assert.match(pageBody, /<aside class="wb-nav">/);
  assert.match(pageBody, /href="\/xieshu\/ci\/" aria-current="page"/);
  const shellCss = await fetch(url + 'shell.css');
  assert.equal(shellCss.status, 200);
  assert.match(shellCss.headers.get('content-type') ?? '', /text\/css/);
  assert.equal((await fetch(url + 'colors.css')).status, 200);
  assert.equal((await fetch(url + 'styles.css')).status, 200);
  assert.equal((await fetch(url + 'ci.js')).status, 200);
  assert.equal(
    (await fetch(origin + '/xieshu/ci', { redirect: 'manual' })).status,
    308,
  );

  const overview = await (await fetch(url + 'api/overview')).json();
  assert.equal(overview.projects.length, 1);
  const [project] = overview.projects;
  assert.equal(project.repository, 'example/repo');
  assert.equal(project.role, '产品仓');
  assert.equal(project.error, null);
  assert.equal(project.totalRuns, 2);
  assert.equal(project.workflows.length, 1);
  assert.equal(project.workflows[0].byConclusion.success, 1);
  // 配置的 workflow 职责说明按路径透传到概览。
  assert.deepEqual(project.workflows[0].note, {
    summary: 'PR 门禁：架构检查 + 全量测试。',
    items: ['check:architecture', 'npm test'],
  });
  assert.equal(project.recentFailures.length, 1);

  assert.equal((await fetch(url + 'api/overview', { method: 'POST' })).status, 405);

  // 跨站页面读不到响应，但会驱动刷新消耗 GitHub 额度，直接拒绝；
  // 同源页面与不带该头的无头客户端照常放行。
  assert.equal(
    (await fetch(url + 'api/overview', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status,
    403,
  );
  assert.equal(
    (await fetch(url + 'api/overview', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status,
    200,
  );

  // 添加项目：先验证可读，再写入清单与状态文件。
  const added = await fetch(url + 'api/projects', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repository: 'example/other', role: '验证仓' }),
  });
  assert.equal(added.status, 201);
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(
    saved.projects.map((item) => item.repository),
    ['example/repo', 'example/other'],
  );
  assert.equal(saved.projects[1].role, '验证仓');

  const duplicate = await fetch(url + 'api/projects', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repository: 'example/other' }),
  });
  assert.equal(duplicate.status, 409);
  const malformed = await fetch(url + 'api/projects', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repository: 'not a repo' }),
  });
  assert.equal(malformed.status, 400);

  const removed = await fetch(url + 'api/projects?repo=' + encodeURIComponent('example/other'), {
    method: 'DELETE',
    headers: { Origin: origin },
  });
  assert.equal(removed.status, 200);
  const missing = await fetch(url + 'api/projects?repo=' + encodeURIComponent('example/none'), {
    method: 'DELETE',
    headers: { Origin: origin },
  });
  assert.equal(missing.status, 404);

  await ui.dispose();
  assert.equal((await fetch(url)).status, 404);
  const restored = await ctx.plugin(ciPanorama, {
    projects: [{
      repository: 'example/repo',
      workflowNotes: {
        '.github/workflows/check.yml': {
          summary: '配置更新后的说明',
          items: ['重新装配即生效'],
        },
      },
    }],
    stateFile,
    cacheTtlSeconds: 0,
    ghRunner: fakeGhRunner({ workflows }),
  });
  // 成员资格以状态文件为准：删除的项目不会随重启回来。
  const after = await (await fetch(url + 'api/projects')).json();
  assert.deepEqual(
    after.projects.map((item) => item.repository),
    ['example/repo'],
  );
  // 职责说明跟随配置更新，不被状态文件里的旧副本冻结。
  const refreshed = await (await fetch(url + 'api/overview')).json();
  assert.deepEqual(refreshed.projects[0].workflows[0].note, {
    summary: '配置更新后的说明',
    items: ['重新装配即生效'],
  });
  // Keep the plugin's own list separate from live project registrations.
  const statePath = path.join(dir, 'registration.sqlite');
  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository: 'example/managed', baseBranch: 'main' }, state: 'active', receipts: [] });
  } finally {
    store.close();
  }
  const admin = await ctx.plugin(projectAdmin, { repository: path.resolve(import.meta.dirname, '..'), statePath });
  const current = async () => (await (await fetch(url + 'api/overview')).json()).projects;
  const managed = (await current()).find(item => item.repository === 'example/managed');
  assert.equal(managed?.registered, true);
  assert.equal(managed.error, null);
  await admin.dispose();
  assert.deepEqual((await current()).map(item => item.repository), ['example/repo']);
  await restored.dispose();
});

test('a repository the runner cannot read surfaces as an error row, not a failed request', async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const origin = ctx.webServer.getOrigin();
  const url = origin + '/xieshu/ci/';
  await ctx.plugin(ciPanorama, {
    projects: [{ repository: 'example/broken' }],
    ghRunner: async () => {
      throw Object.assign(new Error('Not Found'), {
        stderr: '{"message":"Not Found","documentation_url":"https://docs.github.com/rest"}',
      });
    },
  });
  const overview = await (await fetch(url + 'api/overview')).json();
  assert.equal(overview.projects.length, 1);
  assert.equal(overview.projects[0].error, 'Not Found');
  assert.equal(overview.projects[0].repository, 'example/broken');
});
