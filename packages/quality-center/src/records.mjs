import { deliveryOrigin, deliveryKey, readDelivery } from './delivery.mjs';
export { bindDelivery, deliveryKey } from './delivery.mjs';
import { normalizeVerification } from './verification.mjs';
import { assessmentKey, bindAssessment } from './assessment.mjs';
import { resolveRuleLinks, ruleLinksKey } from './rule-links.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { businessBaselineIndex } from './business-baseline.mjs';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { componentRecord, dependencyList, relativeFile, repositoryId, validateCatalog } from './catalog.mjs';
import { normalizeObservation } from '../client/interfaces.js';
import { compareRuns, repositoryKey } from '../client/projection.js';
import { normalizeRound, readMainline } from './rounds.mjs';
import {readServiceStatus} from '@xieshu-v2/quality-runtime/status';
import {readTasks} from '@xieshu-v2/quality-runtime/tasks';
import {readCheckouts,readWork} from '@xieshu-v2/quality-runtime/work';
import {readMonitor} from './monitor.mjs';
export {saveMonitor,readMonitor} from './monitor.mjs';
import { recordLimits } from './storage.mjs';
export { archiveMessage, recordLimits, withRecordWriter } from './storage.mjs';

export { assessmentDigests } from './assessment.mjs';
export { normalizeVerification, assessmentKey, bindAssessment };
export { ruleLinksKey };
export { writeMainline, validBranch } from './rounds.mjs';
export { normalizeBusinessBaseline, businessBaselineFile } from './business-baseline.mjs';

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[\w][\w.-]*$/.test(value);
const states = ['pass', 'fail', 'skip', 'todo', 'ambiguous', 'unobserved', 'incomplete'];
const unique = entries => new Set(entries).size === entries.length;
const ids = entries => Array.isArray(entries) && entries.every(id) && unique(entries);
function requireRecord(condition) {
  if (!condition) throw new Error('测试记录的版本、来源或内容无效');
}

function architectureOf(model, repository, headSha) {
  if (!model) return null;
  requireRecord(model.repository === repository && model.headSha === headSha &&
    ids(model.nodes.map(node => node.id)));
  const nodes = model.nodes.map(({id, title, paths}) => {
    requireRecord(typeof title === 'string' && title.trim() && unique(paths.map(item => item.path)));
    return {id, title, paths: paths.map(({path, blob}) => {
      requireRecord(relativeFile(path) && sha(blob));
      return {path, blob};
    })};
  });
  const known = new Set(nodes.map(row => row.id));
  const edges = model.edges.map(({from, to}) => {
    requireRecord(known.has(from) && known.has(to));
    return {from, to};
  });
  return {repository, headSha, nodes, edges};
}

