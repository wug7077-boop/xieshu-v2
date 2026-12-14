import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { command } from '../agents/native-orca.mjs';
import { writerWorkspace } from '../agents/workspace-writer.mjs';
import { readWorktreeWriter } from '../agents/writer-claims.mjs';
import { requireSinglePrProfile, projectDigest } from '../domain/project.mjs';
import { sliceDeliveryTarget } from '../domain/slice-delivery.mjs';
import { admitProjectTask } from './project-admission.mjs';
import { projectStorePath } from './project-store.mjs';
import { readExecutionConfig } from './config-read.mjs';
import { readProject } from './read-project.mjs';
import { decodePayload, loadSliceDeliverySource, loadSliceRepairPolicies } from './slice-delivery-source.mjs';
import { sliceDeliveryManifest, slicePrActivities } from './slice-pr-activities.mjs';

const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const sha = /^[a-f0-9]{40}$/;

function requireOutside(resource, file) {
  const relative = path.relative(resource, file);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new Error('交付配置与人工决定目录必须位于候选工作树之外');
  }
}

async function prepare(client, {sourceWorkflowId, sourceRunId, mode, profilePath, integrationIdentity, integrationBase}) {
  const project = requireSinglePrProfile(JSON.parse(await readFile(profilePath, 'utf8')));
  const profileDigest = projectDigest(project);
  const {slices, issue} = await loadSliceDeliverySource(client, sourceWorkflowId, sourceRunId, project);
  const workflowId = 'slice-pr-' + digest([sourceWorkflowId, sourceRunId]).slice(0, 32);
  function makeInput(suffix, {workspaceIdentity, branch, baseSha, sessionId, sha, reportId, allowedPaths}, candidateSources) {
    const maxRepairs = mode === 'split' && allowedPaths ? 1 : 0;
    const input = {
      engineVersion: 'v2', workflowId: workflowId + '-' + suffix, repository: project.repository, baseBranch: project.baseBranch,
      verifyForMerge: true, workspaceIdentity, branch, baseSha, profileDigest, maxRepairs, ...(sessionId && {sessionId}),
      gateManifest: sliceDeliveryManifest(maxRepairs),
      sliceDelivery: {mode, sourceWorkflowId, sourceRunId, slices: candidateSources.map(({id, sha}) => ({id, sha})),
        ...(issue !== undefined && {issue})},
    };
    return sha ? {...input, target: sliceDeliveryTarget(input, sha, reportId)} : input;
  }
  const resources = new Map();
  const movedSlices = [];
  for (const slice of slices) {
    const target = await writerWorkspace(project, slice.workspaceIdentity);
    const {resource} = await readWorktreeWriter(target.tree.path, target.resource);
    const actualHead = (await command('git', ['rev-parse', 'HEAD'], target.tree.path)).trim();
    // Repairable children validate HEAD when reading a candidate. A resumed worker may
    // already see the local repair while the original publication is still waiting.
    const repairable = mode === 'split' && slice.allowedPaths;
    if (resource.gitDirKey !== slice.gitDirKey || target.tree.branch !== 'refs/heads/' + slice.branch ||
        (!repairable && actualHead !== slice.sha) || target.tree.head !== actualHead) {
      throw new Error('原切片 ' + slice.id + ' 的候选或工作树已变化');
    }
    if (actualHead !== slice.sha) movedSlices.push(slice.id);
    resources.set(slice.id, {...target, resource: {...target.resource, gitDirKey: resource.gitDirKey}});
  }
  if (movedSlices.length) {
    try {
      await client.workflow.getHandle(workflowId).describe();
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
      throw new Error('首次发布要求切片工作树仍在原候选：' + movedSlices.join('、'));
    }
  }

  let deliveries, integration;
  const targets = new Map();
  if (mode === 'split') {
    deliveries = slices.map((slice, index) => {
      targets.set(slice.id, resources.get(slice.id));
      return {id: slice.id, sha: slice.sha,
        input: makeInput(index + 1, slice, [slice])};
    });
  } else {
    const target = await writerWorkspace(project, integrationIdentity);
    const {resource} = await readWorktreeWriter(target.tree.path, target.resource);
    const branch = target.tree.branch.slice('refs/heads/'.length);
    if (slices.some(slice => slice.gitDirKey === resource.gitDirKey ||
        slice.branch === branch || slice.workspaceIdentity === integrationIdentity)) {
      throw new Error('合成 PR 需要独立的整合工作树');
    }
    integration = {workspaceIdentity: integrationIdentity, branch, baseSha: integrationBase,
      operationId: 'integrate-' + digest([sourceWorkflowId, sourceRunId]), gitDirKey: resource.gitDirKey};
    targets.set('combined', {...target, resource: {...target.resource, gitDirKey: resource.gitDirKey}});
    deliveries = [{id: 'combined', input: makeInput('combined', integration, slices)}];
  }
  const statePath = path.resolve(process.env.XIESHU_STATE_DIR ?? '.xieshu/tasks');
  const rows = [...resources.values()];
  if (integration) rows.push(targets.get('combined'));
  for (const {tree} of rows) {
    requireOutside(path.resolve(tree.path), statePath);
    if (projectDigest(await readProject(profilePath, {worktreePath: tree.path})) !== profileDigest) {
      throw new Error('核对交付时项目清单已变化');
    }
  }
  await mkdir(statePath, {recursive: true, mode: 0o700});
  const approvalRoot = await realpath(statePath);
  for (const {tree} of rows) requireOutside(await realpath(tree.path), approvalRoot);
  const resourceDigest = digest([hostname(), approvalRoot,
    ...rows.map(({tree, resource}) => [tree.id, tree.path, tree.branch, resource.gitDirKey])]);
  const request = {workflowId, sourceWorkflowId, sourceRunId, repository: project.repository, mode, resourceDigest,
    slices, deliveries, ...(issue !== undefined && {issue}), ...(integration && {integration})};
  return {request, project, targets, approvalRoot};
}

