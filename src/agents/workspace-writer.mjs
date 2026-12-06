import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isValidBranch } from '../domain/project.mjs';
import { command, check, configuredAgent, orca, orcaModelArgs, sourceRepo, sessionIdFormat, journaledSession } from './native-orca.mjs';
import { openWriterClaims, readWorktreeWriter } from './writer-claims.mjs';

/** Resolve both sides from the local resource host. Paths and task-state directories are not lock keys. */
export async function inspectWorkspace(project, identity, run = command) {
  check(typeof identity === 'string' && identity.startsWith('wt2:'), '需要 Orca 工作树的原生 identity');
  const repo = await sourceRepo(project.repository, run);
  const selector = 'identity:' + identity;
  const { result: { worktree: tree } } = await orca(run, ['worktree', 'show', '--worktree', selector], repo.path);
  check(tree?.identity?.key === identity && tree.id && tree.repoId === repo.id &&
    tree.projectId === 'github:' + project.repository && path.isAbsolute(tree.path), '工作树不属于已绑定的 Orca 仓库');
  const [sourceCommon, treeCommon, root, branch, gitDir] = await Promise.all([
    run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], repo.path),
    run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], tree.path),
    run('git', ['rev-parse', '--show-toplevel'], tree.path),
    run('git', ['branch', '--show-current'], tree.path),
    run('git', ['rev-parse', '--absolute-git-dir'], tree.path),
  ]);
  const [sourceDir, treeDir, gitRoot, nativeRoot] = await Promise.all(
    [sourceCommon.trimEnd(), treeCommon.trimEnd(), root.trimEnd(), tree.path].map(value => realpath(value)));
  check(sourceDir === treeDir && gitRoot === nativeRoot && tree.branch === 'refs/heads/' + branch.trimEnd() &&
    isValidBranch(branch.trimEnd()), 'Git 工作树、仓库或分支与 Orca 不符');
  return {repo, tree, resource: {repository: project.repository, workspaceIdentity: identity, gitDir: gitDir.trimEnd()}};
}

export async function writerWorkspace(project, identity, run = command) {
  const target = await inspectWorkspace(project, identity, run);
  check(target.tree.branch !== 'refs/heads/' + project.baseBranch, 'Git 工作树、仓库或可写分支与 Orca 不符');
  return target;
}

export function workspaceBinding({tree, resource}) {
  return {repoId: tree.repoId, id: tree.id, identity: tree.identity.key, path: tree.path,
    gitDir: resource.gitDir, branch: tree.branch};
}

async function attachedSessions(target, run) {
  const { result } = await orca(run, ['agent', 'list', '--worktree', 'identity:' + target.resource.workspaceIdentity], target.repo.path);
  check(Array.isArray(result.agents) && !result.truncated, '未能完整回读工作树的执行会话');
  return result.agents;
}

function writerLaunch(target, prompt, run, { agent = configuredAgent(), model, effort }) {
  const modelArgs = orcaModelArgs({ model, effort });
  return async () => {
    try {
      const { result: launch } = await orca(run, ['agent', 'launch', '--worktree', 'identity:' + target.resource.workspaceIdentity,
        '--agent', agent, ...modelArgs, '--surface', 'chat', '--prompt', prompt], target.repo.path);
      check(launch.worktreeId === target.tree.id && launch.outcome?.kind === 'structured' &&
        sessionIdFormat.test(launch.outcome.sessionId) && launch.prompt?.outcome === 'journaled', '未确认可写会话的原生回执');
      return launch.outcome.sessionId;
    } catch (error) {
      if (nativeLaunchRefused(error)) throw refusedWorkspaceLaunch(error);
      throw error;
    }
  };
}

const launchReservationChanged = Symbol('launch-reservation-changed');
const noLaunchEffects = Symbol('no-launch-effects');

export function nativeLaunchRefused(error) {
  return typeof error?.nativeCode === 'string' && /^[a-z][a-z0-9_]*$/.test(error.nativeCode) &&
    error.effectsApplied === false && !error.operationId && (!error.receipt || Object.keys(error.receipt).length === 0);
}

export function refusedWorkspaceLaunch(error) {
  check(nativeLaunchRefused(error), '原生派工未证明本次调用无副作用');
  return Object.assign(new Error(error.message, {cause: error}), {[noLaunchEffects]: true});
}

