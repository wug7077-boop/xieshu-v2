import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { TERMINAL_RUN_STATUSES } from '../../platform/contracts/orchestration.mjs';
import { mergeGuardFloor } from '../../domain/guard-floor.mjs';
import { singlePrContainerConfig } from '../../domain/project.mjs';
import { containerConfigContract, resolveContainerConfig } from '../../platform/contracts/container-config.mjs';
import { ownerIsDead, repositoryKey } from './db.mjs';

export const defaultContainerId = 'single-pr-default';
export const taskContainerId = 'standalone-task';

export const fencedState = state => state === 'draining' || state === 'tombstone';
export const lifecycleConflict = message => Object.assign(new Error(message), {status: 409});

// Call under the same registry write transaction as the new binding/admission.
export function assertScopeOpen(db, {projectId, containerId, instanceId}, {recovering = false} = {}) {
  const blocked = state => fencedState(state) && !(recovering && state === 'draining');
  const container = db.prepare('SELECT state FROM containers WHERE project_id=? AND container_id=?').get(projectId, containerId);
  if (blocked(container?.state)) throw lifecycleConflict(`容器 ${containerId} 已进入 ${container.state}`);
  if (instanceId != null) {
    const instance = db.prepare('SELECT state FROM instances WHERE project_id=? AND container_id=? AND instance_id=?')
      .get(projectId, containerId, instanceId);
    if (blocked(instance?.state)) throw lifecycleConflict(`实例 ${instanceId} 已进入 ${instance.state}`);
  }
}

// A completed intake still identifies the subject of a writer for its workflow.
const issueIntake = `json_extract(data,'$.type')='issueTaskIntake' OR (json_extract(data,'$.type')='parallelSliceCollection' AND
    (coalesce(json_extract(data,'$.intakeRequest.issue'),json_extract(data,'$.issue')) IS NOT NULL
      OR matches_issue_intake(repository,workflow_id)))`;

// Resolve both prospective and recorded operations by the same scope rules.
// Before the first workflow backfill a legacy thread can already own an instance.
const operationScopes = `workflow_ids AS (
    SELECT *, coalesce(json_extract(data,'$.workflowId'),id) AS workflow_id FROM scoped_operations
  ), workflow_history AS (
    SELECT repository, data, coalesce(json_extract(data,'$.workflowId'),id) AS workflow_id FROM operations
    WHERE repository IN (SELECT repository FROM scoped_operations)
  ), operation_subjects AS (
    SELECT *, CASE WHEN substr(workflow_id,-7)='-intake' AND
      (${issueIntake} OR (json_extract(data,'$.type')='writer' AND (repository,workflow_id) IN
        (SELECT repository,workflow_id FROM workflow_history WHERE ${issueIntake})))
      THEN substr(workflow_id,1,length(workflow_id)-7) ELSE workflow_id END AS subject
    FROM workflow_ids
  ), linked_operations AS (
    SELECT o.id, o.data, w.container_id AS workflow_container, w.instance_id AS workflow_instance,
      t.container_id AS thread_container, t.instance_id AS thread_instance
    FROM operation_subjects o LEFT JOIN instances w ON w.project_id=$projectId AND w.legacy_workflow_id=o.workflow_id
    LEFT JOIN instances t ON t.project_id=$projectId AND
      (w.instance_id IS NULL OR (w.legacy_thread_id IS NULL AND o.subject<>o.workflow_id
        AND json_extract(o.data,'$.type')='writer' AND json_extract(o.data,'$.containerId') IS NULL
        AND json_extract(o.data,'$.instanceId') IS NULL)) AND t.legacy_thread_id=(
      SELECT c.thread_id FROM communication_threads c
      WHERE c.repository=o.repository AND json_extract(c.data,'$.instanceId') IS NULL
        AND coalesce(json_extract(c.data,'$.task'),c.thread_id)=o.subject
      ORDER BY (json_extract(c.data,'$.task')=c.thread_id), c.thread_id LIMIT 1)
  ), owners AS (
    SELECT id, coalesce(json_extract(data,'$.containerId'),workflow_container,thread_container,$defaultContainerId) AS containerId,
      coalesce(json_extract(data,'$.instanceId'),workflow_instance,thread_instance) AS instanceId FROM linked_operations
    -- Draining postpones backfill's merge of a writer-only workflow with its issue thread.
    UNION ALL SELECT id, thread_container, thread_instance FROM linked_operations
      WHERE workflow_instance IS NOT NULL AND thread_instance IS NOT NULL
  )`;

