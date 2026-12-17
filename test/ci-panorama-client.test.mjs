import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// 极简页面桩：只实现 CI 全景脚本用到的部分，让 renderAll/load 在 Node 里真实执行。
async function mount() {
  const script = await readFile(new URL('../packages/ci-panorama/client/ci.js', import.meta.url), 'utf8');
  const elements = new Map();
  const listeners = new Map();
  const el = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, innerHTML: '', textContent: '', hidden: false, value: '', disabled: false,
        dataset: {}, style: {}, checked: false,
        classList: { add() {}, contains: () => false },
        addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, reset() {},
      });
    }
    return elements.get(id);
  };
  const document = {
    hidden: false,
    getElementById: el,
    addEventListener(name, listener) { listeners.set(name, listener); },
    createElement: tag => ({
      tag, style: {}, dataset: {}, classList: { add() {} },
      addEventListener() {}, appendChild() {}, querySelectorAll: () => [],
    }),
  };
  const fetchCalls = [];
  let responses = [];
  const context = {
    document,
    URL,
    URLSearchParams,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    confirm: () => true,
    setInterval: () => 0,
    clearInterval: () => {},
    location: { href: 'http://127.0.0.1/xieshu/ci/' },
    fetch: async url => {
      fetchCalls.push(url);
      const next = responses.shift();
      if (!next) throw new Error('缺少预设响应');
      return typeof next === 'function' ? next() : next;
    },
  };
  context.window = context;
  runInNewContext(script, context);
  const flush = async () => {
    for (let round = 0; round < 8; round += 1) await new Promise(resolve => setImmediate(resolve));
  };
  return {
    context, el, fetchCalls,
    queue: (...items) => { responses.push(...items); },
    json: body => ({ ok: true, status: 200, json: async () => structuredClone(body) }),
    flush,
  };
}

test('单个项目缺数组字段时只降级该块，不拖垮整页渲染', async () => {
  const page = await mount();
  page.queue(page.json({
    fetchedAt: '2026-12-14T00:00:00Z',
    projects: [
      { repository: 'acme/broken', workflows: null, timeline: 'oops', recentFailures: undefined, totalRuns: 3 },
      {
        repository: 'acme/ok', totalRuns: 5,
        workflows: [{
          name: 'CI', path: '.github/workflows/ci.yml', events: ['push'], colorIndex: 0,
          total: 5, windowSize: 5, windowExact: true, byConclusion: { success: 5 }, failures: [],
          note: null, firstRunAt: '2026-12-01T00:00:00Z', lastRunAt: '2026-12-02T00:00:00Z',
        }],
        timeline: [{ kind: 'latest', time: '2026-12-02T00:00:00Z', text: '最近运行' }],
        recentFailures: [],
      },
    ],
  }));
  await page.context.load();
  const html = page.el('projects').innerHTML;
  assert.match(html, /acme\/broken/);
  assert.match(html, /acme\/ok/);
  assert.match(html, /没有启用中的 workflow/);
  assert.equal(page.el('poll-status').textContent, '');
});

test('清单变更后排队补一轮刷新，不会被在途的旧响应覆盖', async () => {
  const page = await mount();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  page.queue(async () => {
    await gate;
    return page.json({
      fetchedAt: 'T1',
      projects: [{ repository: 'acme/old', workflows: [], timeline: [], recentFailures: [] }],
    });
  });
  page.queue(page.json({
    fetchedAt: 'T2',
    projects: [{ repository: 'acme/new', workflows: [], timeline: [], recentFailures: [] }],
  }));
  const inFlight = page.context.load();
  await page.context.load(true);
  release();
  await inFlight;
  await page.flush();
  const html = page.el('projects').innerHTML;
  assert.match(html, /acme\/new/);
  assert.ok(!html.includes('acme/old'));
});

test('失败记录与时间线只渲染 http(s) 链接', async () => {
  const page = await mount();
  page.queue(page.json({
    fetchedAt: 'T',
    projects: [{
      repository: 'acme/links', totalRuns: 2, htmlUrl: 'javascript:alert(3)',
      workflows: [{
        name: 'CI', path: '.github/workflows/ci.yml', events: 'push', colorIndex: 0,
        total: 2, windowSize: 2, windowExact: true, byConclusion: { failure: 2 },
        failures: [{ branch: 'main' }], note: null,
      }],
      timeline: [
        { kind: 'latest', time: '2026-12-02T00:00:00Z', text: '最近运行', url: 'javascript:alert(1)' },
        { kind: 'first-run', time: '2026-12-01T00:00:00Z', text: '首次运行', url: 'https://example.com/run/1' },
      ],
      recentFailures: [
        { createdAt: '2026-12-02T00:00:00Z', branch: 'main', workflowName: 'CI', url: 'javascript:alert(2)' },
        { createdAt: '2026-12-02T01:00:00Z', branch: 'main', workflowName: 'CI', url: 'https://example.com/run/2' },
      ],
    }],
  }));
  await page.context.load();
  const html = page.el('projects').innerHTML;
  assert.ok(!html.includes('javascript:'));
  assert.ok(!html.includes('#/actions'));
  assert.match(html, /https:\/\/example\.com\/run\/1/);
  assert.match(html, /https:\/\/example\.com\/run\/2/);
  assert.match(html, /Run ↗/);
});

test('仓库读取失败时标清统计范围，同分支后续成功不充当原候选的重跑凭证', async () => {
  const page = await mount();
  page.queue(page.json({projects: [
    {repository:'acme/read', totalRuns:2, recentFailures:[{branch:'main',fixed:true}]},
    {repository:'acme/unread', error:'暂不可用'},
  ]}));
  await page.context.load();
  assert.match(page.el('summary').textContent, /已读取 1 个项目、2 次运行 · 1 个读取失败/);
  assert.match(page.el('projects').innerHTML, /同分支后续运行成功/);
  assert.doesNotMatch(page.el('projects').innerHTML, /已重跑通过/);
});