export function governanceOf(value, catalog, headSha) {
  requireRecord(value && typeof value === 'object' && !Array.isArray(value));
  const {tracked, observations, scan} = value;
  const out = {};
  if (tracked !== undefined) {
    requireRecord(Array.isArray(tracked) && unique(tracked.map(row => row.path)));
    out.tracked = tracked.map(({path, blob}) => {
      requireRecord(relativeFile(path) && sha(blob));
      return {path, blob};
    });
  }
  if (observations !== undefined) {
    requireRecord(Array.isArray(observations) && unique(observations.map(row =>
      JSON.stringify([row.assemblyId, row.componentId]))));
    out.observations = observations.map(row => {
      const {assemblyId, componentId, status, host, profile, repository, evidence, observedAt, source} = row;
      const assembly = catalog.assemblies?.find(item => item.id === assemblyId);
      requireRecord(repository === catalog.repository && row.headSha === headSha &&
        assembly?.componentIds.includes(componentId) && assembly.host === host && assembly.profile === profile &&
        ['loaded','failed','unloaded'].includes(status) && relativeFile(evidence) &&
        (source === undefined || source === 'local-cordis') &&
        typeof observedAt === 'string' && new Date(observedAt).toISOString() === observedAt);
      return {repository, headSha, assemblyId, host, profile, componentId, status, evidence, observedAt,
        ...(source ? {source} : {})};
    });
  }
  if (scan !== undefined) {
    const {sourceCount, testCount, truncated, components, assemblies} = scan;
    requireRecord([sourceCount,testCount].every(n => Number.isSafeInteger(n) && n >= 0) &&
      typeof truncated === 'boolean' && Array.isArray(components) && Array.isArray(assemblies));
    out.scan = {sourceCount, testCount, truncated,
      components: components.map(({id: key, path, provides, consumes}) => {
        requireRecord(id(key) && relativeFile(path) && ids(provides) && ids(consumes));
        return {id:key, path, provides, consumes};
      }),
      assemblies: assemblies.map(({path, plugins}) => {
        requireRecord(relativeFile(path) && Array.isArray(plugins) && plugins.every(relativeFile));
        return {path, plugins};
      })};
    for (const [kind, count] of [['sources',sourceCount],['tests',testCount]]) {
      if (scan[kind] === undefined) continue;
      const files = scan[kind];
      requireRecord(Array.isArray(files) && files.length === count && unique(files) && files.every(relativeFile));
      out.scan[kind] = files;
    }
    if (scan.testSelectors !== undefined) {
      const {files,truncated} = scan.testSelectors;
      const tracked = new Set(out.scan.tests);
      const cases = new Map(catalog.cases.map(c => [c.id,c.file]));
      requireRecord(Array.isArray(out.scan.tests) && typeof truncated === 'boolean' &&
        Array.isArray(files) && files.length <= 2048 && unique(files.map(row => row.file)));
      let total = 0;
      out.scan.testSelectors = {truncated,files:files.map(({file,count,matched,ambiguous,selectorDigest,dynamicDigest}) => {
        requireRecord(tracked.has(file) && Number.isSafeInteger(count) && count >= 0 &&
          ids(matched) && ids(ambiguous) && matched.length + ambiguous.length <= count &&
          (selectorDigest === undefined || digest(selectorDigest)) &&
          (dynamicDigest === undefined || digest(dynamicDigest)));
        const all = [...matched,...ambiguous];
        total += count;
        requireRecord(Number.isSafeInteger(total) && unique(all) && all.every(id => cases.get(id) === file));
        return {file,count,matched,ambiguous,...(selectorDigest ? {selectorDigest} : {}),...(dynamicDigest && {dynamicDigest})};
      })};
    }
  }
  return out;
}

export function ciOrigin(value) {
  const {trigger,shards} = value ?? {};
  requireRecord(['pull_request','approved_retest','merge_group'].includes(trigger) &&
    Number.isSafeInteger(shards) && shards >= 1 && shards <= 64);
  return {trigger,shards,...(value.delivery !== undefined && {delivery:deliveryOrigin(value.delivery,trigger)})};
}

// The packed adapter supports a single cross-page contract. Validate its
// provenance again on import, even when the original artifacts are not here.
function packedSource(data,cases,files,seen) {
  const {repository,headSha,caseId,localRunId,localDigest,localStartedAt,packedRunId,packedDigest,
    packedStartedAt,packedFinishedAt,packageDigest} = data.packed;
  const item = cases.get(caseId);
  const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  requireRecord(data.mode === 'project-report' && !data.dirty && !data.checkoutChanged && data.ci === undefined &&
    repository === 'wug7077-boop/dsh-tunnel-view' && repository === data.catalog.repository &&
    headSha === data.headSha && headSha === data.catalog.sourceSha &&
    caseId === 'preset.late-update.packed' && item?.level === 'L2' &&
    item.file === 'e2e/specs/03-environment-presets.spec.mjs' &&
    item.name === '另一页先保存时，旧修订返回 409 并保留浏览器草稿 @packed @cross-page' &&
    item.behaviorIds.length === 1 && item.behaviorIds[0] === 'preset.late-update' &&
    data.catalog.adapter === 'node' && /^v\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(data.node) &&
    data.runtime === 'Node.js ' + data.node &&
    id(localRunId) && id(packedRunId) && /^\d{8}T\d{6}Z-packed$/.test(packedRunId) &&
    unique([localRunId,packedRunId,data.runId]) &&
    [localDigest,packedDigest,packageDigest].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) &&
    [localStartedAt,packedStartedAt,packedFinishedAt].every(validTime) &&
    packedStartedAt < packedFinishedAt && packedFinishedAt <= data.startedAt && localStartedAt <= data.startedAt);
  // normalizeSnapshot already rejected duplicate IDs and results from the
  // wrong file. Missing local cases and incomplete children still disqualify
  // the entire composite, even if the browser case itself passed.
  requireRecord(cases.size > 1 && seen.size === cases.size &&
    [...cases.values()].every(c => c.id === caseId ||
      ((c.level === 'L0' || c.level === 'L1') && /^tests?\/(?:[\w-]+\/)*[\w.-]+\.test\.[cm]?js$/.test(c.file))) &&
    files.every(row => row.success && row.results.length && row.results.every(result => result.status === 'pass')));
  return {repository,headSha,caseId,localRunId,localDigest,localStartedAt,packedRunId,packedDigest,
    packedStartedAt,packedFinishedAt,packageDigest};
}

