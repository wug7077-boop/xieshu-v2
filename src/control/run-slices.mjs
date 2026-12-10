import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { writerWorkspace } from '../agents/workspace-writer.mjs';
import { sliceActivities } from '../agents/slice-activities.mjs';
import { intersectPathScopes, requireSinglePrProfile, projectDigest } from '../domain/project.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { issueRevision, sliceIssueAcceptance } from '../domain/issue-card.mjs';
import { bindWorktreeScope } from '../domain/path-policy.mjs';
import { parseSlicePlan } from '../domain/slice-plan.mjs';
import { readIssueForIntake } from './issue-admission.mjs';
import { admitProjectTask, projectIssueMode } from './project-admission.mjs';
import { isProjectGitHooksEnabled, readExecutionConfig } from './config-read.mjs';
import { readProject } from './read-project.mjs';
import { noteWorktreeBindings } from './worktree-naming.mjs';
import { pathScopeNeedsCurrentHooks, requireCurrentPathScopeHooks } from './project-git-hooks.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function prepare(taskId, planPath, profilePath, issue) {
  const planFile = await realpath(planPath);
  const project = requireSinglePrProfile(JSON.parse(await readFile(profilePath, 'utf8')));
  const workflowId = issue === undefined ? taskId : issueTaskId(project.repository, issue) + '-intake';
  const plans = parseSlicePlan(workflowId, JSON.parse(await readFile(planFile, 'utf8')), project);
  if (issue !== undefined && intersectPathScopes(plans[0].allowedPaths, plans[1].allowedPaths).length) {
    throw new Error('同一工单的两个并行切片须采用互不重叠的允许路径');
  }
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
    slices, ...(issue !== undefined && {issue})};
  return {request, project, plans: new Map(plans.map(plan => [plan.id, plan])),
    targets: new Map(plans.map((plan, index) => [plan.id, targets[index]]))};
}

export async function sliceClaimBinding({repository, workflowId}, slice, allowedPaths, floor, filename, {run, source} = {}) {
  const hooksEnabled = () => readExecutionConfig(filename, store => isProjectGitHooksEnabled(store, repository, 'single-pr-default'));
  if (!floor && !await hooksEnabled()) return undefined;
  const pathPolicy = bindWorktreeScope(repository, workflowId + '/' + slice.id, allowedPaths, floor);
  await requireCurrentPathScopeHooks(repository, pathPolicy, {run, source,
    installationRequested: () => !floor || hooksEnabled()});
  return {role: 'slice', baseSha: slice.baseSha, pathPolicy};
}

async function recordPrefixSliceRun(request, runId, managed) {
  const filename = await projectStorePath();
  const store = openProjectStore(filename);
  try {
    store.transaction(() => {
      const row = store.operation(request.repository, request.workflowId);
      if (row?.type !== 'parallelSliceCollection' || row.profileDigest !== request.profileDigest ||
          row.runId && row.runId !== runId || !isDeepStrictEqual(row.managed?.pathFloor, managed.pathFloor)) {
        throw new Error('切片收集 Run 与原路径 Floor 登记不符');
      }
      if (!row.runId) store.putOperation(request.repository, {...row, runId});
    });
  } finally { store.close(); }
}

