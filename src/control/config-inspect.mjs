import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isValidRepository, singlePrContainerConfig } from '../domain/project.mjs';
import { DEFAULT_ISSUE_REVIEW_AGENT } from '../domain/issue-review.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { FLOW_PLUGIN_CATALOG, GLOBAL_SCOPE, ISSUE_REVIEW, REPOSITORY_SCOPE, WORKBENCH_CONTROL } from './flow-plugins.mjs';
import { hookDatabaseMissing } from './hook-registry-read.mjs';
import { containerPluginScope, validateContainerFloor } from './project-store.mjs';

const tables = new Set([
  'projects', 'project_identities', 'containers', 'instances', 'operations', 'resource_bindings',
  'flow_plugins', 'agent_profiles', 'change_stream', 'global_config', 'project_config',
  'container_config_overrides', 'config_migrations',
]);
const entries = new Map(FLOW_PLUGIN_CATALOG.map(entry => [entry.id, entry]));
const CLARIFICATION = 'requirement-clarification';
const hookIds = new Set([CLARIFICATION, 'agent-stop-guard', 'agent-pretool-guard']);
const injectionIds = new Set([...hookIds, 'project-git-hooks']);
const reviewFields = ['agent', 'model', 'effort'];
const repositoryPrefix = REPOSITORY_SCOPE + ':';
const containerPrefix = 'container:';
const defaultContainerId = 'single-pr-default';
const repoScope = repository => repositoryPrefix + repository;
const rowKey = (id, scope) => JSON.stringify([id, scope]);
const declaresGuardFloor = config => Object.hasOwn(config ?? {}, 'guardFloor');

function decodeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

const jsonObject = text => asObject(decodeJson(text));

function jsonInteger(value) {
  if (typeof value !== 'bigint') return value;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value.toString();
}

function scopeIdentity(scope) {
  if (typeof scope !== 'string') return { kind: 'unknown-scope' };
  if (scope === GLOBAL_SCOPE) return { kind: GLOBAL_SCOPE };
  if (scope.startsWith(repositoryPrefix) && isValidRepository(scope.slice(repositoryPrefix.length))) {
    const repository = scope.slice(repositoryPrefix.length).toLowerCase();
    return { kind: REPOSITORY_SCOPE, repository, nonCanonicalScope: scope !== repoScope(repository) };
  }
  if (scope.startsWith(containerPrefix)) {
    try {
      const parts = JSON.parse(scope.slice(containerPrefix.length));
      if (Array.isArray(parts) && parts.length === 2 && isValidRepository(parts[0]) &&
          typeof parts[1] === 'string' && parts[1]) {
        const [repository, containerId] = [parts[0].toLowerCase(), parts[1]];
        return { kind: 'container', repository, containerId,
          nonCanonicalScope: scope !== containerPluginScope(repository, containerId) };
      }
    } catch { /* The malformed scope stays visible as unknown. */ }
  }
  return { kind: 'unknown-scope' };
}

function classifyPlugins(rows, projectByRepo, containersByScope) {
  const counts = {
    total: rows.length, global: 0, repository: 0, container: 0, 'unknown-scope': 0,
    known: 0, unknownId: 0, badJson: 0, orphanScope: 0, unconsumedOverride: 0,
    scopeMismatch: 0, nonCanonicalScope: 0, unclassifiedCount: 0,
  };
  const classified = rows.map(({ id, scope, data }) => {
    const { kind, repository, containerId, nonCanonicalScope = false } = scopeIdentity(scope);
    const entry = entries.get(id);
    const project = projectByRepo.get(repository);
    const container = containerId && containersByScope.get(containerPluginScope(repository, containerId));
    const decoded = decodeJson(data);
    const record = asObject(decoded);
    const orphanScope = Boolean(repository && (!project || project.state === 'removed' ||
      kind === 'container' && (!container || container.state === 'tombstone')));
    const unconsumedOverride = kind === 'container' && id !== 'project-git-hooks';
    const scopeMismatch = Boolean(entry && kind !== 'unknown-scope' &&
      entry.scope !== (kind === 'container' ? REPOSITORY_SCOPE : kind));
    const unclassified = !entry || !record || kind === 'unknown-scope' || scopeMismatch || nonCanonicalScope;
    counts[kind]++;
    counts[entry ? 'known' : 'unknownId']++;
    const flags = { badJson: !record, orphanScope, unconsumedOverride, scopeMismatch, nonCanonicalScope };
    for (const [flag, present] of Object.entries(flags)) counts[flag] += Number(present);
    counts.unclassifiedCount += Number(unclassified);
    return {
      id: jsonInteger(id), scope: jsonInteger(scope), kind, repository, containerId, known: Boolean(entry),
      ...flags, unclassified, enabled: record?.enabled ?? null, record, hookReadable: decoded != null,
    };
  });
  return { counts, classified };
}