export function lifecycleBlockers(db, {projectId, containerId, instanceId = null}) {
  // Old operation rows belong to their registered workflow, or the default
  // single-PR container before backfill. Thread aliases are project-scoped.
  const query = `WITH scoped_operations AS (
      SELECT * FROM operations WHERE repository=(SELECT repository FROM project_identities WHERE project_id=$projectId)
        AND json_extract(data,'$.state') IS NOT 'done'
    ), ${operationScopes}, children AS (
      SELECT * FROM instances WHERE project_id=$projectId AND container_id=$containerId
        AND ($instanceId IS NULL OR instance_id=$instanceId)
    ), threads AS (
      SELECT legacy_thread_id AS thread_id FROM children WHERE legacy_thread_id IS NOT NULL
      UNION SELECT t.thread_id FROM communication_threads t JOIN project_identities p USING(repository)
        LEFT JOIN instances i ON i.project_id=p.project_id AND i.legacy_thread_id=t.thread_id
        LEFT JOIN instances w ON w.project_id=p.project_id AND w.legacy_workflow_id=t.thread_id
          AND w.legacy_thread_id IS NULL AND i.instance_id IS NULL AND json_extract(t.data,'$.instanceId') IS NULL
        WHERE p.project_id=$projectId
          AND coalesce(json_extract(t.data,'$.containerId'),i.container_id,w.container_id,
            CASE WHEN EXISTS (SELECT 1 FROM containers d WHERE d.project_id=p.project_id AND d.container_id=$defaultContainerId)
              THEN $defaultContainerId WHEN json_extract(t.data,'$.task') IS NOT NULL THEN $taskContainerId END)=$containerId
          AND ($instanceId IS NULL OR coalesce(json_extract(t.data,'$.instanceId'),i.instance_id,w.instance_id)=$instanceId)
    )
    SELECT 'instance' AS kind, instance_id AS id FROM children WHERE $instanceId IS NULL AND state IN ('active','draining')
    -- Runs do not require a container or instance binding. Fence the whole repository
    -- until every run has ended, including children and runs outside the UI page.
    UNION ALL SELECT 'run', run_id FROM runs
      WHERE repository=(SELECT repository FROM project_identities WHERE project_id=$projectId)
        AND status NOT IN (SELECT value FROM json_each($terminalStatuses))
    UNION ALL SELECT 'resource_binding', binding_id FROM resource_bindings
      WHERE project_id=$projectId AND container_id=$containerId AND ($instanceId IS NULL OR instance_id=$instanceId)
        AND state <> 'released'
    UNION ALL SELECT DISTINCT 'operation', id FROM owners WHERE containerId=$containerId
      AND ($instanceId IS NULL OR instanceId=$instanceId)
    UNION ALL SELECT 'wake_outbox', operation_key FROM wake_outbox
      WHERE thread_id IN threads AND status NOT IN ('settled','superseded')
    UNION ALL SELECT 'communication_message_wakes', event_id FROM communication_message_wakes
      WHERE done=0 AND json_extract(data,'$.threadId') IN threads`;
  try {
    return db.prepare(query).all({projectId, containerId, instanceId, defaultContainerId, taskContainerId,
      terminalStatuses: JSON.stringify([...TERMINAL_RUN_STATUSES])})
      .map(({kind, id}) => ({kind, id}));
  } catch (error) {
    return [{kind: 'registry', error: error.message}];
  }
}

