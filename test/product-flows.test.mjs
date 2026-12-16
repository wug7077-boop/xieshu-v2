import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const generator = fileURLToPath(new URL('../bin/product-flows.mjs', import.meta.url));
const repository = 'example/flow-tests';
const sha = 'a'.repeat(40);
const run = '123-2';

async function generate(t, keys, verdict = 'passed', archiveRun = run) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-doc-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const file = path.join(temp, 'manifest.json');
  const out = path.join(temp, 'product-flows.md');
  await writeFile(file, JSON.stringify({
    status: 'passed',
    revisions: {candidate: sha},
    repositoryUrl: 'https://github.com/' + repository,
    actionsUrl: 'https://github.com/' + repository + '/actions/runs/123/attempts/2',
    scenarioSet: keys,
    sides: {candidate: {
      status: 'passed',
      commit: sha,
      scenarios: Object.fromEntries(keys.map(scenario => [scenario, {scenario, verdict}])),
    }},
  }));
  await exec(process.execPath, [generator, '--manifest', file, '--repository', repository, '--run', archiveRun, '--out', out]);
  return readFile(out, 'utf8');
}

test('流程表来自本轮通过证据并按场景编号排序，两项债务各自成行', async t => {
  const markdown = await generate(t, ['slice-pr-combined', 'slice-pr-split-repair', 'publish-green', 'slice-pr-split']);
  assert.deepEqual([...markdown.matchAll(/^\| (S\d{2}[a-z]?) \|/gm)].map(match => match[1]),
    ['S01', 'S14a', 'S14b', 'S15']);
  assert.match(markdown, /3 个主编号、4 个可执行场景均通过/);
  assert.match(markdown, /\| 额外会话阻塞候选读取 \|/);
  assert.match(markdown, /\| 多切片任务的 lead 接管 \|/);
  assert.ok(markdown.includes('/runs/' + sha + '/' + run + '/manifest.json'));
  assert.ok(markdown.includes('/blob/experiment-history/docs/reference/product-flows.md'));
});

test('缺少通过证据、场景说明或匹配轮次时拒绝生成完成表', async t => {
  await assert.rejects(generate(t, ['publish-green'], 'failed'), /场景缺少通过证据/);
  await assert.rejects(generate(t, ['future-scenario']), /场景缺少流程元数据/);
  await assert.rejects(generate(t, ['publish-green'], 'passed', '124-1'), /匹配的成功试验清单/);
});

test('本地预览和归档生成按场景证据区分首轮 V2、当前 V2 和历史语义', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-preview-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const manifest = path.join(temp, 'manifest.json');
  const ambiguous = 'publish-ambiguous';
  const sample = {
    repositoryUrl: 'https://github.com/' + repository,
    actionsUrl: 'https://github.com/' + repository + '/actions/runs/123/attempts/2',
    status: 'passed', revisions: {candidate: sha}, scenarioSet: [ambiguous],
  };
  const current = [
    ['ci-check', 'reject-to-author'], ['feedback-delivery', 'reconcile-required'],
    ['feedback-delivery-reconciliation', 'reconcile-required'], ['feedback-delivery-reconciliation', 'pass'],
    ['ci-check', 'pass'], ['workflow-completed', 'merged'],
  ].map(([stage, outcome], index) => ({stage, outcome, eventId: String(index + 1)}));
  const preview = async (workflow, projection, archive = false) => {
    const scenarios = {[ambiguous]: {scenario: ambiguous, verdict: 'passed', ...projection}};
    await writeFile(manifest, JSON.stringify({...sample, workflow, sides: {candidate: {status: 'passed', commit: sha, scenarios}}}));
    const out = path.join(temp, 'archive.md');
    const {stdout} = await exec(process.execPath, [generator, '--manifest', manifest,
      ...(archive ? ['--repository', repository, '--run', run, '--out', out] : [])]);
    return archive ? readFile(out, 'utf8') : stdout;
  };
  for (const archive of [false, true]) {
    const initial = await preview('deliveryCoreV2', {phase: 'publishing', steps: [{stage: 'candidate-scope', outcome: 'block-for-human'}]}, archive);
    assert.match(initial, /\| S04 \| 越界候选被拦截 \|/);
    assert.doesNotMatch(initial, /作者反馈回执丢失/);
    assert.match(await preview('deliveryCoreV2', {phase: 'merged', steps: current,
      layerTrace: {rows: [{...current[3], output: {sendCount: 1}}]}}, archive), /\| S04 \| 作者反馈回执丢失 \|.*同一 Run/);
    assert.match(await preview('autoSinglePr', {}, archive), /\| S04 \| 反馈回执丢失 \|/);
    await assert.rejects(preview('deliveryCoreV2', {phase: 'merged', steps: current}, archive), /缺少可识别的行为证据/);
  }
});

