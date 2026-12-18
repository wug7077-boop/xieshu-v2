import { compareInterfaces } from './interfaces.js';

// GitHub repository keys are case-insensitive. Keep the original spelling for display
// and keep local fixture names and cryptographic receipt validation exact.
export const repositoryKey = name => typeof name !== 'string' || name.startsWith('local/') ? name : name.toLowerCase();
export const sameRepository = (a,b) => typeof a === 'string' && repositoryKey(a) === repositoryKey(b);

export function repositoryEntry(map,repository) {
  const key = map.has(repository) ? repository : [...map.keys()].find(name => sameRepository(name,repository));
  return map.get(key);
}

// A run ID breaks display ties, but cannot establish causal order.
export function isEarlier(current,prior) {
  return prior.startedAt < current.startedAt && prior.runId !== current.runId;
}

export function compareRuns(a,b) {
  return b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId,'en');
}

// Compatibility for callers passing only a set of snapshots, with no
// independent remote-head record. Treat that explicitly as the all-runs view.
export function selectedRuns(snapshots,repository,params) {
  const query = new URLSearchParams(params);
  if (!query.has('kind')) query.set('kind','all');
  return selectQualityRuns({snapshots},repository,query);
}

export const roundLabels = Object.freeze({
  mainline:'远程主线',development:'开发分支',pr:'PR 验证',experiment:'独立试验',legacy:'未分类',all:'全部轮次',
});

export function deliveryFor(snapshot,records) {
  if (!snapshot.ci) return undefined;
  const binding = records.deliveries?.find(row=>row.repository === snapshot.catalog.repository &&
    row.runId === snapshot.runId);
  return binding ? {source:'pinned',...binding.delivery,artifactDigest:binding.artifactDigest} :
    {source:'project'};
}

export function roundKind(snapshot) {
  return snapshot.ci ? 'pr' : snapshot.round?.kind ?? 'legacy';
}

// Older snapshots only carry a directory-wide warning list. Keep those
// warnings conservative, but never invalidate a peer for an identified error.
export function recordIssues(records,repository) {
  const issues = (records.issues ?? []).filter((_,index)=>{
    const owner = records.issueRepositories?.[index];
    return repository === null || owner == null || sameRepository(owner,repository);
  });
  // The directory counter (no argument) only includes faults without an owner.
  if (repository === undefined) return issues;
  const heads = (records.mainlines ?? []).filter(row => !repository || sameRepository(row.repository,repository));
  if (new Set(heads.map(row => repositoryKey(row.repository))).size !== heads.length) issues.push('同仓远程主线指针冲突');
  // Also guard snapshots supplied directly by older/offline readers.
  const runs = new Set();
  for (const row of records.snapshots ?? []) {
    if (repository && !sameRepository(row.catalog.repository,repository)) continue;
    const key = repositoryKey(row.catalog.repository) + ':' + row.runId;
    if (runs.has(key)) {
      issues.push('同仓运行号重复，无法确认报告');
      break;
    }
    runs.add(key);
  }
  if (baselineConflict(records.businessBaselines,repository)) issues.push('同仓业务基线版本冲突');
  return issues;
}

export function baselineConflict(rows = [], repository) {
  const versions = new Map();
  for (const row of rows) {
    if (repository && !sameRepository(row.repository,repository)) continue;
    const key = repositoryKey(row.repository) + ':' + row.version;
    const prior = versions.get(key);
    // Both the stored digest and spelling include the original repository name.
    if (prior && baselineContent(prior) !== baselineContent(row)) return true;
    versions.set(key,row);
  }
  return false;
}

function baselineContent({repository, digest, ...content}) {
  return JSON.stringify(content);
}

const stable = row => !row.dirty && !row.checkoutChanged;
const matches = (row,head) => head?.status === 'verified' && roundKind(row) === 'mainline' &&
  stable(row) && row.headSha === head.headSha && row.round.branch === head.branch;

function mainlineScope(records,repository,runs) {
  const heads = records.mainlines?.filter(row=>sameRepository(row.repository,repository)) ?? [];
  if (heads.length > 1) return {mainline:null,status:'incomplete'};
  const head = heads[0] ?? null;
  const status = baselineStatus(records,repository,head,runs);
  return {mainline:head,status,reference:status === 'ready' ? runs.find(row=>matches(row,head)) : undefined};
}

