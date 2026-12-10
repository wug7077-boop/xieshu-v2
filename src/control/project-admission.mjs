import { existsSync } from 'node:fs';
import { bindPathPolicy } from '../domain/path-policy.mjs';
import { parseProject, projectDigest, requireSinglePrProfile } from '../domain/project.mjs';
import { acceptanceDefinition, acceptanceDigest, acceptanceScope, acceptanceSubject,
  reserveAcceptanceInstance } from '../business/acceptance/index.mjs';
import { isReadinessBlocker, projectHealth } from './project-health.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { isIssueRevisionAdmissionEnabled, isProjectGitHooksEnabled } from './config-read.mjs';
import { assertApprovedIssueCard, incompleteIssueMessage } from './issue-approval.mjs';
import { readIssueForIntake } from './issue-admission.mjs';
import { retiredDeliveryRun } from './delivery-engine.mjs';
import { openProjectStore, projectStorePath, singlePrPathFloor } from './project-store.mjs';
import { pathScopeHookUpgradeRequired, pathScopeNeedsCurrentHooks, requireCurrentPathScopeHooks } from './project-git-hooks.mjs';

function pinned(project) {
  return {repositoryId: project.repositoryId, workflowBlob: project.workflowBlob};
}

function issueModeFor(profile, registered) {
  return registered?.issuePolicy ?? registered?.profile.issueAdmission ?? profile.issueAdmission ?? 'off';
}

export async function projectIssueMode(profile, {filename} = {}) {
  const storePath = filename ?? await projectStorePath({required: false});
  if (!storePath || !existsSync(storePath)) return issueModeFor(profile);
  const store = openProjectStore(storePath, {readOnly: true});
  try { return issueModeFor(profile, store.get(profile.repository)); }
  finally { store.close(); }
}

/** Reserve an operation before any external start. The reservation survives lost
 * start responses and is allowed to resume while the repository is paused. */
