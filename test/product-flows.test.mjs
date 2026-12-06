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

test('本地 V2 清单可只读预览，旧流程表继续显示历史语义', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-preview-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const manifest = path.join(temp, 'manifest.json');
  const ambiguous = 'publish-ambiguous';
  const sample = {
    status: 'passed', revisions: {candidate: sha}, scenarioSet: [ambiguous],
    sides: {candidate: {status: 'passed', commit: sha, scenarios: {[ambiguous]: {scenario: ambiguous, verdict: 'passed'}}}},
  };
  const preview = async workflow => {
    await writeFile(manifest, JSON.stringify({...sample, workflow}));
    return (await exec(process.execPath, [generator, '--manifest', manifest])).stdout;
  };
  assert.match(await preview('deliveryCoreV2'), /\| S04 \| 作者反馈回执丢失 \|.*同一 Run/);
  assert.match(await preview('autoSinglePr'), /\| S04 \| 反馈回执丢失 \|/);
});