export function reportCatalog(input, extensions = validateCatalog(input,{importOnly:true}).extensions) {
  const {repository, sourceSha} = input;
  return {
    schemaVersion: 1, repository, sourceSha, ...extensions,
    ...(input.adapter ? {adapter: input.adapter} : {}),
    components: input.components.map(componentRecord),
    behaviors: input.behaviors.map(({id, title, defect, version, feature, expect, variant, componentIds, interfaces}) =>
      ({id, ...(title ? {title} : {}), ...(defect ? {defect} : {}), version, feature, expect, variant, componentIds, interfaces})),
    cases: input.cases.map(({id, name, level, file, behaviorIds}) => ({id, name, level, file, behaviorIds})),
  };
}

// Project only fields needed by the reader. Never serve raw runner output or local paths.
export function normalizeSnapshot(data) {
  const {headSha, runId, startedAt, dirty, checkoutChanged, catalogDigest, node, runtime} = data;
  requireRecord(data.schemaVersion === 1 && ['local-diagnostic','project-report'].includes(data.mode) && sha(headSha) && id(runId) &&
    typeof startedAt === 'string' && new Date(startedAt).toISOString() === startedAt &&
    typeof dirty === 'boolean' && typeof checkoutChanged === 'boolean' && (typeof node === 'string' || (data.mode === 'project-report' && node === undefined && runtime !== undefined)) &&
    (runtime === undefined || (typeof runtime === 'string' && runtime.length > 0 && runtime.length <= 180)) &&
    typeof catalogDigest === 'string' && /^[\da-f]{64}$/.test(catalogDigest) && Array.isArray(data.files));
  const {cases, extensions} = validateCatalog(data.catalog, {importOnly: data.mode === 'project-report'});
  const {repository} = data.catalog;
  const catalog = reportCatalog(data.catalog,extensions);
  const knownFiles = Map.groupBy(catalog.cases, item => item.file);
  const seen = new Set();
  requireRecord(unique(data.files.map(row => row.file)));
  const files = data.files.map(({file, success, wholeFile, enumerated, results}) => {
    requireRecord(knownFiles.has(file) && typeof success === 'boolean' && Array.isArray(results));
    // Legacy and selector-only receipts provide no evidence of a full-file run.
    // Unique, same-file IDs below make this count an exact check of the registered set.
    requireRecord(wholeFile === undefined || (typeof wholeFile === 'boolean' &&
      (!wholeFile || results.length === knownFiles.get(file).length)));
    requireRecord(enumerated === undefined || (wholeFile && Number.isSafeInteger(enumerated) &&
      enumerated >= results.filter(r => r.status !== 'unobserved').length));
    return {file, success, ...(enumerated === undefined ? {} : {enumerated}), ...(wholeFile === undefined ? {} : {wholeFile}), results: results.map(({id, status, line, durationMs, children}) => {
      requireRecord(cases.get(id)?.file === file && !seen.has(id) && states.includes(status));
      seen.add(id);
      const result = {id, status};
      if (line != null) {
        requireRecord(Number.isSafeInteger(line) && line > 0);
        result.line = line;
      }
      if (durationMs != null) {
        requireRecord(Number.isFinite(durationMs) && durationMs >= 0);
        result.durationMs = durationMs;
      }
      if (children) {
        result.children = children.map(({name, status}) => {
          requireRecord(typeof name === 'string' && states.includes(status));
          return {name, status};
        });
      }
      if (result.status === 'pass' && result.children?.some(child => child.status !== 'pass')) {
        result.status = 'incomplete';
      }
      return result;
    })};
  });
  const ci = data.ci === undefined ? undefined : ciOrigin(data.ci);
  if (ci) {
    if (ci.delivery) requireRecord(ci.delivery.repository === repository && ci.delivery.testedSha === headSha);
    requireRecord(data.mode === 'project-report' && !dirty && !checkoutChanged && runtime?.trim() &&
      ci.shards <= knownFiles.size && files.length === knownFiles.size && seen.size === cases.size);
  }
  const architecture = architectureOf(data.architecture, repository, headSha);
  const known = new Set([...catalog.components, ...(architecture?.nodes ?? [])].map(item => item.id));
  const dependencies = dependencyList(data.dependencies ?? data.catalog.dependencies ?? [],
    data.mode === 'project-report' ? known : null);
  const unresolvedDependencies = dependencyList(data.unresolvedDependencies ?? [], known);
  return {schemaVersion: 1, mode: data.mode, runId, headSha, startedAt, node, dirty, checkoutChanged, dependencies,
    ...(unresolvedDependencies.length ? {unresolvedDependencies} : {}),
    ...(data.governance === undefined ? {} : {governance: governanceOf(data.governance, catalog, headSha)}),
    ...(ci ? {ci} : {}),
    ...(data.round === undefined ? {} : {round:normalizeRound(data.round,data)}),
    ...(data.packed === undefined ? {} : {packed:packedSource(data,cases,files,seen)}),
    catalogDigest, catalog, files, architecture, ...(runtime ? {runtime} : {}),
    observation: data.observation ? normalizeObservation(data.observation, repository) : null};
}