async function reserveProjectTask(profile, operation, {filename, health = projectHealth, issueMode, intake, existingIntake = false,
  onboardPlan, legacyIntake = false, run,
  address = operation.type === 'writer' ? undefined : process.env.TEMPORAL_ADDRESS} = {}) {
  const storePath = filename ?? await projectStorePath({required: false});
  if (!storePath || !existsSync(storePath)) return undefined;
  const store = openProjectStore(storePath);
  const repository = profile.repository;
  const acceptance = operation.businessType === acceptanceDefinition.businessType;
  const digest = acceptance ? acceptanceDigest : projectDigest;
  const expectedDigest = digest(profile);
  function whileAdmitted(action) {
    const result = store.transaction(() => {
      const current = registered();
      const previous = current && known(current);
      store.assertProjectTaskAdmissible(repository, previous ?? operation, {
        recovering: Boolean(previous && previous.state !== 'done'),
      });
      const blocked = store.uninstallAdmissionBlocker(repository);
      return blocked ? {blocked} : action(current, previous);
    });
    if (result?.blocked) throw new Error(result.blocked);
    return result;
  }
  function registered() {
    const current = store.get(repository);
    if (current && digest(current.profile) !== expectedDigest) throw new Error('项目清单与已登记版本不符');
    if (current && acceptance) {
      const scope = acceptanceSubject(repository, store.projectIdentity(repository).projectId, operation.issue);
      if (operation.workflowId !== scope.threadId + '-intake' ||
          ['projectId', 'containerId', 'instanceId'].some(key => operation[key] !== scope[key])) {
        throw new Error('只读验收实例归属与项目登记不符');
      }
    }
    if (onboardPlan !== undefined && current?.onboardPlan !== onboardPlan) throw new Error('项目接入版本已变化，请重新检查');
    if (issueMode !== undefined && issueMode !== issueModeFor(profile, current)) {
      throw new Error('工单准入设置已变化，请重新开工');
    }
    return current;
  }
  function known(current) {
    const previous = store.operation(repository, operation.id);
    if (!previous) return undefined;
    if (previous.onboardPlan !== current.onboardPlan) throw new Error('原操作属于历史接入版本，请使用新的任务 ID');
    if (previous.type !== operation.type || previous.address !== address) throw new Error('原操作的启动类型或 Temporal 地址不同');
    if ((previous.engineVersion === 'v2') !== (operation.engineVersion === 'v2')) {
      if (intake && operation.type === 'issueTaskIntake') {
        if (operation.engineVersion === 'v2' &&
            !previous.intakeRequest?.coordinationOnly && !previous.intakeRequest?.acceptance) {
          throw retiredDeliveryRun(previous.workflowId, previous.runId);
        }
        throw new Error('工单预留的启动模式与本次不同');
      }
      throw new Error('原操作的引擎版本不同');
    }
    if (current.state === 'removed' || current.state === 'removing' || (previous.state === 'done' && operation.type === 'writer')) {
      throw new Error('该项目或写入操作已结束');
    }
    return previous;
  }
  function pinIntake(reservation, request) {
    const policy = reservation.managed.pathPolicy;
    return {...reservation, intakeRequest: {...request,
      ...(!request.coordinationOnly && {bindTaskConversation: true}),
      ...(policy && {pathPolicyDigest: policy.digest, pathMode: policy.mode})}};
  }

  // Called only on the no-Workflow start path. A legacy row proves the operation
  // key, but cannot establish which Issue card was used before the receipt was lost.
  async function recoverReservation(previous, current) {
    if (['parallelSliceCollection', 'documentGovernance'].includes(operation.type) && !previous.managed?.pathFloor &&
        singlePrPathFloor(store, current)) {
      return whileAdmitted((updated, reserved) => {
        if (reserved.managed?.pathFloor) return reserved;
        const floor = singlePrPathFloor(store, updated);
        const pinned = {...reserved, managed: {...reserved.managed, pathFloor: floor}};
        store.putOperation(repository, pinned);
        return pinned;
      });
    }
    if (!intake || previous.intakeRequest) return previous;
    function checkLegacyRecovery() {
      if (isIssueRevisionAdmissionEnabled(store, repository, previous.containerId ?? operation.containerId)) {
        throw new Error('旧预留待核对：原操作缺少启动快照，也未找到对应 Workflow Run。请按原操作键核对启动回执');
      }
    }
    checkLegacyRecovery();
    const recoveryMode = project => previous.managed.pathPolicy ? 'required' : issueModeFor(profile, project);
    const mode = recoveryMode(current);
    const request = await intake(mode);
    return whileAdmitted((updated, reserved) => {
      if (!reserved) throw new Error('旧预留已变化，请按原操作键核对');
      if (reserved.intakeRequest) return reserved;
      checkLegacyRecovery();
      if (mode !== recoveryMode(updated)) throw new Error('工单准入设置已变化，请重新开工');
      const pinned = pinIntake(reserved, request);
      store.putOperation(repository, pinned);
      return pinned;
    });
  }
  function isContinuation(current) {
    if (!['active', 'paused'].includes(current.state) || operation.type !== 'slicePrDelivery') return false;
    const source = store.operation(repository, operation.sourceWorkflowId);
    return source?.type === 'parallelSliceCollection' && source.onboardPlan === current.onboardPlan &&
      source.address === address && (source.state === 'reserved' ||
        (source.state === 'awaiting-publication' && source.runId === operation.sourceRunId));
  }
  const governance = operation.type === 'documentGovernance';
  const agentRole = governance ? 'governance' : operation.type === 'parallelSliceCollection' ? 'slice' : null;
  const canStart = current => current.state === 'active' || (governance && current.state === 'installing') || isContinuation(current);
  const ordinaryIssuePin = operation.type === 'issueTaskIntake' && !acceptance && !legacyIntake;
  function issuePathPin(project, floor) {
    const policy = project.pathPolicy ?? {rules: [], exceptions: []};
    return bindPathPolicy(repository, operation.workflowId.slice(0, -'-intake'.length),
      floor ? {...policy, floor} : policy,
      project.pathAllowlist?.enabled ? {mode: 'strict', paths: project.pathAllowlist.paths} : {mode: 'open'});
  }
  try {
    const {current, previous} = whileAdmitted((current, previous) => ({current, previous}));
    if (!current) return undefined;
    if (previous) return await recoverReservation(previous, current);
    if (!canStart(current)) {
      throw new Error(current.state === 'paused' ? '项目已暂停接单' : '项目暂未接单：' + current.state);
    }
    const initialMode = issueModeFor(profile, current);
    const firstIssue = operation.type === 'issueTaskIntake' && !acceptance && !existingIntake;
    const revisionEnabled = firstIssue && isIssueRevisionAdmissionEnabled(store, repository, operation.containerId);
    let request;
    try {
      request = intake && await intake(acceptance ? 'off' : 'required', {newManaged: true});
    } catch (error) {
      if (!revisionEnabled || !error.issueObservation) throw error;
      const approval = store.issueApproval(repository, error.issueObservation.issue);
      throw new Error(incompleteIssueMessage(approval, error.issueObservation), {cause: error});
    }
    const previewPin = ordinaryIssuePin ? issuePathPin(current, singlePrPathFloor(store, current)) : undefined;
    const hooksChecked = pathScopeNeedsCurrentHooks(previewPin);
    if (hooksChecked) {
      await requireCurrentPathScopeHooks(repository, previewPin, {run,
        installationRequested: () => isProjectGitHooksEnabled(store, repository, operation.containerId ?? 'single-pr-default'),
      });
    }
    const snapshot = governance || acceptance ? null : await health(current);
    const result = whileAdmitted((updated, previous) => {
      if (updated?.onboardPlan !== current.onboardPlan || !acceptance && updated.workflowBlob !== current.workflowBlob) {
        throw new Error('检查期间已登记项目发生变化');
      }
      if (previous) return previous;
      if (intake && !acceptance && initialMode !== issueModeFor(profile, updated)) {
        throw new Error('工单准入设置已变化，请重新开工');
      }
      if (firstIssue && revisionEnabled !== isIssueRevisionAdmissionEnabled(store, repository, operation.containerId)) {
        throw new Error('工单定稿核对设置已变化，请重新开工');
      }
      if (revisionEnabled) assertApprovedIssueCard(store, repository, request?.issue, request?.issueCard);
      if (snapshot) store.put({...updated, health: snapshot});
      const blocked = snapshot?.checks.find(item => isReadinessBlocker(item) &&
        (operation.type !== 'writer' || item.name !== 'Temporal'));
      if (!canStart(updated)) return {blocked: '项目已暂停接单'};
      if (blocked && !isContinuation(updated)) return {blocked: blocked.name + '：' + blocked.detail};
      const managed = acceptance ? {repositoryId: updated.repositoryId} : pinned(updated);
      // A new ordinary task always pins its path policy, even without project rules: the
      // snapshot fixes the sensitive rules, the allowlist mode and its paths for this task.
      const floor = acceptance ? undefined : singlePrPathFloor(store, updated);
      if (agentRole) {
        const {agent, model, effort} = resolveRoleAgentProfile(store, agentRole, {repository, strictEnv: true});
        managed.agentProfile = {agent, model, effort};
        if (floor) managed.pathFloor = floor;
      }
      if (ordinaryIssuePin) {
        managed.pathPolicy = issuePathPin(updated, floor);
        if (!hooksChecked && pathScopeNeedsCurrentHooks(managed.pathPolicy)) {
          throw pathScopeHookUpgradeRequired(repository);
        }
      }
      const reservation = {...operation, repository, managed, address, profileDigest: expectedDigest,
        onboardPlan: current.onboardPlan, state: 'reserved'};
      const pinnedReservation = request ? pinIntake(reservation, request) : reservation;
      if (acceptance) {
        if (!request) throw new Error('缺少只读验收的原登记');
        reserveAcceptanceInstance(store, updated, {...operation, threadId: request.workflowId}, expectedDigest);
      }
      store.putOperation(repository, pinnedReservation);
      return pinnedReservation;
    });
    return await recoverReservation(result, current);
  } finally { store.close(); }
}

