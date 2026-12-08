import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isAgentAllowedForRole, isAgentEffortAllowedForRole, isAgentModelId, resolveAgentProfile }
  from '../platform/contracts/agent-profiles.mjs';
import { containerConfigContract, parseContainerOverrides, resolveContainerConfig }
  from '../platform/contracts/container-config.mjs';
import { configValue, parseGlobalConfig, parseProjectConfig, resolveGlobalConfig, resolveProjectConfig }
  from '../platform/contracts/platform-settings.mjs';
import { readConfigSnapshot, readConfigSource } from './config-inspect.mjs';
import { hookDatabaseMissing } from './hook-registry-read.mjs';
import { containerConfigMigrationKey, shadowConfigStore, validateContainerFloor } from './project-store.mjs';

const mapping = new Map([
  ['orca-issue-display-name', 'orca.worktreeDisplayName'],
  ['workbench-control', 'interaction.operatorChannel'],
  ['requirement-clarification', 'clarification.enabled'],
  ['agent-stop-guard', 'guards.stop.enabled'],
  ['project-git-hooks', 'gitHooks.installationRequested'],
  ['issue-revision-admission', 'admission.requireApprovedRevision'],
  ['dual-candidate', 'candidates.dualCandidate'],
  ['issue-review', 'review.dispatchEnabled'],
]);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (...parts) => JSON.stringify(parts);
const empty = () => ({schemaVersion: 1});
const same = isDeepStrictEqual;
const reviewValues = ({agent, model, effort}) => ({agent, model, effort});

function readTargets(db) {
  const tableExists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const rows = (table, order) => tableExists.get(table)
    ? db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all() : null;
  return {
    global: rows('global_config', 'scope_key'),
    projects: rows('project_config', 'project_id'),
    containers: rows('container_config_overrides', 'project_id, container_id'),
    migrations: rows('config_migrations', 'migration_key'),
  };
}

function document(row) {
  return row ? {...JSON.parse(row.config_json), schemaVersion: row.schema_version} : empty();
}

function setField(target, path, value) {
  const existing = configValue(target, path);
  if (existing !== undefined) return same(existing, value);
  const parts = path.split('.');
  const field = parts.pop();
  const parent = parts.reduce((node, section) => node[section] ??= {}, target);
  parent[field] = value;
  return true;
}

function validPluginRecord(record, {id, scope}, extra = []) {
  const fields = ['id', 'scope', 'enabled', 'updatedAt', ...extra];
  return record && typeof record === 'object' && typeof record.enabled === 'boolean' &&
    Object.keys(record).every(field => fields.includes(field)) &&
    (!Object.hasOwn(record, 'id') || record.id === id) && (!Object.hasOwn(record, 'scope') || record.scope === scope) &&
    (record.updatedAt == null || typeof record.updatedAt === 'string');
}

function validReviewSettings({agent, model, effort}) {
  return isAgentAllowedForRole('review', agent) && (model == null || isAgentModelId(model)) &&
    (effort == null || (model != null && isAgentEffortAllowedForRole('review', effort, agent)));
}

function normalizedFloor({deny, allow, mandatoryNodes}) {
  return {deny: [...deny].sort(), allow: allow && [...allow].sort(), mandatoryNodes: [...mandatoryNodes].sort()};
}

