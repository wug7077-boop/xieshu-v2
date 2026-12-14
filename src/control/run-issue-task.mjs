import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { activityInfo, heartbeat } from '@temporalio/activity';
import { NativeConnection, Worker } from '@temporalio/worker';
import { parseProject, projectDigest } from '../domain/project.mjs';
import { acceptanceDefinition, acceptanceDigest, acceptanceScope, acceptanceSubject,
  finishAcceptanceInstance } from '../business/acceptance/index.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { bindWorktreeScope } from '../domain/path-policy.mjs';
import { openIssueTitle } from '../github/api.mjs';
import { planIssueWorktree, prepareIssueWorktree, readonlySessionDetached } from '../agents/issue-worktree.mjs';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { nativeWriteUnsent } from '../agents/native-orca.mjs';
import { readProject } from './read-project.mjs';
import { admitProjectTask, reserveIssueIntake } from './project-admission.mjs';
import { DEFAULT_DELIVERY_ENGINE, assertIssueDeliveryAvailable, retiredDeliveryRun, validateDeliveryEngine } from './delivery-engine.mjs';
import { taskBinding } from './task-binding.mjs';
import { isProjectGitHooksEnabled, isWorktreeDisplayNameEnabled, issueReviewMaxRounds, readExecutionConfig } from './config-read.mjs';
import { DEFAULT_MAX_REVIEW_ROUNDS } from '../domain/issue-review.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { ControllerStartupError, issueControllerStarter } from './issue-controller.mjs';
import { issueContinuationActivities, resolveIssueContinuationStarter } from './issue-continuation-activities.mjs';
import { communicationService } from './communication.mjs';
import { observeDeliveryTermination, terminalDeliveryPhase } from './delivery-terminal.mjs';
import { recordDriveTerminal } from './communication-drive.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';
import { requireCurrentPathScopeHooks } from './project-git-hooks.mjs';
import { saveIssueTreeNaming, withNamingStore } from './worktree-naming.mjs';

export const pilotFile = fileURLToPath(new URL('../../profiles/pilot.json', import.meta.url));

function issueWorkflowType(request) {
  if (request.acceptance === 'read-only') return 'readOnlyAcceptance';
  if (request.coordinationOnly === true) return 'issueCoordination';
  return 'deliveryCoreV2';
}

const retiredWorkflowTypes = new Set(['issueTaskIntake', 'autoSinglePr', 'singlePrWorkflow']);

// Admission also calls external services. Only its binding refusals are permanent.
const intakeBindingRefusals = new Set([
  '项目清单与已登记版本不符',
  '只读验收实例归属与项目登记不符',
  '原操作属于历史接入版本，请使用新的任务 ID',
  '原操作的启动类型或 Temporal 地址不同',
  '原操作的引擎版本不同',
  '该项目或写入操作已结束',
  '旧预留待核对：原操作缺少启动快照，也未找到对应 Workflow Run。请按原操作键核对启动回执',
  '工单预留的启动模式与本次不同',
  '工单预留的原项目配置、操作主机或状态目录与本次不同',
  'v2 交付需要已接入项目和本地登记库',
]);

const startupError = error => new ControllerStartupError(error.message, {cause: error});

function registryUnavailable(error) {
  // SQLite extended codes retain the primary code in the low byte. BUSY and LOCKED can recover.
  return error.code === 'ERR_SQLITE_ERROR' && [1, 3, 8, 11, 14, 26].includes(error.errcode & 255);
}

async function checkIntakeBinding(check) {
  try { return await check(); }
  catch (error) {
    if (registryUnavailable(error)) throw new ControllerStartupError('工单登记库无法打开或无效', {cause: error});
    if (['guard-floor-violation', 'path-scope-hook-upgrade-required'].includes(error.code) || intakeBindingRefusals.has(error.message) ||
        /^V1 交付引擎已退场，原登记 /.test(error.message)) throw startupError(error);
    throw error;
  }
}

function checkDeliveryEngine(version) {
  try { validateDeliveryEngine(version); }
  catch (error) { throw startupError(error); }
}

function checkSupportedReservation(reservation) {
  try { assertIssueDeliveryAvailable(reservation); }
  catch (error) { throw startupError(error); }
}

