import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isValidRepository, singlePrContainerConfig } from '../domain/project.mjs';
import { DEFAULT_ISSUE_REVIEW_AGENT } from '../domain/issue-review.mjs';
import { isAgentAllowedForRole, resolveAgentProfile } from '../platform/contracts/agent-profiles.mjs';
import { configAuthorityPhase, isConfigAuthoritative } from './config-authority.mjs';
import { hookDatabaseMissing } from './hook-registry-read.mjs';
import { containerConfigMigrationKey, projectGitHookDemandReader, validateContainerFloor } from './project-store.mjs';

const GLOBAL_SCOPE = 'global';
const REPOSITORY_SCOPE = 'repository';
const ISSUE_REVIEW = 'issue-review';
const WORKBENCH_CONTROL = 'workbench-control';

// The defaults and scopes used by the archived configuration format.
const archiveEntries = [
  {id: 'orca-issue-display-name', scope: GLOBAL_SCOPE, defaultEnabled: true},
  {id: WORKBENCH_CONTROL, scope: GLOBAL_SCOPE, defaultEnabled: true},
  {id: 'issue-revision-admission', scope: REPOSITORY_SCOPE, defaultEnabled: false},
  {id: 'requirement-clarification', scope: REPOSITORY_SCOPE, defaultEnabled: false},
  {id: 'project-git-hooks', scope: REPOSITORY_SCOPE, defaultEnabled: true},
  {id: 'agent-stop-guard', scope: REPOSITORY_SCOPE, defaultEnabled: true},
  {id: 'dual-candidate', scope: REPOSITORY_SCOPE, defaultEnabled: false},
  {id: 'agent-pretool-guard', scope: REPOSITORY_SCOPE, defaultEnabled: true},
  {id: ISSUE_REVIEW, scope: REPOSITORY_SCOPE, defaultEnabled: true},
  {id: 'delivery-verification', scope: REPOSITORY_SCOPE, defaultEnabled: true, mandatory: true},
];
const containerPluginScope = (repository, containerId) =>
  'container:' + JSON.stringify([repository.toLowerCase(), containerId]);

const tables = new Set([
  'projects', 'project_identities', 'containers', 'instances', 'operations', 'resource_bindings',
  'flow_plugins', 'agent_profiles', 'change_stream', 'global_config', 'project_config',
  'container_config_overrides', 'config_migrations',
]);
const entries = new Map(archiveEntries.map(entry => [entry.id, entry]));
const CLARIFICATION = 'requirement-clarification';
const GIT_HOOKS = 'project-git-hooks';
const hookIds = new Set([CLARIFICATION, 'agent-stop-guard', 'agent-pretool-guard']);
const injectionIds = new Set([...hookIds, GIT_HOOKS]);
const reviewFields = ['agent', 'model', 'effort'];
const repositoryPrefix = REPOSITORY_SCOPE + ':';
const containerPrefix = 'container:';
const defaultContainerId = 'single-pr-default';
const repoScope = repository => repositoryPrefix + repository;
const canonicalRepositoryScope = repository => isValidRepository(repository) && repository === repository.toLowerCase()
  ? repoScope(repository) : null;
const rowKey = (id, scope) => JSON.stringify([id, scope]);
const declaresGuardFloor = config => Object.hasOwn(config ?? {}, 'guardFloor');
const invalidRepository = Object.freeze({ enabled: null, source: 'invalid-project-repository', scope: null });
const unreadableRow = row => row !== undefined && row.record === undefined;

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
    const record = decodeJson(data);
    const badJson = !asObject(record);
    const missingProject = !project || project.state === 'removed';
    const tombstonedContainer = container?.state === 'tombstone';
    const orphanScope = Boolean(repository && (missingProject || kind === 'container' && (!container || tombstonedContainer)));
    // Demand decodes stored container overrides before checking either lifecycle state.
    const demandReadsOverride = project && container;
    // Default-key readers include standalone slices that have no project registration.
    const defaultKeyIsReachable = containerId === defaultContainerId;
    const unconsumedOverride = kind === 'container' &&
      (id !== GIT_HOOKS || nonCanonicalScope || !(demandReadsOverride || defaultKeyIsReachable));
    const scopeMismatch = Boolean(entry && kind !== 'unknown-scope' &&
      entry.scope !== (kind === 'container' ? REPOSITORY_SCOPE : kind));
    const unclassified = !entry || badJson || kind === 'unknown-scope' || scopeMismatch || nonCanonicalScope;
    counts[kind]++;
    counts[entry ? 'known' : 'unknownId']++;
    const flags = { badJson, orphanScope, unconsumedOverride, scopeMismatch, nonCanonicalScope };
    for (const [flag, present] of Object.entries(flags)) counts[flag] += Number(present);
    counts.unclassifiedCount += Number(unclassified);
    return {
      id: jsonInteger(id), scope: jsonInteger(scope), kind, repository, containerId, known: Boolean(entry),
      ...flags, unclassified, enabled: record?.enabled ?? null, record,
    };
  });
  return { counts, classified };
}