function compareContainerFloor(context, floor, project, overrides) {
  const resolve = args => resolveContainerConfig({...context, ...args});
  const declared = resolve();
  if (floor.stored === null) return {before: undefined, after: resolve({overrides}).effectivePathFloor};

  const stored = resolve({declared: {guardFloor: floor.stored}}).guardFloor;
  const expected = normalizedFloor(context.businessType === 'single-pr' && floor.containerId === 'single-pr-default'
    ? validateContainerFloor(project, {guardFloor: floor.stored}, true)
    : {...stored.effective, mandatoryNodes: stored.mandatoryNodes});
  if (floor.status === 'independent-tightening') {
    const before = normalizedFloor({...declared.guardFloor.effective, mandatoryNodes: declared.guardFloor.mandatoryNodes});
    const override = {};
    // C0 treats an explicit deny list as one field and requires all inherited entries.
    // Take that field from the old row only when it independently tightens the baseline.
    if (stored.effective.deny.some(x => !before.deny.includes(x))) override.deny = floor.stored.deny;
    const allow = stored.effective.allow;
    if (allow && !same([...allow].sort(), before.allow)) override.allow = allow;
    const nodes = stored.mandatoryNodes.filter(x => !before.mandatoryNodes.includes(x));
    if (nodes.length) override.nodes = Object.fromEntries(nodes.map(node => [node, true]));
    if (Object.keys(override).length) {
      const {guardFloor} = parseContainerOverrides(context.businessType, {schemaVersion: 1, guardFloor: override});
      if (!setField(overrides, 'guardFloor', guardFloor)) return {conflict: 'existing-shadow-override'};
    }
  }
  const migrated = resolve({overrides});
  return {
    before: expected,
    after: migrated.effectivePathFloor && normalizedFloor({
      ...migrated.effectivePathFloor, mandatoryNodes: migrated.guardFloor.mandatoryNodes,
    }),
  };
}