function checkReservedRun(reservation, id, runId) {
  const recorded = reservation?.runId;
  if (!recorded) return;
  if (runId && runId !== recorded) throw new ControllerStartupError(`工单 Run 与原登记不符：${id} / ${recorded}`);
  if (!runId) {
    throw new ControllerStartupError(`Temporal 查无原 Run：${id} / ${recorded}，请沿原登记核对`);
  }
}

function checkPathPolicyBinding(request, managed) {
  const policy = managed?.pathPolicy;
  const {pathPolicyDigest, pathMode} = request;
  if (policy === undefined && pathPolicyDigest === undefined && pathMode === undefined) return;
  if (policy?.digest !== pathPolicyDigest || policy?.mode !== pathMode) {
    throw new ControllerStartupError('工单路径门禁与原登记版本不符');
  }
}

function readIssueReservation(filename, repository, id) {
  if (!filename || !existsSync(filename)) return null;
  const store = openProjectStore(filename, {readOnly: true});
  try { return store.operation(repository, id); }
  finally { store.close(); }
}

function readIssueReviewMaxRounds(filename, repository, containerId) {
  if (!filename || !existsSync(filename)) return DEFAULT_MAX_REVIEW_ROUNDS;
  const store = openProjectStore(filename, {readOnly: true});
  try { return issueReviewMaxRounds(store, repository, containerId).maxReviewRounds; }
  finally { store.close(); }
}

