import { isDeepStrictEqual } from 'node:util';
import { localSelectorFiles, templates } from '../client/governance.js';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const text = value => typeof value === 'string' && value.trim() !== '';
const identifier = value => text(value) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
export const repositoryId = value => text(value) && value.split('/').length === 2 && value.split('/').every(identifier);

// Public reports may come from other languages. Only allow repository-relative
// file names. Each executable adapter applies a narrower selector grammar.
export const relativeFile = value => text(value) && value.length <= 512 &&
  value.split('/').every(part => /^[\p{L}\p{N}_.@-]+$/u.test(part) && part !== '.' && part !== '..');
const label = value => text(value) && value.length <= 180 && !/[\u0000-\u001f\u007f]/.test(value);

export function componentRecord(item) {
  const {id, title, type, version, attributes, paths, dependsOn, responsibility, architectureLayer} = item;
  check(text(title), 'Missing title: ' + id);
  for (const value of [type, version, responsibility, architectureLayer]) check(value === undefined || label(value), 'Invalid component metadata: ' + id);
  if (paths !== undefined) check(Array.isArray(paths) && paths.every(relativeFile) &&
    new Set(paths).size === paths.length, 'Invalid component paths: ' + id);
  if (attributes !== undefined) {
    check(attributes && typeof attributes === 'object' && !Array.isArray(attributes) &&
      Object.entries(attributes).every(([key, value]) => label(key) && label(value)), 'Invalid attributes: ' + id);
  }
  return Object.fromEntries(Object.entries({id, title, type, version, attributes, paths, dependsOn, responsibility, architectureLayer})
    .filter(([, value]) => value !== undefined));
}

export function dependencyRecord({name, version, declared, source, kind, componentIds, ecosystem}, components) {
  const npm = ecosystem === undefined || ecosystem === 'npm';
  check((npm || (identifier(ecosystem) && ecosystem === ecosystem.toLowerCase())) &&
    text(name) && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) &&
    [version, declared].every(v => v === null || (label(v) && /^[\w.*~^<>= +|!,%-]+$/.test(v))) &&
    relativeFile(source) && (!npm || /^(?:[\w@.-]+\/)*package\.json$/.test(source)) &&
    ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].includes(kind) &&
    Array.isArray(componentIds) && componentIds.every(identifier) && new Set(componentIds).size === componentIds.length &&
    (!components || componentIds.every(key => components.has(key))), 'Invalid dependency: ' + name);
  return {name, version, declared, source, kind, componentIds, ...(ecosystem ? {ecosystem} : {})};
}

export function dependencyList(rows, components) {
  check(Array.isArray(rows), 'Invalid dependencies');
  const keys = new Set();
  return rows.map(raw => {
    const item = dependencyRecord(raw, components);
    const key = JSON.stringify([item.ecosystem ?? 'npm', item.name, item.source, item.kind]);
    check(!keys.has(key), 'Duplicate dependency declaration: ' + item.name);
    keys.add(key);
    return item;
  });
}

function index(rows, field) {
  check(Array.isArray(rows), 'Expected array: ' + field);
  const entries = new Map();
  for (const row of rows) {
    check(identifier(row?.id) && !entries.has(row.id), 'Invalid or duplicate id in ' + field + ': ' + row?.id);
    entries.set(row.id, row);
  }
  return entries;
}

function references(ids, targets, owner) {
  check(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length &&
    ids.every(id => targets.has(id)), 'Missing, duplicate or unknown reference: ' + owner);
}

const pick = fields => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const list = (rows, valid) => Array.isArray(rows) && rows.every(valid) && new Set(rows).size === rows.length;
const optional = (value, valid) => value === undefined || valid(value);