export function staleMainline(head, runs = []) {
  return head?.status === 'verified' && runs.some(row => sameRepository(row.catalog.repository, head.repository) &&
    roundKind(row) === 'mainline' && row.round.observedAt > head.observedAt && !matches(row,head));
}

function baselineStatus(records,repository,head,runs) {
  if (recordIssues(records,repository).length) return 'incomplete';
  if (repository.startsWith('local/')) return 'local';
  if (!head) return 'unverified';
  if (head.status !== 'verified') return 'unavailable';
  if (staleMainline(head, runs)) return 'stale';
  return runs.some(row=>matches(row,head)) ? 'ready' : 'missing';
}

// An explicit historical pair may cross categories. Automatic comparison never
// takes an arbitrary adjacent run from another branch or a later execution.
export function previousFor(current,records) {
  const {repository} = current.catalog;
  const kind = roundKind(current);
  const runs = records.snapshots.filter(row=>sameRepository(row.catalog.repository,repository)).sort(compareRuns);
  const earlier = runs.filter(row=>isEarlier(current,row));
  if (kind === 'development' || kind === 'pr') {
    const {reference,mainline} = mainlineScope(records,repository,runs);
    const prior = reference && earlier.find(row=>matches(row,mainline));
    if (prior) return prior;
    // Two detached CI runs can belong to different PRs or merge attempts.
    if (!current.round?.branch) return undefined;
  }
  return earlier.find(row=>roundKind(row) === kind && row.round?.branch === current.round?.branch &&
    (kind !== 'mainline' || stable(row)));
}

export function selectQualityRuns(records,repository,params = new URLSearchParams()) {
  const runs = records.snapshots.filter(row=>sameRepository(row.catalog.repository,repository)).sort(compareRuns);
  const targeted = params.has('run') ? runs.find(row=>row.runId === params.get('run')) : undefined;
  const kind = params.get('kind') ?? (targeted ? roundKind(targeted) : 'mainline');
  const {mainline,status,reference} = mainlineScope(records,repository,runs);
  const counts = {mainline:0,development:0,pr:0,experiment:0,legacy:0};
  for (const row of runs) counts[roundKind(row)]++;
  const filtered = kind === 'all' ? runs : runs.filter(row=>roundKind(row) === kind);
  const invalid = !Object.hasOwn(roundLabels,kind) ||
    ['kind','run','repo'].some(key=>params.getAll(key).length > 1) ||
    (params.has('run') && !filtered.includes(targeted));
  const current = invalid ? undefined : targeted ?? (kind === 'mainline' ? reference : filtered[0]);
  const alternatives = current ? runs.filter(row=>isEarlier(current,row)) : [];
  const prior = params.getAll('base').length > 1 ? undefined : params.has('base') ?
    alternatives.find(row=>row.runId === params.get('base')) : current && previousFor(current,records);
  return {runs,filtered,current,prior,alternatives,reference,kind,counts,mainline,
    invalidBase:params.getAll('base').length > 1 || Boolean(params.get('base') && !prior),
    status:invalid ? 'invalid' : current ? 'ready' :
      kind !== 'mainline' || (!runs.length && !mainline && status !== 'incomplete') ? 'empty' : status};
}

export function qualityScopes(records,kind = 'mainline') {
  const repositories = new Map();
  for (const name of [...records.snapshots.map(row=>row.catalog.repository), ...(records.mainlines ?? []).map(row=>row.repository)]) {
    if (!repositories.has(repositoryKey(name))) repositories.set(repositoryKey(name), name);
  }
  const params = new URLSearchParams({kind});
  return [...repositories.values()].map(repository=>({repository,...selectQualityRuns(records,repository,params)}));
}

export function scopedSnapshots(records,kind = 'mainline') {
  return qualityScopes(records,kind).map(scope=>scope.current).filter(Boolean);
}

const byId = items => new Map(items.map(item => [item.id, item]));
const sameIds = (a, b) => a.length === b.length && a.every(id => b.includes(id));

function relationChanged(kind, from, to) {
  if (!sameIds(from.paths ?? [], to.paths ?? [])) return true;
  if (kind === 'assemblies') {
    return from.host !== to.host || from.profile !== to.profile || !sameIds(from.componentIds, to.componentIds);
  }
  const consumers = contract => contract.consumers.map(row =>
    JSON.stringify([row.componentId, row.optional ?? false, row.version]));
  return from.version !== to.version || from.providerId !== to.providerId || from.sharedKey !== to.sharedKey ||
    (from.external ?? false) !== (to.external ?? false) || !sameIds(consumers(from), consumers(to));
}

