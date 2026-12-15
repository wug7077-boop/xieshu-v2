import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
export { projectStorePath } from '../agents/project-registry.mjs';
import { projectCommunication } from '../domain/communication.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { parseProject } from '../domain/project.mjs';
import { configError, resolveProjectConfig } from '../platform/contracts/platform-settings.mjs';
import { containerConfigContract, resolveContainerConfig } from '../platform/contracts/container-config.mjs';
import { configAuthorityPhase } from './config-authority.mjs';
import { atomicWrite, ownerIsDead, readSnapshot, repositoryKey } from './store/db.mjs';
import {
  agentProfilesSchema, agentProfileStreamSource, communicationThreadColumns,
  configSchema, configStreamSources, configStreamWhen, containerConfigMigrationKey,
  registryDDL, requiredSchema, shadowReviewProfileGuardText, streamTriggers,
} from './store/schema.mjs';
import {
  ensureProjectIdentity, fallbackProjectId, identityStore, profileContainers,
  singlePrPathFloor, validateContainerFloor,
} from './store/identity.mjs';
import { identityBackfill } from './store/identity-backfill.mjs';
import { codeGovernanceStore } from './store/code-governance.mjs';
import {
  deliveryTransitionStore, gateIntentStore, mergeApprovalStore,
  reviewRiskAcceptanceStore, terminalTransition,
} from './store/legacy-temporal-bridge.mjs';
import { changeStore, commandStore } from './store/change-stream.mjs';
import { configStore } from './store/config.mjs';
import { clarificationStore } from './store/clarifications.mjs';
import { communicationThreadsHaveReleaseColumn, threadStore } from './store/threads.mjs';
import { ORCHESTRATOR_SCHEMA_DDL, orchestratorStoreForConnection } from './store/orchestrator-store.mjs';

export {
  containerConfigMigrationKey,
  ownerIsDead,
  repositoryKey,
  singlePrPathFloor,
  validateContainerFloor,
};

function registryNeedsSchema(db) {
  const existing = new Set(db.prepare('SELECT type, name FROM sqlite_schema').all()
    .map(row => row.type + ':' + row.name));
  return requiredSchema.some(key => !existing.has(key)) || !existing.has('table:runs');
}

function staleStreamTriggers(db, table, marker) {
  const statements = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?");
  return ['INSERT', 'UPDATE', 'DELETE'].map(verb => `stream_${table}_${verb}`).filter(name => {
    const trigger = statements.get(name);
    return trigger && !trigger.sql.includes(marker);
  });
}

const staleConfigStreamTriggers = db => configStreamSources.flatMap(source => staleStreamTriggers(db, source.table, configStreamWhen));

function staleRegistryTriggers(db) {
  return [
    ...staleStreamTriggers(db, 'instances', "'businessType'"),
    ...staleStreamTriggers(db, 'communication_threads', '$.businessType'),
    ...staleStreamTriggers(db, 'agent_profiles', shadowReviewProfileGuardText),
    ...staleConfigStreamTriggers(db),
  ];
}

function migrateCommunicationThreads(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='communication_threads'").get() ||
      communicationThreadsHaveReleaseColumn(db)) return;
  db.exec(`CREATE TABLE communication_threads_new(${communicationThreadColumns});
    INSERT INTO communication_threads_new(rowid,thread_id,repository,session_id,data)
      SELECT rowid,thread_id,repository,session_id,data FROM communication_threads;
    DROP TABLE communication_threads;
    PRAGMA legacy_alter_table = ON;
    ALTER TABLE communication_threads_new RENAME TO communication_threads;
    PRAGMA legacy_alter_table = OFF;`);
}