function extensions(catalog, components) {
  const result = {};
  if (catalog.title !== undefined) {
    check(label(catalog.title), 'Invalid project title');
    result.title = catalog.title;
  }
  if (catalog.version !== undefined) {
    check(label(catalog.version), 'Invalid product version');
    result.version = catalog.version;
  }
  if (catalog.quality !== undefined) {
    const {templates: selected, framework, runtime, rules, baseline, tracking} = catalog.quality;
    check(list(selected, name => typeof name === 'string' && Object.hasOwn(templates, name)) && selected.length &&
      optional(framework, label) && optional(runtime, label) && optional(rules, paths => list(paths, relativeFile)) &&
      optional(baseline, relativeFile), 'Invalid quality settings');
    const rows = tracking === undefined ? undefined : [...index(tracking, 'tracking').values()].map(({id, owner, ticket}) => {
      check(label(owner) && label(ticket), 'Invalid tracking: ' + id);
      return {id, owner, ticket};
    });
    const {testAssets} = catalog.quality;
    const used = new Set(catalog.cases.map(c => c.file));
    check(testAssets === undefined || Array.isArray(testAssets), 'Invalid test assets');
    const assets = testAssets?.map(({file,role,componentId}) => {
      check(relativeFile(file) && !used.has(file) && !Object.values(localSelectorFiles).some(re => re.test(file)) &&
        ['fixture','runner','example'].includes(role) && components.has(componentId), 'Invalid test asset: ' + file);
      used.add(file);
      return {file,role,componentId};
    });
    result.quality = pick({templates:selected, testAssets:assets, framework, runtime, rules, baseline, tracking:rows});
  }
  if (catalog.contracts !== undefined) {
    const shared = new Set();
    result.contracts = [...index(catalog.contracts, 'contracts').values()].map(item => {
      const {id, title, providerId, version, external, sharedKey, paths, consumers} = item;
      check(optional(title, label) && optional(providerId, id => components.has(id)) && optional(external, v => typeof v === 'boolean') &&
        !(providerId && external) && optional(version, label) && optional(paths, p => list(p, relativeFile)) &&
        Array.isArray(consumers) && list(consumers.map(c => c.componentId), id => components.has(id)),
      'Invalid contract: ' + id);
      if (sharedKey !== undefined) {
        check(label(sharedKey) && sharedKey.includes('/') && sharedKey.split('/').every(identifier) &&
          !shared.has(sharedKey), 'Invalid sharedKey: ' + id);
        shared.add(sharedKey);
      }
      return pick({id, title, providerId, version, external, sharedKey, paths,
        consumers: consumers.map(({componentId, optional: flag, version}) => {
          check(optional(flag, v => typeof v === 'boolean') && optional(version, label), 'Invalid consumer: ' + id);
          return pick({componentId, optional:flag, version});
        })});
    });
  }
  if (catalog.assemblies !== undefined) {
    result.assemblies = [...index(catalog.assemblies, 'assemblies').values()].map(item => {
      const {id, host, profile, componentIds, paths} = item;
      references(componentIds, components, id);
      check(label(host) && label(profile) && optional(paths, p => list(p, relativeFile)), 'Invalid assembly: ' + id);
      return pick({id, host, profile, componentIds, paths});
    });
  }
  return result;
}

export function validateCatalog(catalog, {importOnly = false} = {}) {
  check(catalog?.schemaVersion === 1, 'Unsupported catalog schemaVersion');
  check(repositoryId(catalog.repository), 'Invalid repository');
  check(text(catalog.sourceSha) && /^[a-f0-9]{40}$/.test(catalog.sourceSha), 'Invalid sourceSha');
  const components = index(catalog.components, 'components');
  const behaviors = index(catalog.behaviors, 'behaviors');
  const cases = index(catalog.cases, 'cases');
  if (catalog.adapter !== undefined) check(identifier(catalog.adapter), 'Invalid adapter');
  for (const item of components.values()) {
    componentRecord(item);
    if (item.dependsOn !== undefined) {
      check(Array.isArray(item.dependsOn) && !item.dependsOn.includes(item.id), 'Invalid dependsOn: ' + item.id);
      if (item.dependsOn.length) references(item.dependsOn, components, item.id);
    }
  }
  if (catalog.dependencies !== undefined) {
    dependencyList(catalog.dependencies, components);
  }
  for (const item of behaviors.values()) {
    references(item.componentIds, components, item.id);
    check(optional(item.title, label) && optional(item.defect, label) && Number.isSafeInteger(item.version) && item.version > 0 && text(item.feature) && text(item.expect) &&
      ['normal', 'error', 'boundary', 'recovery', 'technical'].includes(item.variant) &&
      Array.isArray(item.interfaces) && item.interfaces.every(text), 'Invalid behavior: ' + item.id);
  }
  // Only the original pilot executes selectors directly from the catalog.
  const selectors = new Set();
  for (const item of cases.values()) {
    references(item.behaviorIds, behaviors, item.id);
    const selector = importOnly
      ? /^L[0-3]$/.test(item.level) && relativeFile(item.file) && /\.[\w-]+$/.test(item.file)
      : ['L0', 'L1'].includes(item.level) && /^test\/(?:[\w-]+\/)*[\w.-]+\.test\.[cm]?js$/.test(item.file);
    check(selector && text(item.file) && text(item.level)
      && text(item.name) && item.name !== item.file, 'Invalid Node selector: ' + item.id);
    const key = JSON.stringify([item.file, item.name]);
    check(!selectors.has(key), 'Duplicate Node selector: ' + item.id);
    selectors.add(key);
  }
  return {components, behaviors, cases, extensions: extensions(catalog, components)};
}

export function compareCatalogs(baseline, catalog) {
  const before = validateCatalog(baseline);
  const after = validateCatalog(catalog);
  check(baseline.repository === catalog.repository, 'Repository mismatch');
  check(before.cases.size > 0, 'Empty baseline');
  const changes = [];
  for (const kind of ['components', 'behaviors', 'cases']) {
    for (const [id, previous] of before[kind]) {
      const current = after[kind].get(id);
      if (!current) changes.push({kind, id, change: 'removed', previous});
      else if (!isDeepStrictEqual(previous, current)) changes.push({kind, id, change: 'modified', previous});
    }
    for (const id of after[kind].keys()) {
      if (!before[kind].has(id)) changes.push({kind, id, change: 'added'});
    }
  }
  const linked = new Set(catalog.cases.flatMap(item => item.behaviorIds));
  const unmapped = [...after.behaviors.keys()].filter(id => !linked.has(id));
  return {changes, unmapped};
}