function planMigration(source, inspection, targets) {
  const {journalMode, projects, pretoolDisabled, issueReview, guardFloors} = inspection;
  const conflicts = [];
  const unclassified = [];
  const unexplainedDifferences = [];
  const archived = [];
  const rows = [];
  const backfills = [];
  const checks = [];
  const compare = (scope, field, before, after, {expectedDifference} = {}) => {
    const check = {scope, field, before, after, ...(expectedDifference && {expectedDifference})};
    checks.push(check);
    if (!same(before, after) && !expectedDifference) unexplainedDifferences.push(check);
  };
  const guarded = (location, action) => {
    try { return action(); }
    catch (error) {
      if (!(error instanceof SyntaxError) && error.status !== 422) throw error;
      conflicts.push({...location, reason: error.code ?? 'invalid-json', message: error.message});
    }
  };

  const planned = (previous, location, parse) => ({
    previous, next: guarded(location, () => parse(document(previous))) ?? empty(),
  });
  const plans = {
    global: planned(targets.global?.[0], {scope: 'global'}, parseGlobalConfig),
    projects: new Map(),
    containers: new Map(),
  };
  const projectByRepo = new Map(projects.map(project => [project.repository, project]));
  const records = new Map(source.projects.map(({repository, data}) => [repository, data]));
  const previousProjects = new Map(targets.projects?.map(row => [row.project_id, row]));
  const previousContainers = new Map(targets.containers?.map(row => [key(row.project_id, row.container_id), row]));
  for (const {projectId, containers} of projects) {
    const previous = previousProjects.get(projectId);
    plans.projects.set(projectId, planned(previous, {projectId}, parseProjectConfig));
    for (const {containerId, businessType} of containers) {
      const id = key(projectId, containerId);
      const previous = previousContainers.get(id);
      plans.containers.set(id, {
        businessType,
        ...planned(previous, {projectId, containerId}, input => previous ? parseContainerOverrides(businessType, input) : input),
      });
    }
  }

  if (!inspection.tables.includes('projects')) conflicts.push({reason: 'missing-project-registry'});
  if (journalMode !== 'delete') conflicts.push({reason: 'unsupported-journal-mode', journalMode});
  const marker = targets.migrations?.find(row => row.migration_key === containerConfigMigrationKey);
  if (marker && marker.phase !== 'shadow') conflicts.push({reason: 'migration-phase-frozen', phase: marker.phase});

  const disabled = new Map(pretoolDisabled.map(row => [row.scope, row]));
  for (const [index, raw] of source.plugins.entries()) {
    const row = inspection.flowPlugins.rows[index];
    const {id, scope, kind, repository, containerId} = row;
    const location = {id, scope};
    const field = mapping.get(id);
    const projectId = projectByRepo.get(repository)?.projectId;
    const container = kind === 'container' ? plans.containers.get(key(projectId, containerId)) : undefined;
    const unsupportedField = field && container && !containerConfigContract(container.businessType)?.fields.includes(field);
    let record;
    try { record = JSON.parse(raw.data); } catch { /* Classified below. */ }

    let classification;
    if (id === 'worktree-git-hooks') {
      const emptyPayload = record?.config == null || (Object.getPrototypeOf(record.config) === Object.prototype &&
        Object.keys(record.config).length === 0);
      if (!row.badJson && !row.nonCanonicalScope && kind === 'repository' &&
          validPluginRecord(record, location, ['config']) && record.enabled === false && emptyPayload) {
        classification = 'retired-unconsumed';
        archived.push({...location, classification});
      } else {
        conflicts.push({...location, reason: 'invalid-retired-plugin'});
        classification = 'conflict';
      }
    } else if (row.unclassified || (row.unconsumedOverride && !unsupportedField) ||
        (!field && id !== 'agent-pretool-guard' && id !== 'delivery-verification')) {
      unclassified.push(location);
      classification = 'unclassified';
    } else if (!validPluginRecord(record, location, id === 'issue-review' ? ['agent', 'model', 'effort'] : [])) {
      conflicts.push({...location, reason: 'invalid-plugin-payload'});
      classification = 'conflict';
    } else if (unsupportedField) {
      conflicts.push({...location, reason: 'unsupported-container-override', projectId, containerId,
        businessType: container.businessType, field, resolution: 'manual-cleanup-before-cutover',
        message: '该遗留容器覆盖不在 C0 允许字段内，须在切权前人工清理'});
      classification = 'conflict';
    } else if (id === 'agent-pretool-guard') {
      classification = record.enabled || disabled.get(scope)?.projectState === 'paused' ? 'pretool-A' : 'pretool-B';
      if (classification === 'pretool-B') conflicts.push({...location, ...disabled.get(scope), reason: 'pretool-branch-b'});
      else if (!record.enabled) archived.push({...disabled.get(scope), ...location, classification: 'paused-pretool-disabled'});
    } else if (id === 'delivery-verification') {
      classification = 'mandatory-external';
    } else {
      const target = kind === 'global' ? plans.global : kind === 'repository'
        ? plans.projects.get(projectId) : container;
      classification = 'mapped';
      // A removed project or tombstoned container can still own persisted settings.
      if (!target || kind !== 'global' && !projectId) {
        conflicts.push({...location, reason: 'missing-config-owner'});
        classification = 'conflict';
      } else {
        const value = id === 'workbench-control' ? (record.enabled ? 'workbench' : 'main-agent') : record.enabled;
        if (!setField(target.next, field, value)) {
          conflicts.push({...location, reason: 'existing-shadow-override'});
          classification = 'conflict';
        }
      }
    }
    rows.push({...location, classification});
  }

  const agents = source.agents.filter(row => ['review', 'default'].includes(row.role)).flatMap(row => {
    const parsed = guarded({scope: row.scope, role: row.role}, () => JSON.parse(row.data));
    if (!parsed || parsed.role !== row.role || parsed.scope !== row.scope) {
      conflicts.push({scope: row.scope, role: row.role, reason: 'invalid-agent-profile'});
      return [];
    }
    return [parsed];
  });
  for (const review of issueReview) {
    const {scope, status, legacy} = review;
    if (status === 'diverged' || status === 'unreadable' || legacy && !validReviewSettings(legacy)) {
      conflicts.push({scope, reason: 'issue-review-' + (status === 'legacy-only' || status === 'aligned' ? 'invalid-settings' : status)});
    } else if (status === 'legacy-only') {
      const old = source.plugins.find(row => row.id === 'issue-review' && row.scope === scope);
      backfills.push({scope, role: 'review', ...legacy, updatedAt: JSON.parse(old.data).updatedAt ?? null,
        shadowMigration: containerConfigMigrationKey});
    }
  }

  const global = guarded({scope: 'global'}, () => resolveGlobalConfig(parseGlobalConfig(plans.global.next)).values);
  if (global) for (const {id, facade} of inspection.global) {
    const value = configValue(global, mapping.get(id));
    compare('global', id, facade.enabled, id === 'workbench-control' ? value === 'workbench' : value);
  }
  const floors = new Map(guardFloors.map(row => [key(row.projectId, row.containerId), row]));
  const declarations = new Map(source.containers.map(row => [key(row.project_id, row.container_id), row.config_json]));
  for (const floor of guardFloors.filter(row => row.status === 'conflict')) {
    const {projectId, containerId, reason} = floor;
    conflicts.push({projectId, containerId, reason});
  }

  for (const entry of projects) {
    const {repository, projectId, state, containers, plugins, reviewSettings, clarificationChannel} = entry;
    const project = guarded({repository}, () => JSON.parse(records.get(repository)));
    if (!project?.profile || !['active', 'paused', 'removed'].includes(state)) {
      conflicts.push({repository, reason: 'invalid-project'});
      continue;
    }
    const projectConfig = plans.projects.get(projectId).next;
    const resolved = guarded({repository}, () => resolveProjectConfig(parseProjectConfig(projectConfig)).values);
    if (!resolved) continue;
    const afterReview = resolveAgentProfile({
      role: 'review', repository, records: [...agents, ...backfills], envAgent: process.env.XIESHU_ORCA_AGENT,
    });
    compare(repository, 'review.agentProfile', reviewValues(reviewSettings), reviewValues(afterReview));
    if (state !== 'removed' && global) {
      compare(repository, 'clarification.operatorChannel', clarificationChannel.value, global.interaction.operatorChannel);
    }
    comparePluginValues(compare, repository, plugins, resolved, state, disabled.get('repository:' + repository));
    const afterDemand = [];
    const containerHookSettings = new Map();
    let acceptanceDemandDropped = false;
    let otherLegacyDemand = false;
    for (const {containerId, businessType, state: containerState, plugins: before} of containers) {
      const scope = key(repository, containerId);
      const id = key(projectId, containerId);
      const floor = floors.get(id);
      if (floor.status === 'conflict') continue;
      const overrides = plans.containers.get(id).next;
      const contract = containerConfigContract(businessType);
      if (!contract) {
        conflicts.push({scope, reason: 'unsupported-container-type', businessType});
        continue;
      }
      const context = {
        businessType, projectConfig,
        declared: floor.declared === null ? undefined : {guardFloor: floor.declared},
        projectPathPolicy: project.pathPolicy, projectPathAllowlist: project.pathAllowlist,
      };
      guarded({scope}, () => {
        const values = compareContainerFloor(context, floor, project, overrides);
        if (values.conflict) conflicts.push({scope, reason: values.conflict});
        else compare(scope, 'effectivePathFloor', values.before ?? null, values.after ?? null);
        const result = resolveContainerConfig({
          ...context,
          declared: JSON.parse(declarations.get(id)),
          overrides: parseContainerOverrides(businessType, overrides),
        });
        const enabled = result.values.gitHooks?.installationRequested;
        containerHookSettings.set(containerId, enabled);
        const demandsHook = state === 'active' && containerState === 'active' && enabled === true;
        afterDemand.push(demandsHook);
        const previousDemand = before.find(plugin => plugin.id === 'project-git-hooks')?.gitHookDemand?.demandsHook;
        const unsupportedAcceptanceGitHooks = businessType === 'acceptance' &&
          !contract.fields.includes('gitHooks.installationRequested');
        const expectedAcceptanceDrop = unsupportedAcceptanceGitHooks && previousDemand === true && !demandsHook &&
          !conflicts.some(conflict => conflict.projectId === projectId && conflict.containerId === containerId &&
            conflict.reason === 'unsupported-container-override' && conflict.field === 'gitHooks.installationRequested');
        acceptanceDemandDropped ||= expectedAcceptanceDrop;
        otherLegacyDemand ||= previousDemand === true && !expectedAcceptanceDrop;
        comparePluginValues(compare, scope, before, resolved, state, disabled.get('repository:' + repository),
          {values: result.values, demandsHook, expectedAcceptanceDrop});
      });
    }
    const hook = plugins.find(row => row.id === 'project-git-hooks');
    const defaultId = hook.defaultContainerSwitch.containerId;
    const defaultSetting = containerHookSettings.get(defaultId) ?? resolved.gitHooks.installationRequested;
    const projectDemand = containers.length ? afterDemand.some(Boolean) : state === 'active' && resolved.gitHooks.installationRequested;
    compare(repository, 'project-git-hooks.defaultFacade', hook.defaultContainerSwitch.facade.enabled, defaultSetting);
    compare(repository, 'project-git-hooks.defaultGovernance', hook.defaultContainerSwitch.governance.enabled, defaultSetting);
    const expectedAggregateAcceptanceDrop = acceptanceDemandDropped && !otherLegacyDemand &&
      hook.gitHookDemand.demandsHook === true && projectDemand === false;
    compare(repository, 'project-git-hooks.demand', hook.gitHookDemand.demandsHook, projectDemand,
      {expectedDifference: expectedAggregateAcceptanceDrop ? 'acceptance-container-cutover' : undefined});
  }

  if (global) plans.global.next = parseGlobalConfig(plans.global.next);
  for (const [id, plan] of plans.projects) {
    guarded({projectId: id}, () => { plan.next = parseProjectConfig(plan.next); });
  }
  for (const {project_id: projectId, container_id: containerId, business_type: businessType} of source.containers) {
    const plan = plans.containers.get(key(projectId, containerId));
    if (plan) guarded({projectId, containerId}, () => { plan.next = parseContainerOverrides(businessType, plan.next); });
    else conflicts.push({projectId, containerId, reason: 'missing-project-owner'});
  }

  const order = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const projectedAgents = [...source.agents, ...backfills.map(record => ({
    scope: record.scope, role: record.role, data: JSON.stringify(record),
  }))].sort((a, b) => order(a.scope, b.scope) || order(a.role, b.role));
  const sourceDigest = digest({...source, agents: projectedAgents});
  const summary = {
    totalRows: source.plugins.length, archived, unclassifiedCount: unclassified.length,
    unexplainedDifferenceCount: unexplainedDifferences.length,
  };
  const report = {
    status: conflicts.length || unclassified.length || unexplainedDifferences.length ? 'blocked' : 'ready',
    changed: false, sourceDigest, inputSourceDigest: digest(source), ...summary,
    pretoolBranch: rows.some(row => row.classification === 'pretool-B') ? 'B' : 'A',
    rows, conflicts, unclassified, unexplainedDifferences, checks, issueReview, guardFloors,
    plannedReviewBackfills: backfills.map(({scope, ...record}) => ({scope, ...reviewValues(record)})),
  };
  return {report, plans, backfills, marker, summary, targetsDigest: digest(targets)};
}

