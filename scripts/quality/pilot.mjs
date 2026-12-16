import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { observeFile } from './adapters/node.mjs';
import { compareCatalogs } from './catalog.mjs';

function readCatalog(file) {
  const bytes = readFileSync(file);
  return {data: JSON.parse(bytes), digest: createHash('sha256').update(bytes).digest('hex')};
}

function checkout(root, repository) {
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
  const origin = git('remote', 'get-url', 'origin');
  const origins = ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'];
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== root ||
      !origins.some(prefix => origin.replace(/\.git$/, '') === prefix + repository)) {
    throw new Error('Checkout does not match catalog repository');
  }
  return {headSha: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain') !== ''};
}

async function pilot(root, baselineFile, catalogFile = baselineFile, wholeFiles = false) {
  const baseline = readCatalog(baselineFile);
  const current = catalogFile === baselineFile ? baseline : readCatalog(catalogFile);
  const catalog = current.data;
  const {changes, unmapped} = compareCatalogs(baseline.data, catalog);
  root = realpathSync(root);
  const revision = checkout(root, catalog.repository);
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  async function observe([file, cases]) {
    try {
      return await observeFile(root, file, cases, {wholeFiles});
    } catch (error) {
      return {file, success: false, ...(wholeFiles ? {discovered: []} : {}), error: error.code || error.message,
        results: cases.map(({id}) => ({id, status: 'unobserved'}))};
    }
  }
  const files = [];
  const groups = [...Map.groupBy(catalog.cases, item => item.file)];
  const batch = wholeFiles ? 3 : 1;
  for (let i = 0; i < groups.length; i += batch) {
    files.push(...await Promise.all(groups.slice(i, i + batch).map(observe)));
  }
  const end = checkout(root, catalog.repository);
  const checkoutChanged = revision.headSha !== end.headSha || revision.dirty !== end.dirty;
  const results = files.flatMap(file => file.results);
  return {
    schemaVersion: 1, mode: 'local-diagnostic', runId, startedAt, node: process.version,
    ...revision, checkoutChanged, ...(wholeFiles ? {wholeFiles} : {}), baselineSourceSha: baseline.data.sourceSha,
    baselineDigest: baseline.digest, catalogDigest: current.digest, catalog, changes, unmapped, files,
    summary: {
      baseline: baseline.data.cases.length, requested: catalog.cases.length,
      passed: results.filter(item => item.status === 'pass').length,
      needsReview: checkoutChanged || revision.dirty || !!changes.length || !!unmapped.length ||
        files.some(file => !file.success) || results.some(item => item.status !== 'pass'),
    },
  };
}

const {values} = parseArgs({options: {
  'whole-files': {type: 'boolean'},
  root: {type: 'string', default: '.'}, baseline: {type: 'string'}, catalog: {type: 'string'},
}});
if (!values.baseline) throw new Error('Usage: node scripts/quality/pilot.mjs --baseline FILE [--catalog FILE] [--root DIR] [--whole-files]');
const report = await pilot(values.root, values.baseline, values.catalog, values['whole-files']);
console.log(JSON.stringify(report, null, 2));
if (report.summary.needsReview) process.exitCode = 1;