export function identityStore(db, atomic) {
  const column = field => field === 'config' ? 'config_json' : field.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
  const predicate = fields => fields.map(field => column(field) + '=?').join(' AND ');
  function decode(row) {
    if (!row) return null;
    const record = {};
    for (const [name, value] of Object.entries(row)) {
      const field = name === 'config_json' ? 'config' : name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      record[field] = field === 'data' || field === 'config' ? JSON.parse(value) : value;
    }
    return record;
  }

  // Table and field names come exclusively from the declarations below. Values always use bindings.
  function records(table, keys, mutable) {
    const keyColumns = keys.map(column).join(', ');
    const select = fields => `SELECT * FROM ${table} WHERE ${predicate(fields)}`;
    const one = (fields, ...values) => decode(db.prepare(select(fields)).get(...values));
    return {
      get: (...values) => one(keys, ...values),
      one,
      list: (fields, ...values) => db.prepare(`${select(fields)} ORDER BY ${keyColumns}`).all(...values).map(decode),
      put: record => atomic(() => {
        const now = new Date().toISOString();
        const changed = mutable.filter(field => record[field] !== undefined);
        const payload = changed.map(field => field === 'data' || field === 'config' ? JSON.stringify(record[field]) : record[field]);
        const ids = keys.map(field => record[field]);
        const updatedAt = record.updatedAt ?? now;
        const updates = [...changed, 'updatedAt'].map(field => column(field) + '=?').join(', ');
        const updated = db.prepare(`UPDATE ${table} SET ${updates} WHERE ${predicate(keys)} RETURNING *`)
          .get(...payload, updatedAt, ...ids);
        if (updated) return decode(updated);

        const fields = [...keys, ...changed, 'createdAt', 'updatedAt'];
        return decode(db.prepare(`INSERT INTO ${table}(${fields.map(column).join(', ')})
          VALUES(${fields.map(() => '?').join(', ')}) RETURNING *`)
          .get(...ids, ...payload, record.createdAt ?? now, updatedAt));
      }),
      remove: (...values) => atomic(() => db.prepare(`DELETE FROM ${table} WHERE ${predicate(keys)}`).run(...values).changes),
    };
  }
  const containerKey = ['projectId', 'containerId'];
  const instanceKey = [...containerKey, 'instanceId'];
  const containers = records('containers', containerKey, ['businessType', 'name', 'state', 'generation', 'config']);
  const instances = records('instances', instanceKey, ['externalRef', 'state', 'generation', 'definitionVersion',
    'pinnedConfigDigest', 'legacyWorkflowId', 'legacyThreadId', 'data']);
  const bindings = records('resource_bindings', ['bindingId'], [...instanceKey, 'resourceKind', 'resourceKey', 'state', 'data']);
  const tombstones = records('lifecycle_tombstones', ['tombstoneId'], ['entityKind', 'projectId', 'containerId', 'instanceId', 'generation', 'status', 'data']);
  function entity(kind, scope) {
    if (kind === 'container' && scope.instanceId != null || kind === 'instance' && !scope.instanceId) {
      throw new TypeError('排空目标作用域不匹配');
    }
    const row = kind === 'container' ? containers.get(scope.projectId, scope.containerId) :
      instances.get(scope.projectId, scope.containerId, scope.instanceId);
    if (!row) throw Object.assign(new Error('排空目标不存在'), {status: 404});
    return row;
  }
  const saveEntity = (kind, row) => (kind === 'container' ? containers : instances).put(row);
  function begin(kind, scope) {
    return atomic(() => {
      const row = entity(kind, scope);
      if (fencedState(row.state)) return row;
      if (!['active','paused'].includes(row.state)) throw lifecycleConflict('排空目标状态已变化');
      return saveEntity(kind, {projectId: row.projectId, containerId: row.containerId, instanceId: row.instanceId,
        state: 'draining', generation: row.generation + 1});
    });
  }
  function tombstoneFor({projectId, containerId, instanceId = null}) {
    return decode(db.prepare(`SELECT * FROM lifecycle_tombstones WHERE entity_kind=? AND project_id=?
      AND container_id=? AND instance_id IS ? ORDER BY generation DESC LIMIT 1`)
      .get(instanceId == null ? 'container' : 'instance', projectId, containerId, instanceId));
  }
  function complete(kind, scope, expectedGeneration, {requiresCleanup = false} = {}) {
    return atomic(() => {
      const row = entity(kind, scope);
      if (row.state !== 'draining' || row.generation !== expectedGeneration) throw lifecycleConflict('排空目标状态或代际已变化');
      const blockers = lifecycleBlockers(db, scope);
      if (blockers.length) return {blockers, tombstone: null};
      saveEntity(kind, {projectId: row.projectId, containerId: row.containerId, instanceId: row.instanceId, state: 'tombstone'});
      const tombstone = tombstones.put({tombstoneId: randomUUID(), entityKind: kind, projectId: row.projectId,
        containerId: row.containerId, instanceId: row.instanceId ?? null, generation: expectedGeneration, status: 'pending',
        data: {requiresCleanup}});
      return {blockers, tombstone};
    });
  }
  function putEntity(kind, record) {
    return atomic(() => {
      const previous = kind === 'container' ? containers.get(record.projectId, record.containerId) :
        instances.get(record.projectId, record.containerId, record.instanceId);
      if (fencedState(previous?.state) || fencedState(record.state)) {
        throw lifecycleConflict('排空目标已封闭');
      }
      if (kind === 'instance' && (!previous ||
          (record.state === 'active' && previous.state !== 'active') ||
          (record.legacyThreadId != null && previous.legacyThreadId !== record.legacyThreadId))) {
        assertScopeOpen(db, record);
      }
      return saveEntity(kind, record);
    });
  }
  function deleteEntity(records, ...ids) {
    return atomic(() => {
      if (fencedState(records.get(...ids)?.state)) throw lifecycleConflict('排空目标已封闭');
      return records.remove(...ids);
    });
  }
  function putResourceBinding(record) {
    return atomic(() => {
      const previous = bindings.get(record.bindingId);
      // A release is what lets an existing drain finish. It cannot simultaneously rebind the resource.
      const updated = {...previous, ...record};
      if (!previous || updated.state !== 'released' || [...instanceKey, 'resourceKind', 'resourceKey']
          .some(key => updated[key] !== previous[key])) assertScopeOpen(db, updated);
      return bindings.put(record);
    });
  }
  // Both databases use the same synchronous SQLite commit. No native launch can
  // observe an active registry binding before the source-side guards can see it.
  function withReadonlyClaims(gitDir, action) {
    const worktrees = path.dirname(gitDir);
    if (path.basename(worktrees) !== 'worktrees') throw new TypeError('只读验收需要独立 Git 工作树');
    const dir = path.join(path.dirname(worktrees), 'xieshu-v2');
    mkdirSync(dir, {recursive: true, mode: 0o700});
    db.prepare('ATTACH DATABASE ? AS claims').run(path.join(dir, 'writer-claims.sqlite'));
    try {
      if (db.prepare('PRAGMA claims.journal_mode').get().journal_mode !== 'delete') {
        throw new Error('写者库必须使用 DELETE 日志模式');
      }
      return atomic(() => {
        db.exec('CREATE TABLE IF NOT EXISTS claims.readonly_workspaces (git_dir_key TEXT PRIMARY KEY, binding_id TEXT NOT NULL) STRICT');
        return action(createHash('sha256').update(gitDir).digest('hex'));
      });
    } finally { db.exec('DETACH DATABASE claims'); }
  }
  return {
    projectIdentity: repo => decode(db.prepare('SELECT * FROM project_identities WHERE repository=?').get(repositoryKey(repo))),
    container: containers.get,
    containers: projectId => containers.list(['projectId'], projectId),
    repositoryForProject: id => db.prepare('SELECT repository FROM project_identities WHERE project_id=?').get(id)?.repository,
    beginContainerDrain: scope => begin('container', scope),
    beginInstanceDrain: scope => begin('instance', scope),
    completeContainerTombstone: (scope, generation, options) => complete('container', scope, generation, options),
    completeInstanceTombstone: (scope, generation, options) => complete('instance', scope, generation, options),
    lifecycleBlockers: scope => lifecycleBlockers(db, scope),
    lifecycleTombstoneFor: tombstoneFor,
    completeLifecycleTombstone: id => atomic(() => {
      const row = tombstones.get(id);
      if (!row) throw Object.assign(new Error('墓碑不存在'), {status: 404});
      return row.status === 'completed' ? row : tombstones.put({tombstoneId: id, status: 'completed'});
    }),
    assertProjectTaskAdmissible(repository, operation, options) {
      const project = db.prepare('SELECT project_id FROM project_identities WHERE repository=?').get(repositoryKey(repository));
      if (!project) return;
      const projectId = project.project_id;
      const owners = db.prepare(`WITH scoped_operations AS (SELECT $repository AS repository, $id AS id, $data AS data),
        ${operationScopes} SELECT containerId, instanceId FROM owners`).all({
        projectId, repository: repositoryKey(repository), defaultContainerId, id: operation.id, data: JSON.stringify(operation),
      });
      for (const owner of owners) assertScopeOpen(db, {projectId, ...owner}, options);
    },
    putContainer(record) {
      if (record.config && Object.hasOwn(record.config, 'guardFloor')) {
        const row = db.prepare('SELECT data FROM projects JOIN project_identities USING(repository) WHERE project_id=?')
          .get(record.projectId);
        const project = JSON.parse(row.data);
        validateContainerFloor(project, record.config, record.containerId === defaultContainerId);
      }
      return putEntity('container', record);
    },
    deleteContainer: (projectId, containerId) => atomic(() => {
      db.prepare('DELETE FROM container_config_overrides WHERE project_id=? AND container_id=?')
        .run(projectId, containerId);
      return deleteEntity(containers, projectId, containerId);
    }),
    instance: instances.get,
    instances: (projectId, containerId) => instances.list(containerKey, projectId, containerId),
    instancesByExternalRef: (projectId, ref) => instances.list(['projectId', 'externalRef'], projectId, ref),
    instanceByLegacyWorkflowId: (projectId, id) => instances.one(['projectId', 'legacyWorkflowId'], projectId, id),
    instanceByLegacyThreadId: (projectId, id) => instances.one(['projectId', 'legacyThreadId'], projectId, id),
    putInstance: record => putEntity('instance', record),
    deleteInstance: (...ids) => deleteEntity(instances, ...ids),
    resourceBinding: bindings.get,
    resourceBindings: (projectId, containerId, instanceId) => bindings.list(instanceKey, projectId, containerId, instanceId),
    putResourceBinding,
    reserveReadonlyWorkspace({projectId, containerId, instanceId, bindingId, workspaceIdentity, gitDir, operationKey = bindingId}) {
      if (typeof workspaceIdentity !== 'string' || !workspaceIdentity.trim() || !path.isAbsolute(gitDir)) {
        throw new TypeError('缺少只读工作树身份');
      }
      if (typeof operationKey !== 'string' || !operationKey) throw new TypeError('缺少只读启动操作键');
      gitDir = realpathSync.native(gitDir);
      return withReadonlyClaims(gitDir, key => {
        const record = {projectId, containerId, instanceId, bindingId, resourceKind: 'readonly-workspace',
          resourceKey: workspaceIdentity, state: 'active'};
        const prior = bindings.get(bindingId);
        if (!prior && instances.get(projectId, containerId, instanceId)?.state !== 'active') {
          throw lifecycleConflict('只读验收实例已停止接入工作树');
        }
        if (prior && (Object.entries(record).some(([field, value]) => prior[field] !== value) ||
            prior.data.gitDir !== gitDir || (prior.data.operationKey && prior.data.operationKey !== operationKey))) {
          throw lifecycleConflict('只读工作树绑定已变化');
        }
        const marker = db.prepare('SELECT binding_id FROM claims.readonly_workspaces WHERE git_dir_key=?').get(key);
        if (marker && marker.binding_id !== bindingId) throw lifecycleConflict('工作树已有只读验收绑定');
        if (db.prepare("SELECT 1 FROM claims.sqlite_master WHERE type='table' AND name='writer_operations'").get() &&
            db.prepare("SELECT 1 FROM claims.writer_operations WHERE git_dir_key=? AND phase IN ('reserved','attempted','confirmed')").get(key)) {
          throw lifecycleConflict('工作树已有活跃 writer');
        }
        if (!marker) db.prepare('INSERT INTO claims.readonly_workspaces VALUES (?,?)').run(key, bindingId);
        if (!prior) putResourceBinding({...record, data: {gitDir, operationKey}});
        return !prior;
      });
    },
    beginReadonlyLaunch(bindingId) {
      return atomic(() => {
        const row = bindings.get(bindingId);
        if (row?.resourceKind !== 'readonly-workspace' || row.state !== 'active') throw lifecycleConflict('只读工作树未登记');
        if (row.data.ownerPid && !ownerIsDead(row.data.ownerPid)) throw lifecycleConflict('只读会话正在启动');
        // Before 4.2 a dead owner could already have issued the native launch.
        const data = row.data.ownerPid && !row.data.operationKey ? {...row.data, awaitingReceipt: true} : row.data;
        bindings.put({bindingId, data: {...data, ownerPid: process.pid}});
        return data;
      });
    },
    markReadonlyLaunchAttempt(bindingId, operationKey) {
      return atomic(() => {
        const row = bindings.get(bindingId);
        if (row?.data.ownerPid !== process.pid || row.state !== 'active' ||
            (row.data.operationKey !== undefined && row.data.operationKey !== operationKey) ||
            instances.get(row.projectId, row.containerId, row.instanceId)?.state === 'closed') {
          throw lifecycleConflict('只读会话启动归属或操作键已变化');
        }
        bindings.put({bindingId, data: {...row.data, operationKey, awaitingReceipt: true, launchAttemptId: randomUUID()}});
      });
    },
    finishReadonlyLaunch(bindingId, receipt) {
      return atomic(() => {
        const row = bindings.get(bindingId);
        if (row?.data.ownerPid !== process.pid || row.state !== 'active') throw lifecycleConflict('只读会话启动归属已变化');
        const {ownerPid, ...data} = row.data;
        bindings.put({bindingId, data: {...data, ...receipt}});
      });
    },
    releaseReadonlyWorkspace(bindingId, observed) {
      const row = bindings.get(bindingId);
      if (row?.resourceKind !== 'readonly-workspace') throw lifecycleConflict('只读工作树未登记');
      if (row.state === 'released') return row;
      return withReadonlyClaims(row.data.gitDir, key => {
        const latest = bindings.get(bindingId);
        if (latest.state !== 'active') return latest;
        const {ownerPid, operationKey, awaitingReceipt, sessionId, nativeOperationId} = latest.data;
        const unstarted = operationKey && !awaitingReceipt && !nativeOperationId && !sessionId;
        const detached = (sessionId || awaitingReceipt) && observed?.detached === true &&
          JSON.stringify(observed.launch) === JSON.stringify(latest.data);
        if (ownerPid && !ownerIsDead(ownerPid) || !unstarted && !detached) return latest;
        db.prepare('DELETE FROM claims.readonly_workspaces WHERE git_dir_key=? AND binding_id=?').run(key, bindingId);
        return putResourceBinding({bindingId, state: 'released'});
      });
    },
    deleteResourceBinding: bindings.remove,
    lifecycleTombstone: tombstones.get,
    lifecycleTombstones: projectId => tombstones.list(['projectId'], projectId),
    putLifecycleTombstone: tombstones.put,
    deleteLifecycleTombstone: tombstones.remove,
  };
}