export async function startWorkspaceWriter(target, owner, prompt, run = command, {
  agent, model, effort, launch = writerLaunch(target, prompt, run, {agent, model, effort}), beforeLaunch, launchReady,
  reconcile = () => journaledSession(target.tree, target.repo.path, prompt, run, {agent}),
} = {}) {
  const claim = {...target.resource, ...owner, scopeDigest: createHash('sha256').update(prompt).digest('hex')};
  const store = await openWriterClaims(target.repo.path);
  try {
    let ready = launchReady;
    const held = store.acquire(claim);
    if (!['acquired', 'resumed'].includes(held.status)) return held;
    if (held.holder.launchState === 'reserved') {
      let agents;
      try { agents = await attachedSessions(target, run); }
      catch { return store.note(claim, 'start', 'pending', 'session-list-unavailable'); }
      if (agents.length) {
        const { holder } = store.inspect(claim);
        // A concurrent retry of this same operation may have crossed the launch boundary.
        if (holder?.operationId !== claim.operationId || holder.launchState === 'reserved') {
          return store.note(claim, 'start', 'busy', 'existing-session-attached');
        }
      }
      if (beforeLaunch) {
        try {
          await beforeLaunch(update => {
            if (store.whileReserved(claim, update).status !== 'reserved') {
              throw Object.assign(new Error('写入权已越过派工前置边界，沿原回执核对'), {[launchReservationChanged]: true});
            }
          });
        } catch (error) {
          if (!error?.[launchReservationChanged]) throw error;
          // Another attempt crossed the boundary during preparation.
          ready = () => false;
        }
      }
    }

    const permit = store.beginLaunch(claim, ready);
    if (permit.status === 'reconcile') {
      try {
        const sessionId = await reconcile();
        check(sessionIdFormat.test(sessionId), '未确认原执行会话 ID');
        return {...store.confirmLaunch(claim, sessionId), confirmationSource: 'orca-workspace-session-readback'};
      } catch {
        return store.note(claim, 'start', 'pending', 'launch-receipt-unconfirmed');
      }
    }
    if (permit.status === 'confirmed') {
      let agents;
      try { agents = await attachedSessions(target, run); }
      catch { return store.note(claim, 'start', 'pending', 'session-list-unavailable'); }
      if (agents.length !== 1 || agents[0].orcaSessionId !== permit.holder.sessionId || agents[0].worktreeId !== target.tree.id) {
        return store.note(claim, 'start', 'pending', 'confirmed-session-not-attached');
      }
      return {...permit, confirmationSource: 'confirmed-writer-claim'};
    }
    if (permit.status !== 'launch') return permit;
    try {
      const sessionId = await launch();
      check(sessionIdFormat.test(sessionId), '未确认原执行会话 ID');
      return {...store.confirmLaunch(claim, sessionId), confirmationSource: 'orca-launch-receipt'};
    } catch (error) {
      if (error?.[noLaunchEffects]) {
        const result = store.resetRefusedLaunch(claim);
        if (result.status === 'launch-refused') return {...result, reason: error.message};
      }
      if (error.operationId) store.rememberNativeOperation(claim, error.operationId);
      return store.note(claim, 'start', 'pending', 'launch-receipt-unconfirmed');
    }
  } finally {
    store.close();
  }
}

// Probe the durable launch boundary without acquiring a writer or invoking a native write.
export async function readWorkspaceLaunch(target, owner, prompt, observe) {
  const {operation} = await readWorktreeWriter(target.tree.path, target.resource);
  if (!operation) return {status: 'unsent'};
  const claim = {...target.resource, ...owner, scopeDigest: createHash('sha256').update(prompt).digest('hex')};
  if (['operationId', 'workflowId', 'sliceId', 'scopeDigest'].some(key => operation[key] !== claim[key])) {
    return {status: 'pending'};
  }
  if (operation.launchState === 'reserved') return {status: 'unsent'};
  if (!['attempted', 'confirmed'].includes(operation.launchState)) return {status: 'pending'};
  const sessionId = await observe();
  if (operation.launchState === 'confirmed') {
    return operation.sessionId === sessionId ? {status: 'confirmed', holder: operation} : {status: 'pending'};
  }
  const store = await openWriterClaims(target.repo.path);
  try { return store.confirmLaunch(claim, sessionId); }
  finally { store.close(); }
}

export async function releaseWorkspaceWriter(target, owner, run = command) {
  const claim = {...target.resource, ...owner};
  const store = await openWriterClaims(target.repo.path);
  try {
    const {holder} = store.inspect(claim);
    if (holder && holder.operationId === owner.operationId && holder.sliceId === owner.sliceId &&
        holder.workflowId === owner.workflowId && holder.launchState === 'confirmed') {
      let agents;
      try { agents = await attachedSessions(target, run); }
      catch { return store.note(claim, 'release', 'pending', 'session-list-unavailable'); }
      if (agents.some(agent => agent.orcaSessionId === holder.sessionId)) {
        return store.note(claim, 'release', 'busy', 'session-still-attached');
      }
      if (agents.length) return store.note(claim, 'release', 'busy', 'existing-session-attached');
      // A temporarily empty inventory alone cannot prove the original writer is detached.
      try {
        const { result } = await orca(run, ['agent', 'show', 'orca_session_id:' + holder.sessionId], target.repo.path);
        check(result.orcaSessionId === holder.sessionId && Array.isArray(result.places), '缺少原会话位置');
        if (result.places.length) return store.note(claim, 'release', 'busy', 'session-still-attached');
      } catch {
        return store.note(claim, 'release', 'pending', 'session-location-unavailable');
      }
    }
    return store.release(claim, holder);
  } finally {
    store.close();
  }
}

export async function writerStatus(target) {
  const store = await openWriterClaims(target.repo.path);
  try {
    return {...store.inspect(target.resource), events: store.events(target.resource)};
  } finally {
    store.close();
  }
}