function diffCatalogs(before, after) {
  const changes = [];
  for (const kind of ['cases', 'behaviors', 'components', 'contracts', 'assemblies']) {
    const older = byId(before[kind] ?? []);
    const newer = byId(after[kind] ?? []);
    for (const id of new Set([...older.keys(), ...newer.keys()])) {
      const from = older.get(id);
      const to = newer.get(id);
      let change;
      if (!from) change = 'added';
      else if (!to) change = 'removed';
      else if (kind === 'cases') {
        if (!sameIds(from.behaviorIds, to.behaviorIds) || from.level !== to.level) change = 'modified';
        else if (from.name !== to.name || from.file !== to.file) change = 'moved';
      } else if (kind === 'components') {
        if (['title', 'type', 'version', 'responsibility', 'architectureLayer'].some(key => from[key] !== to[key]) ||
            ['paths', 'dependsOn'].some(key => !sameIds(from[key] ?? [], to[key] ?? [])) ||
            Object.keys({...from.attributes, ...to.attributes}).some(key => from.attributes?.[key] !== to.attributes?.[key])) {
          change = 'modified';
        }
      } else if (kind === 'contracts' || kind === 'assemblies') {
        if (relationChanged(kind, from, to)) change = 'modified';
      } else if (['feature', 'version', 'expect', 'variant', 'defect'].some(key => from[key] !== to[key]) ||
                 !sameIds(from.componentIds, to.componentIds) || !sameIds(from.interfaces, to.interfaces)) {
        change = 'modified';
      }
      if (change) changes.push({kind, id, change, from, to});
    }
  }
  return changes;
}

function changedPaths(older, newer) {
  if (!older || !newer) return null;
  const paths = items => new Map(items.paths.map(item => [item.path, item.blob]));
  const a = paths(older), b = paths(newer);
  return [...new Set([...a.keys(), ...b.keys()])].filter(key => a.get(key) !== b.get(key));
}

export function projectSnapshot(current, previous = null) {
  const {catalog, architecture} = current;
  if (previous && !sameRepository(previous.catalog.repository,catalog.repository)) throw new Error('仅可对比同一仓库');
  const changes = previous ? diffCatalogs(previous.catalog, catalog) : null;
  const results = byId(current.files.flatMap(file => file.results));
  const failedFiles = current.files.filter(file => !file.success).map(file => file.file);
  const cases = catalog.cases.map(item => ({...item, status: 'unobserved', ...results.get(item.id),
    fileFailed: failedFiles.includes(item.file)}));
  const behaviors = catalog.behaviors.map(row => ({...row,
    cases: cases.filter(item => item.behaviorIds.includes(row.id))}));
  const interfaces = compareInterfaces(catalog, previous?.observation ?? null, current.observation);
  const oldNodes = byId(previous?.architecture?.nodes ?? []);
  const nodes = byId(architecture?.nodes ?? []);
  const titles = byId([...nodes.values(), ...catalog.components]);
  const edges = [...(architecture?.edges ?? []), ...catalog.components.flatMap(item =>
    (item.dependsOn ?? []).map(to => ({from: item.id, to})))];
  for (const {providerId, consumers} of catalog.contracts ?? []) {
    if (providerId) for (const {componentId} of consumers) edges.push({from: componentId, to: providerId});
  }
  const components = [...titles.values()].map(row => {
    const {id, title, type, version, responsibility, architectureLayer, attributes, paths: sources} = row;
    const linked = behaviors.filter(item => item.componentIds.includes(id));
    const selected = new Set(linked.flatMap(item => item.cases.map(c => c.id)));
    const paths = changedPaths(oldNodes.get(id), nodes.get(id));
    const consumers = edges.filter(edge => edge.to === id).map(edge => edge.from);
    const dependsOn = [...new Set(edges.filter(edge => edge.from === id).map(edge => edge.to))];
    const sourcePaths = [...new Set([...(sources ?? []).filter(p => typeof p === 'string'),
      ...(nodes.get(id)?.paths ?? []).map(p => p.path)])];
    return {id, title, type, version, responsibility, architectureLayer, attributes, dependsOn, sourcePaths,
      behaviors: linked, cases: cases.filter(item => selected.has(item.id)),
      paths, consumers: [...new Set(consumers)], interfaces: interfaces.filter(item => item.componentIds.includes(id))};
  });
  return {changes, cases, behaviors, components, interfaces,
    unmapped: behaviors.filter(row => !row.cases.length),
    failedFiles};
}