const settings = (record, defaultAgent = null) => record && {
  agent: record.agent ?? defaultAgent, model: record.model ?? null, effort: record.effort ?? null,
};

function reviewDifferences(plugins, profiles) {
  const legacy = new Map(plugins.filter(row => row.id === ISSUE_REVIEW).map(row => [row.scope, row]));
  const overrides = new Map(profiles.filter(row => row.role === 'review').map(row => [row.scope, row.record]));
  return [...new Set([...legacy.keys(), ...overrides.keys()])].sort().map(scope => {
    const row = legacy.get(scope);
    const profile = settings(asObject(overrides.get(scope)));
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
      enabledSource: unreadableRow(row) ? 'invalid-row' : row?.record?.enabled == null ? 'default' : 'explicit',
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

function compareFloor({ container_id: containerId, business_type: businessType, config_json: storedConfig }, project, repository) {
  const config = jsonObject(storedConfig);
  const stored = config?.guardFloor ?? null;
  let declared = null;
  const conflict = reason => ({ status: 'conflict', reason, declared, stored });
  const profile = asObject(project?.profile);
  if (!profile || !isValidRepository(profile.repository) || profile.repository.toLowerCase() !== repository) {
    return conflict('unknown-project-profile');
  }
  try {
    const singlePr = containerId === defaultContainerId;
    const named = asObject(profile.containers);
    const component = singlePr
      ? singlePrContainerConfig(profile)
      : containerId === 'single-pr' ? null : asObject(named?.[containerId]);
    declared = component?.guardFloor ?? null;
    const baseline = validateContainerFloor(project, { guardFloor: component?.guardFloor });
    if (storedConfig === undefined) return conflict('missing-stored-container');
    if (!config) return conflict('invalid-container-config');
    if (declaresGuardFloor(config) && !stored) return conflict('invalid-stored-floor');
    if (declaresGuardFloor(component) && !declaresGuardFloor(config)) return conflict('missing-stored-floor');
    if (declaresGuardFloor(config) && !declaresGuardFloor(component)) return conflict('unknown-floor-declaration');
    if ((declaresGuardFloor(component) || declaresGuardFloor(config)) && businessType !== (singlePr ? 'single-pr' : containerId)) {
      return conflict('stored-container-type-mismatch');
    }
    // Compare the stored layer on its own so profile inheritance cannot mask a missing restriction.
    const actual = validateContainerFloor(project, { guardFloor: stored ?? undefined });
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
  const record = row?.record;
  if (unreadableRow(row) || (hook && record === null)) return { enabled: null, source: 'invalid-row', scope };
  const value = record?.enabled;
  if (!row || (mode === 'nullish' && value == null) || (!hook && mode === 'boolean' && !record)) {
    return { enabled: defaultEnabled, source: 'default', scope };
  }
  const enabled = mode === 'strict' ? value === true : Boolean(value);
  return { enabled, source: 'explicit', scope };
}

function facadeValue(rows, entry, scope, containerScope) {
  if (scope === null) return invalidRepository;
  if (entry.mandatory) return { enabled: true, source: 'mandatory', scope };
  const override = containerScope && rows.get(rowKey(entry.id, containerScope));
  const selectedScope = override && override.record !== null ? containerScope : scope;
  return enabledValue(rows, entry.id, selectedScope, entry.defaultEnabled);
}

function gitHookSwitch(rows, containerScope, repositoryValue) {
  if (!containerScope) return repositoryValue;
  const value = enabledValue(rows, GIT_HOOKS, containerScope, entries.get(GIT_HOOKS).defaultEnabled, { mode: 'nullish' });
  return value.source === 'default' ? repositoryValue : value;
}

function snapshotHooks(rows, scope, projectRecord, invalidContext) {
  // The Hook reads the decoded row's state directly, including on non-null JSON primitives.
  const unavailable = scope === null ? invalidRepository.source : projectRecord == null ? 'invalid-project-row'
    : projectRecord.state === 'removed' ? 'project-not-registered' : null;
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

function gitHookDemandFailure(rows, { repository, scope, state, projectId, containers }, presentTables) {
  if (scope === null) return invalidRepository;
  if (state === 'unreadable') return { enabled: null, source: 'invalid-project-row', scope };
  const missingTable = ['project_identities', 'containers'].find(table => !presentTables.includes(table));
  if (missingTable) return { enabled: null, source: 'missing-demand-table', scope, blockedBy: missingTable };
  if (projectId === null) return { enabled: null, source: 'missing-project-identity', scope };
  const invalidContainer = containers.find(row => decodeJson(row.config_json) === undefined);
  if (invalidContainer) {
    return { enabled: null, source: 'invalid-container-config', scope: containerPluginScope(repository, invalidContainer.container_id) };
  }
  const scopes = [scope, ...containers.map(row => containerPluginScope(repository, row.container_id))];
  const failed = scopes.find(candidate => unreadableRow(rows?.get(rowKey(GIT_HOOKS, candidate))));
  return failed ? { enabled: null, source: 'invalid-row', scope: failed }
    : { enabled: null, source: 'unreadable-demand', scope };
}

function effectiveValues(rows, project, { container } = {}) {
  const { hooks, repository, scope: repositoryScope, state, demandFailure, demanders, settings } = project;
  const registered = state !== 'removed' && state !== 'unreadable';
  const containerScope = repositoryScope && container && containerPluginScope(repository, container.container_id);
  return archiveEntries.map(entry => {
    const { id, defaultEnabled } = entry;
    const scope = entry.scope === GLOBAL_SCOPE ? GLOBAL_SCOPE : repositoryScope;
    const facade = facadeValue(rows, entry, scope, containerScope);
    const hook = hooks.get(id) ?? null;
    const injectionValue = injectionIds.has(id) ? scope === null ? invalidRepository
      : enabledValue(rows, id, scope, defaultEnabled, { mode: 'nullish' }) : null;
    const injection = injectionValue && {
      ...injectionValue, active: scope === null || state === 'unreadable' ? null : registered && injectionValue.enabled,
    };
    let gitHookDemand;
    let defaultContainerSwitch;
    if (id === GIT_HOOKS && demandFailure) {
      gitHookDemand = { ...demandFailure, demandsHook: null };
    } else if (id === GIT_HOOKS) {
      const resolved = settings?.get(container?.container_id ?? null);
      const setting = resolved ? {...resolved, scope: containerScope ?? scope} : gitHookSwitch(rows, containerScope, injection);
      const demandsHook = container
        ? demanders.some(row => row.containerId === container.container_id)
        : demanders.length > 0;
      gitHookDemand = { ...setting, demandsHook };
    }
    if (id === GIT_HOOKS && !container) {
      const defaultScope = repositoryScope && containerPluginScope(repository, defaultContainerId);
      defaultContainerSwitch = {
        containerId: defaultContainerId,
        facade: facadeValue(rows, entry, scope, defaultScope),
        governance: gitHookSwitch(rows, defaultScope, injectionValue),
      };
    }
    const reviewDispatch = id === ISSUE_REVIEW && !container && (scope === null ? invalidRepository
      : enabledValue(rows, id, scope, defaultEnabled, { mode: 'nullish' }));
    return {
      id, facade, hook, injection, ...(gitHookDemand && { gitHookDemand }),
      ...(defaultContainerSwitch && { defaultContainerSwitch }), ...(reviewDispatch && { reviewDispatch }),
    };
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
  return { invalidTopicRepositories: [...invalidTopicRepositories].sort(), invalidDecisions };
}

function readArchivedGitHookDemand(db, projects, plugins) {
  const archived = new Map(plugins.map(row => [rowKey(row.id, row.scope), row.data]));
  const requested = (scope, fallback) => JSON.parse(archived.get(rowKey(GIT_HOOKS, scope)) ?? 'null')?.enabled ?? fallback;
  return projects.filter(({repository}) => canonicalRepositoryScope(repository)).map(({repository, data}) => {
    try {
      const project = JSON.parse(data);
      const {project_id: projectId} = db.prepare('SELECT project_id FROM project_identities WHERE repository=?').get(repository);
      const containers = db.prepare(`SELECT container_id AS containerId, state, config_json FROM containers
        WHERE project_id=? ORDER BY container_id`).all(projectId);
      const enabled = requested(repoScope(repository), true);
      // A corrupt operation also made the archived demand reader unavailable.
      db.prepare('SELECT data FROM operations WHERE repository=? ORDER BY id').all(repository)
        .map(row => JSON.parse(row.data)).some(operation => operation.state !== 'done');
      const demanders = containers.flatMap(({containerId, state, config_json}) => {
        JSON.parse(config_json);
        const installationRequested = requested(containerPluginScope(repository, containerId), enabled);
        return project?.state === 'active' && state === 'active' && installationRequested ? [{repository, containerId}] : [];
      });
      if (!containers.length && project?.state === 'active' && enabled) demanders.push({repository});
      return [repository, demanders];
    } catch {
      return [repository, null];
    }
  });
}

/** Ordered configuration inputs for inspection and the migration's commit-time comparison. */
export function readConfigSource(db) {
  const present = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  const all = (table, sql) => {
    if (!present.has(table)) return [];
    const query = db.prepare(sql);
    query.setReadBigInts(true);
    return query.all().map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, jsonInteger(value)])));
  };
  const projects = all('projects', 'SELECT repository, data FROM projects ORDER BY repository');
  const plugins = all('flow_plugins', 'SELECT id, scope, data FROM flow_plugins ORDER BY scope, id');
  return {
    projects,
    identities: all('project_identities', 'SELECT project_id, repository FROM project_identities ORDER BY project_id'),
    containers: all('containers', 'SELECT project_id, container_id, business_type, state, config_json FROM containers ORDER BY project_id, container_id'),
    agents: all('agent_profiles', 'SELECT scope, role, data FROM agent_profiles ORDER BY scope, role'),
    plugins,
    // These projections participate in old-authority reconciliation. Capture them
    // through the same readers in preflight and again under the migration write lock.
    clarificationContext: readClarificationContext(db, present),
    gitHookDemand: readArchivedGitHookDemand(db, projects, plugins),
  };
}

function readCurrentGitHookDemand(db, projects) {
  const read = projectGitHookDemandReader(db);
  return new Map(projects.filter(({repository}) => canonicalRepositoryScope(repository)).map(({repository}) => {
    try {
      return [repository, read(repository)];
    } catch {
      // Preserve the rest of the inspection if one project's demand is unreadable.
      return [repository, null];
    }
  }));
}

function readSnapshot(db, {current} = {}) {
  const schema = db.prepare("SELECT type, name, tbl_name FROM sqlite_schema WHERE type IN ('table', 'trigger') ORDER BY name").all();
  const present = new Set(schema.filter(row => row.type === 'table').map(row => row.name));
  const all = (table, sql) => present.has(table) ? db.prepare(sql).all() : [];
  const readIntegers = sql => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  };
  const source = readConfigSource(db);
  const instances = all('instances', "SELECT project_id, container_id, state FROM instances WHERE state IN ('active', 'draining')");
  const operations = all('operations', 'SELECT repository, data FROM operations');
  const resources = all('resource_bindings', "SELECT project_id FROM resource_bindings WHERE resource_kind='readonly-workspace' AND state='active'");
  const profiles = source.agents.filter(row => ['review', 'default'].includes(row.role))
    .map(({scope, role, data}) => ({scope, role, record: decodeJson(data)}));
  let retainedSequence = null;
  let allocatedSequence;
  if (present.has('change_stream')) {
    retainedSequence = readIntegers('SELECT COALESCE(MAX(change_seq), 0) AS seq FROM change_stream').get().seq;
    if (present.has('sqlite_sequence')) {
      allocatedSequence = readIntegers("SELECT seq FROM sqlite_sequence WHERE name='change_stream'").get()?.seq;
    }
  }
  return {
    journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode,
    tables: [...present].filter(table => tables.has(table)),
    triggers: schema.filter(row => row.type === 'trigger' && tables.has(row.tbl_name)).map(row => row.name),
    changeSequence: jsonInteger(allocatedSequence ?? retainedSequence),
    retainedChangeSequence: jsonInteger(retainedSequence),
    currentDemand: current && isConfigAuthoritative(configAuthorityPhase(db))
      ? readCurrentGitHookDemand(db, source.projects) : null,
    source, instances, operations, resources, profiles,
  };
}

function inspectSnapshot({
  source, instances, operations, resources, profiles, currentDemand, ...meta
}) {
  const {projects, identities, containers, plugins, clarificationContext, gitHookDemand} = source;
  const demandersByRepo = new Map(gitHookDemand);
  const invalidTopicRepositories = new Set(clarificationContext.invalidTopicRepositories);
  const idByRepo = new Map(identities.map(row => [row.repository, row.project_id]));
  const repoById = new Map(identities.map(row => [row.project_id, row.repository]));
  const projectRecords = new Map(projects.map(row => [row.repository, decodeJson(row.data)]));
  const projectByRepo = new Map([...projectRecords].map(([repository, record]) => [
    repository, asObject(record) ?? { state: 'unreadable' },
  ]));
  const containersByScope = new Map();
  const containersById = new Map();
  for (const row of containers) {
    const bucket = containersById.get(row.project_id) ?? [];
    bucket.push(row);
    containersById.set(row.project_id, bucket);
    const repository = repoById.get(row.project_id);
    if (canonicalRepositoryScope(repository)) containersByScope.set(containerPluginScope(repository, row.container_id), row);
  }

  const { counts, classified } = classifyPlugins(plugins, projectByRepo, containersByScope);
  const rows = new Map(classified.map(row => [rowKey(row.id, row.scope), row]));
  const profileRows = new Map(profiles.map(row => [rowKey(row.role, row.scope), row.record]));
  const reviewSettings = (repository, scope) => {
    if (scope === null) return { source: invalidRepository.source, scope };
    for (const candidateScope of [scope, GLOBAL_SCOPE]) {
      if (['review', 'default'].some(role => {
        const key = rowKey(role, candidateScope);
        return profileRows.has(key) && profileRows.get(key) === undefined;
      })) {
        return { source: 'invalid-row', scope: candidateScope };
      }
    }
    if (unreadableRow(rows.get(rowKey(ISSUE_REVIEW, scope)))) return { source: 'invalid-row', scope };
    const archived = rows.get(rowKey(ISSUE_REVIEW, scope))?.record;
    const records = [scope, GLOBAL_SCOPE].flatMap(candidateScope => ['review', 'default']
      .map(role => profileRows.get(rowKey(role, candidateScope)))).filter(record =>
      record?.role !== 'review' || record.shadowMigration !== containerConfigMigrationKey);
    const native = records.find(record => record?.role === 'review' && record.scope === scope);
    const useArchive = !isAgentAllowedForRole('review', native?.agent) &&
      reviewFields.some(field => archived && Object.hasOwn(archived, field)) &&
      isAgentAllowedForRole('review', archived.agent ?? DEFAULT_ISSUE_REVIEW_AGENT);
    if (useArchive) records.push({
      ...settings(archived, DEFAULT_ISSUE_REVIEW_AGENT), scope, role: 'review', updatedAt: archived.updatedAt,
    });
    const resolved = resolveAgentProfile({role: 'review', repository, records, envAgent: process.env.XIESHU_ORCA_AGENT});
    return useArchive ? {...resolved, source: 'legacy-flow-plugin'} : resolved;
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
  const guardFloors = containers.map(row => {
    const repository = repoById.get(row.project_id) ?? null;
    return {
      projectId: row.project_id, containerId: row.container_id, repository,
      ...compareFloor(row, projectByRepo.get(repository), repository),
    };
  });
  for (const [repository, project] of projectByRepo) {
    const projectId = idByRepo.get(repository) ?? null;
    const registeredContainers = containersById.get(projectId) ?? [];
    for (const slot of declaredFloorContainers(project.profile)) {
      if (registeredContainers.some(row => row.container_id === slot.container_id)) continue;
      guardFloors.push({
        projectId, containerId: slot.container_id, repository,
        ...compareFloor(slot, project, repository),
      });
    }
  }
  return {
    ...meta,
    flowPlugins: { ...counts, rows: classified.map(({ record, ...row }) => row) },
    pretoolDisabled, issueReview: reviewDifferences(classified, profiles), guardFloors,
    inFlight: {
      activeProjects: [...projectByRepo.values()].filter(row => row.state === 'active').length,
      pausedProjects: [...projectByRepo.values()].filter(row => row.state === 'paused').length,
      containers: containers.length, activeOperations: unfinished.length, activeInstances: active.length,
      drainingInstances: instances.length - active.length, activeReadOnlyWorkspaces: resources.length,
    },
    global: archiveEntries.filter(entry => entry.scope === GLOBAL_SCOPE).map(entry => ({
      id: entry.id, facade: enabledValue(rows, entry.id, GLOBAL_SCOPE, entry.defaultEnabled),
    })),
    projects: [...projectByRepo].map(([repository, project]) => {
      const projectId = idByRepo.get(repository) ?? null;
      const { state } = project;
      const scope = canonicalRepositoryScope(repository);
      const invalidContext = invalidTopicRepositories.has(repository) ? 'clarification_topics'
        : clarificationContext.invalidDecisions ? 'investigation_decisions' : null;
      const { hooks, clarificationChannel } = snapshotHooks(rows, scope, projectRecords.get(repository), invalidContext);
      const registeredContainers = containersById.get(projectId) ?? [];
      const effectiveDemand = currentDemand?.get(repository);
      const demanders = currentDemand ? effectiveDemand?.demanders : demandersByRepo.get(repository);
      const demandFailure = demanders ? null : gitHookDemandFailure(currentDemand ? null : rows, {
        repository, scope, state, projectId, containers: registeredContainers,
      }, meta.tables);
      const configRead = { hooks, repository, scope, state, demandFailure, demanders, settings: effectiveDemand?.settings };
      return {
        repository, projectId, state, ...inflight(repository),
        reviewSettings: reviewSettings(repository, scope),
        clarificationChannel,
        readOnlyAcceptancePretool: { enabled: true, source: 'readonly-workspace-role' },
        plugins: effectiveValues(rows, configRead),
        containers: registeredContainers.map(row => ({
          containerId: row.container_id, businessType: row.business_type, state: row.state,
          activeInstances: activeByContainer.get(instanceKey(row)) ?? 0,
          drainingInstances: drainingByContainer.get(instanceKey(row)) ?? 0,
          plugins: effectiveValues(rows, configRead, { container: row }),
        })),
      };
    }),
  };
}

/** Inspect a registry snapshot without migrations, backfill, or writable SQLite handles. */
export function inspectConfig(filename, { timeout = 5000 } = {}) {
  const snapshot = readConfigSnapshot(filename, {timeout, current: true});
  return snapshot.inspection ?? snapshot;
}

export function readConfigSnapshot(filename, {timeout = 5000, capture, current = false} = {}) {
  const dbPath = filename ? path.resolve(filename) : null;
  if (hookDatabaseMissing(dbPath)) return { path: dbPath, exists: false, status: 'missing' };
  let db;
  let snapshot;
  let captured;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout });
    // Registries use rollback journaling. Exclusive locking prevents SQLite
    // from opening or creating shared-memory sidecars on an unexpected WAL file.
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA temp_store=MEMORY; BEGIN');
    snapshot = readSnapshot(db, {current});
    captured = capture?.(db);
  } catch (error) {
    if (!hookDatabaseMissing(dbPath)) {
      return { path: dbPath, exists: true, status: 'unreadable', error: error.code };
    }
    return { path: dbPath, exists: false, status: 'missing' };
  } finally {
    db?.close();
  }
  return {
    inspection: {path: dbPath, exists: true, status: 'ok', ...inspectSnapshot(snapshot)},
    source: snapshot.source,
    captured,
  };
}