export function assertSlicePrStart(start, taskQueue, request) {
  const original = start && decodePayload(start.input);
  if (start?.workflowType?.name === 'slicePrDelivery' && start.taskQueue?.name === taskQueue &&
      original?.workflowId === request.workflowId && Array.isArray(original.deliveries) && original.deliveries.length &&
      original.deliveries.every(delivery => delivery?.input && [undefined, 'v1'].includes(delivery.input.engineVersion))) {
    throw new Error('旧 V1（autoSinglePr）切片发布 Run 已停止接回，请使用新的切片收集 Run 发起 V2 发布');
  }
  if (start?.workflowType?.name !== 'slicePrDelivery' || start.taskQueue?.name !== taskQueue ||
      !isDeepStrictEqual(original, request)) {
    throw new Error('原发布任务的模式、候选、配置或工作树绑定不同');
  }
}

export async function runSlicePrDelivery(args) {
  const [sourceWorkflowId, sourceRunId, mode, profilePath, integrationIdentity, integrationBase] = args;
  if (!((mode === 'split' && args.length === 4) ||
        (mode === 'combined' && args.length === 6 && integrationIdentity?.startsWith('wt2:') && sha.test(integrationBase)))) {
    throw new Error('用法：npm run task -- --publish-slices <父任务ID> <收集Run ID> <split|combined> <项目清单> [<整合工作树 identity> <完整基线 SHA>]');
  }
  const address = process.env.TEMPORAL_ADDRESS;
  const connection = await Connection.connect({address});
  let native;
  try {
    const client = new Client({connection});
    const configured = await prepare(client, {sourceWorkflowId, sourceRunId, mode, profilePath, integrationIdentity, integrationBase});
    const sliceRepairPolicies = await loadSliceRepairPolicies(configured, (repository, id) =>
      readExecutionConfig(undefined, store => store?.operation(repository, id)));
    const {workflowId} = configured.request;
    const filename = await projectStorePath({required: false});
    const managed = await admitProjectTask(configured.project, {id: workflowId, workflowId, type: 'slicePrDelivery',
      sourceWorkflowId, sourceRunId}, {filename});
    const taskQueue = 'xieshu-v2-slice-pr/' + workflowId;
    const started = await client.workflow.start('slicePrDelivery', {
      workflowId, taskQueue, args: [configured.request],
      workflowIdConflictPolicy: 'USE_EXISTING', workflowIdReusePolicy: 'REJECT_DUPLICATE',
    }).catch(error => {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      return client.workflow.getHandle(workflowId);
    });
    const {runId} = await started.describe();
    const handle = client.workflow.getHandle(workflowId, runId);
    const {events} = await handle.fetchHistory();
    assertSlicePrStart(events[0]?.workflowExecutionStartedEventAttributes, taskQueue, configured.request);
    console.log(JSON.stringify({workflowId, runId, sourceWorkflowId, sourceRunId, repository: configured.request.repository, mode,
      ...(configured.request.issue !== undefined && {issue: configured.request.issue}),
      deliveries: configured.request.deliveries.map(({id, input}) => ({id, workflowId: input.workflowId}))}));
    if ((await handle.describe()).status.name !== 'RUNNING') {
      console.log(JSON.stringify(await handle.result()));
      return;
    }
    for (const {input} of configured.request.deliveries) {
      const directory = path.join(configured.approvalRoot, input.workflowId);
      await mkdir(directory, {mode: 0o700, recursive: true});
      if (await realpath(directory) !== directory) throw new Error('子 PR 人工决定目录必须直接位于受信任状态目录');
    }
    native = await NativeConnection.connect({address});
    const worker = await Worker.create({
      connection: native, taskQueue,
      workflowsPath: fileURLToPath(new URL('../engine/slice-pr-delivery.ts', import.meta.url)),
      activities: slicePrActivities({...configured, handle, runId, managed, sliceRepairPolicies, filename}),
    });
    const stop = () => worker.shutdown();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    try {
      console.log(JSON.stringify(await worker.runUntil(handle.result(), {promiseCompletionTimeout: '5s'})));
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  } finally {
    if (native) await native.close();
    await connection.close();
  }
}