export function profileContainers(db, profile, {preserveGitHooks = true} = {}) {
  const containers = [];
  function add(containerId, businessType, config) {
    const keepGitHooks = preserveGitHooks && containerConfigContract(businessType)?.fields.includes('gitHooks.installationRequested');
    const stored = keepGitHooks && db.prepare(`SELECT c.business_type, c.config_json
      FROM containers c JOIN project_identities i USING(project_id)
      WHERE i.repository=? AND c.container_id=?`).get(repositoryKey(profile.repository), containerId);
    // A registered container owns its Git Hook declaration. An absent value inherits the project.
    if (stored?.business_type === businessType) {
      config = {...config, gitHooks: JSON.parse(stored.config_json)?.gitHooks};
    }
    containers.push({containerId, businessType, config: JSON.stringify(config)});
  }

  const singlePr = singlePrContainerConfig(profile);
  if (singlePr) add(defaultContainerId, 'single-pr', {baseBranch: profile.baseBranch, ...singlePr});
  for (const [businessType, config] of Object.entries(profile.containers ?? {})) {
    if (businessType !== 'single-pr') add(businessType, businessType, config);
  }
  return containers;
}

export function validateContainerFloor(project, config, inheritProfile = false) {
  const deny = project.pathPolicy?.rules?.map(rule => rule.path) ?? [];
  const layers = {platform: {deny: ['.github/workflows/']}, project: {deny}};
  const declared = inheritProfile && singlePrContainerConfig(project.profile)?.guardFloor;
  if (declared) {
    const base = mergeGuardFloor({...layers, container: declared});
    layers.project = {deny: base.deny, allow: base.allow, nodes: Object.fromEntries(base.mandatoryNodes.map(id => [id, true]))};
  }
  return mergeGuardFloor({...layers, container: config.guardFloor});
}

