import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../agents/native-orca.mjs';

import { wakeForEvent } from './wake-outbox.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const repositoryKey = repository => repository.toLowerCase();

export function ownerIsDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Permission errors and unknown failures do not prove the owner has exited.
    return error.code === 'ESRCH';
  }
}

export async function projectStorePath({required = true} = {}) {
  if (process.env.XIESHU_PROJECT_STATE) {
    if (!path.isAbsolute(process.env.XIESHU_PROJECT_STATE)) throw new Error('XIESHU_PROJECT_STATE 需为可信控制端的绝对路径');
    return process.env.XIESHU_PROJECT_STATE;
  }
  try {
    const git = await command('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], root);
    return path.join(git.trim(), 'xieshu-v2', 'projects', 'registry.sqlite');
  } catch (error) {
    if (required) throw error;
    return null;
  }
}

function createRegistrySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, repository TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operations(repository TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,id));
    CREATE TABLE IF NOT EXISTS injection_leases(
      lease_key TEXT PRIMARY KEY CHECK(lease_key='registry'), lease_id TEXT NOT NULL UNIQUE,
      intent TEXT NOT NULL CHECK(intent IN ('install','uninstall')), repository TEXT,
      state TEXT NOT NULL CHECK(state IN ('active','recovery-required')), owner_pid INTEGER NOT NULL CHECK(owner_pid>0),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS flow_plugins(id TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(id,scope));
    CREATE TABLE IF NOT EXISTS issue_approval_decisions(decision_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      issue INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_approvals(repository TEXT NOT NULL, issue INTEGER NOT NULL,
      decision_id TEXT NOT NULL, PRIMARY KEY(repository,issue));
    CREATE TABLE IF NOT EXISTS clarification_topics(repository TEXT NOT NULL, topic TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,topic));
    CREATE TABLE IF NOT EXISTS clarification_agreements(id TEXT PRIMARY KEY, repository TEXT NOT NULL, topic TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS clarification_agreements_topic ON clarification_agreements(repository,topic);
    CREATE TABLE IF NOT EXISTS clarification_checks(id INTEGER PRIMARY KEY, agreement TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS clarification_checks_agreement ON clarification_checks(agreement,id);
    CREATE TABLE IF NOT EXISTS investigation_decisions(decision_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_grants(digest TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_delivery_reservations(thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      issue INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_threads(thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS thread_drive_snapshots(thread_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_events(thread_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      operation_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread_id,sequence),
      UNIQUE(thread_id,operation_key));
    CREATE TABLE IF NOT EXISTS wake_outbox(thread_id TEXT NOT NULL, operation_key TEXT NOT NULL,
      status TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread_id,operation_key));
    CREATE INDEX IF NOT EXISTS wake_outbox_pending ON wake_outbox(status,thread_id);
    CREATE TABLE IF NOT EXISTS communication_message_wakes(event_id TEXT PRIMARY KEY, done INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS communication_message_wakes_pending ON communication_message_wakes(done);
    CREATE TABLE IF NOT EXISTS issue_continuation_attempts(operation_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_delegations(thread_id TEXT NOT NULL, operation_id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(thread_id,operation_id));
    CREATE TABLE IF NOT EXISTS issue_candidate_rounds(thread_id TEXT NOT NULL, round TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(thread_id,round));
    CREATE TABLE IF NOT EXISTS issue_observer_configs(thread_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_observer_checks(thread_id TEXT NOT NULL, trigger TEXT NOT NULL, operation_key TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(thread_id,trigger,operation_key));
    CREATE TABLE IF NOT EXISTS worktree_names(repository TEXT NOT NULL, identity TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,identity));
    CREATE TABLE IF NOT EXISTS worktree_bindings(repository TEXT NOT NULL, identity TEXT NOT NULL, kind TEXT NOT NULL,
      operation_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(repository,identity,kind,operation_key));
  `);
}

function createIdentitySchema(db) {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS projects_project_id_uidx ON projects(project_id);
    CREATE TABLE IF NOT EXISTS containers(
      project_id TEXT NOT NULL, container_id TEXT NOT NULL, business_type TEXT NOT NULL, name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','draining','tombstone')),
      generation INTEGER NOT NULL DEFAULT 1, config_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, container_id), UNIQUE(project_id, business_type, name),
      FOREIGN KEY(project_id) REFERENCES projects(project_id) ON DELETE RESTRICT
    );
    CREATE TABLE IF NOT EXISTS instances(
      project_id TEXT NOT NULL, container_id TEXT NOT NULL, instance_id TEXT NOT NULL, external_ref TEXT,
      state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','draining','closed','tombstone')),
      generation INTEGER NOT NULL DEFAULT 1, definition_version TEXT, pinned_config_digest TEXT,
      legacy_workflow_id TEXT, legacy_thread_id TEXT, data TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, container_id, instance_id),
      FOREIGN KEY(project_id, container_id) REFERENCES containers(project_id, container_id) ON DELETE RESTRICT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS instances_legacy_workflow_uidx
      ON instances(legacy_workflow_id) WHERE legacy_workflow_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS instances_legacy_thread_uidx
      ON instances(legacy_thread_id) WHERE legacy_thread_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS instances_external_ref_idx ON instances(project_id, external_ref);
    CREATE TABLE IF NOT EXISTS resource_bindings(
      binding_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, container_id TEXT NOT NULL, instance_id TEXT NOT NULL,
      resource_kind TEXT NOT NULL, resource_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
      data TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id, container_id, instance_id) REFERENCES instances(project_id, container_id, instance_id)
        ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS resource_bindings_instance_idx ON resource_bindings(project_id, container_id, instance_id);
    CREATE INDEX IF NOT EXISTS resource_bindings_resource_idx ON resource_bindings(resource_kind, resource_key);
    CREATE TABLE IF NOT EXISTS lifecycle_tombstones(
      tombstone_id TEXT PRIMARY KEY NOT NULL,
      entity_kind TEXT NOT NULL CHECK(entity_kind IN ('project','container','instance','resource_binding')),
      project_id TEXT NOT NULL, container_id TEXT, instance_id TEXT, generation INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed')),
      data TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS lifecycle_tombstones_project_idx ON lifecycle_tombstones(project_id, status);
  `);
}

function identityApi(db, atomic) {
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
  function records(table, keys, required, optional) {
    const mutable = [...required, ...optional];
    const keyColumns = keys.map(column).join(', ');
    const select = fields => `SELECT * FROM ${table} WHERE ${predicate(fields)}`;
    const one = (fields, ...values) => decode(db.prepare(select(fields)).get(...values));
    return {
      get: (...values) => one(keys, ...values),
      one,
      list: (fields, ...values) => db.prepare(`${select(fields)} ORDER BY ${keyColumns}`).all(...values).map(decode),
      put: record => atomic(() => {
        const now = Date.now();
        const values = {...record, createdAt: record.createdAt ?? now, updatedAt: record.updatedAt ?? now};
        // SQLite checks NOT NULL before resolving the UPSERT conflict. A patch must carry the
        // current required fields into the proposed insert, under the same write transaction.
        const missing = required.filter(field => values[field] === undefined);
        if (missing.length) {
          const current = one(keys, ...keys.map(field => record[field]));
          if (current) for (const field of missing) values[field] = current[field];
        }
        const changed = mutable.filter(field => values[field] !== undefined);
        const fields = [...keys, ...changed, 'createdAt', 'updatedAt'];
        const updates = [...changed, 'updatedAt'].map(column).map(c => `${c}=excluded.${c}`);
        const bindings = fields.map(field => field === 'data' || field === 'config' ? JSON.stringify(values[field]) : values[field]);
        return decode(db.prepare(`INSERT INTO ${table}(${fields.map(column).join(', ')})
          VALUES(${fields.map(() => '?').join(', ')}) ON CONFLICT(${keyColumns}) DO UPDATE SET ${updates.join(', ')}
          RETURNING *`).get(...bindings));
      }),
      remove: (...values) => atomic(() => db.prepare(`DELETE FROM ${table} WHERE ${predicate(keys)}`).run(...values).changes),
    };
  }
  const containerKey = ['projectId', 'containerId'];
  const instanceKey = [...containerKey, 'instanceId'];
  const containers = records('containers', containerKey, ['businessType', 'name'], ['state', 'generation', 'config']);
  const instances = records('instances', instanceKey, [], ['externalRef', 'state', 'generation', 'definitionVersion',
    'pinnedConfigDigest', 'legacyWorkflowId', 'legacyThreadId', 'data']);
  const bindings = records('resource_bindings', ['bindingId'], [...instanceKey, 'resourceKind', 'resourceKey'], ['state', 'data']);
  const tombstones = records('lifecycle_tombstones', ['tombstoneId'], ['entityKind', 'projectId'], ['containerId', 'instanceId', 'generation', 'status', 'data']);
  return {
    container: containers.get,
    containers: projectId => containers.list(['projectId'], projectId),
    putContainer: containers.put,
    deleteContainer: containers.remove,
    instance: instances.get,
    instances: (projectId, containerId) => instances.list(containerKey, projectId, containerId),
    instancesByExternalRef: (projectId, ref) => instances.list(['projectId', 'externalRef'], projectId, ref),
    instanceByLegacyWorkflowId: id => instances.one(['legacyWorkflowId'], id),
    instanceByLegacyThreadId: id => instances.one(['legacyThreadId'], id),
    putInstance: instances.put,
    deleteInstance: instances.remove,
    resourceBinding: bindings.get,
    resourceBindings: (projectId, containerId, instanceId) => bindings.list(instanceKey, projectId, containerId, instanceId),
    putResourceBinding: bindings.put,
    deleteResourceBinding: bindings.remove,
    lifecycleTombstone: tombstones.get,
    lifecycleTombstones: projectId => tombstones.list(['projectId'], projectId),
    putLifecycleTombstone: tombstones.put,
    deleteLifecycleTombstone: tombstones.remove,
  };
}

const defaultContainerId = 'single-pr-default';

function projectIdFor(repository) {
  return 'project:' + repositoryKey(repository);
}

function syncDefaultContainer(db, projectId, profile) {
  const {baseBranch, workflow, job, allowedPaths} = profile;
  const config = JSON.stringify({baseBranch, workflow, job, allowedPaths});
  const now = Date.now();
  db.prepare(`INSERT INTO containers(project_id,container_id,business_type,name,config_json,created_at,updated_at)
    VALUES(?,?,'single-pr','default',?,?,?)
    ON CONFLICT(project_id,container_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at
    WHERE containers.config_json <> excluded.config_json`).run(projectId, defaultContainerId, config, now, now);
}

// Find work without a write lock. Recheck a bounded rowid range under BEGIN IMMEDIATE
// so concurrent openers can safely resume a partially upgraded registry.
function backfillBatches(db, source, columns, missing, apply) {
  const next = db.prepare(`SELECT legacy.rowid AS id FROM ${source}
    WHERE legacy.rowid > ? + 127 AND (${missing}) ORDER BY legacy.rowid LIMIT 1`);
  next.setReadBigInts(true);
  const batch = db.prepare(`SELECT ${columns} FROM ${source}
    WHERE legacy.rowid BETWEEN ? AND ? + 127 AND (${missing}) ORDER BY legacy.rowid`);
  let cursor = -Infinity;
  for (let work; (work = next.get(cursor));) {
    cursor = work.id;
    immediate(db, () => {
      for (const row of batch.all(cursor, cursor)) apply(row);
    });
  }
}

function backfillIdentityRows(db) {
  const setId = db.prepare('UPDATE projects SET project_id=? WHERE repository=? AND project_id IS NULL');
  backfillBatches(db, 'projects legacy', 'repository, project_id, data', `legacy.project_id IS NULL OR NOT EXISTS
    (SELECT 1 FROM containers c WHERE c.project_id=legacy.project_id AND c.container_id='${defaultContainerId}')`, project => {
    const id = project.project_id ?? projectIdFor(project.repository);
    if (project.project_id === null) setId.run(id, project.repository);
    syncDefaultContainer(db, id, JSON.parse(project.data).profile);
  });

  const now = Date.now();
  const insert = db.prepare(`INSERT INTO instances(project_id,container_id,instance_id,external_ref,
      state,pinned_config_digest,legacy_workflow_id,legacy_thread_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,container_id,instance_id) DO NOTHING`);
  const findWorkflow = db.prepare('SELECT * FROM instances WHERE legacy_workflow_id=?');
  const findThread = db.prepare('SELECT * FROM instances WHERE legacy_thread_id=?');
  const bindWorkflow = db.prepare(`UPDATE instances SET legacy_workflow_id=?, pinned_config_digest=coalesce(pinned_config_digest,?), updated_at=?
    WHERE legacy_thread_id=? AND legacy_workflow_id IS NULL`);
  const workflowKey = "coalesce(json_extract(legacy.data,'$.workflowId'),legacy.id)";
  backfillBatches(db, 'operations legacy JOIN projects p USING(repository)',
    `p.project_id, legacy.data, ${workflowKey} AS workflow_id`, `p.project_id IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM instances i WHERE i.project_id=p.project_id AND i.legacy_workflow_id=${workflowKey})
      AND NOT EXISTS (SELECT 1 FROM instances i WHERE i.project_id=p.project_id AND i.container_id='${defaultContainerId}'
        AND i.instance_id='legacy-workflow:'||${workflowKey})`, row => {
    const op = JSON.parse(row.data);
    const workflowId = row.workflow_id;
    const owner = findWorkflow.get(workflowId);
    // Writers and delivery operations can share a workflow. The workflow identifies the instance.
    if (owner?.project_id === row.project_id) return;
    const intake = op.type === 'issueTaskIntake' && workflowId.endsWith('-intake');
    const threadId = intake ? workflowId.slice(0, -'-intake'.length) : workflowId;
    const thread = findThread.get(threadId);
    const digest = op.profileDigest ?? null;
    if (!owner && thread?.project_id === row.project_id && thread.container_id === defaultContainerId && !thread.legacy_workflow_id) {
      bindWorkflow.run(workflowId, digest, now, threadId);
      return;
    }
    const issue = op.intakeRequest?.issue ?? op.issue;
    const ref = issue ? 'issue:' + issue : 'task:' + threadId;
    // A legacy workflow ID may already belong to another repository. Preserve this project's
    // instance without misrouting its workflow alias to the other project.
    insert.run(row.project_id, defaultContainerId, 'legacy-workflow:' + workflowId, ref,
      op.state === 'done' ? 'closed' : 'active', digest, owner ? null : workflowId, null, now, now);
  });

  const bindThread = db.prepare(`UPDATE instances SET legacy_thread_id=?, external_ref=?, updated_at=?
    WHERE project_id=? AND container_id=? AND instance_id=?`);
  // Look up by project-local identity as well: a historical cross-project workflow collision
  // still has a local instance and can own the local thread.
  const localWorkflow = db.prepare(`SELECT instance_id FROM instances WHERE project_id=? AND container_id=?
    AND legacy_thread_id IS NULL AND (legacy_workflow_id=? OR instance_id='legacy-workflow:'||?)
    LIMIT 1`);
  backfillBatches(db, 'communication_threads legacy JOIN projects p USING(repository)',
    'p.project_id, legacy.thread_id, legacy.data', `p.project_id IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM instances i WHERE i.legacy_thread_id=legacy.thread_id)`, row => {
    const {issue, task} = JSON.parse(row.data);
    const ref = issue ? 'issue:' + issue : 'task:' + (task ?? row.thread_id);
    const candidates = issue ? [row.thread_id + '-intake', row.thread_id] : [row.thread_id];
    const instance = candidates.map(id => localWorkflow.get(row.project_id, defaultContainerId, id, id)).find(Boolean);
    if (instance) bindThread.run(row.thread_id, ref, now, row.project_id, defaultContainerId, instance.instance_id);
    else insert.run(row.project_id, defaultContainerId, 'legacy-thread:' + row.thread_id, ref, 'active', null,
      null, row.thread_id, now, now);
  });
}

// Nested store writes participate in the caller's synchronous transaction.
function immediate(db, action) {
  const ownsTransaction = !db.isTransaction;
  if (ownsTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    if (ownsTransaction) db.exec('COMMIT');
    return result;
  } catch (error) {
    if (ownsTransaction && db.isTransaction) db.exec('ROLLBACK');
    // SQLite implements RESTRICT via a trigger and reports 1811 on parent deletion.
    if (error.errcode === 1811 && error.message === 'FOREIGN KEY constraint failed') {
      throw Object.assign(new Error(error.message, {cause: error}),
        {code: error.code, errcode: 787, errstr: error.errstr});
    }
    throw error;
  }
}

// Opening in write mode applies the schema upgrade and backfill before returning the connection.
export function backfillProjectIdentity(filename) {
  openProjectStore(filename).close();
}

export function foreignKeyCheck(filename) {
  const store = openProjectStore(filename, {readOnly: true});
  try { return store.foreignKeyCheck(); }
  finally { store.close(); }
}

export function openProjectStore(filename, {readOnly = false} = {}) {
  if (!readOnly) mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(filename, {timeout: 5000, readOnly});
  const atomic = action => immediate(db, action);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (!readOnly) {
      atomic(() => {
        createRegistrySchema(db);
        if (!db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='project_id'").get()) {
          db.exec('ALTER TABLE projects ADD COLUMN project_id TEXT');
        }
        createIdentitySchema(db);
      });
      backfillIdentityRows(db);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const decode = result => result ? JSON.parse(result.data) : null;
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const injectionLease = () => db.prepare("SELECT * FROM injection_leases WHERE lease_key='registry'").get();
  const requireRecovery = (id, pid) => db.prepare(`UPDATE injection_leases SET state='recovery-required', updated_at=?
    WHERE lease_id=? AND owner_pid=? AND intent='uninstall'`).run(Date.now(), id, pid);
  // 较早的登记库没有工作树表：只读打开时按空表读取，写入时上面已建表。
  const worktreeRows = (table, repo) => {
    if (readOnly && !hasTable(table)) return [];
    return (repo ? db.prepare(`SELECT data FROM ${table} WHERE repository=? ORDER BY rowid`).all(repositoryKey(repo))
      : db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all()).map(decode);
  };
  const decodeProject = row => row ? {...decode(row), projectId: row.project_id} : null;
  function save({projectId, ...project}) {
    return atomic(() => {
      const repo = repositoryKey(project.profile.repository);
      const row = db.prepare(`INSERT INTO projects(repository, data, project_id) VALUES(?,?,?)
        ON CONFLICT(repository) DO UPDATE SET data=excluded.data, project_id=coalesce(projects.project_id, excluded.project_id)
        RETURNING project_id`)
        .get(repo, JSON.stringify(project), projectId ?? projectIdFor(repo));
      syncDefaultContainer(db, row.project_id, project.profile);
      return {...project, projectId: row.project_id};
    });
  }
  return {
    close: () => db.close(),
    transaction: atomic,
    foreignKeysEnabled: () => db.prepare('PRAGMA foreign_keys').get().foreign_keys === 1,
    foreignKeyCheck: () => db.prepare('PRAGMA foreign_key_check').all(),
    backfillProjectIdentity: () => backfillIdentityRows(db),
    ...identityApi(db, atomic),
    projectById: id => decodeProject(db.prepare('SELECT project_id, data FROM projects WHERE project_id=?').get(id)),
    projectByRepository: repo => decodeProject(db.prepare('SELECT project_id, data FROM projects WHERE repository=?').get(repositoryKey(repo))),
    deleteProject: id => atomic(() => db.prepare('DELETE FROM projects WHERE project_id=?').run(id).changes),
    save,
    put: save,
    get: repo => decode(db.prepare('SELECT data FROM projects WHERE repository=?').get(repositoryKey(repo))),
    projects: () => db.prepare('SELECT data FROM projects ORDER BY repository').all().map(decode),
    plan: id => decode(db.prepare('SELECT data FROM plans WHERE id=?').get(id)),
    plans: repo => db.prepare('SELECT data FROM plans WHERE repository=? ORDER BY rowid').all(repositoryKey(repo)).map(decode),
    putPlan(plan) {
      db.prepare('INSERT OR IGNORE INTO plans VALUES(?,?,?)').run(plan.id, repositoryKey(plan.profile.repository), JSON.stringify(plan));
    },
    operation: (repo, id) => decode(db.prepare('SELECT data FROM operations WHERE repository=? AND id=?').get(repositoryKey(repo), id)),
    operations: repo => db.prepare('SELECT data FROM operations WHERE repository=? ORDER BY id').all(repositoryKey(repo)).map(decode),
    // All projects in this registry share user hooks, so every apply takes the same lease key.
    acquireInjectionLease({repository, intent, recoverStaleLease = false}) {
      const repo = repository ? repositoryKey(repository) : null;
      return this.transaction(() => {
        const previous = injectionLease();
        let recovering = false;
        if (previous) {
          const dead = ownerIsDead(previous.owner_pid);
          if (previous.intent === 'uninstall' && (dead || previous.state === 'recovery-required')) {
            if (previous.state !== 'recovery-required') requireRecovery(previous.lease_id, previous.owner_pid);
            if (!dead || !recoverStaleLease || intent !== 'install' || previous.repository !== repo) {
              return {blocked: 'uninstall-recovery-required'};
            }
            recovering = true;
          } else {
            if (!dead) return {blocked: 'injection-busy'};
            if (intent !== 'install' || previous.repository !== repo) return {blocked: 'install-retry-required'};
          }
        }
        if (intent === 'uninstall') {
          const query = "SELECT DISTINCT repository FROM operations WHERE json_extract(data,'$.state') IS NOT 'done'";
          const rows = repo ? db.prepare(query + ' AND repository=?').all(repo) : db.prepare(query).all();
          if (rows.length) return {busyRepositories: rows.map(row => row.repository)};
        }
        const leaseId = randomUUID();
        const now = Date.now();
        db.prepare(`INSERT OR REPLACE INTO injection_leases
          (lease_key,lease_id,intent,repository,state,owner_pid,created_at,updated_at)
          VALUES ('registry',?,?,?,?,?,?,?)`).run(leaseId, recovering ? 'uninstall' : intent, repo,
          recovering ? 'recovery-required' : 'active', process.pid, now, now);
        return {leaseId, recovering};
      });
    },
    // Called in the same transaction as the operation reservation. Return the blocker
    // so that an observed death is committed before admission reports the refusal.
    uninstallAdmissionBlocker(repository) {
      const lease = injectionLease();
      if (lease?.intent !== 'uninstall' || lease.repository && lease.repository !== repositoryKey(repository)) return null;
      if (lease.state === 'recovery-required') return 'uninstall-recovery-required';
      if (!ownerIsDead(lease.owner_pid)) return 'uninstall-active';
      requireRecovery(lease.lease_id, lease.owner_pid);
      return 'uninstall-recovery-required';
    },
    requireInjectionRecovery(leaseId) {
      if (requireRecovery(leaseId, process.pid).changes !== 1) throw new Error('卸载租约已变化');
    },
    releaseInjectionLease(leaseId) {
      if (db.prepare('DELETE FROM injection_leases WHERE lease_id=? AND owner_pid=?').run(leaseId, process.pid).changes !== 1) {
        throw new Error('注入租约已变化');
      }
    },
    putOperation(repo, operation) {
      db.prepare('INSERT OR REPLACE INTO operations VALUES(?,?,?)').run(repositoryKey(repo), operation.id, JSON.stringify(operation));
    },
    flowPlugin(id, scope = 'global') {
      if (readOnly && !hasTable('flow_plugins')) return null;
      return decode(db.prepare('SELECT data FROM flow_plugins WHERE id=? AND scope=?').get(id, scope));
    },
    flowPlugins(scope = 'global') {
      if (readOnly && !hasTable('flow_plugins')) return [];
      const rows = scope === null
        ? db.prepare('SELECT data FROM flow_plugins ORDER BY scope, id').all()
        : db.prepare('SELECT data FROM flow_plugins WHERE scope=? ORDER BY id').all(scope);
      return rows.map(decode);
    },
    putFlowPlugin(record) {
      db.prepare('INSERT OR REPLACE INTO flow_plugins VALUES(?,?,?)')
        .run(record.id, record.scope ?? 'global', JSON.stringify(record));
    },
    clarificationTopic(repo, topic) {
      if (readOnly && !hasTable('clarification_topics')) return null;
      return decode(db.prepare('SELECT data FROM clarification_topics WHERE repository=? AND topic=?').get(repositoryKey(repo), topic));
    },
    clarificationTopics(repo) {
      if (readOnly && !hasTable('clarification_topics')) return [];
      return db.prepare('SELECT data FROM clarification_topics WHERE repository=? ORDER BY topic')
        .all(repositoryKey(repo)).map(decode);
    },
    putClarificationTopic(record) {
      db.prepare('INSERT OR REPLACE INTO clarification_topics VALUES(?,?,?)')
        .run(repositoryKey(record.repository), record.topic, JSON.stringify(record));
    },
    putAgreement(agreement) {
      db.prepare('INSERT INTO clarification_agreements VALUES(?,?,?,?)')
        .run(agreement.id, agreement.repository, agreement.topic, JSON.stringify(agreement));
    },
    agreement(id) {
      return decode(db.prepare('SELECT data FROM clarification_agreements WHERE id=?').get(id));
    },
    agreements(repo, topic) {
      return db.prepare('SELECT data FROM clarification_agreements WHERE repository=? AND topic=? ORDER BY rowid')
        .all(repo, topic).map(decode);
    },
    beginDeliveryCheck(id, startedAt) {
      return Number(db.prepare('INSERT INTO clarification_checks(agreement,data) VALUES(?,?)')
        .run(id, JSON.stringify({startedAt})).lastInsertRowid);
    },
    finishDeliveryCheck(id, observation) {
      db.prepare('UPDATE clarification_checks SET data=? WHERE id=?').run(JSON.stringify(observation), id);
    },
    deliveryChecks(agreement) {
      return db.prepare('SELECT id,data FROM clarification_checks WHERE agreement=? ORDER BY id').all(agreement)
        .map(row => ({id: row.id, ...decode(row)}));
    },
    investigationDecision(id) {
      if (readOnly && !hasTable('investigation_decisions')) return null;
      return decode(db.prepare('SELECT data FROM investigation_decisions WHERE decision_id=?').get(id));
    },
    investigationDecisions() {
      if (readOnly && !hasTable('investigation_decisions')) return [];
      return db.prepare('SELECT data FROM investigation_decisions ORDER BY decision_id').all().map(decode);
    },
    pendingInvestigationWakes() {
      return db.prepare(`SELECT data FROM investigation_decisions
        WHERE json_type(data, '$.wake') = 'object' AND json_extract(data, '$.delivery') IS NULL
        ORDER BY decision_id`).all().map(decode);
    },
    putInvestigationDecision(record) {
      db.prepare('INSERT OR REPLACE INTO investigation_decisions VALUES(?,?)').run(record.decisionId, JSON.stringify(record));
    },
    issueApproval(repo, issue) {
      if (readOnly && !hasTable('issue_approvals')) return null;
      const row = db.prepare(`SELECT d.data FROM issue_approvals a JOIN issue_approval_decisions d
        ON d.decision_id=a.decision_id WHERE a.repository=? AND a.issue=?`).get(repositoryKey(repo), issue);
      return row ? JSON.parse(row.data) : null;
    },
    issueApprovalDecision(id) {
      if (readOnly && !hasTable('issue_approval_decisions')) return null;
      return decode(db.prepare('SELECT data FROM issue_approval_decisions WHERE decision_id=?').get(id));
    },
    putIssueApprovalDecision(decision, expectedDecisionId) {
      const repo = repositoryKey(decision.repository);
      const current = db.prepare('SELECT decision_id FROM issue_approvals WHERE repository=? AND issue=?').get(repo, decision.issue)?.decision_id ?? null;
      const previous = db.prepare('SELECT data FROM issue_approval_decisions WHERE decision_id=?').get(decision.decisionId);
      if (previous) {
        const saved = JSON.parse(previous.data);
        const {decidedAt: _savedAt, ...savedPayload} = saved;
        const {decidedAt: _newAt, ...newPayload} = decision;
        if (JSON.stringify(savedPayload) !== JSON.stringify(newPayload)) throw new Error('决定 ID 已用于不同的仓库、工单或版本');
        return saved;
      }
      if (current !== expectedDecisionId) throw new Error('读取期间已有更新的批准决定，请重新预览');
      db.prepare('INSERT INTO issue_approval_decisions VALUES(?,?,?,?)')
        .run(decision.decisionId, repo, decision.issue, JSON.stringify(decision));
      db.prepare('INSERT OR REPLACE INTO issue_approvals VALUES(?,?,?)').run(repo, decision.issue, decision.decisionId);
      return decision;
    },
    communicationThread(id) {
      if (readOnly && !hasTable('communication_threads')) return null;
      return decode(db.prepare('SELECT data FROM communication_threads WHERE thread_id=?').get(id));
    },
    communicationThreadBySession(sessionId) {
      if (readOnly && !hasTable('communication_threads')) return null;
      return decode(db.prepare('SELECT data FROM communication_threads WHERE session_id=?').get(sessionId));
    },
    communicationThreads(repo) {
      if (readOnly && !hasTable('communication_threads')) return [];
      return db.prepare('SELECT data FROM communication_threads WHERE repository=? ORDER BY rowid')
        .all(repositoryKey(repo)).map(decode);
    },
    putCommunicationThread(thread) {
      db.prepare('INSERT OR REPLACE INTO communication_threads VALUES(?,?,?,?)')
        .run(thread.threadId, repositoryKey(thread.repository), thread.sessionId, JSON.stringify(thread));
    },
    threadDriveSnapshot(threadId) {
      if (readOnly && !hasTable('thread_drive_snapshots')) return null;
      const row = db.prepare('SELECT data, updated_at FROM thread_drive_snapshots WHERE thread_id=?').get(threadId);
      return row ? {...decode(row), observedAt: row.updated_at} : null;
    },
    putThreadDriveSnapshot(threadId, {observedAt = 0, ...data}) {
      db.prepare(`INSERT INTO thread_drive_snapshots VALUES(?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
        data=excluded.data, updated_at=excluded.updated_at`).run(threadId, JSON.stringify(data), observedAt);
    },
    communicationEvent(threadId, sequence) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND sequence=?').get(threadId, sequence));
    },
    communicationEvents(threadId, after = 0) {
      if (readOnly && !hasTable('communication_events')) return [];
      return db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND sequence>? ORDER BY sequence')
        .all(threadId, after).map(decode);
    },
    communicationLastSequence(threadId) {
      if (readOnly && !hasTable('communication_events')) return 0;
      return Number(db.prepare('SELECT MAX(sequence) AS last FROM communication_events WHERE thread_id=?').get(threadId)?.last ?? 0);
    },
    hasDeliveryReservation(threadId) {
      if (readOnly && !hasTable('communication_delivery_reservations')) return false;
      return Boolean(db.prepare('SELECT 1 FROM communication_delivery_reservations WHERE thread_id=?').get(threadId));
    },
    reserveDeliveryThread({threadId, repository, issue}) {
      db.prepare('INSERT INTO communication_delivery_reservations(thread_id, repository, issue) VALUES(?,?,?)')
        .run(threadId, repository, issue);
    },
    hasOtherAgentScope(session, {repository, threadId}) {
      if (readOnly && !hasTable('communication_grants')) return false;
      return Boolean(db.prepare(`SELECT 1 FROM communication_grants AS g, json_each(g.data, '$.scopes') AS scope
        WHERE json_extract(g.data, '$.role')='agent' AND json_extract(g.data, '$.session')=?
          AND (lower(json_extract(scope.value, '$.repository')) IS NOT ? OR json_extract(scope.value, '$.threadId') IS NOT ?)
        LIMIT 1`).get(session, repositoryKey(repository), threadId));
    },
    communicationGrant(key) {
      return decode(db.prepare('SELECT data FROM communication_grants WHERE digest=?').get(key));
    },
    putCommunicationGrant(key, grant) {
      db.prepare('INSERT OR REPLACE INTO communication_grants VALUES(?,?)').run(key, JSON.stringify(grant));
    },
    communicationOperation(threadId, operationKey, principal) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND operation_key=?')
        .get(threadId, principal ? principal + "/" + operationKey : operationKey));
    },
    appendCommunicationEvent(event) {
      const write = () => {
        db.prepare('INSERT INTO communication_events VALUES(?,?,?,?)')
          .run(event.threadId, event.sequence, event.actor.principal ? event.actor.principal + "/" + event.operationKey : event.operationKey, JSON.stringify(event));
        wakeForEvent(this, this.communicationThread(event.threadId), event);
      };
      if (db.isTransaction) write();
      else this.transaction(write);
    },
    wakeOutbox(threadId, operationKey) {
      if (readOnly && !hasTable('wake_outbox')) return null;
      return decode(db.prepare('SELECT data FROM wake_outbox WHERE thread_id=? AND operation_key=?').get(threadId, operationKey));
    },
    pendingWakeOutbox(threadId) {
      if (readOnly && !hasTable('wake_outbox')) return [];
      const query = "SELECT data FROM wake_outbox WHERE status IN ('deferred','uncertain','delivered','claim-overdue')";
      return (threadId ? db.prepare(query + ' AND thread_id=? ORDER BY rowid').all(threadId)
        : db.prepare(query + ' ORDER BY rowid').all()).map(decode);
    },
    acknowledgedReplyWakes(threadId, replyIds) {
      if (!replyIds.length || (readOnly && !hasTable('wake_outbox'))) return [];
      const thread = this.communicationThread(threadId);
      return db.prepare(`SELECT data FROM wake_outbox WHERE thread_id=?
        AND json_extract(data,'$.kind')='input.resolved'
        AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.sequence')<=?
        AND json_extract(data,'$.attempt.messageId') IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(data,'$.itemIds') WHERE value IN (SELECT value FROM json_each(?)))`)
        .all(threadId, thread.sessionId, thread.readSequence, JSON.stringify(replyIds)).map(decode);
    },
    putWakeOutbox(row) {
      db.prepare(`INSERT INTO wake_outbox VALUES(?,?,?,?) ON CONFLICT(thread_id,operation_key)
        DO UPDATE SET status=excluded.status,data=excluded.data`).run(row.threadId, row.operationKey, row.status, JSON.stringify(row));
    },
    communicationMessageWake(id) {
      return decode(db.prepare('SELECT data FROM communication_message_wakes WHERE event_id=?').get(id));
    },
    putCommunicationMessageWake(record) {
      db.prepare('INSERT INTO communication_message_wakes VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET done=excluded.done, data=excluded.data')
        .run(record.eventId, record.done ? 1 : 0, JSON.stringify(record));
    },
    pendingCommunicationMessageWakes() {
      if (readOnly && !hasTable('communication_message_wakes')) return [];
      if (readOnly && !hasTable('wake_outbox')) return db.prepare('SELECT data FROM communication_message_wakes WHERE done=0 ORDER BY rowid').all().map(decode);
      return db.prepare(`SELECT w.data FROM communication_message_wakes w WHERE w.done=0 AND NOT EXISTS (
        SELECT 1 FROM wake_outbox o WHERE o.thread_id=json_extract(w.data,'$.threadId') AND o.operation_key='event-'||w.event_id
      ) ORDER BY w.rowid`).all().map(decode);
    },
    issueContinuationAttempt(id) {
      return decode(db.prepare('SELECT data FROM issue_continuation_attempts WHERE operation_id=?').get(id));
    },
    putIssueContinuationAttempt(id, attempt) {
      db.prepare('INSERT INTO issue_continuation_attempts VALUES(?,?) ON CONFLICT(operation_id) DO UPDATE SET data=excluded.data')
        .run(id, JSON.stringify(attempt));
    },
    issueDelegations(threadId) {
      if (readOnly && !hasTable('issue_delegations')) return [];
      return db.prepare('SELECT data FROM issue_delegations WHERE thread_id=? ORDER BY rowid').all(threadId).map(decode);
    },
    putIssueDelegation(record) {
      db.prepare(`INSERT INTO issue_delegations VALUES(?,?,?)
        ON CONFLICT(thread_id,operation_id) DO UPDATE SET data=excluded.data`)
        .run(record.threadId, record.operationId, JSON.stringify(record));
    },
    issueCandidateRounds(threadId) {
      if (readOnly && !hasTable('issue_candidate_rounds')) return [];
      return db.prepare('SELECT data FROM issue_candidate_rounds WHERE thread_id=? ORDER BY rowid').all(threadId).map(decode);
    },
    putIssueCandidateRound(record) {
      db.prepare(`INSERT INTO issue_candidate_rounds VALUES(?,?,?)
        ON CONFLICT(thread_id,round) DO UPDATE SET data=excluded.data`)
        .run(record.threadId, record.round, JSON.stringify(record));
    },
    observerConfig(threadId) {
      if (readOnly && !hasTable('issue_observer_configs')) return null;
      return decode(db.prepare('SELECT data FROM issue_observer_configs WHERE thread_id=?').get(threadId));
    },
    putObserverConfig(threadId, config) {
      db.prepare('INSERT OR REPLACE INTO issue_observer_configs VALUES(?,?)').run(threadId, JSON.stringify(config));
    },
    observerCheck(threadId, trigger, operationKey) {
      if (readOnly && !hasTable('issue_observer_checks')) return null;
      return decode(db.prepare('SELECT data FROM issue_observer_checks WHERE thread_id=? AND trigger=? AND operation_key=?')
        .get(threadId, trigger, operationKey));
    },
    observerChecks(threadId) {
      if (readOnly && !hasTable('issue_observer_checks')) return [];
      return db.prepare('SELECT data FROM issue_observer_checks WHERE thread_id=? ORDER BY rowid DESC LIMIT 20')
        .all(threadId).map(decode);
    },
    putObserverCheck(check) {
      db.prepare(`INSERT INTO issue_observer_checks VALUES(?,?,?,?)
        ON CONFLICT(thread_id,trigger,operation_key) DO UPDATE SET data=excluded.data`)
        .run(check.threadId, check.trigger, check.operationKey, JSON.stringify(check));
    },
    worktreeName: (repo, identity) => {
      if (readOnly && !hasTable('worktree_names')) return null;
      return decode(db.prepare('SELECT data FROM worktree_names WHERE repository=? AND identity=?').get(repositoryKey(repo), identity));
    },
    worktreeNames: repo => worktreeRows('worktree_names', repo),
    putWorktreeName(record) {
      db.prepare('INSERT OR REPLACE INTO worktree_names VALUES(?,?,?)')
        .run(repositoryKey(record.repository), record.identity, JSON.stringify(record));
    },
    worktreeBindings: repo => worktreeRows('worktree_bindings', repo),
    putWorktreeBinding(record) {
      db.prepare('INSERT OR REPLACE INTO worktree_bindings VALUES(?,?,?,?,?)').run(repositoryKey(record.repository), record.identity,
        record.kind, record.operationKey, JSON.stringify(record));
    },
  };
}