// A behavior can link both endpoints. Only a declared consumer establishes
// direction. Keep legacy behavior-only links visible for confirmation.
export function matrixInterfaces(component, contracts = []) {
  const roles = new Map(component.behaviors.flatMap(row => row.interfaces.map(id => [id, 'unconfirmed'])));
  for (const {id, providerId, consumers} of contracts) {
    if (consumers.some(row => row.componentId === component.id)) roles.set(id, 'consumer');
    else if (providerId === component.id) roles.delete(id);
  }
  return roles;
}

// A shared case can verify different variants for different components. Select
// the component's own behaviors first and count the case once in this cell.
export function matrixCell(component, axis, column, contracts) {
  let behaviors, direction;
  if (axis === 'interface') {
    direction = matrixInterfaces(component, contracts).get(column);
    behaviors = direction ? component.behaviors.filter(row => row.interfaces.includes(column)) : [];
  } else if (axis === 'variant') {
    behaviors = component.behaviors.filter(row => column === 'unmapped' ? !row.cases.length : row.variant === column);
  } else {
    behaviors = component.behaviors.map(row => ({...row, cases: row.cases.filter(item => item.level === column)}))
      .filter(row => row.cases.length);
  }
  const ids = new Set(behaviors.flatMap(row => row.cases.map(item => item.id)));
  const cases = component.cases.filter(item => ids.has(item.id));
  const gaps = behaviors.filter(row => !row.cases.length);
  const passed = cases.filter(item => item.status === 'pass' && !item.fileFailed).length;
  const failed = cases.filter(item => item.status === 'fail').length;
  return {behaviors, cases, gaps, direction, passed, failed, unobserved: cases.length - passed - failed};
}

export function versionLabel(component) {
  const packageVersion = component.attributes?.包版本;
  return [component.version && '组件版本 ' + component.version, packageVersion && '包版本 ' + packageVersion]
    .filter(Boolean).join(' · ');
}

function dependencyChanges(previous, current) {
  const index = rows => new Map((rows ?? []).map(row =>
    [JSON.stringify([row.ecosystem ?? 'npm', row.name, row.source, row.kind]), row]));
  const before = index(previous.dependencies), after = index(current.dependencies);
  const changes = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(key), to = after.get(key);
    if (from && to && from.version === to.version && from.declared === to.declared &&
        sameIds(from.componentIds, to.componentIds)) continue;
    const row = to ?? from;
    changes.push({id:(row.ecosystem ?? 'npm') + '/' + row.name, source:row.source, kind:row.kind,
      change:!from ? 'added' : !to ? 'removed' : 'modified', from, to,
      componentIds:[...new Set([...(from?.componentIds ?? []), ...(to?.componentIds ?? [])])]});
  }
  return changes;
}

function trackedChanges(previous, current) {
  const tracked = row => row.governance?.tracked && new Map(row.governance.tracked.map(f => [f.path, f.blob]));
  const before = tracked(previous), after = tracked(current);
  const files = new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])]);
  const changes = [];
  for (const kind of ['contracts', 'assemblies']) {
    const older = byId(previous.catalog[kind] ?? []);
    for (const item of current.catalog[kind] ?? []) {
      const old = older.get(item.id);
      if (!old) continue;
      const members = row => kind === 'assemblies' ? row.componentIds :
        [row.providerId, ...row.consumers.map(c => c.componentId)].filter(Boolean);
      const componentIds = [...new Set([...members(old), ...members(item)])];
      const paths = new Set();
      for (const root of item.paths ?? []) {
        if (!old.paths?.includes(root)) continue; // Declaration changes are displayed separately.
        const matches = [...files].filter(path => path === root || path.startsWith(root + '/'));
        if (!matches.length) paths.add(root);
        for (const path of matches) paths.add(path);
      }
      for (const path of paths) {
        const from = before?.get(path), to = after?.get(path);
        if (from && from === to) continue;
        const change = !before || !after || (!from && !to) ? 'unknown'
          : !from ? 'added' : !to ? 'removed' : 'modified';
        changes.push({kind, id:item.id, path, change, from, to, componentIds});
      }
    }
  }
  return changes;
}

// Keep observed changes separate from changes to a project's declarations.
export function historyEvidence(current, previous = null) {
  if (!previous) return null;
  if (!sameRepository(previous.catalog.repository,current.catalog.repository)) throw new Error('仅可对比同一仓库');
  const interfaces = compareInterfaces(current.catalog, previous.observation, current.observation)
    .filter(item => item.status !== 'unchanged' && (item.observedAt || item.previousAt));
  return {dependencies:dependencyChanges(previous,current), interfaces, files:trackedChanges(previous,current)};
}

