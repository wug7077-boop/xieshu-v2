import { realpath } from 'node:fs/promises';
import { command, sourceRepo } from '../agents/native-orca.mjs';
import { listActiveWriters } from '../agents/writer-claims.mjs';

async function activeWriterClaims({repository, repoPath, run = command}) {
  const registeredPath = (await sourceRepo(repository, run)).path;
  if (repoPath && await realpath(repoPath) !== await realpath(registeredPath)) {
    throw new Error('显式源仓路径与 Orca 登记源仓不一致');
  }
  return listActiveWriters(registeredPath, repository, {requireDatabase: true});
}

async function probeBlockers(kind, probe, context) {
  try {
    if (typeof probe !== 'function') throw new Error('缺少只读核验探针');
    const active = await probe(context);
    if (!Array.isArray(active)) throw new TypeError('探针须返回活跃记录数组');
    return active.map(record => ({kind, record}));
  } catch (error) {
    return [{kind, error: String(error?.message ?? error)}];
  }
}

/** The optional cleanup hook may reconcile managed metadata only. It can run
 * more than once after a crash or concurrent resume; key it by tombstoneId. */
export async function resumeLifecycleTombstone(store, tombstoneId, {cleanup} = {}) {
  let tombstone = store.lifecycleTombstone(tombstoneId);
  if (!tombstone || !['container', 'instance'].includes(tombstone.entityKind)) {
    throw new Error('未找到对应的容器或实例墓碑');
  }
  if (tombstone.status === 'pending') {
    if (tombstone.data.requiresCleanup && typeof cleanup !== 'function') {
      throw new Error('此墓碑仍须执行原受管元数据收尾钩子');
    }
    await cleanup?.(tombstone);
    tombstone = store.completeLifecycleTombstone(tombstoneId);
  }
  return {state: 'tombstone', blockers: [], tombstone};
}

async function drain(store, scope, options, begin, complete) {
  const entity = begin(scope);
  if (entity.state === 'tombstone') {
    const tombstone = store.lifecycleTombstoneFor(scope);
    return resumeLifecycleTombstone(store, tombstone?.tombstoneId, options);
  }

  const context = {...scope, entity, repository: store.repositoryForProject(scope.projectId), repoPath: options.repoPath};
  const [runs, writers] = await Promise.all([
    probeBlockers('temporal', options.probeTemporal, context),
    probeBlockers('writer_claims', options.checkWriterClaims ?? options.probeWriterClaims ?? activeWriterClaims, {
      ...context, run: options.run,
    }),
  ]);
  const blockers = [...runs, ...writers, ...store.lifecycleBlockers(scope)];
  if (blockers.length) return {state: 'draining', blockers};

  const result = complete(scope, entity.generation, {requiresCleanup: options.cleanup !== undefined});
  if (!result.tombstone) return {state: 'draining', blockers: result.blockers};
  return resumeLifecycleTombstone(store, result.tombstone.tombstoneId, options);
}

export function drainContainer(store, {projectId, containerId}, options = {}) {
  return drain(store, {projectId, containerId}, options, store.beginContainerDrain, store.completeContainerTombstone);
}

export function drainInstance(store, {projectId, containerId, instanceId}, options = {}) {
  return drain(store, {projectId, containerId, instanceId}, options, store.beginInstanceDrain, store.completeInstanceTombstone);
}