function reviewDifferences(plugins, profiles) {
  const legacy = new Map(plugins.filter(row => row.id === ISSUE_REVIEW).map(row => [row.scope, row]));
  const overrides = new Map(profiles.filter(row => row.role === 'review').map(row => [row.scope, row.record]));
  const settings = (record, defaultAgent = null) => record && {
    agent: record.agent ?? defaultAgent, model: record.model ?? null, effort: record.effort ?? null,
  };
  return [...new Set([...legacy.keys(), ...overrides.keys()])].sort().map(scope => {
    const row = legacy.get(scope);
    const profile = settings(overrides.get(scope) ?? null);
    const old = reviewFields.some(field => row?.record && Object.hasOwn(row.record, field))
      ? settings(row.record, DEFAULT_ISSUE_REVIEW_AGENT) : null;
    let status;
    if (row?.badJson || (overrides.has(scope) && !profile)) status = 'unreadable';
    else if (old && profile) status = isDeepStrictEqual(old, profile) ? 'aligned' : 'diverged';
    else if (old) status = 'legacy-only';
    else status = profile ? 'profile-only' : 'enabled-only';
    return {
      scope, status, legacy: old, profile,
      legacyRowExists: Boolean(row), enabled: row?.record?.enabled ?? null,
      enabledSource: row?.badJson ? 'invalid-row' : row?.record?.enabled == null ? 'default' : 'explicit',
    };
  });
}

function declaredFloorContainers(profile) {
  const containers = [];
  if (declaresGuardFloor(profile) || declaresGuardFloor(profile?.containers?.['single-pr'])) {
    containers.push({ container_id: defaultContainerId, business_type: 'single-pr' });
  }
  for (const [type, config] of Object.entries(profile?.containers ?? {})) {
    if (type !== 'single-pr' && declaresGuardFloor(config)) {
      containers.push({ container_id: type, business_type: type });
    }
  }
  return containers;
}

function compareFloor({ container_id: containerId, business_type: businessType, config_json: storedConfig }, project) {
  const config = jsonObject(storedConfig);
  const stored = config?.guardFloor ?? null;
  let declared = null;
  const conflict = reason => ({ status: 'conflict', reason, declared, stored });
  if (storedConfig !== undefined && !config) return conflict('invalid-container-config');
  if (!project?.profile) return conflict('unknown-project-profile');
  try {
    const singlePr = containerId === defaultContainerId && businessType === 'single-pr';
    const component = singlePr
      ? singlePrContainerConfig(project.profile)
      : containerId === businessType ? project.profile.containers?.[businessType] : null;
    declared = component?.guardFloor ?? null;
    const baseline = validateContainerFloor(project, { guardFloor: component?.guardFloor });
    if (storedConfig === undefined) return conflict('missing-stored-container');
    if (declaresGuardFloor(config) && !stored) return conflict('invalid-stored-floor');
    if (declaresGuardFloor(component) && !declaresGuardFloor(config)) return conflict('missing-stored-floor');
    const actual = validateContainerFloor(project, { guardFloor: stored ?? undefined }, Boolean(singlePr && stored));
    if (baseline.deny.some(item => !actual.deny.includes(item)) ||
        baseline.allow && (!actual.allow || actual.allow.some(item => !baseline.allow.includes(item))) ||
        baseline.mandatoryNodes.some(item => !actual.mandatoryNodes.includes(item))) {
      return conflict('weaker-than-declared');
    }
    return { status: isDeepStrictEqual(baseline, actual) ? 'matches-declared' : 'independent-tightening', declared, stored };
  } catch {
    return conflict('invalid-floor-or-declaration');
  }
}

// The readers differ on malformed-but-parseable enabled values. Capture each value
// independently and keep an unreadable row distinguishable from an absent row.
function enabledValue(rows, id, scope, defaultEnabled, { mode = 'boolean', hook = false } = {}) {
  const row = rows.get(rowKey(id, scope));
  if (row && (hook ? !row.hookReadable : row.badJson)) return { enabled: null, source: 'invalid-row', scope };
  const value = row?.record?.enabled;
  if (!row || (mode === 'nullish' && value == null)) return { enabled: defaultEnabled, source: 'default', scope };
  const enabled = mode === 'strict' ? value === true : Boolean(value);
  return { enabled, source: 'explicit', scope };
}

