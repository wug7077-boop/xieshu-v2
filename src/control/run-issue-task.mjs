import { mkdir, readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { activityInfo, heartbeat } from '@temporalio/activity';
import { NativeConnection, Worker } from '@temporalio/worker';
import { parseProject, requireSinglePrProfile, projectDigest } from '../domain/project.mjs';
import { acceptanceDefinition, acceptanceDigest, acceptanceScope, acceptanceSubject,
  finishAcceptanceInstance } from '../business/acceptance/index.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { bindWorktreeScope } from '../domain/path-policy.mjs';
import { openIssueTitle } from '../github/api.mjs';
import { planIssueWorktree, prepareIssueWorktree, readonlySessionDetached } from '../agents/issue-worktree.mjs';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { nativeLaunchRefused } from '../agents/workspace-writer.mjs';
import { readProject } from './read-project.mjs';
import { admitProjectTask, reserveIssueIntake } from './project-admission.mjs';
import { DEFAULT_DELIVERY_ENGINE, validateDeliveryEngine } from './delivery-engine.mjs';
import { taskBinding } from './task-binding.mjs';
import { runBoundTask } from './run-bound-task.mjs';
import { isFlowPluginEnabled } from './flow-plugins.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { issueControllerStarter } from './issue-controller.mjs';
import { advanceDeliveryCandidateReview, dispatchIssueDelegation } from './issue-delegation.mjs';
import { issueContinuationActivities, resolveIssueContinuationStarter } from './issue-continuation-activities.mjs';
import { communicationService } from './communication.mjs';
import { controllerWakeClient, issueCoordinatorSettings } from './controller-wake-client.mjs';
import { issueDeliveryObservations } from './issue-delivery-observations.mjs';
import { observeDeliveryTermination, terminalDeliveryPhase } from './delivery-terminal.mjs';
import { recordDriveTerminal } from './communication-drive.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';
import { saveIssueTreeNaming, withNamingStore } from './worktree-naming.mjs';

function issueWorkflowType(request) {
  if (request.acceptance === 'read-only') return 'readOnlyAcceptance';
  if (request.coordinationOnly === true) return 'issueCoordination';
  return request.engineVersion === 'v2' ? 'deliveryCoreV2' : 'issueTaskIntake';
}

async function findRegistration(client, id) {
  const handle = client.workflow.getHandle(id);
  try {
    const info = await handle.describe();
    return client.workflow.getHandle(id, info.runId);
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

export async function registerIssueTask(client, binding, project, options = {}) {
  const {engineVersion = process.env.XIESHU_DELIVERY_ENGINE} = options;
  const requestedEngine = validateDeliveryEngine(engineVersion);
  const id = binding.workflowId + '-intake';
  const taskQueue = 'xieshu-v2-' + id;
  let handle = await findRegistration(client, id);
  const filename = options.filename ?? await projectStorePath({required: false});
  let resumed = true;
  let managed;
  if (!handle) {
    const reserved = await reserveIssueIntake(project, binding, {...options, filename,
      async selectBinding({registered, prior}) {
        const engine = prior ? prior.engineVersion : requestedEngine ?? (registered ? DEFAULT_DELIVERY_ENGINE : 'v1');
        if (engine !== 'v2' || binding.coordinationOnly || binding.acceptance) return binding;
        return {...binding, engineVersion: 'v2',
          gateManifest: prior?.intakeRequest?.gateManifest ?? (await import('./issue-delivery-core.mjs')).issueDeliveryManifest};
      },
    });
    managed = reserved.managed;
    if (binding.coordinationOnly && !managed) throw new Error('只有已接入项目的工单可以登记父单协调流程');
    // 只读验收的结束回执来自任务对话，登记前先拒绝无法回读的情形。
    if (binding.acceptance && !managed) throw new Error('只读验收需要已接入项目与任务对话');
    if (binding.acceptance && reserved.request.bindTaskConversation !== true) throw new Error('只读验收需要任务对话接入');
    try {
      const started = await client.workflow.start(issueWorkflowType(reserved.request), {
        workflowId: id, taskQueue, args: [reserved.request],
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
      handle = client.workflow.getHandle(id, started.firstExecutionRunId);
      resumed = false;
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      handle = await findRegistration(client, id);
      if (!handle) throw error;
    }
  }
  // Verify the original owner before any Worker polls its queue.
  const history = await handle.fetchHistory();
  const start = history.events[0]?.workflowExecutionStartedEventAttributes;
  const payload = start?.input?.payloads?.[0]?.data;
  const request = payload && JSON.parse(Buffer.from(payload).toString());
  const workflowType = start?.workflowType?.name;
  if (workflowType === 'parallelSliceCollection') {
    throw new Error('工单已登记为双切片任务，请沿原计划和双切片入口续办');
  }
  const v2 = workflowType === 'deliveryCoreV2';
  const expectedType = request && issueWorkflowType(request);
  const legacyNonDelivery = workflowType === 'issueTaskIntake' &&
    (expectedType === 'readOnlyAcceptance' || expectedType === 'issueCoordination');
  if (!request || (workflowType !== expectedType && !legacyNonDelivery) || (request.engineVersion === 'v2') !== v2 ||
      start.taskQueue?.name !== taskQueue || request.acceptance !== binding.acceptance ||
      request.coordinationOnly !== binding.coordinationOnly || !Object.keys(binding).every(key => request[key] === binding[key])) {
    throw new Error('工单已登记，原项目配置、操作主机或状态目录与本次不同');
  }
  if (v2) {
    const reservation = bindDeliveryRun(filename, project.repository, id, request, start.originalExecutionRunId);
    managed = reservation.managed;
  } else if (resumed) managed = await admitProjectTask(project, {id, workflowId: id, type: 'issueTaskIntake', ...acceptanceScope(request)},
    {...options, existingIntake: true, legacyIntake: request.pathPolicyDigest === undefined});
  if (binding.acceptance && !managed) throw new Error('只读验收需要已接入项目与任务对话');
  if (request.pathPolicyDigest !== managed?.pathPolicy?.digest || request.pathMode !== managed?.pathPolicy?.mode) {
    throw new Error('工单路径门禁与原登记版本不符');
  }
  return {handle, request, taskQueue, workflowType, resumed, runId: start.originalExecutionRunId, managed};
}

function bindDeliveryRun(filename, repository, id, request, runId) {
  if (!filename || !runId) throw new Error('缺少原 v2 工单 Run 或本地登记库');
  const store = openProjectStore(filename);
  try {
    return store.transaction(() => {
      const reservation = store.operation(repository, id);
      const project = store.get(repository);
      if (reservation?.engineVersion !== 'v2' || reservation.type !== 'issueTaskIntake' ||
          reservation.workflowId !== id || reservation.onboardPlan !== project?.onboardPlan ||
          reservation.state !== 'reserved' || (reservation.runId && reservation.runId !== runId) ||
          !isDeepStrictEqual(reservation.intakeRequest, request)) throw new Error('原 v2 工单 Run 与预留不符');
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
  pluginEnabled = isFlowPluginEnabled,
  planWorktree = planIssueWorktree,
  stateFile,
  taskConversation,
} = {}) {
  const issueTitle = await readTitle(request.repository, request.issue, {verifyRepository: true});
  const enableDisplayName = await pluginEnabled('orca-issue-display-name');
  // 钩子开关在建树计划里固定：之后的启停只影响新登记的工单。
  const enableGitHooks = request.acceptance !== 'read-only' &&
    await pluginEnabled('project-git-hooks', {repository: request.repository, containerId: 'single-pr-default'});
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
        !error.operationId && nativeLaunchRefused(error);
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
    try {
      let noted = false;
      // 钩子开关已在建树计划里固定：未启用时 claim 不带任务绑定，提交与直推不拦，由发布门禁兜底。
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
          pathPolicy: pathPolicy ?? bindWorktreeScope(plan.repository, plan.workflowId, project.allowedPaths) }) }),
        // 命名结果在建树后立即按原工作树身份和操作键落库，供工作台回读与补名续办；记录失败不影响开工。
        noteNaming: async (tree, naming) => {
          noted = true;
          await withNamingStore(store => saveIssueTreeNaming(store, request, plan, {result: {worktree: tree, naming}}));
        } });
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
      return {status: 'pending', nativeOperationId: error.operationId, reason: error.message, ...(error.writer && {writer: error.writer})};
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
    async delegateIssueWork(binding, {actor, delegation, candidateReview}, plan) {
      checkRegistration();
      if (request.acceptance === 'read-only') return {status: 'blocked', reason: '只读验收不受理派工'};
      heartbeat();
      const timer = setInterval(heartbeat, 4000);
      let store;
      try {
        store = openProjectStore(await projectStorePath());
        const registration = {intake: request, binding, runId, enableHooks: plan.enableGitHooks === true,
          ...issueCoordinatorSettings(binding.workflowId)};
        if (candidateReview) return await advanceDeliveryCandidateReview(store, registration, candidateReview);
        return await dispatchIssueDelegation(store, registration, actor, delegation);
      } catch (error) {
        if (error.status === undefined) throw error;
        const {status, ...details} = error;
        return {...details, status: 'blocked', reason: error.message};
      } finally {
        clearInterval(timer);
        store?.close();
      }
    },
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
        throw new Error('只读验收结案与原登记不符');
      }
      finishAcceptanceInstance(store, {...request, threadId: request.workflowId}, result?.acceptance);
      store.putOperation(request.repository, {...operation, runId, state: 'done'});
    });
  } finally { store.close(); }
}