async function describeIfPresent(client, id) {
  try {
    return await client.workflow.getHandle(id).describe();
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

async function findRegistration(client, id) {
  const info = await describeIfPresent(client, id);
  if (!info) return null;
  if (!info.runId) throw new ControllerStartupError('缺少原工单 Run：' + id);
  return {handle: client.workflow.getHandle(id, info.runId), runId: info.runId};
}

export async function registerIssueTask(client, binding, project, options = {}) {
  const {engineVersion = process.env.XIESHU_DELIVERY_ENGINE, address = process.env.TEMPORAL_ADDRESS} = options;
  checkDeliveryEngine(engineVersion);
  const id = binding.workflowId + '-intake';
  const taskQueue = 'xieshu-v2-' + id;
  const filename = options.filename ?? await projectStorePath({required: false});
  const readReservation = () => checkIntakeBinding(() => readIssueReservation(filename, project.repository, id));
  let registration = await findRegistration(client, id);
  let resumed = true;
  let managed;

  async function adoptRecordedRun(prior) {
    if (!prior?.runId) return;
    // An initial not-found can precede another starter's successful registration.
    registration ??= await findRegistration(client, id);
    checkReservedRun(prior, id, registration?.runId);
  }

  if (!registration) {
    const prior = await readReservation();
    checkSupportedReservation(prior);
    await adoptRecordedRun(prior);
  }
  if (!registration) {
    if (issueWorkflowType(binding) === 'deliveryCoreV2') {
      // The old direct binding could have reached Temporal without a local reservation.
      const original = await describeIfPresent(client, binding.workflowId);
      if (original && retiredWorkflowTypes.has(original.type)) {
        throw startupError(retiredDeliveryRun(binding.workflowId, original.runId));
      }
      if (original?.status.name === 'RUNNING') {
        throw new ControllerStartupError(`工单已有运行中的 Workflow ${binding.workflowId} / ${original.runId}，请沿原 Run 核对`);
      }
    }
    const reserved = await checkIntakeBinding(() => reserveIssueIntake(project, binding, {...options, filename,
      async selectBinding({prior}) {
        checkSupportedReservation(prior);
        await adoptRecordedRun(prior);
        if (binding.coordinationOnly || binding.acceptance) return binding;
        const maxReviewRounds = prior?.intakeRequest
          ? prior.intakeRequest.maxReviewRounds
          : readIssueReviewMaxRounds(filename, project.repository, binding.containerId);
        return {...binding, engineVersion: DEFAULT_DELIVERY_ENGINE,
          gateManifest: prior?.intakeRequest?.gateManifest ?? (await import('./issue-delivery-core.mjs')).issueDeliveryManifest,
          ...(maxReviewRounds !== undefined && {maxReviewRounds})};
      },
    }));
    managed = reserved.managed;
    if (binding.coordinationOnly && !managed) throw new ControllerStartupError('只有已接入项目的工单可以登记父单协调流程');
    // 只读验收的结束回执来自任务对话，登记前先拒绝无法回读的情形。
    if (binding.acceptance && !managed) throw new ControllerStartupError('只读验收需要已接入项目与任务对话');
    if (binding.acceptance && reserved.request.bindTaskConversation !== true) throw new ControllerStartupError('只读验收需要任务对话接入');
    checkPathPolicyBinding(reserved.request, managed);
    if (!registration) {
      await adoptRecordedRun(await readReservation());
    }
    if (!registration) {
      // A reservation can survive an unsent start. Recheck its original pin before scheduling any native work.
      if (issueWorkflowType(binding) === 'deliveryCoreV2') {
        await checkIntakeBinding(() => requireCurrentPathScopeHooks(project.repository, managed.pathPolicy, {run: options.run,
          installationRequested: () => readExecutionConfig(filename, store =>
            isProjectGitHooksEnabled(store, project.repository, reserved.request.containerId ?? 'single-pr-default'))}));
      }
      try {
        const started = await client.workflow.start(issueWorkflowType(binding), {
          workflowId: id, taskQueue, args: [reserved.request],
          workflowIdReusePolicy: 'REJECT_DUPLICATE',
        });
        const runId = started.firstExecutionRunId;
        registration = {handle: client.workflow.getHandle(id, runId), runId};
        resumed = false;
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        registration = await findRegistration(client, id);
        if (!registration) await adoptRecordedRun(await readReservation());
        if (!registration) throw error;
      }
    }
  }
  // Verify the original owner before any Worker polls its queue.
  const {handle, runId} = registration;
  const history = await handle.fetchHistory();
  const start = history.events[0]?.workflowExecutionStartedEventAttributes;
  const workflowType = start?.workflowType?.name;
  if (retiredWorkflowTypes.has(workflowType)) {
    throw startupError(retiredDeliveryRun(id, start.originalExecutionRunId));
  }
  if (workflowType === 'parallelSliceCollection') {
    throw new ControllerStartupError('工单已登记为双切片任务，请沿原计划和双切片入口续办');
  }
  const payload = start?.input?.payloads?.[0]?.data;
  let request;
  try { request = payload && JSON.parse(Buffer.from(payload).toString()); }
  catch (error) { throw new ControllerStartupError('原工单 Run 缺少有效的登记绑定', {cause: error}); }
  const v2 = workflowType === 'deliveryCoreV2';
  if (!request || workflowType !== issueWorkflowType(binding) || (request.engineVersion === DEFAULT_DELIVERY_ENGINE) !== v2 ||
      start.taskQueue?.name !== taskQueue || request.acceptance !== binding.acceptance ||
      request.coordinationOnly !== binding.coordinationOnly || !Object.keys(binding).every(key => request[key] === binding[key])) {
    throw new ControllerStartupError('工单已登记，原项目配置、操作主机或状态目录与本次不同');
  }
  if (!runId || start.originalExecutionRunId !== runId) throw new ControllerStartupError('工单 Run 与原始执行不符');
  if (v2) {
    const reservation = await checkIntakeBinding(() => withPinnedIssueReservation(filename, project.repository, id,
      request, address, runId));
    managed = reservation.managed;
  } else {
    checkReservedRun(await readReservation(), id, runId);
    if (resumed) managed = await checkIntakeBinding(() => admitProjectTask(project,
      {id, workflowId: id, type: 'issueTaskIntake', ...acceptanceScope(request)},
      {...options, existingIntake: true, legacyIntake: request.pathPolicyDigest === undefined}));
    if (binding.acceptance && !managed) throw new ControllerStartupError('只读验收需要已接入项目与任务对话');
    checkPathPolicyBinding(request, managed);
  }
  return {handle, request, taskQueue, workflowType, resumed, runId, managed};
}

function withPinnedIssueReservation(filename, repository, id, request, address, runId) {
  if (!filename || !existsSync(filename)) throw new ControllerStartupError('缺少原工单的本地登记库');
  const store = openProjectStore(filename);
  try {
    return store.transaction(() => {
      const reservation = store.operation(repository, id);
      const project = store.get(repository);
      checkSupportedReservation(reservation);
      if (!project || ['removed', 'removing'].includes(project.state) || !reservation?.managed ||
          reservation.engineVersion !== DEFAULT_DELIVERY_ENGINE || reservation.address !== address ||
          reservation.onboardPlan !== project.onboardPlan || reservation.state !== 'reserved' ||
          !isDeepStrictEqual(reservation.intakeRequest, request)) {
        throw new ControllerStartupError('原 v2 工单 Run 与预留不符');
      }
      checkPathPolicyBinding(request, reservation.managed);
      checkReservedRun(reservation, id, runId);
      if (!reservation.runId) store.putOperation(repository, {...reservation, runId});
      return reservation;
    });
  } finally { store.close(); }
}

async function runVersionedDelivery({handle, request, taskQueue, resumed, runId, managed, project, profilePath, filename, client, address, orca}) {
  console.log(JSON.stringify({workflowId: request.workflowId, registration: handle.workflowId, runId, engineVersion: 'v2'}));
  const owner = {workflowId: handle.workflowId, runId, threadId: request.workflowId, repository: request.repository};
  const recordTerminal = status => {
    const phase = terminalDeliveryPhase(status);
    if (!phase) return false;
    observeDeliveryTermination(filename, owner, status);
    console.log(JSON.stringify({workflowId: request.workflowId, runId, phase, engineStatus: status}));
    return true;
  };
  const initialStatus = (await handle.describe()).status.name;
  if (initialStatus !== 'RUNNING') {
    if (recordTerminal(initialStatus)) return;
    const result = await handle.result({followRuns: false});
    recordDriveTerminal(filename, {threadId: request.workflowId, repository: request.repository,
      issue: request.issue, intakeRunId: runId}, result);
    console.log(JSON.stringify(result));
    return;
  }
  const native = await NativeConnection.connect({address});
  try {
    const {planIssueWorkspace, launchIssueWorkspace, recoverIssueWorkspace} =
      activitiesFor(request, project, profilePath, runId, managed.pathPolicy, filename);
    const {attachIssueConversation} = issueContinuationActivities({request, runId, client, filename, address, orca});
    const {issueDeliveryCoreActivities} = await import('./issue-delivery-core.mjs');
    const worker = await Worker.create({connection: native, taskQueue, maxHeartbeatThrottleInterval: '1 second',
      workflowsPath: fileURLToPath(new URL('../engine/delivery-core-v2.ts', import.meta.url)),
      activities: {planIssueWorkspace, launchIssueWorkspace, recoverIssueWorkspace,
        ...issueDeliveryCoreActivities({request, project, managed, filename, runId, attachIssueConversation})},
    });
    const stop = () => worker.shutdown();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const result = await worker.runUntil(async () => {
        if (resumed) {
          try { await handle.signal('recheckIssueWorktree'); }
          catch (error) { if (!(error instanceof WorkflowNotFoundError)) throw error; }
        }
        return handle.result({followRuns: false});
      }, {promiseCompletionTimeout: '5s'});
      console.log(JSON.stringify(result));
    } catch (error) {
      if (!recordTerminal((await handle.describe()).status.name)) throw error;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } finally { await native.close(); }
}

// 开工提示按实际授权分支生成：线程已绑定原主会话时，交付 Worker 不是该会话，也不该被要求访问任务对话。
function plannedTaskConversation(request, stateFile) {
  if (request.businessType === acceptanceDefinition.businessType) return {owner: null};
  const starter = request.startupContinuation?.starter?.sessionId;
  if (!stateFile) return { owner: starter ?? null };
  const store = openProjectStore(stateFile);
  try {
    return { owner: communicationService(store).reserveLaunchOwner(request, starter) };
  } finally {
    store.close();
  }
}

export async function resolveIssueWorktreePlan(request, project, pathPolicy, {
  readTitle = openIssueTitle,
  readConfig = readExecutionConfig,
  planWorktree = planIssueWorktree,
  stateFile,
  taskConversation,
} = {}) {
  const issueTitle = await readTitle(request.repository, request.issue, {verifyRepository: true});
  const {enableDisplayName, enableGitHooks} = await readConfig(stateFile, store => ({
    enableDisplayName: isWorktreeDisplayNameEnabled(store),
    // 钩子配置在建树计划里固定，之后的修改只影响新登记的工单。
    enableGitHooks: request.acceptance !== 'read-only' &&
      isProjectGitHooksEnabled(store, request.repository, request.containerId ?? 'single-pr-default'),
  }));
  let agentProfile;
  if (stateFile && existsSync(stateFile)) {
    const store = openProjectStore(stateFile, {readOnly: true});
    try {
      const role = request.acceptance === 'read-only' ? 'acceptance' : 'delivery';
      const {agent, model, effort} = resolveRoleAgentProfile(store, role, {repository: request.repository, strictEnv: true});
      agentProfile = {agent, model, effort};
    } finally { store.close(); }
  }
  return planWorktree({...request, issueTitle: request.issueCard?.title ?? issueTitle,
    displayTitle: request.issueCard?.title ?? request.issueTitle ?? issueTitle,
    enableDisplayName, enableGitHooks, ...(agentProfile && {agentProfile}),
    ...(request.bindTaskConversation && {communicationControlRoot: fileURLToPath(new URL('../../', import.meta.url)),
      resolveConversation: () => taskConversation ?? plannedTaskConversation(request, stateFile)}),
    ...(request.acceptance !== 'read-only' && {allowedPaths: pathPolicy?.allowlist ?? project.allowedPaths})});
}

export async function withReadonlyLaunch(stateFile, bindingId, launchOrRecover) {
  const store = openProjectStore(stateFile);
  try {
    const state = store.beginReadonlyLaunch(bindingId);
    let attempted = false;
    let receipt;
    try {
      receipt = await launchOrRecover(state, operationKey => {
        store.markReadonlyLaunchAttempt(bindingId, operationKey);
        attempted = true;
      });
    } catch (error) {
      const refused = attempted && !state.awaitingReceipt && !state.nativeOperationId &&
        nativeWriteUnsent(error);
      store.finishReadonlyLaunch(bindingId, {
        ...(error.operationId && {nativeOperationId: error.operationId}),
        ...(refused && {awaitingReceipt: false}),
      });
      throw error;
    }
    store.finishReadonlyLaunch(bindingId, {sessionId: receipt.result.launch.outcome.sessionId, awaitingReceipt: false});
    return receipt;
  } finally { store.close(); }
}

function readonlyInstance(store, request) {
  const {projectId} = store.projectIdentity(request.repository);
  if (request.businessType === acceptanceDefinition.businessType) {
    if (projectId !== request.projectId) throw new Error('只读验收项目身份已变化');
    return store.instance(projectId, request.containerId, request.instanceId);
  }
  return store.instanceByLegacyWorkflowId(projectId, request.workflowId + '-intake');
}

export async function releaseReadonlyIssueWorkspaces(stateFile, request, {sessionDetached = readonlySessionDetached} = {}) {
  if (!stateFile || request.acceptance !== 'read-only') return;
  const store = openProjectStore(stateFile);
  try {
    const instance = readonlyInstance(store, request);
    if (!instance) return;
    for (const row of store.resourceBindings(instance.projectId, instance.containerId, instance.instanceId)) {
      if (row.resourceKind !== 'readonly-workspace' || row.state !== 'active') continue;
      if (!row.data.sessionId && !row.data.awaitingReceipt) store.releaseReadonlyWorkspace(row.bindingId);
      else if (await sessionDetached(row)) {
        store.releaseReadonlyWorkspace(row.bindingId, {launch: row.data, detached: true});
      }
    }
  } finally { store.close(); }
}

export function pendingIssueWorkspace(error, {recover, prepared = false, acceptance}) {
  const initial = recover === false && !prepared && acceptance !== 'read-only' &&
    error.code === 'ISSUE_WORKTREE_PENDING' && !error.operationId && !error.writer;
  return {
    status: 'pending',
    nativeOperationId: error.operationId,
    reason: error.message,
    ...(error.writer && {writer: error.writer}),
    ...(initial && error.createUnsent === true && {createUnsent: true}),
    ...(initial && error.preCreateReadUnavailable === true && {
      preCreateReadUnavailable: true,
      ...(error.preCreateReadStage && {preCreateReadStage: error.preCreateReadStage}),
    }),
  };
}

function activitiesFor(request, project, profilePath, runId, pathPolicy, stateFile) {
  function checkRegistration() {
    const execution = activityInfo().workflowExecution;
    if (execution?.workflowId !== request.workflowId + '-intake' || execution.runId !== runId) {
      throw new Error('Activity 与工单登记的 Workflow/Run 不符');
    }
  }
  async function observe(plan, options) {
    // Once launched, every error (including a malformed receipt) is reconciled against the same intent.
    checkRegistration();
    if (plan.repository !== request.repository || plan.issue !== request.issue ||
        plan.workflowId !== request.workflowId || plan.baseRef !== 'refs/remotes/origin/' + project.baseBranch) {
      throw new Error('工作树操作与在途工单绑定不符');
    }
    let prepared = false;
    try {
      let noted = false;
      // 钩子开关已在建树计划里固定：未启用时 claim 不带任务绑定，提交与直推不拦，由发布门禁兜底。
      const pin = plan.enableGitHooks ? pathPolicy ?? bindWorktreeScope(plan.repository, plan.workflowId, project.allowedPaths) : undefined;
      const receipt = await prepareIssueWorktree(request.acceptance === 'read-only' ? {...plan, role: 'read-only-acceptance'} : plan, { ...options,
        withReadonlyLaunch: launch => withReadonlyLaunch(stateFile, 'readonly-workspace:' + plan.operationId, launch),
        reserveReadonlyLaunch(resource) {
          const store = openProjectStore(stateFile);
          try {
            const instance = readonlyInstance(store, request);
            if (!instance) throw new Error('只读验收缺少登记实例');
            return store.reserveReadonlyWorkspace({...instance, bindingId: 'readonly-workspace:' + plan.operationId, ...resource});
          } finally { store.close(); }
        },
        ...(plan.enableGitHooks && { binding: baseSha => ({ role: 'delivery', baseSha,
          pathPolicy: pin }) }),
        // 命名结果在建树后立即按原工作树身份和操作键落库，供工作台回读与补名续办；记录失败不影响开工。
        noteNaming: async (tree, naming) => {
          noted = true;
          await withNamingStore(store => saveIssueTreeNaming(store, request, plan, {result: {worktree: tree, naming}}));
        } });
      prepared = true;
      // 新建时命名结果已经落库；续办与回读的回执不带命名结果，只按 Orca 现值归入。
      if (receipt.result.worktree?.identity?.key && !noted) {
        await withNamingStore(store => saveIssueTreeNaming(store, request, plan, receipt));
      }
      const checked = await readProject(profilePath, {worktreePath: receipt.result.worktree.path});
      const digest = request.businessType === acceptanceDefinition.businessType ? acceptanceDigest : projectDigest;
      if (digest(checked) !== request.profileDigest) throw new Error('项目清单已变化');
      const input = taskBinding(receipt, checked, request.workflowId, request.issue, request.pathPolicyDigest, request.pathMode);
      return {status: 'bound', binding: {input, receipt}};
    } catch (error) {
      return pendingIssueWorkspace(error, {recover: options.recover, prepared, acceptance: request.acceptance});
    }
  }
  return {
    async planIssueWorkspace() {
      checkRegistration();
      return resolveIssueWorktreePlan(request, project, pathPolicy, {stateFile});
    },
    async launchIssueWorkspace(plan) {
      heartbeat(plan.operationId);
      const timer = setInterval(() => heartbeat(plan.operationId), 4000);
      try { return await observe(plan, {recover: false}); }
      finally { clearInterval(timer); }
    },
    recoverIssueWorkspace: (plan, nativeOperationId) => observe(plan, { recover: true, nativeOperationId }),
  };
}

function acceptanceBinding(project, issue, legacyId, filename) {
  if (!filename || !existsSync(filename)) throw new Error('只读验收需要已接入项目与任务对话');
  const store = openProjectStore(filename);
  try {
    const registered = store.projectIdentity(project.repository);
    if (!registered) throw new Error('只读验收需要已接入项目与任务对话');
    const {threadId, projectId, containerId, instanceId} = acceptanceSubject(project.repository, registered.projectId, issue);
    const legacy = store.operation(project.repository, legacyId + '-intake');
    if (legacy?.intakeRequest?.acceptance === 'read-only' && !store.operation(project.repository, threadId + '-intake')) {
      return {workflowId: legacyId};
    }
    return {workflowId: threadId, businessType: acceptanceDefinition.businessType, projectId, containerId, instanceId};
  } finally { store.close(); }
}

function rememberAcceptanceTerminal(filename, request, runId, result) {
  const store = openProjectStore(filename);
  try {
    store.transaction(() => {
      const id = request.workflowId + '-intake';
      const operation = store.operation(request.repository, id);
      if (operation?.businessType !== acceptanceDefinition.businessType || operation.runId && operation.runId !== runId) {
        throw new ControllerStartupError('只读验收结案与原登记不符');
      }
      finishAcceptanceInstance(store, {...request, threadId: request.workflowId}, result?.acceptance);
      store.putOperation(request.repository, {...operation, runId, state: 'done'});
    });
  } finally { store.close(); }
}

async function requireControllerRegistry(filename, repository, workflowId, address) {
  const invalid = () => new ControllerStartupError('工单控制服务缺少有效的受管项目登记库');
  if (!path.isAbsolute(filename ?? '')) throw invalid();
  try {
    if (!(await stat(filename)).isFile()) throw invalid();
  } catch (error) {
    if (error instanceof ControllerStartupError) throw error;
    throw new ControllerStartupError('工单控制服务无法读取受管项目登记库', {cause: error});
  }
  return checkIntakeBinding(() => {
    const store = openProjectStore(filename, {readOnly: true});
    try {
      const entry = store.get(repository);
      if (!entry || ['removed', 'removing'].includes(entry.state)) throw invalid();
      const id = workflowId + '-intake';
      const reservation = store.operation(repository, id);
      const prior = reservation ?? store.operation(repository, workflowId);
      checkSupportedReservation(prior);
      if (prior?.address && prior.address !== address) {
        throw new ControllerStartupError('工单控制服务须使用原登记的 Temporal 地址');
      }
      return reservation;
    } finally { store.close(); }
  });
}

const nonDeliveryFailurePhase = status => status === 'TIMED_OUT' ? 'timed_out' : terminalDeliveryPhase(status);

async function prepareIssueStateRoot() {
  const directory = path.resolve(process.env.XIESHU_STATE_DIR ?? '.xieshu/tasks');
  try {
    await mkdir(directory, {recursive: true, mode: 0o700});
    return await realpath(directory);
  } catch (cause) {
    if (['EEXIST', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS', 'ELOOP', 'ENAMETOOLONG'].includes(cause.code)) {
      throw new ControllerStartupError(`工单状态目录配置无效（${cause.code}）：${directory}`, {cause});
    }
    throw cause;
  }
}

/** The registration runs on the operator's Temporal service before Orca receives a create request. */
export async function runIssueTask(issue, filename, {coordinationOnly = false, acceptance, wakeGateway,
  engineVersion = process.env.XIESHU_DELIVERY_ENGINE, controllerWorkflowId, cwd = process.env.INIT_CWD || process.cwd()} = {}) {
  checkDeliveryEngine(engineVersion);
  const continuationStarter = issueControllerStarter();
  let profilePath, project;
  try {
    profilePath = await realpath(filename);
    if (!(await stat(profilePath)).isFile()) throw new Error('项目清单不是普通文件');
    project = parseProject(JSON.parse(await readFile(profilePath, 'utf8')));
  } catch (error) {
    throw new ControllerStartupError('工单控制服务项目清单缺失或无效：' + filename, {cause: error});
  }
  const legacyId = issueTaskId(project.repository, issue);
  const address = process.env.TEMPORAL_ADDRESS;
  let configuredStore;
  if (controllerWorkflowId !== undefined) {
    if (controllerWorkflowId !== legacyId) throw new ControllerStartupError('项目清单与实际工单单元的绑定不符');
    configuredStore = process.env.XIESHU_PROJECT_STATE;
    const reservation = await requireControllerRegistry(configuredStore, project.repository, legacyId, address);
    // The unit carries the issue key. Its original registration determines the workflow type.
    ({acceptance, coordinationOnly = false} = reservation?.intakeRequest ?? {});
  } else if (acceptance) configuredStore = await projectStorePath({required: false});
  if (acceptance !== undefined && acceptance !== 'read-only') throw new ControllerStartupError('只支持 --accept read-only（只读验收）');
  if (typeof coordinationOnly !== 'boolean') throw new ControllerStartupError('工单登记的父单协调模式无效');
  if (acceptance && coordinationOnly) throw new ControllerStartupError('只读验收不能用于父单协调');
  if (!acceptance && !project.workflow) {
    throw new ControllerStartupError('工单控制服务项目清单缺失或无效（需要单 PR 容器）：' + filename);
  }
  const scoped = acceptance && controllerWorkflowId === undefined
    ? acceptanceBinding(project, issue, legacyId, configuredStore) : {workflowId: legacyId};
  const {workflowId, businessType} = scoped;
  const stateRoot = await prepareIssueStateRoot();
  const binding = {...scoped, issue, repository: project.repository, baseBranch: project.baseBranch,
    profileDigest: (businessType ? acceptanceDigest : projectDigest)(project), controllerHost: hostname(), stateRoot,
    ...(coordinationOnly && {coordinationOnly: true}), ...(acceptance && {acceptance})};
  const connection = await Connection.connect({address});
  let native;
  try {
    const client = new Client({connection});
    const orca = issueContinuationOrca();
    const options = process.env.XIESHU_MANUAL_CONTINUATION === '1' ? {} : {
      resolveContinuationStarter: () => continuationStarter === undefined
        ? resolveIssueContinuationStarter(project.repository, orca, {cwd})
        : continuationStarter ?? undefined,
    };
    const registry = configuredStore ?? await projectStorePath({required: false});
    const {handle, request, taskQueue, workflowType, resumed, runId, managed} = await registerIssueTask(client, binding, project,
      {...options, engineVersion, address, filename: registry});
    const store = managed && registry;
    if (workflowType === 'deliveryCoreV2') {
      return await runVersionedDelivery({handle, request, taskQueue, resumed, runId, managed, project, profilePath,
        filename: store, client, address, orca});
    }
    const rememberTerminal = async result => {
      if (businessType === acceptanceDefinition.businessType) rememberAcceptanceTerminal(store, request, runId, result);
      await releaseReadonlyIssueWorkspaces(store, request);
      recordDriveTerminal(store, {threadId: workflowId, repository: project.repository, issue, intakeRunId: runId}, result);
    };
    console.log(JSON.stringify({workflowId, registration: handle.workflowId, repository: project.repository, issue}));
    const engineStatus = (await handle.describe()).status.name;
    if (engineStatus !== 'RUNNING') {
      const phase = nonDeliveryFailurePhase(engineStatus);
      if (phase) {
        await rememberTerminal({phase});
        // Foreground callers still receive the original Temporal failure after observing it.
        if (continuationStarter === undefined) await handle.result({followRuns: false});
        console.log(JSON.stringify({workflowId, phase: 'ended', engineStatus, runId}));
        return;
      }
      const result = await handle.result({followRuns: false});
      await rememberTerminal(result);
      console.log(JSON.stringify(result));
      return;
    }
    native = await NativeConnection.connect({address});
    const worker = await Worker.create({
      connection: native, taskQueue,
      workflowsPath: fileURLToPath(new URL('../engine/issue-non-delivery.ts', import.meta.url)),
      activities: { ...activitiesFor(request, project, profilePath, runId, managed?.pathPolicy, store),
        ...issueContinuationActivities({request, runId, client, filename: store, address, orca, wakeGateway}) },
    });
    const result = await worker.runUntil(async () => {
      const rechecked = new Set();
      let last;
      while ((await handle.describe()).status.name === 'RUNNING') {
        const {phase, reason} = await handle.query('issueStatus');
        const summary = JSON.stringify({workflowId, issue, phase, reason});
        if (last !== summary) console.log(summary);
        last = summary;
        if (resumed && !rechecked.has(phase) &&
            ['awaiting-worktree-reconciliation', 'awaiting-worktree-plan', 'awaiting-task-conversation'].includes(phase)) {
          await handle.signal('recheckIssueWorktree');
          rechecked.add(phase);
        }
        await delay(1000);
      }
      return handle.result();
    }, {promiseCompletionTimeout: '5s'}).catch(async error => {
      if (request.acceptance === 'read-only') {
        const status = (await handle.describe()).status.name;
        const phase = nonDeliveryFailurePhase(status);
        if (phase) await rememberTerminal({phase});
      }
      throw error;
    });
    await rememberTerminal(result);
    if (request.acceptance === 'read-only') console.log(JSON.stringify(result));
  } finally {
    if (native) await native.close();
    await connection.close();
  }
}
