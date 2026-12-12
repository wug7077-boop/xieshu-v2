import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { validThreadId } from '../domain/communication.mjs';
import { DEFAULT_MAX_REVIEW_ROUNDS, isValidMaxReviewRounds } from '../domain/issue-review.mjs';
import { isValidRepository } from '../domain/project.mjs';
import { agentRoleDescriptor, isAgentAllowedForRole, isAgentEffortAllowedForRole, isAgentModelId, resolveAgentProfile, scopeKind }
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
const reviewRoundsPath = 'review.maxReviewRounds';
const archiveTable = 'flow_plugins';
const freezeTriggers = new Map(['INSERT', 'UPDATE', 'DELETE'].map(operation => {
  const name = 'freeze_flow_plugins_' + operation;
  return [name, `CREATE TRIGGER ${name} BEFORE ${operation} ON flow_plugins
    BEGIN SELECT RAISE(ABORT, 'flow_plugins_frozen'); END`];
}));
const legacyStreamTriggers = ['INSERT', 'UPDATE', 'DELETE'].map(operation => 'stream_flow_plugins_' + operation);
const tablePresent = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));

function readTargets(db) {
  const rows = (table, order) => tablePresent(db, table)
    ? db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all() : null;
  return {
    archivePresent: tablePresent(db, archiveTable),
    global: rows('global_config', 'scope_key'),
    projects: rows('project_config', 'project_id'),
    containers: rows('container_config_overrides', 'project_id, container_id'),
    migrations: rows('config_migrations', 'migration_key'),
  };
}

function document(row) {
  return row ? {...JSON.parse(row.config_json), schemaVersion: row.schema_version} : empty();
}

function setField(plan, path, value) {
  const existing = configValue(plan.next, path);
  if (existing !== undefined) return same(existing, value);
  const parts = path.split('.');
  const field = parts.pop();
  const parent = parts.reduce((node, section) => node[section] ??= {}, plan.next);
  parent[field] = value;
  plan.owned.add(path);
  return true;
}

function unsetField(document, path) {
  const [section, field] = path.split('.');
  if (field === undefined) delete document[section];
  else if (document[section]) {
    delete document[section][field];
    if (!Object.keys(document[section]).length) delete document[section];
  }
}

function validPluginRecord(record, {id, scope}, extra = []) {
  const fields = ['id', 'scope', 'enabled', 'updatedAt', ...extra];
  return record && typeof record === 'object' && typeof record.enabled === 'boolean' &&
    Object.keys(record).every(field => fields.includes(field)) &&
    (!Object.hasOwn(record, 'id') || record.id === id) && (!Object.hasOwn(record, 'scope') || record.scope === scope) &&
    (record.updatedAt == null || typeof record.updatedAt === 'string');
}

function validAgentSettings(role, {agent, model, effort}) {
  return isAgentAllowedForRole(role, agent) && (model == null || isAgentModelId(model)) &&
    (effort == null || (model != null && isAgentEffortAllowedForRole(role, effort, agent)));
}

function validProfileRecord(record, scope, role) {
  const kind = scopeKind(scope);
  if (record?.role !== role || record.scope !== scope || !agentRoleDescriptor(role)?.scopes.includes(kind) ||
      !validAgentSettings(role, record)) return false;
  if (kind === 'repository') {
    const repository = scope.slice('repository:'.length);
    return isValidRepository(repository) && repository === repository.toLowerCase();
  }
  return kind !== 'thread' || validThreadId(scope.slice('thread:'.length));
}

function parseStoredProfile({scope, role, data}) {
  let profile;
  try { profile = JSON.parse(data); } catch { return null; }
  return validProfileRecord(profile, scope, role) ? profile : null;
}

function normalizedFloor({deny, allow, mandatoryNodes}) {
  return {deny: [...deny].sort(), allow: allow && [...allow].sort(), mandatoryNodes: [...mandatoryNodes].sort()};
}