export function normalizeExperiment(data) {
  const {repository, baselineSha} = data;
  requireRecord(data.schemaVersion === 1 && data.mode === 'baseline-experiment' && sha(baselineSha) &&
    typeof repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repository) &&
    data.checks.length > 0 && ids(data.checks.map(row => row.scenario)));
  const checks = data.checks.map(({scenario, verdict, expected, passed, findings, headSha, runId, retestIds, discovered, selected, executed}) => {
    if (retestIds !== undefined) requireRecord(ids(retestIds));
    const extended = [discovered, selected, executed].some(value => value !== undefined);
    if (extended) {
      requireRecord((ids(discovered) || (verdict === 'unavailable' && discovered === null)) &&
        ids(selected) && ids(executed) && executed.every(key => selected.includes(key)) &&
        ids(passed) && passed.every(key => executed.includes(key)));
    }
    requireRecord(['observed', 'review', 'gap', 'unavailable'].includes(verdict) && ids(expected) && ids(passed) &&
      (verdict === 'unavailable' || (sha(headSha) && id(runId))));
    return {scenario, verdict, expected, passed, ...(extended ? {discovered, selected, executed} : {}),
      ...(retestIds ? {retestIds} : {}), headSha: sha(headSha) ? headSha : null, runId: id(runId) ? runId : null,
      findings: findings.map(row => {
        requireRecord(id(row.code));
        if (row.file != null) requireRecord(typeof row.file === 'string' &&
          /^test\/(?:[\w-]+\/)*[\w.-]+\.test\.[cm]?js$/.test(row.file));
        return {code: row.code, ...(id(row.id) ? {id: row.id} : {}), ...(row.file ? {file: row.file} : {})};
      })};
  });
  return {schemaVersion: 1, mode: data.mode, repository, baselineSha, checks};
}

