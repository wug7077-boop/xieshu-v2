import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertSlicePrStart } from '../src/control/run-slice-pr-delivery.mjs';
import { runSlices } from '../src/control/run-slices.mjs';
import { intersectPathScopes } from '../src/domain/project.mjs';
import { parseSlicePlan } from '../src/domain/slice-plan.mjs';

test('parallel Issue slices reject overlapping prefixes and exact paths before resolving worktrees', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'xieshu-slice-overlap-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const config = path.join(root, 'config.json');
  const plan = path.join(root, 'plan.json');
  const project = {repository: 'acme/demo', baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: ['src/']};
  await writeFile(config, JSON.stringify(project));
  const makePlan = (left, right) => ({slices: [left, right].map((entry, i) => ({
    id: 'slice-' + i, workspaceIdentity: 'wt2:slice-' + i, baseSha: 'a'.repeat(40), brief: 'scope', allowedPaths: [entry],
  }))});
  for (const entries of [['src/foo/', 'src/foo/'], ['src/foo/', 'src/foo/nested/'],
    ['src/foo/nested/', 'src/foo/'], ['src/foo', 'src/foo/'], ['src/foo/', 'src/foo/test.mjs']]) {
    await writeFile(plan, JSON.stringify(makePlan(...entries)));
    await assert.rejects(runSlices([plan, config], {issue: 17}), /互不重叠/);
  }
  const siblings = ['src/foo/', 'src/foobar/'];
  const slices = parseSlicePlan('slices', makePlan(...siblings), project);
  assert.deepEqual(slices.map(slice => slice.allowedPaths), siblings.map(entry => [entry]));
  assert.deepEqual(intersectPathScopes(...slices.map(slice => slice.allowedPaths)), []);
  assert.throws(() => parseSlicePlan('slices', makePlan(...siblings), {...project, allowedPaths: ['src/foo', 'src/foobar/']}),
    /项目允许路径内/);
});

test('a V1 slice release gets the retirement diagnostic when resumed', () => {
  const workflowId = 'slice-pr-fixture';
  const taskQueue = 'xieshu-v2-slice-pr/' + workflowId;
  const type = {workflowType: {name: 'slicePrDelivery'}, taskQueue: {name: taskQueue}};
  const attrs = original => ({...type, input: {payloads: [{data: Buffer.from(JSON.stringify(original))}]}});
  const legacy = {workflowId, mode: 'combined', deliveries: [{id: 'combined', input: {workflowId: workflowId + '-combined'}}]};
  const current = {...legacy, deliveries: [{id: 'combined', input: {...legacy.deliveries[0].input, engineVersion: 'v2'}}]};
  assert.throws(() => assertSlicePrStart(attrs(legacy), taskQueue, current), /旧 V1（autoSinglePr）切片发布 Run 已停止接回/);
  assert.doesNotThrow(() => assertSlicePrStart(attrs(current), taskQueue, current));
  assert.throws(() => assertSlicePrStart(attrs({...current, mode: 'split'}), taskQueue, current), /模式、候选、配置或工作树绑定不同/);
});