// The current project follows the selected run. Each other project contributes its latest snapshot once.
export function dependencyInventory(snapshots, current) {
  const selected = new Map([[current.catalog.repository, current]]);
  for (const row of snapshots) {
    const repo = row.catalog.repository;
    if (sameRepository(repo,current.catalog.repository)) continue;
    if (!selected.has(repo) || compareRuns(row,selected.get(repo)) < 0) selected.set(repo, row);
  }
  const groups = new Map();
  for (const [repository, row] of selected) {
    const collect = (kind, name, version, componentIds, source) => {
      const key = kind + '/' + name;
      if (!groups.has(key)) groups.set(key, {key, kind, name, projects: new Map()});
      const projects = groups.get(key).projects;
      if (!projects.has(repository)) projects.set(repository, {
        repository, runId: row.runId, headSha: row.headSha, startedAt: row.startedAt,
        versions: new Set(), components: new Set(), sources: [],
      });
      const item = projects.get(repository);
      if (version) item.versions.add(version);
      for (const id of componentIds) item.components.add(id);
      item.sources.push(source);
    };
    for (const d of row.dependencies ?? []) collect(d.ecosystem ?? 'npm', d.name, d.version, d.componentIds,
      [d.source, d.kind, d.declared ?? '未提供范围', '→', d.version ?? '未锁定'].join('  '));
    for (const i of row.observation?.interfaces ?? []) {
      if (i.dependency) collect('CLI', i.dependency, i.version, i.componentIds,
        i.id + (i.available ? ' · 帮助已采集' : ' · 采集失败'));
    }
  }
  return [...groups.values()].map(group => {
    const projects = [...group.projects.values()];
    return {...group, projects, divergent: new Set(projects.flatMap(p => [...p.versions])).size > 1};
  }).sort((a, b) => b.projects.length - a.projects.length || Number(b.divergent) - Number(a.divergent) ||
    a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

// Filter case evidence before text search. A file from L2 cannot cause an
// unrelated L1 case to appear just because both cover the same behavior.
export function featureRows(view, catalog, {component, variant, level, query = ''} = {}) {
  const needle = query.trim().toLowerCase();
  const matches = value => typeof value === 'string' && value.toLowerCase().includes(needle);
  const byComponent = new Map(view.components.map(c => [c.id,c]));
  const services = new Map((catalog.contracts ?? []).map(item => [item.id,item.title]));
  const rows = [];
  for (const behavior of view.behaviors) {
    if (component && !behavior.componentIds.includes(component)) continue;
    if (variant && variant !== behavior.variant) continue;
    let cases = level ? behavior.cases.filter(c => c.level === level) : behavior.cases;
    if (level && !cases.length) continue;
    const ids = component ? [component] : behavior.componentIds;
    if (needle && ![catalog.version,behavior.feature,behavior.title,behavior.id,behavior.expect,behavior.defect].some(matches) &&
        !behavior.interfaces.some(id => matches(id) || matches(services.get(id))) &&
        !ids.some(id => {
          const owner = byComponent.get(id);
          return matches(id) || matches(owner?.title) || owner?.sourcePaths.some(matches);
        })) {
      cases = cases.filter(c => [c.id,c.name,c.file].some(matches));
      if (!cases.length) continue;
    }
    rows.push({...behavior,cases});
  }
  return rows;
}

// A ticket may cover several rules. Only credit evidence for the selected cases.
export function ticketScope(ticket,rules) {
  const relevant = rules.filter(rule=>ticket.ruleIds.includes(rule.id));
  const rows = relevant.flatMap(rule=>rule.requirements);
  const ids = new Set(rows.flatMap(r=>r.caseIds));
  const review = ticket.review;
  const caseIds = review?.caseIds.filter(id=>ids.has(id)) ?? [];
  const partial = caseIds.length !== ids.size || rows.some(r=>!r.caseIds.length);
  const retest = !ticket.originalRunId ? 'pending' :
    ['failed','gap','changed','unknown'].find(code=>rows.some(row=>row.status === code)) ?? 'passed';
  return {...ticket,ruleIds:relevant.map(r=>r.id),retest,
    review:caseIds.length ? {...review,caseIds,partial} : undefined};
}
