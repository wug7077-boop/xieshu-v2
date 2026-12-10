import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertSlicePrStart } from '../src/control/run-slice-pr-delivery.mjs';
import { runSlices } from '../src/control/run-slices.mjs';
import { intersectPathScopes, projectDigest } from '../src/domain/project.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { loadSliceRepairPolicies } from '../src/control/slice-delivery-source.mjs';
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

test('prefix split repair requires the Floor for the exact source Run and matching original writer pin', async () => {
  const repository = 'acme/demo';
  const project = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: ['src/foo/']};
  const sourceWorkflowId = 'original-slices';
  const sourceRunId = 'source-run';
  const scope = {deny: ['src/foo/private/'], allow: ['src/foo/']};
  const slice = {id: 'A', baseSha: 'a'.repeat(40), gitDirKey: 'b'.repeat(64), workspaceIdentity: 'wt2:slice-A',
    operationId: 'slice-A-operation', sessionId: 'session-A', allowedPaths: ['src/foo/']};
  const config = {project, request: {mode: 'split', sourceWorkflowId, sourceRunId, slices: [slice]},
    targets: new Map([['A', {tree: {path: '/fixture/slice-A'}, resource: {gitDirKey: slice.gitDirKey}}]])};
  const source = {repository, type: 'parallelSliceCollection', workflowId: sourceWorkflowId, runId: sourceRunId,
    profileDigest: projectDigest(project), managed: {pathFloor: scope}};
  const policy = bindWorktreeScope(repository, sourceWorkflowId + '/A', slice.allowedPaths, scope);
  const writer = {resource: {gitDirKey: slice.gitDirKey}, operation: {...slice, repository, workflowId: sourceWorkflowId, sliceId: slice.id},
    binding: {role: 'slice', baseSha: slice.baseSha, pathPolicy: policy}};
  const load = (row, pin = writer) => loadSliceRepairPolicies(config, () => row, async () => pin);
  await assert.rejects(load(undefined), /缺少源 Run.*Floor/);
  await assert.rejects(load({...source, managed: {}}), /缺少源 Run.*Floor/);
  await assert.rejects(load({...source, runId: 'another-run'}), /源切片收集 Run 绑定不符/);
  await assert.rejects(load({...source, managed: {pathFloor: {allow: scope.allow, deny: []}}}), /原切片策略.*绑定不符/);
  await assert.rejects(load(source, {...writer, binding: undefined}), /原切片策略.*绑定不符/);
  assert.deepEqual(await load(source), new Map([['A', policy]]));
});