export async function admitProjectTask(profile, operation, options) {
  const singlePr = operation.businessType !== acceptanceDefinition.businessType &&
    ['autoSinglePr', 'issueTaskIntake', 'writer', 'parallelSliceCollection', 'slicePrDelivery'].includes(operation.type);
  return (await reserveProjectTask(singlePr ? requireSinglePrProfile(profile) : profile, operation, options))?.managed;
}

/** A managed first start commits the exact Temporal input alongside its operation key.
 * A lost start receipt or a competing starter therefore needs no new GitHub observation. */
export async function reserveIssueIntake(profile, binding, {readIssue = readIssueForIntake, resolveContinuationStarter,
  selectBinding, ...options} = {}) {
  const acceptance = binding.businessType === acceptanceDefinition.businessType;
  if (acceptance && (binding.acceptance !== 'read-only' || binding.coordinationOnly)) throw new Error('验收实例仅支持只读验收');
  const project = acceptance ? parseProject(profile) : requireSinglePrProfile(profile);
  const id = binding.workflowId + '-intake';
  const filename = options.filename ?? await projectStorePath({required: false});

  async function prepare(input, mode, {newManaged = false} = {}) {
    const {observed, card} = await readIssue(project, binding.issue, {mode});
    const request = {...input, issueTitle: observed.title, ...(card && {issueCard: card})};
    if (newManaged && !acceptance && !binding.coordinationOnly && resolveContinuationStarter) {
      const starter = await resolveContinuationStarter();
      request.startupContinuation = starter ? {starter} : {};
    }
    return request;
  }

  async function reserve() {
    const {registered, prior} = readIssueIntakeRegistration(filename, project.repository, id, binding.workflowId);
    const input = await selectBinding?.({prior}) ?? binding;
    const v2 = input.engineVersion === 'v2';
    const operation = {id, workflowId: id, type: 'issueTaskIntake',
      ...(input.containerId && {containerId: input.containerId}), ...acceptanceScope(binding),
      ...(v2 && {engineVersion: 'v2'})};
    const reservation = registered && await reserveProjectTask(project, operation, {...options, filename,
      intake: (mode, context) => prepare(input, mode, context)});
    if (!reservation) {
      if (acceptance) throw new Error('只读验收需要已接入项目与任务对话');
      if (v2) throw new Error('v2 交付需要已接入项目和本地登记库');
      return undefined;
    }
    const {managed, intakeRequest: request} = reservation;
    if (Boolean(request.coordinationOnly) !== Boolean(binding.coordinationOnly) || request.acceptance !== binding.acceptance) {
      throw new Error('工单预留的启动模式与本次不同');
    }
    if ((request.engineVersion === 'v2') !== (reservation.engineVersion === 'v2') ||
        !Object.keys(input).every(key => key === 'gateManifest'
      ? request.gateManifest?.manifestDigest === input.gateManifest.manifestDigest : request[key] === input[key])) {
      throw new Error('工单预留的原项目配置、操作主机或状态目录与本次不同');
    }
    return {managed, request};
  }

  const reservation = await reserve();
  if (reservation) return reservation;
  const request = await prepare(binding, project.issueAdmission);
  // Enrollment can finish while an unmanaged Issue is being read. Select again before reserving.
  return await reserve() ?? {request};
}