function compareContainerFloor(context, floor, project, plan) {
  const resolve = args => resolveContainerConfig({...context, ...args});
  const declared = resolve();
  if (floor.stored === null) return {before: undefined, after: resolve({overrides: plan.next}).effectivePathFloor};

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
      if (!setField(plan, 'guardFloor', guardFloor)) return {conflict: 'existing-shadow-override'};
    }
  }
  const migrated = resolve({overrides: plan.next});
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
  const legacyReviewRounds = new Map();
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

  const marker = targets.migrations?.find(row => row.migration_key === containerConfigMigrationKey);
  const shadowManifest = marker?.phase === 'shadow' && JSON.parse(marker.summary_json).shadowDocuments;
  const previousShadow = new Map(shadowManifest || []);
  const planned = (previous, location, allowedPaths, parse) => {
    const id = JSON.stringify(location);
    const next = guarded(location, () => parse(document(previous))) ?? empty();
    const tracked = previousShadow.get(id);
    if (previous && tracked && tracked.digest !== digest(next)) {
      conflicts.push({...location, reason: 'shadow-target-drift'});
    } else if (tracked) {
      for (const path of tracked.paths) {
        if (allowedPaths.includes(path)) unsetField(next, path);
      }
    }
    // Older markers lack field provenance. A container override may have been
    // set independently even when a matching legacy container row exists.
    const refreshLegacyFields = previous && location.containerId === undefined &&
      marker?.phase === 'shadow' && !shadowManifest &&
      previous.updated_at <= marker.updated_at;
    return {id, previous, next, refreshLegacyFields, owned: new Set()};
  };
  const projectPaths = [...mapping.values()].filter(path =>
    path !== 'orca.worktreeDisplayName' && path !== 'interaction.operatorChannel');
  projectPaths.push(reviewRoundsPath);
  const plans = {
    global: planned(targets.global?.[0], {scope: 'global'}, ['orca.worktreeDisplayName', 'interaction.operatorChannel'], parseGlobalConfig),
    projects: new Map(),
    containers: new Map(),
  };
  const projectByRepo = new Map(projects.map(project => [project.repository, project]));
  const records = new Map(source.projects.map(({repository, data}) => [repository, data]));
  const previousProjects = new Map(targets.projects?.map(row => [row.project_id, row]));
  const previousContainers = new Map(targets.containers?.map(row => [key(row.project_id, row.container_id), row]));
  for (const {projectId, containers} of projects) {
    const previous = previousProjects.get(projectId);
    plans.projects.set(projectId, planned(previous, {projectId}, projectPaths, parseProjectConfig));
    for (const {containerId, businessType} of containers) {
      const id = key(projectId, containerId);
      const previous = previousContainers.get(id);
      plans.containers.set(id, {
        businessType,
        ...planned(previous, {projectId, containerId}, containerConfigContract(businessType)?.fields ?? [],
          input => previous ? parseContainerOverrides(businessType, input) : input),
      });
    }
  }

  if (!inspection.tables.includes('projects')) conflicts.push({reason: 'missing-project-registry'});
  if (journalMode !== 'delete') conflicts.push({reason: 'unsupported-journal-mode', journalMode});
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
    } else if (!validPluginRecord(record, location, id === 'issue-review' ? ['agent', 'model', 'effort', 'maxReviewRounds'] : []) ||
        id === 'issue-review' && Object.hasOwn(record, 'maxReviewRounds') && !isValidMaxReviewRounds(record.maxReviewRounds)) {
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
        const maxReviewRounds = id === 'issue-review' ? record.maxReviewRounds : undefined;
        if (target.refreshLegacyFields) {
          unsetField(target.next, field);
          if (id === 'issue-review') unsetField(target.next, reviewRoundsPath);
        }
        if (maxReviewRounds !== undefined) legacyReviewRounds.set(repository, maxReviewRounds);
        if (!setField(target, field, value) ||
            maxReviewRounds !== undefined && !setField(target, reviewRoundsPath, maxReviewRounds)) {
          conflicts.push({...location, reason: 'existing-shadow-override'});
          classification = 'conflict';
        }
      }
    }
    rows.push({...location, classification});
  }

  const shadowProfiles = new Map();
  const agents = source.agents.flatMap(row => {
    const parsed = guarded({scope: row.scope, role: row.role}, () => JSON.parse(row.data));
    if (!validProfileRecord(parsed, row.scope, row.role) ||
        Object.hasOwn(parsed, 'shadowMigration') && (row.role !== 'review' || parsed.shadowMigration !== containerConfigMigrationKey)) {
      conflicts.push({scope: row.scope, role: row.role, reason: 'invalid-agent-profile'});
      return [];
    }
    if (parsed.shadowMigration) {
      shadowProfiles.set(row.scope, row);
      return [];
    }
    return [parsed];
  });
  for (const review of issueReview) {
    const {scope, status, legacy} = review;
    const isShadow = shadowProfiles.has(scope);
    if ((!isShadow && status === 'diverged') || status === 'unreadable' || legacy && !validAgentSettings('review', legacy)) {
      conflicts.push({scope, reason: 'issue-review-' + (status === 'legacy-only' || status === 'aligned' ? 'invalid-settings' : status)});
    } else if (status === 'legacy-only' || (isShadow && legacy)) {
      const old = source.plugins.find(row => row.id === 'issue-review' && row.scope === scope);
      backfills.push({scope, role: 'review', ...legacy, updatedAt: JSON.parse(old.data).updatedAt ?? null,
        shadowMigration: containerConfigMigrationKey});
    }
  }

  const global = guarded({scope: 'global'}, () => resolveGlobalConfig(parseGlobalConfig(plans.global.next)).values);
  // 迁移核对旧开关是否原样保存。旧库未显式配置时默认开启工作台。
  const legacyChannel = plans.global.next.interaction?.operatorChannel ?? 'workbench';
  if (global) for (const {id, facade} of inspection.global) {
    const value = configValue(global, mapping.get(id));
    compare('global', id, facade.enabled, id === 'workbench-control' ? legacyChannel === 'workbench' : value);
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
      compare(repository, 'clarification.operatorChannel', clarificationChannel.value, legacyChannel);
    }
    comparePluginValues(compare, repository, plugins, resolved, state, disabled.get('repository:' + repository));
    const beforeRounds = legacyReviewRounds.get(repository) ?? DEFAULT_MAX_REVIEW_ROUNDS;
    compare(repository, reviewRoundsPath, beforeRounds, resolved.review.maxReviewRounds);
    const afterDemand = [];
    const containerHookSettings = new Map();
    let acceptanceDemandDropped = false;
    let otherLegacyDemand = false;
    for (const {containerId, businessType, state: containerState, plugins: before} of containers) {
      const scope = key(repository, containerId);
      const id = key(projectId, containerId);
      const floor = floors.get(id);
      if (floor.status === 'conflict') continue;
      const containerPlan = plans.containers.get(id);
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
        const values = compareContainerFloor(context, floor, project, containerPlan);
        if (values.conflict) conflicts.push({scope, reason: values.conflict});
        else {
          compare(scope, 'effectivePathFloor', values.before ?? null, values.after ?? null);
        }
        const result = resolveContainerConfig({
          ...context,
          declared: JSON.parse(declarations.get(id)),
          overrides: parseContainerOverrides(businessType, containerPlan.next),
        });
        const enabled = result.values.gitHooks?.installationRequested;
        if (businessType === 'single-pr') {
          compare(scope, reviewRoundsPath, beforeRounds, result.values.review.maxReviewRounds);
        }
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
  const projectedAgents = [...source.agents.filter(row => row.role !== 'review' || !shadowProfiles.has(row.scope)), ...backfills.map(record => ({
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
  const shadowDocuments = [plans.global, ...plans.projects.values(), ...plans.containers.values()]
    .filter(plan => plan.owned.size).map(plan => [plan.id, {digest: digest(plan.next), paths: [...plan.owned].sort()}]);
  const floorsToNormalize = guardFloors.filter(floor => floor.status !== 'conflict' && !same(floor.stored, floor.declared));
  return {report, plans, backfills, shadowProfiles, shadowDocuments, marker, summary, floorsToNormalize, targetsDigest: digest(targets)};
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
  // Parent validation must see the reconciled child overrides.
  for (const [id, plan] of plans.containers) write(plan, store.putContainerConfigOverride, ...JSON.parse(id));
  for (const [id, plan] of plans.projects) write(plan, store.putProjectConfig, id);
  return changed;
}

function applyShadowProfiles(store, backfills, previous) {
  let changed = false;
  for (const record of backfills) {
    const row = previous.get(record.scope);
    previous.delete(record.scope);
    if (row && same(JSON.parse(row.data), record)) continue;
    store.putAgentProfile(record);
    changed = true;
  }
  for (const scope of previous.keys()) changed = store.deleteAgentProfile(scope, 'review') || changed;
  return changed;
}

function migrationTransaction({filename, report, targetsDigest, failure, now}, update) {
  let db;
  const blocked = reason => ({...report, status: 'blocked', conflicts: [...report.conflicts, reason]});
  try {
    const updatedAt = now();
    const existingFile = pathToFileURL(filename);
    existingFile.searchParams.set('mode', 'rw');
    db = new DatabaseSync(existingFile, {timeout: 5000, enableForeignKeyConstraints: true});
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
        digest(readConfigSource(db)) !== report.inputSourceDigest || digest(readTargets(db)) !== targetsDigest) {
      return blocked({reason: 'snapshot-changed'});
    }
    const store = shadowConfigStore(db);
    const result = update(db, store, updatedAt);
    const foreignKeyViolations = store.foreignKeyCheck();
    if (foreignKeyViolations.length) return blocked({reason: 'foreign-key-check', violations: foreignKeyViolations});
    db.exec('COMMIT');
    return {...report, status: 'ok', ...result};
  } catch (error) {
    if (!db && hookDatabaseMissing(filename)) {
      return blocked({reason: 'snapshot-changed'});
    }
    return blocked({reason: failure, code: error.code, message: error.message});
  } finally {
    if (db?.isTransaction) db.exec('ROLLBACK');
    db?.close();
  }
}

/** Analyze the old authority, then write shadow state only if the same snapshot is still current. */
export function shadowMigrateConfig(filename, {now = () => new Date().toISOString(), apply = true} = {}) {
  const snapshot = readConfigSnapshot(filename, {capture: readTargets});
  if (snapshot.status) return {...snapshot, changed: false};
  const {report, plans, backfills, shadowProfiles, shadowDocuments, marker, summary, targetsDigest} = planMigration(
    snapshot.source, snapshot.inspection, snapshot.captured);
  if (report.status === 'blocked' || !apply) return report;
  return migrationTransaction({filename: snapshot.inspection.path, report, targetsDigest, now,
    failure: 'shadow-write-failed'}, (_db, store, updatedAt) => {
    const configChanged = applyPlans(store, plans, updatedAt);
    const profileChanged = applyShadowProfiles(store, backfills, shadowProfiles);
    const shadowSummary = {...summary, shadowDocuments};
    const markerChanged = marker?.source_digest !== report.sourceDigest || marker?.phase !== 'shadow' ||
      marker.summary_json !== JSON.stringify(shadowSummary);
    if (markerChanged) store.putConfigMigration({
      migrationKey: containerConfigMigrationKey, phase: 'shadow', sourceDigest: report.sourceDigest, summary: shadowSummary, updatedAt,
    });
    return {changed: configChanged || profileChanged || markerChanged, phase: 'shadow'};
  });
}

function agentRecords(db) {
  return db.prepare('SELECT scope, role, data FROM agent_profiles ORDER BY scope, role').all();
}

function canonicalJson(value, normalize = item => item) {
  if (value === null) return null;
  return JSON.stringify(normalize(JSON.parse(value)), (_key, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

function normalizeContainerPathSets(config) {
  const floor = config?.guardFloor;
  // Only these declared paths are sets. Keep ordering elsewhere in the document.
  // Duplicate allowedPaths are invalid, while the Floor contract deduplicates.
  for (const [record, field] of [[config, 'allowedPaths'], [floor, 'allow'], [floor, 'deny']]) {
    const paths = record?.[field];
    if (Array.isArray(paths) && paths.every(path => typeof path === 'string')) {
      record[field] = (field === 'allowedPaths' ? [...paths] : [...new Set(paths)]).sort();
    }
  }
  return config;
}

function cutoverTargetDigest(db, {global, projects, containers}) {
  const configs = (rows, normalize) => rows.map(row => ({...row, config_json: canonicalJson(row.config_json, normalize)}));
  return digest({
    global: configs(global), projects: configs(projects), containers: configs(containers, normalizeContainerPathSets),
    agents: agentRecords(db).map(row => ({...row, data: canonicalJson(row.data)})),
    owners: db.prepare(`SELECT p.repository, i.project_id,
      p.data->'$.pathPolicy' AS path_policy, p.data->'$.pathAllowlist' AS path_allowlist
      FROM projects p LEFT JOIN project_identities i USING(repository) ORDER BY p.repository`).all()
      .map(row => ({...row, path_policy: canonicalJson(row.path_policy), path_allowlist: canonicalJson(row.path_allowlist)})),
    declarations: configs(db.prepare(`SELECT project_id, container_id, business_type, state, config_json
      FROM containers ORDER BY project_id, container_id`).all(), normalizeContainerPathSets),
  });
}

function normalizeFloorDeclarations(db, floors, updatedAt) {
  const read = db.prepare('SELECT config_json FROM containers WHERE project_id=? AND container_id=?');
  const write = db.prepare('UPDATE containers SET config_json=?, updated_at=? WHERE project_id=? AND container_id=?');
  for (const {projectId, containerId, declared} of floors) {
    // Match the declaration a writable reopen projects from the profile.
    const config = JSON.parse(read.get(projectId, containerId).config_json);
    if (declared === null) delete config.guardFloor;
    else config.guardFloor = declared;
    write.run(JSON.stringify(config), updatedAt, projectId, containerId);
  }
}

/** Reconcile final legacy deltas, then freeze the original rows in one offline transaction. */
export function cutoverConfig(filename, {now = () => new Date().toISOString(), apply = false} = {}) {
  let snapshot, phase, plan;
  try {
    snapshot = readConfigSnapshot(filename, {capture: readTargets});
    if (snapshot.status) return {...snapshot, changed: false};
    phase = snapshot.captured.migrations?.find(row => row.migration_key === containerConfigMigrationKey)?.phase ?? 'legacy';
    if (phase === 'legacy' || phase === 'shadow') {
      plan = planMigration(snapshot.source, snapshot.inspection, snapshot.captured);
    }
  } catch (error) {
    return {status: 'blocked', changed: false, phase, conflicts: [{reason: 'cutover-preflight-failed', code: error.code, message: error.message}]};
  }
  if (phase === 'cutover-frozen') return verifyCutoverConfig(filename);
  if (!plan) return {status: 'blocked', changed: false, phase, conflicts: [{reason: 'migration-phase-frozen', phase}]};

  const {report, plans, backfills, shadowProfiles, summary, floorsToNormalize, targetsDigest} = plan;
  const {archivePresent} = snapshot.captured;
  const sourceDigest = digest(snapshot.source.plugins);
  const cutoverReport = {...report, phase, sourceDigest, targetsDigest, archivePresent};
  for (const row of snapshot.source.agents) {
    const profile = parseStoredProfile(row);
    if (!profile || (Object.hasOwn(profile, 'shadowMigration') &&
        (row.role !== 'review' || profile.shadowMigration !== containerConfigMigrationKey))) {
      cutoverReport.conflicts.push({reason: 'invalid-agent-profile', scope: row.scope, role: row.role});
      cutoverReport.status = 'blocked';
    }
  }
  if (cutoverReport.status === 'blocked' || !apply) return cutoverReport;
  return migrationTransaction({filename: snapshot.inspection.path, report: cutoverReport, targetsDigest, now,
    failure: 'cutover-write-failed'}, (db, store, updatedAt) => {
    applyPlans(store, plans, updatedAt);
    applyShadowProfiles(store, backfills, shadowProfiles);
    const promotedReviewProfiles = promoteReviewProfiles(db, store);
    normalizeFloorDeclarations(db, floorsToNormalize, updatedAt);
    for (const name of legacyStreamTriggers) db.exec('DROP TRIGGER IF EXISTS ' + name);
    if (archivePresent) for (const sql of freezeTriggers.values()) db.exec(sql);
    const finalSummary = {...summary, archivePresent, promotedReviewProfiles,
      migratedFloors: floorsToNormalize.filter(floor => floor.status === 'independent-tightening').length,
      targetDigest: cutoverTargetDigest(db, readTargets(db))};
    store.putConfigMigration({
      migrationKey: containerConfigMigrationKey, phase: 'cutover-frozen', sourceDigest, summary: finalSummary, updatedAt,
    });
    return {changed: true, phase: 'cutover-frozen', summary: finalSummary};
  });
}

function promoteReviewProfiles(db, store) {
  let promoted = 0;
  for (const {scope, role, data} of agentRecords(db)) {
    const {shadowMigration, ...record} = JSON.parse(data);
    if (shadowMigration === undefined) continue;
    if (role !== 'review' || shadowMigration !== containerConfigMigrationKey || !validProfileRecord(record, scope, role)) {
      throw new Error('无效的 Agent 审查配置影子标记');
    }
    store.putAgentProfile(record);
    promoted++;
  }
  return promoted;
}

function verifyEffectiveConfigs(db, targets, records, conflicts) {
  const verify = (location, resolve) => {
    try { return resolve(); }
    catch (error) {
      conflicts.push({reason: 'invalid-effective-config', ...location, code: error.code, message: error.message});
    }
  };
  verify({scope: 'global'}, () => resolveGlobalConfig(document(targets.global[0])));
  const verifyReview = repository => {
    const effective = resolveAgentProfile({role: 'review', repository, records, envAgent: process.env.XIESHU_ORCA_AGENT});
    if (!validAgentSettings('review', effective)) throw new Error('有效审查 Agent 配置无效');
  };
  verify({scope: 'global', role: 'review'}, () => verifyReview(null));
  const projectConfigs = new Map(targets.projects.map(row => [row.project_id, row]));
  const overrides = new Map(targets.containers.map(row => [key(row.project_id, row.container_id), row]));
  const projects = new Map();
  for (const {project_id: projectId, repository, data} of db.prepare(`SELECT i.project_id, p.repository, p.data FROM projects p
      LEFT JOIN project_identities i USING(repository)`).iterate()) {
    verify({projectId}, () => {
      if (!projectId) throw new Error('项目身份缺失');
      const config = document(projectConfigs.get(projectId));
      resolveProjectConfig(config);
      projects.set(projectId, {config, project: JSON.parse(data)});
      verifyReview(repository);
    });
  }
  for (const {project_id: projectId, container_id: containerId, business_type: businessType, config_json, state} of
    db.prepare('SELECT project_id, container_id, business_type, config_json, state FROM containers').iterate()) {
    verify({projectId, containerId}, () => {
      const storedOverride = overrides.get(key(projectId, containerId));
      const parsedOverride = storedOverride && parseContainerOverrides(businessType, document(storedOverride));
      if (state === 'tombstone') return;
      const {project, config} = projects.get(projectId);
      resolveContainerConfig({
        businessType, projectConfig: config, declared: JSON.parse(config_json), overrides: parsedOverride,
        projectPathPolicy: project.pathPolicy, projectPathAllowlist: project.pathAllowlist,
      });
    });
  }
}

function verifyFrozenSnapshot(db, report, {retirement = false} = {}) {
  const {conflicts} = report;
  report.journalMode = db.prepare('PRAGMA journal_mode').get().journal_mode;
  if (report.journalMode !== 'delete') {
    conflicts.push({reason: 'unsupported-journal-mode', journalMode: report.journalMode});
    return;
  }
  const targets = readTargets(db);
  const marker = targets.migrations?.find(row => row.migration_key === containerConfigMigrationKey);
  report.phase = marker?.phase ?? 'legacy';
  if (report.phase !== 'cutover-frozen' && !(retirement && report.phase === 'retired')) {
    conflicts.push({reason: 'not-cutover-frozen', phase: report.phase});
    return;
  }
  report.foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all();
  if (report.foreignKeyViolations.length) conflicts.push({reason: 'foreign-key-check'});
  report.integrityCheck = db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
  if (!same(report.integrityCheck, ['ok'])) conflicts.push({reason: 'integrity-check'});

  const triggers = db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type='trigger'
    AND (tbl_name=? OR name GLOB 'freeze_flow_plugins_*' OR name GLOB 'stream_flow_plugins_*')`).all(archiveTable);
  const triggerSql = new Map(triggers.map(({name, sql}) => [name, sql]));
  report.summary = JSON.parse(marker.summary_json);
  if (report.phase === 'retired') {
    if (targets.archivePresent || triggers.length) conflicts.push({reason: 'retired-archive-present'});
    report.sourceDigest = marker.source_digest;
  } else {
    report.freezeTriggers = [...freezeTriggers.keys()].filter(name => triggerSql.has(name));
    for (const {name} of triggers) {
      if (name.startsWith('freeze_flow_plugins_') && !freezeTriggers.has(name)) {
        conflicts.push({reason: 'incorrect-freeze-trigger', name});
      }
    }
    report.streamTriggers = triggers.filter(({name}) => name.startsWith('stream_flow_plugins_')).map(({name}) => name);
    if (report.streamTriggers.length) conflicts.push({reason: 'legacy-stream-triggers-present'});
    for (const [name, expected] of freezeTriggers) {
      const found = triggerSql.get(name);
      if (targets.archivePresent ? found !== expected : found) {
        conflicts.push({reason: 'incorrect-freeze-trigger', name});
      }
    }
    const plugins = targets.archivePresent
      ? db.prepare('SELECT id, scope, data FROM flow_plugins ORDER BY scope, id').all() : [];
    report.sourceDigest = digest(plugins);
    if (report.sourceDigest !== marker.source_digest ||
        report.summary?.archivePresent !== targets.archivePresent ||
        (!retirement && report.summary?.totalRows !== plugins.length)) {
      conflicts.push({reason: 'flow-plugins-archive-drift'});
    }
    if (!retirement && (report.summary?.unclassifiedCount !== 0 || report.summary?.unexplainedDifferenceCount !== 0 ||
        !Array.isArray(report.summary?.archived) || !['promotedReviewProfiles', 'migratedFloors']
          .every(field => Number.isSafeInteger(report.summary[field]) && report.summary[field] >= 0))) {
      conflicts.push({reason: 'invalid-cutover-summary'});
    }
  }

  const required = ['global_config', 'project_config', 'project_identities', 'projects',
    'containers', 'container_config_overrides', 'agent_profiles'];
  const missing = required.filter(table => !tablePresent(db, table));
  if (missing.length) {
    conflicts.push({reason: 'missing-config-tables', tables: missing});
    return;
  }
  // The cutover verifier compares the original destination. Retirement validates
  // the current destination because it has accepted authoritative edits since then.
  if (!retirement && report.summary?.targetDigest !== cutoverTargetDigest(db, targets)) {
    conflicts.push({reason: 'cutover-target-drift'});
  }
  report.shadowProfiles = [];
  const records = agentRecords(db).flatMap(row => {
    const {scope, role} = row;
    const profile = parseStoredProfile(row);
    if (!profile) conflicts.push({reason: 'invalid-agent-profile', scope, role});
    if (profile && Object.hasOwn(profile, 'shadowMigration')) report.shadowProfiles.push({scope, role});
    return profile ? [profile] : [];
  });
  if (report.shadowProfiles.length) conflicts.push({reason: 'shadow-profiles-remain'});
  verifyEffectiveConfigs(db, targets, records, conflicts);
}

function verifyConfigFile(filename, {retirement = false, apply = false, now} = {}) {
  const dbPath = filename ? path.resolve(filename) : null;
  if (hookDatabaseMissing(dbPath)) return {path: dbPath, exists: false, status: 'missing', changed: false};
  let db;
  const report = {path: dbPath, exists: true, status: 'blocked', changed: false, conflicts: []};
  try {
    const existingFile = pathToFileURL(dbPath);
    existingFile.searchParams.set('mode', apply ? 'rw' : 'ro');
    db = new DatabaseSync(existingFile, {readOnly: !apply, enableForeignKeyConstraints: true, timeout: 5000});
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA temp_store=MEMORY');
    if (apply && db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete') {
      // Release the preflight read lock before requesting the write reservation.
      db.exec('PRAGMA locking_mode=NORMAL');
    }
    const dataVersion = () => db.prepare('PRAGMA data_version').get().data_version;
    db.exec('BEGIN');
    const before = dataVersion();
    verifyFrozenSnapshot(db, report, {retirement});
    if (report.conflicts.length) return report;
    if (!retirement || report.phase === 'retired') return {...report, status: 'ok'};
    if (!apply) return {...report, status: 'ready'};

    db.exec('COMMIT');
    const retiredAt = now();
    db.exec('BEGIN IMMEDIATE');
    if (dataVersion() !== before || db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') {
      report.conflicts.push({reason: 'snapshot-changed'});
      return report;
    }
    for (const name of [...freezeTriggers.keys(), ...legacyStreamTriggers]) db.exec('DROP TRIGGER IF EXISTS ' + name);
    db.exec('DROP TABLE IF EXISTS flow_plugins');
    const summary = {...report.summary, retiredAt};
    db.prepare(`UPDATE config_migrations SET phase='retired', summary_json=?, updated_at=?
      WHERE migration_key=?`).run(JSON.stringify(summary), retiredAt, containerConfigMigrationKey);
    report.foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (report.foreignKeyViolations.length) {
      report.conflicts.push({reason: 'foreign-key-check'});
      return report;
    }
    db.exec('COMMIT');
    return {...report, status: 'ok', changed: true, phase: 'retired', summary, freezeTriggers: []};
  } catch (error) {
    report.conflicts.push({
      reason: retirement ? 'retirement-failed' : 'cutover-verification-failed',
      code: error.code, message: error.message,
    });
    return report;
  } finally {
    if (db?.isTransaction) db.exec('ROLLBACK');
    db?.close();
  }
}

/** Read the frozen archive and effective configuration without initialization or backfill. */
export function verifyCutoverConfig(filename) {
  return verifyConfigFile(filename);
}

/** Preflight or explicitly remove the archive from an already cut-over registry. */
export function retireConfig(filename, {now = () => new Date().toISOString(), apply = false} = {}) {
  return verifyConfigFile(filename, {retirement: true, apply, now});
}
