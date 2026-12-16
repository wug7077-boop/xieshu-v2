// Diagnostic only. The trusted caller supplies the pin and the tool, never a candidate receipt.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { compareCatalogs } from './catalog.mjs';
import { reconcileProtection } from './baseline-coverage.mjs';

const {values} = parseArgs({options: {
  'whole-files': {type: 'boolean'}, watch: {type: 'string', multiple: true},
  ...Object.fromEntries(
    ['source', 'base', 'digest', 'repository', 'catalog', 'candidate', 'head'].map(key => [key, {type: 'string'}]),
  ),
}});
const {base: baselineSha, head: headSha, repository, catalog, digest} = values;
const report = {
  schemaVersion: 1, mode: 'baseline-shadow', repository, baselineSha, headSha, catalog,
  baselineDigest: digest, runId: randomUUID(), startedAt: new Date().toISOString(),
  verdict: 'unavailable', expected: [], selected: [], discovered: null, executed: [], passed: [], retestIds: [], findings: [],
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const env = {PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'};
const git = (cwd, ...args) => execFileSync('git', args, {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
const text = (cwd, ...args) => git(cwd, ...args).toString().trim();

function checkout(dir, sha) {
  const root = realpathSync(dir);
  const origin = text(root, 'config', '--get', 'remote.origin.url').replace(/\.git$/, '');
  if (!['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'].some(p => p + repository === origin)
      || text(root, 'rev-parse', '--show-toplevel') !== root
      || text(root, 'rev-parse', '--verify', sha + '^{commit}') !== sha) throw new Error();
  return root;
}

function blob(root, sha, file) {
  const entry = text(root, 'ls-tree', sha, '--', file);
  if (!entry) return null;
  if (!/^100(?:644|755) blob /.test(entry)) throw new Error();
  return git(root, 'cat-file', 'blob', sha + ':' + file);
}

// Probe a removed ID at its last trusted selector, but never count it as selected.
function includeRemovedSelectors(baseline, current) {
  const scan = structuredClone(current);
  for (const group of ['components', 'behaviors', 'cases']) {
    for (const item of baseline[group]) {
      if (scan[group].some(row => row.id === item.id)) continue;
      if (group === 'cases' && scan.cases.some(row => row.file === item.file && row.name === item.name)) continue;
      scan[group].push(item);
    }
  }
  return Buffer.from(JSON.stringify(scan));
}

function runPilot(candidate, before, after) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'quality-shadow-'));
  try {
    const baseline = path.join(tmp, 'before.json');
    const current = path.join(tmp, 'after.json');
    writeFileSync(baseline, before);
    writeFileSync(current, after);
    const runner = fileURLToPath(new URL('pilot.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [runner, '--root', candidate, '--baseline', baseline, '--catalog', current,
      ...(values['whole-files'] ? ['--whole-files'] : [])],
      {cwd: tmp, env: {...env, HOME: tmp}, encoding: 'utf8'});
    if (![0, 1].includes(result.status)) throw new Error();
    const receipt = JSON.parse(result.stdout);
    if (receipt.schemaVersion !== 1 || receipt.mode !== 'local-diagnostic' || !receipt.runId ||
        receipt.headSha !== headSha || receipt.catalog.repository !== repository ||
        receipt.baselineDigest !== digest || receipt.catalogDigest !== hash(after) ||
        Boolean(receipt.wholeFiles) !== Boolean(values['whole-files']) ||
        !isDeepStrictEqual(receipt.catalog, JSON.parse(after)) || receipt.dirty !== false || receipt.checkoutChanged !== false) throw new Error();
    return receipt;
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
}

let stage = 'invalid-source';
try {
  if (![baselineSha, headSha].every(sha => /^[0-9a-f]{40}$/.test(sha)) ||
      !/^[0-9a-f]{64}$/.test(digest) || !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
      !/^(?:[\w.-]+\/)*[\w.-]+\.json$/.test(catalog) || path.posix.normalize(catalog) !== catalog ||
      catalog.startsWith('../')) throw new Error();
  const watched = new Set(values.watch ?? []);
  for (const file of watched) {
    if (!file.split('/').every(part => /^[a-zA-Z0-9_@.+-]+$/.test(part) && part !== '.' && part !== '..')) throw new Error();
  }
  const source = checkout(values.source, baselineSha);
  const before = blob(source, baselineSha, catalog);
  if (!before || hash(before) !== digest) throw new Error();
  const baseline = JSON.parse(before);
  if (baseline.repository !== repository) throw new Error();
  compareCatalogs(baseline, baseline);
  report.expected = baseline.cases.map(item => item.id);
  report.retestIds = report.expected;
  const pinned = new Map([...new Set(baseline.cases.map(item => item.file))].map(file =>
    [file, hash(blob(source, baselineSha, file))]));

  if (watched.size) {
    report.watched = [...watched].map(file => {
      const bytes = blob(source, baselineSha, file);
      if (!bytes) throw new Error();
      return {file, baselineDigest: hash(bytes)};
    });
  }

  stage = 'invalid-candidate';
  const candidate = checkout(values.candidate, headSha);
  const common = root => realpathSync(text(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (common(source) === common(candidate) || import.meta.dirname.startsWith(candidate + path.sep) ||
      text(candidate, 'rev-parse', 'HEAD') !== headSha || text(candidate, 'status', '--porcelain')) throw new Error();
  for (const row of report.watched ?? []) {
    const bytes = blob(candidate, headSha, row.file);
    row.candidateDigest = bytes ? hash(bytes) : null;
  }
  const after = blob(candidate, headSha, catalog);
  if (!after) throw new Error();
  report.catalogDigest = hash(after);
  const current = JSON.parse(after);
  const {changes, unmapped} = compareCatalogs(baseline, current);
  const findings = report.findings;
  for (const {kind, id, change, previous} of changes) {
    if (kind === 'cases' && change === 'modified') {
      const replacement = current.cases.find(item => item.id === id);
      const remapped = !isDeepStrictEqual(previous.behaviorIds, replacement.behaviorIds);
      findings.push({code: remapped ? 'case-remapped' : 'case-modified', id});
    } else findings.push({code: kind + '-' + change, id});
  }
  for (const id of unmapped) findings.push({code: 'unmapped-behavior', id});
  report.sources = [];
  for (const file of new Set([...pinned.keys(), ...current.cases.map(item => item.file)])) {
    const bytes = blob(candidate, headSha, file);
    const candidateDigest = bytes && hash(bytes);
    const baselineDigest = pinned.get(file) ?? null;
    report.sources.push({file, baselineDigest, candidateDigest});
    if (current.cases.some(item => item.file === file)) {
      if (!bytes) findings.push({code: 'source-missing', file});
      else if (hash(readFileSync(path.join(candidate, file))) !== candidateDigest) throw new Error();
    }
    if (baselineDigest !== candidateDigest) findings.push({code: 'source-changed', file});
  }

  stage = 'evidence-unavailable';
  const scan = values['whole-files'] ? includeRemovedSelectors(baseline, current) : after;
  const evidence = runPilot(candidate, before, scan);
  report.scanDigest = evidence.catalogDigest;
  report.pilotRunId = evidence.runId;
  const {runId, node, wholeFiles = false} = evidence;
  const binding = {repository, headSha, runId, node, catalogDigest: report.catalogDigest, baselineDigest: digest};
  report.wholeFiles = wholeFiles;
  report.node = node;
  const selected = new Set(current.cases.map(item => item.id));
  report.files = evidence.files.map(row => ({...row, ...binding, results: row.results.filter(item => selected.has(item.id))}));
  Object.assign(report, reconcileProtection({baseline, current, binding: {...binding, wholeFiles},
    files: report.files, differences: findings}));
  if (report.watched?.some(row => row.baselineDigest !== row.candidateDigest)) {
    if (report.verdict === 'observed') report.verdict = 'review';
    report.retestIds = [...new Set([...report.expected, ...report.retestIds])];
  }
} catch {
  report.passed = [];
  report.findings.push({code: stage});
}
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.verdict === 'unavailable' ? 2 : report.verdict === 'observed' ? 0 : 1;