function snapshotHooks(rows, repository, state, invalidContext) {
  const scope = repoScope(repository);
  const unavailable = state === 'removed' ? 'project-not-registered' : state === 'unreadable' ? 'invalid-project-row' : null;
  const hooks = new Map([...hookIds].map(id => [id, unavailable
    ? { enabled: null, source: unavailable, scope }
    : enabledValue(rows, id, scope, entries.get(id).defaultEnabled, {
      mode: id === CLARIFICATION ? 'strict' : 'boolean', hook: true,
    })]));
  const channel = enabledValue(rows, WORKBENCH_CONTROL, GLOBAL_SCOPE, true, { mode: 'nullish', hook: true });
  // The clarification Hook returns its switch, channel and context in one read.
  const blockedBy = channel.source === 'invalid-row' ? WORKBENCH_CONTROL
    : hooks.get(CLARIFICATION).source === 'invalid-row' ? CLARIFICATION : invalidContext;
  if (unavailable || blockedBy) {
    const failure = { enabled: null, source: unavailable ?? 'invalid-row', ...(!unavailable && { blockedBy }) };
    hooks.set(CLARIFICATION, { ...failure, scope });
    return { hooks, clarificationChannel: { ...failure, scope: GLOBAL_SCOPE, value: null } };
  }
  return { hooks, clarificationChannel: { ...channel, value: channel.enabled ? 'workbench' : 'main-agent' } };
}

function effectiveValues(rows, hooks, repository, state, { container, hasContainers = false } = {}) {
  const registered = state !== 'removed' && state !== 'unreadable';
  const containerScope = container && containerPluginScope(repository, container.container_id);
  return FLOW_PLUGIN_CATALOG.map(entry => {
    const { id, defaultEnabled } = entry;
    const scope = entry.scope === GLOBAL_SCOPE ? GLOBAL_SCOPE : repoScope(repository);
    const override = containerScope && rows.has(rowKey(id, containerScope)) ? containerScope : scope;
    const facade = entry.mandatory
      ? { enabled: true, source: 'mandatory', scope }
      : enabledValue(rows, id, override, defaultEnabled);
    const hook = hooks.get(id) ?? null;
    const injection = injectionIds.has(id) ? enabledValue(rows, id, scope, defaultEnabled, { mode: 'nullish' }) : null;
    if (injection) injection.active = state === 'unreadable' ? null : registered && injection.enabled;
    let gitHookDemand;
    if (id === 'project-git-hooks' && !hasContainers) {
      const value = containerScope && enabledValue(rows, id, containerScope, defaultEnabled, { mode: 'nullish' });
      const setting = value && value.source !== 'default' ? value : injection;
      const eligible = state === 'active' && (!container || container.state === 'active');
      const demandsHook = eligible && (setting.source === 'invalid-row' ? null : Boolean(setting.enabled));
      gitHookDemand = { ...setting, demandsHook };
    }
    return { id, facade, hook, injection, ...(gitHookDemand && { gitHookDemand }) };
  });
}