function migrateRegistry(db) {
  if (!registryNeedsSchema(db) && !staleRegistryTriggers(db).length && !identityBackfill(db)) return;
  atomicWrite(db, () => {
    const stale = staleRegistryTriggers(db);
    if (stale.length || registryNeedsSchema(db)) {
      for (const name of stale) db.exec('DROP TRIGGER ' + name);
      migrateCommunicationThreads(db);
      const newRegistry = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get();
      db.exec(registryDDL);
      db.exec(ORCHESTRATOR_SCHEMA_DDL);
      if (newRegistry) {
        db.prepare(`INSERT INTO config_migrations(migration_key, phase, updated_at)
          VALUES(?, 'retired', ?)`).run(containerConfigMigrationKey, new Date().toISOString());
      }
    }
    identityBackfill(db, true);
  });
}

export function backfillProjectIdentity(filename) {
  openProjectStore(filename).close();
}

export function foreignKeyCheck(filename) {
  const store = openProjectStore(filename, {readOnly: true});
  try { return store.foreignKeyCheck(); }
  finally { store.close(); }
}

/** Read the current installation demand on the caller's SQLite snapshot. */
export function projectGitHookDemandReader(db) {
  const store = projectStoreForConnection(db, true);
  return repository => store.gitHookDemand(repository, {includeSettings: true});
}