function comparePluginValues(compare, scope, plugins, projectValues, state, disabled, container) {
  for (const {id, facade, hook, injection, reviewDispatch, gitHookDemand} of plugins) {
    if (id === 'agent-pretool-guard' && disabled?.projectState === 'paused') continue;
    const path = mapping.get(id);
    const inherited = path && configValue(projectValues, path);
    const containerEffective = path && configValue(container?.values, path);
    const value = path ? containerEffective ?? inherited : true;
    // Globals have their own comparison. Only project Git Hook facade uses a container scope.
    if (facade.scope === 'global') continue;
    const facadeValue = container && id !== 'project-git-hooks' ? inherited ?? true : value;
    compare(scope, id + '.facade', facade.enabled, facadeValue);
    if (path && containerEffective !== undefined && id !== 'project-git-hooks') {
      compare(scope, id + '.containerEffective', facade.enabled, containerEffective);
    }
    if (hook && state !== 'removed') compare(scope, id + '.hook', hook.enabled, inherited ?? true);
    if (injection) {
      compare(scope, id + '.injection', injection.enabled, inherited ?? true);
      compare(scope, id + '.injectionActive', injection.active, state !== 'removed' && (inherited ?? true));
    }
    if (reviewDispatch) compare(scope, id + '.dispatch', reviewDispatch.enabled, value);
    if (gitHookDemand && container) {
      compare(scope, id + '.switch', gitHookDemand.enabled, value);
      compare(scope, id + '.demand', gitHookDemand.demandsHook, container.demandsHook,
        {expectedDifference: container.expectedAcceptanceDrop ? 'acceptance-container-cutover' : undefined});
    }
  }
}

