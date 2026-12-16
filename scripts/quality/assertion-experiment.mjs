// Re-run the two historic FLOW-ENV-01 mutations. Only the pinned archive is
// compiled, never the supplied checkout. Installed dependencies must be trusted.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compareInterfaces } from '@xieshu-v2/quality-center/interfaces';
import { checkout } from './checkout.mjs';
import { validateCatalog } from './catalog.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const targets = {
  store: ['dist/environment-store.js', "new HttpDomainError(409, '预设修订已更新，请刷新后重试。')"],
  service: ['dist/scene-environment-plugin.js', "new HttpDomainError(409, '预设修订已更新。草稿未保存，请核对最新修订。')"],
};
const exact = 'assert.equal(simultaneous[1].reason.status, 409)';
const weak = 'assert.ok(simultaneous[1].reason.status >= 400)';
const late = exact + "\n  assert.equal(await update('迟到的草稿').then(() => null, error => error.status), 409)";
const scenarios = [
  ['control', null, exact, 'passed'],
  ['store-exact', 'store', exact, 'detected'],
  ['store-weak', 'store', weak, 'survived'],
  ['service-existing', 'service', exact, 'not-reached'],
  ['service-late', 'service', late, 'detected'],
  ['service-restored', null, late, 'passed'],
];
function replaceOnce(code, before, after) {
  const index = code.indexOf(before);
  if (index < 0 || index !== code.lastIndexOf(before)) throw new Error('mutation-site-mismatch');
  return code.replace(before, after);
}

function execute(dir, {file, name}) {
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=' + new URL('replay-fix.mjs', import.meta.url),
    '--test-name-pattern=^' + RegExp.escape(name) + '$', file], {
    cwd:dir, encoding:'utf8', timeout:60_000, killSignal:'SIGKILL',
    env:{PATH:process.env.PATH, HOME:dir, TMPDIR:dir, TZ:'UTC'},
  });
  const record = {runId, startedAt, exitCode:result.status, status:'unavailable'};
  let receipt;
  try { receipt = JSON.parse(result.stdout); } catch { return record; }
  const event = receipt.events[0];
  if (receipt.environmentError || !receipt.summary || receipt.events.length !== 1 ||
      receipt.summary.counts.tests !== 1 || event.file !== file || event.name !== name ||
      event.kind !== 'test' || event.nesting !== 0) return record;
  if (result.status === 0 && receipt.summary.success && event.status === 'pass') record.status = 'passed';
  if (result.status === 1 && !receipt.summary.success && event.status === 'fail') {
    const reason = event.reason;
    if (reason?.code === 'ERR_ASSERTION' && reason.operator === 'strictEqual' &&
        reason.actual === 400 && reason.expected === 409) {
      record.status = 'detected';
      record.difference = {actual:400, expected:409};
    }
  }
  return record;
}

// A hit marker distinguishes a surviving mutation from an unexecuted path.
// Each process reads the same two build outputs, with at most one site changed.
export function runAssertionTrials(dir, selector) {
  const testFile = path.join(dir, selector.file);
  const test = readFileSync(testFile, 'utf8');
  const original = Object.fromEntries(Object.values(targets).map(([file]) =>
    [file, readFileSync(path.join(dir, file), 'utf8')]));
  const marker = '.quality-hit-' + randomUUID();
  const hitFile = path.join(dir, marker);
  const restore = () => {
    for (const [file, code] of Object.entries(original)) writeFileSync(path.join(dir, file), code);
    writeFileSync(testFile, test);
  };
  try {
    return scenarios.map(([id, target, assertion, expected]) => {
      const code = {...original};
      if (target) {
        const [file, before] = targets[target];
        const mutate = "(process.getBuiltinModule('node:fs').appendFileSync('" + marker + "', 'x'), 400)";
        code[file] = replaceOnce(code[file], before, before.replace('409', mutate));
      }
      const selectedTest = replaceOnce(test, exact, assertion);
      for (const [file, source] of Object.entries(code)) writeFileSync(path.join(dir, file), source);
      writeFileSync(testFile, selectedTest);
      writeFileSync(hitFile, '');
      const row = execute(dir, selector);
      const hits = readFileSync(hitFile).length;
      if (target && row.status === 'passed') row.status = hits ? 'survived' : 'not-reached';
      if (row.status === 'detected' && (!target || !hits)) row.status = 'unavailable';
      return {id, ...row, expected, hits, target:target && targets[target][0],
        testDigest:digest(selectedTest), implementationDigest:digest(JSON.stringify(code))};
    });
  } finally {
    restore();
    rmSync(hitFile, {force:true});
  }
}

function main() {
  const bytes = readFileSync(new URL('pilots/tunnel.json', import.meta.url));
  const catalog = JSON.parse(bytes);
  validateCatalog(catalog);
  const {repository, sourceSha:headSha} = catalog;
  const selector = catalog.cases.find(row => row.id === 'preset.concurrent-save');
  const scope = compareInterfaces(catalog).find(row => row.id === 'saveOriginal');
  const report = {schemaVersion:1, mode:'assertion-experiment', source:'local-git-archive', repository, headSha,
    runId:randomUUID(), startedAt:new Date().toISOString(), node:process.version, catalogDigest:digest(bytes),
    interfaceId:scope.id, componentIds:scope.componentIds, behaviorIds:scope.behaviorIds, retestIds:scope.caseIds,
    selector, mutation:{from:409,to:400}, checks:[], verdict:'unavailable'};
  const dir = mkdtempSync(path.join(tmpdir(), 'quality-assertions-'));
  let step = 'checkout';
  try {
    const {values} = parseArgs({options:{root:{type:'string'}}});
    const root = realpathSync(values.root);
    if (checkout(root).repository !== repository || headSha !== 'fac7ad459803293836efb859b9d10aae13e57f3e') {
      throw new Error('wrong-source');
    }
    step = 'archive';
    const env = {PATH:process.env.PATH, HOME:dir, TMPDIR:dir, TZ:'UTC',
      GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:devNull, GIT_NO_REPLACE_OBJECTS:'1', GIT_NO_LAZY_FETCH:'1'};
    const archive = path.join(dir, 'source.tar');
    execFileSync('git', ['archive', '--format=tar', '--output=' + archive, headSha], {cwd:root, env, stdio:'pipe'});
    execFileSync('tar', ['-xf', archive], {cwd:dir, env, stdio:'pipe'});
    const read = file => readFileSync(path.join(dir, file));
    report.testDigest = digest(read(selector.file));
    if (report.testDigest !== 'caf8e53cca0d0fb7231590a706d5505a98f184abcd2a8b15d7db2e396ffc5862') throw new Error('wrong-test');
    step = 'dependencies';
    symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    report.lockDigest = digest(read('package-lock.json'));
    report.installedLockDigest = digest(read('node_modules/.package-lock.json'));
    report.compiler = JSON.parse(read('node_modules/typescript/package.json')).version;
    step = 'build';
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'],
      {cwd:dir, env, timeout:180_000, stdio:'pipe'});
    step = 'experiment';
    report.checks = runAssertionTrials(dir, selector);
    if (!report.checks.some(row => row.status === 'unavailable')) {
      report.verdict = report.checks.every(row => row.status === row.expected) ? 'reproduced' : 'mismatch';
    }
  } catch {
    report.unavailableAt = step;
  } finally {
    rmSync(dir, {force:true, recursive:true});
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.verdict === 'reproduced' ? 0 : report.verdict === 'mismatch' ? 1 : 2;
}

if (import.meta.main) main();