// Accept only full-file checks via the explicit shadow import. Never merge their
// results with the project's own test run, or return full runner transcripts.
export function normalizeShadow(data) {
  const {schemaVersion, mode, repository, baselineSha, baselineDigest, runId, headSha, startedAt, wholeFiles} = data;
  requireRecord(mode === 'baseline-shadow' && wholeFiles === true && !data.simulation &&
    sha(headSha) && id(runId) && digest(baselineDigest) && new Date(startedAt).toISOString() === startedAt &&
    ids(data.selected) && ids(data.retestIds));
  const [{scenario, ...check}] = normalizeExperiment({schemaVersion, mode:'baseline-experiment',
    repository, baselineSha, checks:[{...data, scenario:'candidate'}]}).checks;
  const watched = (data.watched ?? []).map(({file, baselineDigest, candidateDigest}) => {
    requireRecord(relativeFile(file) && digest(baselineDigest) && (digest(candidateDigest) || candidateDigest === null));
    return {file, baselineDigest, candidateDigest};
  });
  requireRecord(unique(watched.map(item => item.file)));
  if (check.verdict === 'observed' || check.verdict === 'review') {
    requireRecord(check.expected.length && check.expected.every(key =>
      [check.discovered, check.selected, check.executed, check.passed].every(rows => rows.includes(key))));
  }
  if (check.verdict === 'observed') requireRecord(!check.findings.length &&
    watched.every(item => item.baselineDigest === item.candidateDigest));
  return {schemaVersion, mode, repository, baselineSha, baselineDigest, startedAt, wholeFiles, ...check, watched};
}

export function bindRuleLinks(value, records, evaluate) {
  return resolveRuleLinks(value, records, evaluate, normalizeShadow);
}

const hash = text => createHash('sha256').update(text).digest('hex');
const storedRecord = /^record-([0-9a-f]{64})-[0-9a-f]{64}\.json$/;
const storedReference = /^(?:mainline-([0-9a-f]{64})|business-([0-9a-f]{64})-[1-9]\d*)\.json$/;
const ownerOf = value => value?.catalog?.repository ?? value?.repository;

// New records retain an opaque repository key even if the JSON is truncated.
// Older, unnamed records can still be scoped if their owner is recoverable.
export function qualityRecordFile(repository,key) {
  requireRecord(repositoryId(repository));
  return 'record-' + hash(repository) + '-' + hash(key) + '.json';
}