export function openProjectStore(filename, {readOnly = false, initialize = true} = {}) {
  if (!readOnly && initialize) mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(filename, {timeout: 5000, readOnly});
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (!readOnly && filename !== ':memory:' && db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' &&
        (!initialize || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete')) {
      throw new Error('登记库必须使用 DELETE 日志模式');
    }
    db.function('matches_issue_intake', {deterministic: true}, (repository, workflowId) => {
      const issue = /^issue-([1-9]\d*)-/.exec(workflowId)?.[1];
      return Number(Boolean(issue && workflowId === issueTaskId(repository, issue) + '-intake'));
    });
    if (!readOnly && initialize) migrateRegistry(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return projectStoreForConnection(db, readOnly);
}

/** Initialize only shadow destinations on the migration's existing transaction. */
export function shadowConfigStore(db) {
  if (!db.isTransaction) throw new Error('影子配置初始化需要在事务内执行');
  db.exec(configSchema + agentProfilesSchema);
  for (const source of configStreamSources) {
    const stale = staleStreamTriggers(db, source.table, configStreamWhen);
    if (!stale.length) continue;
    for (const name of stale) db.exec('DROP TRIGGER ' + name);
    db.exec(streamTriggers(source));
  }
  const stale = staleStreamTriggers(db, 'agent_profiles', shadowReviewProfileGuardText);
  if (stale.length) {
    for (const name of stale) db.exec('DROP TRIGGER ' + name);
    db.exec(streamTriggers(agentProfileStreamSource));
  }
  return projectStoreForConnection(db, false, {migration: true});
}

function projectStoreForConnection(db, readOnly, {migration = false} = {}) {
  const atomic = action => atomicWrite(db, action);
  const decode = result => result ? JSON.parse(result.data) : null;
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const {validateChildren, ...configPersistence} = configStore(db, atomic, hasTable, migration);

  function latestCommunicationSequence(threadId) {
    if (readOnly && !hasTable('communication_events')) return 0;
    return db.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM communication_events WHERE thread_id=?')
      .get(threadId).sequence;
  }
  function hasOpenRequests(store, threadId) {
    return projectCommunication(store.communicationEvents(threadId)).requests.some(request => request.state === 'open');
  }
  function originalV2Transition(store, thread, intake = thread.issue && store.operation(thread.repository, thread.threadId + '-intake')) {
    const {threadId, repository, continuation, sessionId} = thread;
    if (intake?.type !== 'issueTaskIntake' || intake.engineVersion !== 'v2' || intake.workflowId !== threadId + '-intake' ||
        !intake.runId || (continuation && continuation.intakeRunId !== intake.runId)) return null;
    const event = store.latestTransitionEvent(threadId, intake.runId);
    if (!event || event.threadId !== threadId || event.workflowId !== intake.workflowId || event.runId !== intake.runId ||
        event.engineVersion !== 'v2' || repositoryKey(event.repository) !== repositoryKey(repository) ||
        (event.payload.continuation?.sessionId && event.payload.continuation.sessionId !== sessionId)) return null;
    return event;
  }
  function terminalThread(store, thread) {
    if (thread.mergedDelivery) return true;
    const {threadId, repository, instanceId, containerId, continuation} = thread;
    const intake = thread.issue && store.operation(repository, threadId + '-intake');
    if (store.latestTerminalDeliveryObservation(threadId, continuation?.intakeRunId ?? intake?.runId) ||
        store.operation(repository, threadId)?.state === 'done' || intake?.state === 'done') return true;
    if (terminalTransition(originalV2Transition(store, thread, intake))) return true;
    if (readOnly && !hasTable('instances')) return false;
    const projectId = thread.projectId ?? store.projectIdentity(repository)?.projectId;
    return Boolean(projectId && (instanceId ? store.instance(projectId, containerId, instanceId)
      : store.instanceByLegacyThreadId(projectId, threadId))?.state === 'closed');
  }
  function releasableThread(store, thread) {
    return terminalThread(store, thread) && !hasOpenRequests(store, thread.threadId);
  }
  function releaseThread(store, thread, releasedAt) {
    if (!thread || thread.releasedAt || !releasableThread(store, thread)) return;
    db.prepare(`UPDATE communication_threads SET data=json_set(data,'$.releasedAt',?) WHERE thread_id=?`)
      .run(releasedAt, thread.threadId);
  }
  function otherAgentScope(store, session, {repository, threadId}) {
    if (readOnly && !hasTable('communication_grants')) return null;
    const scopes = db.prepare(`SELECT DISTINCT lower(json_extract(scope.value, '$.repository')) AS repository,
        json_extract(scope.value, '$.threadId') AS threadId
      FROM communication_grants AS g, json_each(g.data, '$.scopes') AS scope
      WHERE json_extract(g.data, '$.role')='agent' AND json_extract(g.data, '$.session')=?
        AND (repository IS NOT ? OR threadId IS NOT ?)
      ORDER BY repository, threadId`).all(session, repositoryKey(repository), threadId);
    return scopes.find(scope => {
      const thread = store.communicationThread(scope.threadId);
      return thread?.repository !== scope.repository || (!thread.releasedAt && !releasableThread(store, thread));
    }) ?? null;
  }

  const readonlyProjects = `SELECT DISTINCT repository FROM resource_bindings JOIN project_identities USING(project_id)
    WHERE resource_kind='readonly-workspace' AND state='active'`;
  const injectionLease = () => db.prepare("SELECT * FROM injection_leases WHERE lease_key='registry'").get();
  const requireRecovery = (id, pid) => db.prepare(`UPDATE injection_leases SET state='recovery-required', updated_at=?
    WHERE lease_id=? AND owner_pid=? AND intent='uninstall'`).run(Date.now(), id, pid);
  const worktreeRows = (table, repo) => {
    if (readOnly && !hasTable(table)) return [];
    return (repo ? db.prepare(`SELECT data FROM ${table} WHERE repository=? ORDER BY rowid`).all(repositoryKey(repo))
      : db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all()).map(decode);
  };
  const configPhase = () => configAuthorityPhase(db);
  const entities = identityStore(db, atomic);
  const getProject = repo => decode(db.prepare('SELECT data FROM projects WHERE repository=?').get(repositoryKey(repo)));

  function configRegistration(repository, { legacy }) {
    const project = hasTable('projects') && getProject(repository);
    if (!project || project.state === 'removed') return null;
    const identity = hasTable('project_identities') && entities.projectIdentity(repository);
    if (identity && hasTable('containers')) {
      return {project, projectId: identity.projectId, containers: entities.containers(identity.projectId)};
    }
    if (!legacy) return null;
    const projectId = identity?.projectId ?? project.projectId ?? fallbackProjectId(repository);
    try {
      const containers = profileContainers(db, project.profile, {preserveGitHooks: false})
        .map(({containerId, businessType, config}) => ({containerId, businessType, name: 'default', config: JSON.parse(config)}));
      return {project, projectId, containers};
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw configError('invalid-config-registration', error.message);
    }
  }

  const decodeProject = row => row ? {...decode(row), projectId: row.project_id} : null;
  function save({projectId, ...project}, {inTransaction = false} = {}) {
    function write() {
      if (['containers', 'issuePolicy', 'pathAllowlist'].some(key => Object.hasOwn(project.profile, key))) {
        project.profile = parseProject(project.profile);
      }
      for (const config of [project.profile, ...Object.values(project.profile.containers ?? {})]) {
        if (Object.hasOwn(config, 'guardFloor')) validateContainerFloor(project, config);
      }
      const containers = profileContainers(db, project.profile);
      const id = ensureProjectIdentity(db, {...project, projectId}, new Date().toISOString(), containers);
      validateChildren(id, project, configPersistence.projectConfig(id).document);
      db.prepare(`INSERT INTO projects(repository, data) VALUES(?,?)
        ON CONFLICT(repository) DO UPDATE SET data=excluded.data`)
        .run(repositoryKey(project.profile.repository), JSON.stringify(project));
      return {...project, projectId: id};
    }
    if (!inTransaction) return atomic(write);
    if (!db.isTransaction) throw new Error('保存项目需要在事务内执行');
    return write();
  }

  const commands = commandStore(db, atomic);
  const orchestrator = orchestratorStoreForConnection(db, { readOnly });
  return {
    close: () => db.close(),
    orchestrator,
    transaction: atomic,
    readSnapshot: read => readSnapshot(db, read),
    foreignKeysEnabled: () => db.prepare('PRAGMA foreign_keys').get().foreign_keys === 1,
    foreignKeyCheck: () => db.prepare('PRAGMA foreign_key_check').all(),
    backfillIdentities: () => migrateRegistry(db),
    ...configPersistence,
    ...entities,
    configRegistration,
    configAuthorityPhase: configPhase,
    ...commands,
    ...codeGovernanceStore(db, atomic, name => !readOnly || hasTable(name), commands, getProject),
    ...changeStore(db, atomic, name => !readOnly || hasTable(name)),
    ...deliveryTransitionStore(db, atomic, name => !readOnly || hasTable(name), releaseThread),
    ...mergeApprovalStore(db, atomic, name => !readOnly || hasTable(name)),
    ...reviewRiskAcceptanceStore(db, atomic, name => !readOnly || hasTable(name)),
    ...gateIntentStore(db, atomic, () => !readOnly || hasTable('gate_intents')),
    projectById: id => decodeProject(db.prepare(`SELECT p.data, i.project_id FROM projects p
      JOIN project_identities i USING(repository) WHERE i.project_id=?`).get(id)),
    projectByRepository: repo => decodeProject(db.prepare(`SELECT p.data, i.project_id FROM projects p
      JOIN project_identities i USING(repository) WHERE p.repository=?`).get(repositoryKey(repo))),
    deleteProject: id => atomic(() => {
      db.prepare('DELETE FROM project_config WHERE project_id=?').run(id);
      const {changes} = db.prepare(`DELETE FROM projects WHERE repository=(
        SELECT repository FROM project_identities WHERE project_id=?)`).run(id);
      db.prepare('DELETE FROM project_identities WHERE project_id=?').run(id);
      return changes;
    }),
    save,
    put: save,
    get: getProject,
    projects: () => db.prepare('SELECT data FROM projects ORDER BY repository').all().map(decode),
    plan: id => decode(db.prepare('SELECT data FROM plans WHERE id=?').get(id)),
    plans: repo => db.prepare('SELECT data FROM plans WHERE repository=? ORDER BY rowid').all(repositoryKey(repo)).map(decode),
    putPlan(plan) {
      db.prepare('INSERT OR IGNORE INTO plans VALUES(?,?,?)').run(plan.id, repositoryKey(plan.profile.repository), JSON.stringify(plan));
    },
    operation: (repo, id) => decode(db.prepare('SELECT data FROM operations WHERE repository=? AND id=?').get(repositoryKey(repo), id)),
    operations: repo => db.prepare('SELECT data FROM operations WHERE repository=? ORDER BY id').all(repositoryKey(repo)).map(decode),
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
          const work = "SELECT repository FROM operations WHERE json_extract(data,'$.state') IS NOT 'done'";
          const query = `SELECT repository FROM (${work} UNION ${readonlyProjects})`;
          const rows = repo ? db.prepare(query + ' WHERE repository=?').all(repo) : db.prepare(query).all();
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
    injectionLease() { return injectionLease(); },
    uninstallAdmissionBlocker(repository) {
      const lease = injectionLease();
      if (lease?.intent !== 'uninstall' ||
          (repository && lease.repository && lease.repository !== repositoryKey(repository))) return null;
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
    hasActiveReadonlyWorkspace(repository) {
      if (readOnly && !hasTable('resource_bindings')) return false;
      return Boolean(db.prepare(readonlyProjects + ' AND repository=?').get(repositoryKey(repository)));
    },
    gitHookDemand(repository, {withdrawProject = false, enableProject = false, includeSettings = false} = {}) {
      return this.readSnapshot(() => {
        const key = repositoryKey(repository);
        const project = this.get(key);
        const {projectId} = this.projectIdentity(key);
        const containers = this.containers(projectId);
        const current = this.projectConfig(projectId).document;
        const projectConfig = withdrawProject || enableProject
          ? {...current, gitHooks: {installationRequested: !withdrawProject}} : current;
        const field = 'gitHooks.installationRequested';
        const projectView = resolveProjectConfig(projectConfig);
        const enabled = projectView.values.gitHooks.installationRequested;
        const demanders = [];
        const settings = includeSettings ? new Map([[null, {enabled, source: projectView.sources[field]}]]) : null;
        let busy = this.operations(key).some(operation => operation.state !== 'done') || this.hasActiveReadonlyWorkspace(key);
        for (const container of containers) {
          const {containerId, businessType, config, state} = container;
          const active = project.state === 'active' && state === 'active';
          let requested = false;
          let source = 'unsupported-container';
          if ((active || settings && state !== 'tombstone') && containerConfigContract(businessType)?.fields.includes(field)) {
            const {values, sources} = resolveContainerConfig({
              businessType, declared: config, overrides: this.containerConfigOverride(projectId, containerId).document,
              projectConfig, projectPathPolicy: project.pathPolicy, projectPathAllowlist: project.pathAllowlist,
            });
            requested = values.gitHooks.installationRequested;
            source = sources[field];
          }
          settings?.set(containerId, {enabled: requested, source});
          if (active && requested) demanders.push({repository: key, containerId});
          busy ||= this.instances(projectId, containerId).some(row => ['active', 'draining'].includes(row.state));
        }
        if (!containers.length && project.state === 'active' && enabled) demanders.push({repository: key});
        return {repository: key, demanders, busy, ...(settings && {settings})};
      });
    },
    agentProfile(scope, role) {
      if (readOnly && !hasTable('agent_profiles')) return null;
      return decode(db.prepare('SELECT data FROM agent_profiles WHERE scope=? AND role=?').get(scope, role));
    },
    agentProfiles(scope) {
      if (readOnly && !hasTable('agent_profiles')) return [];
      const rows = scope == null
        ? db.prepare('SELECT data FROM agent_profiles ORDER BY scope,role').all()
        : db.prepare('SELECT data FROM agent_profiles WHERE scope=? ORDER BY role').all(scope);
      return rows.map(decode);
    },
    putAgentProfile(record) {
      db.prepare(`INSERT INTO agent_profiles VALUES(?,?,?) ON CONFLICT(scope,role) DO UPDATE SET data=excluded.data`)
        .run(record.scope, record.role, JSON.stringify(record));
    },
    deleteAgentProfile(scope, role) {
      return db.prepare('DELETE FROM agent_profiles WHERE scope=? AND role=?').run(scope, role).changes > 0;
    },
    ...clarificationStore(db, readOnly, hasTable, decode),
    ...threadStore(db, {
      atomic, readOnly, hasTable, decode, latestCommunicationSequence,
      hasOpenRequests, originalV2Transition, releasableThread, releaseThread, otherAgentScope, worktreeRows,
    }),
  };
}