export function singlePrPathFloor(store, project, {ordinary = false} = {}) {
  if (!project) return undefined;
  const identity = store.projectIdentity(project.profile.repository);
  const container = identity && store.container(identity.projectId, defaultContainerId);
  if (!container) return undefined;
  const {config} = container;
  const overrides = store.containerConfigOverride(identity.projectId, defaultContainerId).document;
  if (config?.guardFloor === undefined && overrides.guardFloor === undefined) return undefined;
  return resolveContainerConfig({
    businessType: 'single-pr', declared: config,
    overrides,
    projectConfig: store.projectConfig(identity.projectId).document,
    projectPathPolicy: ordinary ? undefined : project.pathPolicy,
  }).effectivePathFloor;
}

export const fallbackProjectId = repository => 'project:' + repository;

export function ensureProjectIdentity(db, project, now, containers) {
  const repository = repositoryKey(project.profile.repository);
  db.prepare(`INSERT INTO project_identities(project_id, repository, created_at, updated_at)
    VALUES(?,?,?,?) ON CONFLICT(repository) DO NOTHING`)
    .run(project.projectId ?? fallbackProjectId(repository), repository, now, now);
  const {project_id: projectId} = db.prepare('SELECT project_id FROM project_identities WHERE repository=?').get(repository);
  const saveContainer = db.prepare(`INSERT INTO containers(project_id, container_id, business_type, name, config_json, created_at, updated_at)
    VALUES(?,?,?,'default',?,?,?) ON CONFLICT(project_id,container_id) DO UPDATE
    SET business_type=excluded.business_type, config_json=excluded.config_json, updated_at=excluded.updated_at
    WHERE containers.business_type <> excluded.business_type OR containers.config_json <> excluded.config_json`);
  for (const {containerId, businessType, config} of containers) {
    saveContainer.run(projectId, containerId, businessType, config, now, now);
  }
  return projectId;
}