/** The registration runs on the operator's Temporal service before Orca receives a create request. */
export async function runIssueTask(issue, filename, {coordinationOnly = false, acceptance, wakeGateway,
  engineVersion = process.env.XIESHU_DELIVERY_ENGINE} = {}) {
  validateDeliveryEngine(engineVersion);
  if (acceptance !== undefined && acceptance !== 'read-only') throw new Error('只支持 --accept read-only（只读验收）');
  if (acceptance && coordinationOnly) throw new Error('只读验收不能用于父单协调');
  const profilePath = await realpath(filename);
  const parsed = JSON.parse(await readFile(profilePath, 'utf8'));
  const project = acceptance ? parseProject(parsed) : requireSinglePrProfile(parsed);
  const legacyId = issueTaskId(project.repository, issue);
  const configuredStore = acceptance && await projectStorePath({required: false});
  const scoped = acceptance ? acceptanceBinding(project, issue, legacyId, configuredStore) : {workflowId: legacyId};
  const {workflowId, businessType} = scoped;
  const stateRoot = path.resolve(process.env.XIESHU_STATE_DIR ?? '.xieshu/tasks');
  await mkdir(stateRoot, {recursive: true, mode: 0o700});
  const binding = {...scoped, issue, repository: project.repository, baseBranch: project.baseBranch,
    profileDigest: (businessType ? acceptanceDigest : projectDigest)(project), controllerHost: hostname(), stateRoot: await realpath(stateRoot),
    ...(coordinationOnly && {coordinationOnly: true}), ...(acceptance && {acceptance})};
  const address = process.env.TEMPORAL_ADDRESS;
  const connection = await Connection.connect({address});
  let native, syncInterval;
  try {
    const client = new Client({connection});
    const orca = issueContinuationOrca();
    const continuationStarter = issueControllerStarter();
    const options = process.env.XIESHU_MANUAL_CONTINUATION === '1' ? {} : {
      resolveContinuationStarter: () => continuationStarter === undefined
        ? resolveIssueContinuationStarter(project.repository, orca)
        : continuationStarter ?? undefined,
    };
    const {handle, request, taskQueue, workflowType, resumed, runId, managed} = await registerIssueTask(client, binding, project,
      {...options, engineVersion, ...(configuredStore && {filename: configuredStore})});
    const store = managed && (configuredStore || await projectStorePath());
    if (workflowType === 'deliveryCoreV2') {
      return await runVersionedDelivery({handle, request, taskQueue, resumed, runId, managed, project, profilePath,
        filename: store, client, address, orca});
    }
    const gateway = wakeGateway ?? controllerWakeClient(workflowId);
    const observe = store && !businessType && process.env.XIESHU_MANUAL_CONTINUATION !== '1' && request.bindTaskConversation &&
      issueDeliveryObservations(store, {workflowId, repository: project.repository, intakeRunId: runId}, gateway);
    if (observe) {
      // Retry the same queued observations during idle approval or continuation waits.
      syncInterval = setInterval(() => observe.flush().catch(error =>
        console.error('交付唤醒观察待同步：' + error.message)), 3500);
      syncInterval.unref();
    }
    const rememberTerminal = async result => {
      if (businessType === acceptanceDefinition.businessType) rememberAcceptanceTerminal(store, request, runId, result);
      await releaseReadonlyIssueWorkspaces(store, request);
      recordDriveTerminal(store, {threadId: workflowId, repository: project.repository, issue, intakeRunId: runId}, result);
      if (observe && result?.phase) {
        observe.record({...result, state: 'ended'});
        try { await observe.flush(); }
        catch (error) {
          // A managed systemd service retries its original completed Run. A foreground
          // task can finish offline and reconcile the saved observation on next resume.
          if (continuationStarter !== undefined) throw error;
          console.error('终态唤醒待同步：' + error.message);
        }
      }
    };
    console.log(JSON.stringify({workflowId, registration: handle.workflowId, repository: project.repository, issue}));
    const engineStatus = (await handle.describe()).status.name;
    if (engineStatus !== 'RUNNING') {
      if (['CANCELLED', 'TERMINATED', 'FAILED', 'TIMED_OUT'].includes(engineStatus)) {
        const phase = ['CANCELLED', 'TERMINATED'].includes(engineStatus) ? 'cancelled' : engineStatus.toLowerCase();
        await rememberTerminal({phase});
      }
      if (continuationStarter !== undefined && ['FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT'].includes(engineStatus)) {
        console.log(JSON.stringify({workflowId, phase: 'ended', engineStatus, runId}));
        return;
      }
      const result = await handle.result();
      await rememberTerminal(result);
      console.log(JSON.stringify(result));
      return;
    }
    native = await NativeConnection.connect({address});
    const workflowFile = workflowType === 'issueTaskIntake' ? 'issue-intake.ts' : 'issue-non-delivery.ts';
    const worker = await Worker.create({
      connection: native, taskQueue,
      workflowsPath: fileURLToPath(new URL('../engine/' + workflowFile, import.meta.url)),
      activities: { ...activitiesFor(request, project, profilePath, runId, managed?.pathPolicy, store),
        ...issueContinuationActivities({request, runId, client, filename: store, address, orca, wakeGateway: gateway}) },
    });
    const result = await worker.runUntil(async () => {
      const rechecked = new Set();
      let last;
      while ((await handle.describe()).status.name === 'RUNNING') {
        const {phase, reason, childRunId, receipt} = await handle.query('issueStatus');
        const summary = JSON.stringify({workflowId, issue, phase, reason, childRunId});
        if (last !== summary) console.log(summary);
        last = summary;
        if (resumed && !rechecked.has(phase) &&
            ['awaiting-worktree-reconciliation', 'awaiting-worktree-plan', 'awaiting-task-conversation'].includes(phase)) {
          await handle.signal('recheckIssueWorktree');
          rechecked.add(phase);
        }
        if (childRunId) {
          await runBoundTask({id: workflowId, receipt, profilePath, issue, childRunId, intakeRunId: runId,
            observeDelivery: observe?.record, automaticReview: request.bindTaskConversation === true});
          break;
        }
        await delay(1000);
      }
      return handle.result();
    }, {promiseCompletionTimeout: '5s'}).catch(async error => {
      if (request.acceptance === 'read-only') {
        const status = (await handle.describe()).status.name;
        if (['CANCELLED', 'TERMINATED', 'FAILED', 'TIMED_OUT'].includes(status)) {
          await rememberTerminal({phase: ['CANCELLED', 'TERMINATED'].includes(status) ? 'cancelled' : status.toLowerCase()});
        }
      }
      throw error;
    });
    await rememberTerminal(result);
    if (request.acceptance === 'read-only') console.log(JSON.stringify(result));
  } finally {
    clearInterval(syncInterval);
    if (native) await native.close();
    await connection.close();
  }
}
