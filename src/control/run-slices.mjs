import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { writerWorkspace } from '../agents/workspace-writer.mjs';
import { sliceActivities } from '../agents/slice-activities.mjs';
import { parseProject, projectDigest } from '../domain/project.mjs';
import { parseSlicePlan } from '../domain/slice-plan.mjs';
import { admitProjectTask } from './project-admission.mjs';
import { readProject } from './read-project.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function prepare(workflowId, planPath, profilePath) {
  const planFile = await realpath(planPath);
  const project = parseProject(JSON.parse(await readFile(profilePath, 'utf8')));
  const plans = parseSlicePlan(workflowId, JSON.parse(await readFile(planFile, 'utf8')), project);
  const targets = await Promise.all(plans.map(async slice => {
    const target = await writerWorkspace(project, slice.workspaceIdentity);
    const relative = path.relative(await realpath(target.tree.path), planFile);
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      throw new Error('计划文件必须位于两棵候选工作树之外');
    }
    if (projectDigest(project) !== projectDigest(await readProject(profilePath, {worktreePath: target.tree.path}))) {
      throw new Error('核对切片时项目清单已变化');
    }
    return target;
  }));
  const [left, right] = await Promise.all(targets.map(target => realpath(target.resource.gitDir)));
  if (left === right || targets[0].tree.branch === targets[1].tree.branch) {
    throw new Error('两个切片必须使用独立的物理工作树和分支');
  }
  const slices = plans.map(({id, workspaceIdentity, baseSha}) => ({id, workspaceIdentity, baseSha,
    operationId: 'slice-' + digest([project.repository.toLowerCase(), workflowId, id])}));
  const request = {workflowId, repository: project.repository, profileDigest: projectDigest(project), planDigest: digest(plans),
    resourceDigest: digest([hostname(), ...targets.map(({tree, resource}) => [tree.id, tree.path, tree.branch, resource.gitDir])]),
    slices};
  return {request, project, plans: new Map(plans.map(plan => [plan.id, plan])),
    targets: new Map(plans.map((plan, index) => [plan.id, targets[index]]))};
}

export async function runSlices(args) {
  const [workflowId, planPath, profilePath] = args;
  if (args.length !== 3) throw new Error('用法：npm run task -- --slices <父任务ID> <计划.json> <项目清单.json>');
  const configured = await prepare(workflowId, planPath, profilePath);
  await admitProjectTask(configured.project, {id: workflowId, workflowId, type: 'parallelSliceCollection'});
  const taskQueue = 'xieshu-v2-slice-collection/' + workflowId;
  const address = process.env.TEMPORAL_ADDRESS;
  const connection = await Connection.connect({address});
  let native;
  try {
    const client = new Client({connection});
    const started = await client.workflow.start('parallelSliceCollection', {
      workflowId, taskQueue, args: [configured.request],
      workflowIdConflictPolicy: 'USE_EXISTING', workflowIdReusePolicy: 'REJECT_DUPLICATE',
    }).catch(async error => {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      return client.workflow.getHandle(workflowId);
    });
    const {runId} = await started.describe();
    const handle = client.workflow.getHandle(workflowId, runId);
    const history = await handle.fetchHistory();
    const start = history.events[0]?.workflowExecutionStartedEventAttributes;
    const payload = start?.input?.payloads?.[0]?.data;
    if (start?.workflowType?.name !== 'parallelSliceCollection' || start.taskQueue?.name !== taskQueue ||
        !payload || !isDeepStrictEqual(JSON.parse(Buffer.from(payload).toString()), configured.request)) {
      throw new Error('原父任务的计划、项目或工作树绑定不同');
    }
    console.log(JSON.stringify({workflowId, runId, repository: configured.request.repository, taskQueue}));
    if ((await handle.describe()).status.name !== 'RUNNING') {
      console.log(JSON.stringify(await handle.result()));
      return;
    }

    native = await NativeConnection.connect({address});
    const worker = await Worker.create({
      connection: native, taskQueue,
      workflowsPath: fileURLToPath(new URL('../engine/parallel-slices.ts', import.meta.url)),
      activities: sliceActivities({...configured, runId}),
    });
    const stop = () => worker.shutdown();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    try {
      const result = await worker.runUntil(handle.result(), {promiseCompletionTimeout: '5s'});
      console.log(JSON.stringify(result));
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  } finally {
    if (native) await native.close();
    await connection.close();
  }
}