export async function readQualityRecords(directory) {
  const output = {snapshots: [], experiments: [], shadows: [], verifications: [], issues: []};
  let entries;
  try {
    entries = await readdir(directory, {withFileTypes: true});
  } catch (error) {
    if (error.code === 'ENOENT') return output;
    throw error;
  }
  const [monitor,service,remediation,work,checkouts]=await Promise.all([
    readMonitor(directory),readServiceStatus(directory),readTasks(directory),readWork(directory),readCheckouts(directory),
  ]);
  if (remediation) output.remediation=remediation;
  if (work) output.work=work;
  if (checkouts) output.checkouts=checkouts;
  if (service) output.service=service;
  if (monitor) output.monitor=monitor;
  const names = entries.filter(item => item.name.endsWith('.json'));
  if (names.length > recordLimits.count) throw new Error('报告过多，请归档旧轮次');
  const keys = new Map();
  const business = businessBaselineIndex();
  const deliveries = [];
  const assessments = [];
  const links = [];
  const owners = new Map(), slots = [];
  function warn(message, value, filename) {
    const reference = storedReference.exec(filename);
    const slot = storedRecord.exec(filename)?.[1] ?? reference?.[1] ?? reference?.[2];
    const owner = ownerOf(value);
    output.issues.push(message);
    slots.push(slot ?? (repositoryId(owner) ? hash(owner) : null));
  }
  let bytes = 0, storedBytes = 0;
  for (const item of names.sort((a, b) => a.name.localeCompare(b.name))) {
    let handle, value;
    try {
      requireRecord(item.isFile());
      handle = await open(join(directory, item.name), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (stat.isFile()) storedBytes += stat.size;
      requireRecord(stat.isFile() && stat.size <= recordLimits.file);
      bytes += stat.size;
      requireRecord(bytes <= recordLimits.bytes);
      value = JSON.parse(await handle.readFile('utf8'));
      const owner = ownerOf(value);
      if (repositoryId(owner)) owners.set(hash(owner),owner);
      const slot = storedRecord.exec(item.name);
      if (slot) requireRecord(repositoryId(owner) && slot[1] === hash(owner));
      if (/^mainline-[a-f0-9]{64}\.json$/.test(item.name) ||
          value?.mode === 'remote-mainline') {
        const pointer = readMainline(item.name,value);
        (output.mainlines ??= []).push(pointer);
        continue;
      }
      if (business.add(item.name,value)) continue;
      if (value.mode === 'delivery-binding') {
        deliveries.push({value,name:item.name});
        continue;
      }
      if (value.mode === 'business-assessment') {
        assessments.push({value,name:item.name});
        continue;
      }
      if (value.mode === 'governance-links') {
        links.push({value,name:item.name});
        continue;
      }
      if (value.mode === 'baseline-experiment') {
        output.experiments.push(normalizeExperiment(value));
        continue;
      }
      const shadow = value.mode === 'baseline-shadow';
      const verification = ['assertion-experiment','response-contract'].includes(value.mode);
      const row = shadow ? normalizeShadow(value) : verification ? normalizeVerification(value) : normalizeSnapshot(value);
      const key = JSON.stringify([shadow ? 'shadow' : verification ? 'verification' : 'run',
        repositoryKey(row.repository ?? row.catalog.repository), row.runId]);
      if (keys.has(key)) {
        // A conflicting duplicate cannot be resolved by choosing the first filename.
        if (keys.get(key)) warn('运行号重复，已隔离冲突的记录。',row);
        keys.set(key, null);
        throw new Error('运行号重复');
      }
      keys.set(key, row);
    } catch {
      warn(business.reject(item.name,value)
        ? '业务基线损坏或版本冲突，已隔离该仓库的此版本及更早版本。'
        : '有一份记录损坏、重复、超限或版本不支持，已跳过。', value, item.name);
    } finally {
      await handle?.close();
    }
  }
  const rows = [...keys.values()].filter(Boolean).sort(compareRuns);
  output.shadows = rows.filter(row => row.mode === 'baseline-shadow');
  output.verifications = rows.filter(row => ['assertion-experiment','response-contract'].includes(row.mode));
  output.snapshots = rows.filter(row => row.catalog);
  const baselines = business.rows();
  if (baselines.length) output.businessBaselines = baselines;
  // Resolve after duplicate runs and conflicting baselines have been isolated.
  const bound = new Map();
  for (const {value,name} of assessments) {
    try {
      const record = bindAssessment(value, output);
      bound.set(assessmentKey(record), record);
    } catch {
      warn('留存评估缺少原始证据或复核不一致，已隔离。',value,name);
    }
  }
  if (bound.size) output.assessments = [...bound.values()];
  const linked = new Map();
  for (const {value,name} of links) {
    try {
      const record = bindRuleLinks(value,output);
      const key = ruleLinksKey(record);
      if (linked.has(key) && !isDeepStrictEqual(record,linked.get(key))) {
        if (linked.get(key)) warn('治理关联版本重复，已隔离冲突的记录。',linked.get(key));
        linked.set(key,null);
        throw new Error('治理关联版本冲突');
      }
      linked.set(key,record);
    } catch {
      warn('治理关联缺少原始证据、版本冲突或复核不一致，已隔离。',value,name);
    }
  }
  const ruleLinks = [...linked.values()].filter(Boolean);
  if (ruleLinks.length) output.ruleLinks = ruleLinks;
  for (const {value,name} of deliveries) {
    try {
      const row = readDelivery(value,output.snapshots);
      requireRecord(name === qualityRecordFile(row.repository,deliveryKey(row)));
      (output.deliveries ??= []).push(row);
    } catch {
      warn('交付凭据与原始质量轮次不一致，已隔离。',value,name);
    }
  }
  const fraction=Math.max(names.length/recordLimits.count,storedBytes/recordLimits.bytes);
  if (fraction>=0.8) output.capacity={state:fraction>=1?'full':'near',count:names.length,bytes:storedBytes,
    maxCount:recordLimits.count,maxBytes:recordLimits.bytes};
  // Assign damaged storage slots to their owner after all valid records are read.
  // A slot with no JSON owner left cannot belong to any other known repository.
  // An unidentifiable legacy file (null) still affects every default conclusion.
  if (slots.length) output.issueRepositories = slots.map(slot=>slot ? owners.get(slot) ?? slot : null);
  return output;
}