function applyPlans(store, plans, updatedAt) {
  let changed = false;
  const write = ({previous, next}, put, ...ids) => {
    if (same(document(previous), next)) return;
    changed = put(...ids, next, {expectedRevision: previous?.revision ?? 0, updatedAt}).changed || changed;
  };
  write(plans.global, store.putGlobalConfig);
  for (const [id, plan] of plans.projects) write(plan, store.putProjectConfig, id);
  for (const [id, plan] of plans.containers) write(plan, store.putContainerConfigOverride, ...JSON.parse(id));
  return changed;
}

/** Analyze the old authority, then write shadow state only if the same snapshot is still current. */
export function shadowMigrateConfig(filename, {now = () => new Date().toISOString(), apply = true} = {}) {
  const snapshot = readConfigSnapshot(filename, {capture: readTargets});
  if (snapshot.status) return {...snapshot, changed: false};
  const {report, plans, backfills, marker, summary, targetsDigest} = planMigration(
    snapshot.source, snapshot.inspection, snapshot.captured);
  if (report.status === 'blocked' || !apply) return report;
  let db;
  const blocked = reason => ({...report, status: 'blocked', conflicts: [...report.conflicts, reason]});
  try {
    const updatedAt = now();
    const existingFile = pathToFileURL(snapshot.inspection.path);
    existingFile.searchParams.set('mode', 'rw');
    db = new DatabaseSync(existingFile, {timeout: 5000, enableForeignKeyConstraints: true});
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
        digest(readConfigSource(db)) !== report.inputSourceDigest || digest(readTargets(db)) !== targetsDigest) {
      return blocked({reason: 'snapshot-changed'});
    }
    const store = shadowConfigStore(db);
    const configChanged = applyPlans(store, plans, updatedAt);
    for (const record of backfills) store.putAgentProfile(record);
    const markerChanged = marker?.source_digest !== report.sourceDigest || marker?.phase !== 'shadow';
    if (markerChanged) store.putConfigMigration({
      migrationKey: containerConfigMigrationKey, phase: 'shadow', sourceDigest: report.sourceDigest, summary, updatedAt,
    });
    const foreignKeyViolations = store.foreignKeyCheck();
    if (foreignKeyViolations.length) return blocked({reason: 'foreign-key-check', violations: foreignKeyViolations});
    db.exec('COMMIT');
    return {...report, status: 'ok', changed: configChanged || backfills.length > 0 || markerChanged, phase: 'shadow'};
  } catch (error) {
    if (!db && hookDatabaseMissing(snapshot.inspection.path)) {
      return blocked({reason: 'snapshot-changed'});
    }
    return blocked({reason: 'shadow-write-failed', code: error.code, message: error.message});
  } finally {
    if (db?.isTransaction) db.exec('ROLLBACK');
    db?.close();
  }
}