function countBy(rows, keyOf) {
  const counts = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function readClarificationContext(db, present) {
  const invalidTopicRepositories = new Set();
  if (present.has('clarification_topics')) {
    const topics = db.prepare('SELECT repository, data FROM clarification_topics');
    for (const { repository, data } of topics.iterate()) {
      if (decodeJson(data) === undefined) invalidTopicRepositories.add(repository);
    }
  }
  let invalidDecisions = false;
  if (present.has('investigation_decisions')) {
    const decisions = db.prepare('SELECT data FROM investigation_decisions');
    for (const { data } of decisions.iterate()) {
      if (decodeJson(data) === undefined) {
        invalidDecisions = true;
        break;
      }
    }
  }
  return { invalidTopicRepositories, invalidDecisions };
}

function readSnapshot(db) {
  const schema = db.prepare("SELECT type, name, tbl_name FROM sqlite_schema WHERE type IN ('table', 'trigger') ORDER BY name").all();
  const present = new Set(schema.filter(row => row.type === 'table').map(row => row.name));
  const all = (table, sql) => present.has(table) ? db.prepare(sql).all() : [];
  const readIntegers = sql => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  };
  const projects = all('projects', 'SELECT repository, data FROM projects ORDER BY repository');
  const identities = all('project_identities', 'SELECT project_id, repository FROM project_identities');
  const containers = all('containers', 'SELECT project_id, container_id, business_type, state, config_json FROM containers ORDER BY project_id, container_id');
  const instances = all('instances', "SELECT project_id, container_id, state FROM instances WHERE state IN ('active', 'draining')");
  const operations = all('operations', 'SELECT repository, data FROM operations');
  const resources = all('resource_bindings', "SELECT project_id FROM resource_bindings WHERE resource_kind='readonly-workspace' AND state='active'");
  const profiles = all('agent_profiles', "SELECT scope, role, data FROM agent_profiles WHERE role IN ('review', 'default') ORDER BY scope, role")
    .map(({ scope, role, data }) => ({ scope, role, record: jsonObject(data) }));
  let retainedSequence = null;
  let allocatedSequence;
  if (present.has('change_stream')) {
    retainedSequence = readIntegers('SELECT COALESCE(MAX(change_seq), 0) AS seq FROM change_stream').get().seq;
    if (present.has('sqlite_sequence')) {
      allocatedSequence = readIntegers("SELECT seq FROM sqlite_sequence WHERE name='change_stream'").get()?.seq;
    }
  }
  const plugins = present.has('flow_plugins')
    ? readIntegers('SELECT id, scope, data FROM flow_plugins ORDER BY scope, id').all() : [];

  return {
    journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode,
    tables: [...present].filter(table => tables.has(table)),
    triggers: schema.filter(row => row.type === 'trigger' && tables.has(row.tbl_name)).map(row => row.name),
    changeSequence: jsonInteger(allocatedSequence ?? retainedSequence),
    retainedChangeSequence: jsonInteger(retainedSequence),
    projects, identities, containers, instances, operations, resources, profiles, plugins,
    clarificationContext: readClarificationContext(db, present),
  };
}