export async function runSlices(args, {issue} = {}) {
  const [taskId, planPath, profilePath] = issue === undefined ? args : [undefined, ...args];
  if (args.length !== (issue === undefined ? 3 : 2)) {
    throw new Error('用法：npm run task -- --slices <父任务ID> <计划.json> <项目清单.json>，或 --issue <编号> --slices <计划.json> <项目清单.json>');
  }
  const configured = await prepare(taskId, planPath, profilePath, issue);
  const {workflowId, slices} = configured.request;
  const prefix = [...configured.plans.values()].some(slice => pathScopeNeedsCurrentHooks({allowlist: slice.allowedPaths}));
  const claimBinding = (slice, floor) => sliceClaimBinding(configured.request, slice, configured.plans.get(slice.id).allowedPaths,
    floor, undefined, {source: configured.targets.get(slice.id).repo});
  const checkBindings = floor => Promise.all(slices
    .filter(slice => pathScopeNeedsCurrentHooks({allowlist: configured.plans.get(slice.id).allowedPaths, floor}))
    .map(slice => claimBinding(slice, floor)));
  const admit = issueMode => admitProjectTask(configured.project, {id: workflowId, workflowId, type: 'parallelSliceCollection'}, {issueMode});
  const taskQueue = 'xieshu-v2-slice-collection/' + workflowId;
  const address = process.env.TEMPORAL_ADDRESS;
  const connection = await Connection.connect({address});
  let native;
  try {
    const client = new Client({connection});
    let existing;
    let issueMode;
    if (issue !== undefined) {
      try {
        const {runId} = await client.workflow.getHandle(workflowId).describe();
        existing = client.workflow.getHandle(workflowId, runId);
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        issueMode = await projectIssueMode(configured.project);
        const {observed, card} = await readIssueForIntake(configured.project, issue, {mode: issueMode});
        configured.request.issueRevision = issueRevision(observed);
        if (card) {
          configured.request.issueCard = card;
          configured.request.issueAcceptance = sliceIssueAcceptance(card, configured.plans);
        }
      }
    }
    let managed;
    if (!existing) {
      managed = await admit(issueMode);
      await checkBindings(managed?.pathFloor);
    }
    const started = existing ?? await client.workflow.start('parallelSliceCollection', {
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
    const original = payload && JSON.parse(Buffer.from(payload).toString());
    if (issue !== undefined) {
      if (start?.workflowType?.name !== 'parallelSliceCollection') throw new Error('该工单已登记为单 PR 任务，请沿原工单入口续办');
      if (existing) {
        configured.request.issueRevision = original?.issueRevision;
        if (original?.issueCard) {
          configured.request.issueCard = original.issueCard;
          configured.request.issueAcceptance = sliceIssueAcceptance(original.issueCard, configured.plans);
        }
      }
      if (!/^[a-f0-9]{64}$/.test(configured.request.issueRevision ?? '')) {
        throw new Error('工单登记缺少已确认的工单版本摘要');
      }
    }
    if (start?.workflowType?.name !== 'parallelSliceCollection' || start.taskQueue?.name !== taskQueue ||
        !isDeepStrictEqual(original, configured.request)) {
      throw new Error('原父任务的计划、项目或工作树绑定不同');
    }
    if (existing) managed = await admit();
    if (prefix && managed?.pathFloor) await recordPrefixSliceRun(configured.request, runId, managed);
    // 切片沿用既有工作树：只记绑定，不改显示名；记录失败不影响任务。
    await noteWorktreeBindings(configured.request.slices.map(slice => ({ repository: configured.request.repository,
      identity: slice.workspaceIdentity, kind: 'slice', operationKey: slice.operationId, label: `切片 ${slice.id} · ${workflowId}` })));
    console.log(JSON.stringify({workflowId, runId, repository: configured.request.repository, taskQueue,
      ...(issue !== undefined && {issue, issueRevision: configured.request.issueRevision})}));
    if ((await handle.describe()).status.name !== 'RUNNING') {
      console.log(JSON.stringify(await handle.result()));
      return;
    }
    if (existing) await checkBindings(managed?.pathFloor);

    native = await NativeConnection.connect({address});
    const worker = await Worker.create({
      connection: native, taskQueue,
      workflowsPath: fileURLToPath(new URL('../engine/parallel-slices.ts', import.meta.url)),
      activities: sliceActivities({...configured, runId, pathFloor: managed?.pathFloor, agentProfile: managed?.agentProfile,
        // 续办沿登记库固定的 Floor。安装需求关闭时，已共享的钩子仍可读取任务绑定。
        claimBinding: slice => claimBinding(slice, managed?.pathFloor)})});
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