function readIssueIntakeRegistration(filename, repository, id, workflowId) {
  if (!filename || !existsSync(filename)) return {};
  const store = openProjectStore(filename, {readOnly: true});
  try {
    const prior = store.operation(repository, id);
    const direct = !prior && store.operation(repository, workflowId);
    return {registered: Boolean(store.get(repository)), prior: prior ?? (direct?.type === 'autoSinglePr' ? direct : undefined)};
  }
  finally { store.close(); }
}

export async function finishProjectWriter(profile, id) {
  const filename = await projectStorePath({required: false});
  if (!filename || !existsSync(filename)) return;
  const store = openProjectStore(filename);
  try {
    store.transaction(() => {
      const row = store.operation(profile.repository, id);
      if (row?.type === 'writer') store.putOperation(profile.repository, {...row, state: 'done'});
    });
  } finally { store.close(); }
}

export async function managedProjectPin(profile, operationId) {
  const filename = await projectStorePath({required: false});
  if (!filename || !existsSync(filename)) return undefined;
  const store = openProjectStore(filename);
  try {
    const row = store.operation(profile.repository, operationId);
    if (!row) return undefined;
    if (row.profileDigest !== projectDigest(profile) || row.address !== process.env.TEMPORAL_ADDRESS) {
      throw new Error('需使用原项目清单及 Temporal 地址续办');
    }
    return row.managed;
  } finally { store.close(); }
}