function inspectSnapshot({
  projects, identities, containers, instances, operations, resources, profiles, plugins, clarificationContext, ...meta
}) {
  const idByRepo = new Map(identities.map(row => [row.repository, row.project_id]));
  const repoById = new Map(identities.map(row => [row.project_id, row.repository]));
  const projectByRepo = new Map(projects.map(row => [row.repository, jsonObject(row.data) ?? { state: 'unreadable' }]));
  const containersByScope = new Map();
  const containersById = new Map();
  for (const row of containers) {
    const bucket = containersById.get(row.project_id) ?? [];
    bucket.push(row);
    containersById.set(row.project_id, bucket);
    const repository = repoById.get(row.project_id);
    if (repository) containersByScope.set(containerPluginScope(repository, row.container_id), row);
  }

  const { counts, classified } = classifyPlugins(plugins, projectByRepo, containersByScope);
  const rows = new Map(classified.map(row => [rowKey(row.id, row.scope), row]));
  const profileRows = new Map(profiles.map(row => [rowKey(row.role, row.scope), row.record]));
  const resolverStore = {
    flowPlugin: (id, scope) => rows.get(rowKey(id, scope))?.record,
    agentProfile: (scope, role) => profileRows.get(rowKey(role, scope)),
  };
  const reviewSettings = repository => {
    const scope = repoScope(repository);
    for (const candidateScope of [scope, GLOBAL_SCOPE]) {
      if (['review', 'default'].some(role => resolverStore.agentProfile(candidateScope, role) === null)) {
        return { source: 'invalid-row', scope: candidateScope };
      }
    }
    if (rows.get(rowKey(ISSUE_REVIEW, scope))?.badJson) return { source: 'invalid-row', scope };
    return resolveRoleAgentProfile(resolverStore, 'review', { repository });
  };
  const unfinished = operations.filter(row => jsonObject(row.data)?.state !== 'done');
  const activeByRepo = countBy(unfinished, row => row.repository);
  const active = instances.filter(row => row.state === 'active');
  const draining = instances.filter(row => row.state === 'draining');
  const instanceKey = row => rowKey(row.project_id, row.container_id);
  const activeById = countBy(active, row => row.project_id);
  const drainingById = countBy(draining, row => row.project_id);
  const activeByContainer = countBy(active, instanceKey);
  const drainingByContainer = countBy(draining, instanceKey);
  const readonlyById = countBy(resources, row => row.project_id);
  const inflight = repository => {
    const projectId = idByRepo.get(repository);
    return {
      activeOperations: activeByRepo.get(repository) ?? 0,
      activeInstances: activeById.get(projectId) ?? 0,
      drainingInstances: drainingById.get(projectId) ?? 0,
      activeReadOnlyWorkspaces: readonlyById.get(projectId) ?? 0,
    };
  };
  const stateOf = repository => projectByRepo.get(repository)?.state ?? 'missing';
  const pretoolDisabled = classified.filter(row => row.id === 'agent-pretool-guard' && row.record?.enabled === false)
    .map(({ scope, kind, repository, containerId, orphanScope }) => ({
      scope, kind, repository, containerId, orphanScope, projectState: stateOf(repository), ...inflight(repository),
    }));
  const guardFloors = containers.map(row => ({
    projectId: row.project_id, containerId: row.container_id, repository: repoById.get(row.project_id) ?? null,
    ...compareFloor(row, projectByRepo.get(repoById.get(row.project_id))),
  }));
  for (const [repository, project] of projectByRepo) {
    for (const slot of declaredFloorContainers(project.profile)) {
      if (containersByScope.has(containerPluginScope(repository, slot.container_id))) continue;
      guardFloors.push({
        projectId: idByRepo.get(repository) ?? null, containerId: slot.container_id, repository,
        ...compareFloor(slot, project),
      });
    }
  }
  return {
    ...meta,
    flowPlugins: { ...counts, rows: classified.map(({ record, hookReadable, ...row }) => row) },
    pretoolDisabled, issueReview: reviewDifferences(classified, profiles), guardFloors,
    inFlight: {
      activeProjects: [...projectByRepo.values()].filter(row => row.state === 'active').length,
      pausedProjects: [...projectByRepo.values()].filter(row => row.state === 'paused').length,
      containers: containers.length, activeOperations: unfinished.length, activeInstances: active.length,
      drainingInstances: instances.length - active.length, activeReadOnlyWorkspaces: resources.length,
    },
    global: FLOW_PLUGIN_CATALOG.filter(entry => entry.scope === GLOBAL_SCOPE).map(entry => ({
      id: entry.id, facade: enabledValue(rows, entry.id, GLOBAL_SCOPE, entry.defaultEnabled),
    })),
    projects: [...projectByRepo].map(([repository, project]) => {
      const projectId = idByRepo.get(repository) ?? null;
      const { state } = project;
      const invalidContext = clarificationContext.invalidTopicRepositories.has(repository) ? 'clarification_topics'
        : clarificationContext.invalidDecisions ? 'investigation_decisions' : null;
      const { hooks, clarificationChannel } = snapshotHooks(rows, repository, state, invalidContext);
      const registeredContainers = containersById.get(projectId) ?? [];
      return {
        repository, projectId, state, ...inflight(repository),
        reviewSettings: reviewSettings(repository),
        clarificationChannel,
        readOnlyAcceptancePretool: { enabled: true, source: 'readonly-workspace-role' },
        plugins: effectiveValues(rows, hooks, repository, state, { hasContainers: registeredContainers.length > 0 }),
        containers: registeredContainers.map(row => ({
          containerId: row.container_id, businessType: row.business_type, state: row.state,
          activeInstances: activeByContainer.get(instanceKey(row)) ?? 0,
          drainingInstances: drainingByContainer.get(instanceKey(row)) ?? 0,
          plugins: effectiveValues(rows, hooks, repository, state, { container: row }),
        })),
      };
    }),
  };
}

/** Inspect a registry snapshot without migrations, backfill, or writable SQLite handles. */
export function inspectConfig(filename, { timeout = 5000 } = {}) {
  const dbPath = filename ? path.resolve(filename) : null;
  if (hookDatabaseMissing(dbPath)) return { path: dbPath, exists: false, status: 'missing' };
  let db;
  let snapshot;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout });
    // Registries use rollback journaling. Exclusive locking prevents SQLite
    // from opening or creating shared-memory sidecars on an unexpected WAL file.
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA temp_store=MEMORY; BEGIN');
    snapshot = readSnapshot(db);
  } catch (error) {
    if (!hookDatabaseMissing(dbPath)) {
      return { path: dbPath, exists: true, status: 'unreadable', error: error.code };
    }
    return { path: dbPath, exists: false, status: 'missing' };
  } finally {
    db?.close();
  }
  return { path: dbPath, exists: true, status: 'ok', ...inspectSnapshot(snapshot) };
}