test('仓库内的 product-flows.md 带防手改标记且与元数据登记一致', async () => {
  const [markdown, rawJson] = await Promise.all([
    readFile(new URL('../docs/reference/product-flows.md', import.meta.url), 'utf8'),
    readFile(new URL('../docs/reference/product-flows.json', import.meta.url), 'utf8'),
  ]);
  const metadata = JSON.parse(rawJson);
  assert.match(markdown, /^<!-- 从已归档的试验清单与 docs\/reference\/product-flows\.json 自动生成，请勿手改 -->\n/);
  const knownIds = new Set(Object.values(metadata.scenarios).map(entry => entry.id));
  const renderedIds = [...markdown.matchAll(/^\| (S\d{2}[a-z]?) \|/gm)].map(match => match[1]);
  assert.ok(renderedIds.length > 0, 'product-flows.md 缺少场景行');
  for (const id of renderedIds) {
    assert.ok(knownIds.has(id), `product-flows.md 包含未登记场景 ${id}`);
  }
  assert.deepEqual(renderedIds, [...renderedIds].sort((a, b) => a.localeCompare(b, 'en')));
  for (const {title} of metadata.debt) {
    assert.ok(markdown.includes(`| ${title} |`), `product-flows.md 缺少待开发项 ${title}`);
  }
});

test('微编排试验能直接生成绑定本轮 GitHub 候选和真实用例的主线流程表', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-kernel-archive-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const root = fileURLToPath(new URL('../', import.meta.url));
  const {NODE_TEST_CONTEXT, ...env} = process.env;
  const {stdout} = await exec('git', ['rev-parse', 'HEAD'], {cwd: root});
  const candidate = stdout.trim();
  await exec(process.execPath, ['bin/experiment.mjs', '--base', candidate, '--out', dir], {
    cwd: root, env: {...env, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2'},
  });
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(manifest.status, 'passed');
  assert.equal(manifest.sides.candidate.commit, candidate);
  assert.equal(manifest.actionsUrl, 'https://github.com/example/flow-tests/actions/runs/123/attempts/2');
  assert.ok(manifest.scenarioSet.includes('single-pr-delivery-lifecycle-and-merge-crash-recovery'));
  for (const key of manifest.scenarioSet) {
    const evidence = manifest.sides.candidate.scenarios[key];
    assert.ok(evidence.tests.length, key);
    assert.ok(evidence.tests.every(row => row.name && row.status === 'passed'));
  }
  const html = await readFile(path.join(dir, 'report.html'), 'utf8');
  assert.doesNotMatch(html, /Temporal|等待两侧记录/);
  assert.match(html, /lost merge receipt/);
  const out = path.join(dir, 'product-flows.md');
  const render = attempt => exec(process.execPath, [generator, '--manifest', file, '--repository', repository,
    '--run', attempt, '--out', out]);
  await render(run);
  const markdown = await readFile(out, 'utf8');
  assert.ok(markdown.includes('/runs/' + candidate + '/123-2/manifest.json'));
  assert.equal([...markdown.matchAll(/^\| S\d+/gm)].length, manifest.scenarioSet.length);
  await assert.rejects(render('123-1'), /匹配的成功试验清单/);
  manifest.sides.candidate.scenarios[manifest.scenarioSet[0]].tests = [];
  await writeFile(file, JSON.stringify(manifest));
  await assert.rejects(render(run), /缺少通过证据/);
});
