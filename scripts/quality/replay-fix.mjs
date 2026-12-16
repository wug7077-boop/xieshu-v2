// Local historical fixtures only. Each comparison uses the *same* test from the fix.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { archiveModules, linkArchiveModules } from './archive-dependencies.mjs';
import { checkout } from './checkout.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const unavailable = new Set(['environment-error', 'unobserved', 'ambiguous', 'incomplete', 'source-unavailable']);
const absent = {type: 'undefined'};
const ready = {state: 'ready', checkedAt: '2026-12-06T00:00:00.000Z', coordinatorHandle: 'term_original'};
const assertion = (line, actual, expected, operator = 'deepStrictEqual') =>
  ({code: 'ERR_ASSERTION', line, operator, actual, expected});

export const comparisons = [
  {
    testDigest: '00b0a1fb3a5df1e9786025fcb349611cd263de1e84361782cef108340fe58123',
    id: 'wake-325-337', defect:'#329', file: 'test/communication-message-wake.test.mjs',
    base: 'fcab4b395355b7363bda8184dfe2e698ad6d8e90', fix: 'ee2560cf815ee1b64c4ebd03e61d508a7f71293d',
    cases: [
      {id: 'wake.brief', name: 'sender health stays ready while report collection and sender verification are briefly pending',
        failure: assertion(147, {state: 'sender-unavailable'}, ready)},
      {id: 'wake.progress', name: 'sender health stays ready across twelve progressing inbox reads',
        failure: assertion(639, Array(12).fill(absent), Array(12).fill('term_original'))},
      {id: 'wake.overdue', name: 'an overdue report lookup withdraws sender health until a fresh probe succeeds',
        failure: assertion(200, absent, 'term_original', 'strictEqual')},
      {id: 'wake.disconnect', name: '#309 a mid-cycle terminal loss clears health and defers delivery until recovery'},
    ],
  },
  {
    testDigest: 'a717026cf03ea3b7d0aa0859efac6919993e91f5dacd01f93e3d5733dddf1389',
    id: 'drain-305-307', defect:'#306', file: 'test/lifecycle-drain.test.mjs',
    base: '7e292193668668427bee4c9fa09e001f9973827d', fix: '3d37cace0c575ae8be84ef552b2973b8a8eda9e3',
    cases: [
      ...['container', 'instance'].map(scope => ({
        id: 'drain.recover.' + scope + '.contract',
        name: 'draining ' + scope + ' recovers the original intake reservation and rejects a new operation key',
        failure: {status: 409, message: (scope === 'container' ? '容器 single-pr-default' : '实例 release') + ' 已进入 draining',
          duringReservation: true},
      })),
      {id: 'drain.fresh.contract',
        name: 'draining container rejects fresh and late reservations and scoped writes while another connection can write'},
    ],
  },
];

// The original regression was later split into device-runtime-opcua-control.
// Replay the historical test, never a current selector against old sources.
export const tunnelComparison = {
  id:'opcua-feedback',defect:'5ba3141',file:'test/device-runtime.test.js',
  base:'c7f71d527aa3be333e36ee0c1219e8890246d7db',fix:'5ba31418577c127dba9047e6bad72686634b522e',
  testDigest:'a301e02da1587edb07c4fc72982df5bc7a8aa37fd5c012a6b86b8c0ddcd34851',
  cases:[{id:'opcua.feedback-command',name:'仿真控制：多路反馈按动作同步回采，未选动作的同构自定义设备保持只读',
    failure:{...assertion(3932,false,true,'strictEqual'),command:'F / stop'}}],
};

function reason(error) {
  const cause = error?.cause ?? error;
  if (cause?.code === 'ERR_ASSERTION') {
    const device = cause.stack?.match(/\/test\/device-runtime\.test\.js:(\d+):/);
    if (device) {
      const boolean = value => typeof value === 'boolean' ? value : null;
      return {...assertion(Number(device[1]),boolean(cause.actual),boolean(cause.expected),cause.operator),
        command:cause.message?.split(/\r?\n/,1)[0] === 'F / stop' ? 'F / stop' : 'other'};
    }
    const line = cause.stack?.match(/\/test\/communication-message-wake\.test\.mjs:(\d+):/);
    const preserve = value => value === undefined ? absent : Array.isArray(value) ? value.map(preserve) : value;
    return assertion(Number(line?.[1]), preserve(cause.actual), preserve(cause.expected), cause.operator ?? null);
  }
  if (cause?.status === 409) return {status: cause.status, message: cause.message,
    duringReservation: cause.stack?.includes('at reserveIssueIntake (') === true};
  return {code: cause?.code ?? error?.failureType ?? 'unknown'};
}

// Node invokes this module as its reporter in the archived project's child process.
// Only structured test outcomes are returned. Project stdout, stderr and stacks stay local.
export default async function* reporter(events) {
  const receipt = {events: []};
  for await (const {type, data} of events) {
    if (type === 'test:summary' && !data.file) receipt.summary = {success: data.success, counts: data.counts};
    if (type === 'test:stderr') {
      const code = data.message?.match(/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_DLOPEN_FAILED|SyntaxError|EADDRINUSE)\b/);
      if (code) receipt.environmentError = code[0];
    }
    if (!['test:pass', 'test:fail'].includes(type)) continue;
    const status = data.skip !== undefined ? 'skip' : data.todo !== undefined ? 'todo'
      : type === 'test:pass' ? 'pass' : 'fail';
    receipt.events.push({name: data.name, file: path.relative(process.cwd(), data.file ?? ''), line: data.line,
      status, nesting: data.nesting, kind: data.details.type,
      ...(status === 'fail' ? {reason: reason(data.details.error)} : {})});
  }
  yield JSON.stringify(receipt);
}

function outcome(run, file, name) {
  if (run.environmentError || !run.summary || ![0, 1].includes(run.exitCode) ||
      run.summary.success !== (run.exitCode === 0)) return {status: 'environment-error'};
  const matches = run.events.filter(row => row.file === file && row.name === name && row.kind === 'test' && row.nesting === 0);
  if (matches.length !== 1) return {status: matches.length ? 'ambiguous' : 'unobserved'};
  const row = matches[0];
  if (!['pass', 'fail'].includes(row.status)) return {status: 'incomplete'};
  if (['ENOENT', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED', 'EADDRINUSE',
    'testTimeoutFailure', 'cancelledByParent'].includes(row.reason?.code)) return {status: 'environment-error'};
  return row;
}

export function evaluateComparison(group, before, after) {
  const {file, cases} = group;
  return cases.map(({id, name, failure}) => {
    const old = outcome(before, file, name), current = outcome(after, file, name);
    let verdict;
    if (unavailable.has(old.status)) verdict = old.status;
    else if (unavailable.has(current.status)) verdict = current.status;
    else if (before.revision !== group.base || after.revision !== group.fix || before.runId === after.runId ||
        [before, after].some(run => run.testSource !== group.fix || run.testDigest !== group.testDigest)) {
      verdict = 'source-unavailable';
    } else if (!before.installedLockDigest || before.installedLockDigest !== after.installedLockDigest) {
      verdict = 'environment-error';
    } else if (current.status !== 'pass') verdict = 'fix-failed';
    else if (!failure) verdict = old.status === 'pass' ? 'preserved' : 'neighbor-failed';
    else if (old.status !== 'fail') verdict = 'not-reproduced';
    else verdict = isDeepStrictEqual(old.reason, failure) ? 'reproduced' : 'wrong-reason';
    return {id, name, expected: failure ?? 'pass', before: old.status, after: current.status, verdict};
  });
}

function replay(group, revision, testBytes, temp, env, git, modules) {
  const dir = mkdtempSync(path.join(temp, 'checkout-'));
  const tar = dir + '.tar';
  git('archive', '--format=tar', '--output=' + tar, revision);
  execFileSync('tar', ['-xf', tar, '-C', dir], {env, stdio: 'pipe'});
  if (group === tunnelComparison) {
    symlinkSync(modules,path.join(dir,'node_modules'),'dir');
    execFileSync('npm',['run','build','--ignore-scripts'],{cwd:dir,env,stdio:'pipe',timeout:180_000});
  } else linkArchiveModules(dir,modules);
  const test = path.join(dir, group.file);
  const originalDigest = sha256(readFileSync(test));
  if (revision === group.base) writeFileSync(test, testBytes);
  const testDigest = sha256(readFileSync(test));
  if (testDigest !== group.testDigest || testDigest !== sha256(testBytes)) throw new Error('test-source-mismatch');
  const startedAt = new Date().toISOString();
  const installedLockDigest = sha256(readFileSync(path.join(modules, '.package-lock.json')));
  const pattern = '^(?:' + group.cases.map(row => RegExp.escape(row.name)).join('|') + ')$';
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=' + import.meta.url, '--test-name-pattern=' + pattern, group.file,
  ], {cwd: dir, env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL'});
  const row = {runId: randomUUID(), startedAt, revision, installedLockDigest, testSource: group.fix, originalDigest, testDigest,
    overlaid: revision === group.base, lockDigest: sha256(readFileSync(path.join(dir, 'package-lock.json'))),
    exitCode: result.status, signal: result.signal};
  try {
    const receipt = JSON.parse(result.stdout);
    const unexpected = receipt.events.some(event => event.nesting !== 0 || event.file !== group.file ||
      !group.cases.some(item => item.name === event.name) || event.kind !== 'test');
    if (unexpected || !receipt.summary || receipt.events.length !== receipt.summary.counts.tests ||
        receipt.events.filter(event => event.status === 'fail').length !== receipt.summary.counts.failed) {
      receipt.environmentError ??= 'unexpected-runner-events';
    }
    return {...row, ...receipt};
  } catch {
    return {...row, environmentError: result.error?.code ?? 'invalid-runner-receipt'};
  }
}

function main() {
  const {values} = parseArgs({options:{'tunnel-root':{type:'string'},'archive-deps-root':{type:'string'}}});
  const tunnel = values['tunnel-root'] !== undefined;
  const dependencyRoot = values['archive-deps-root'];
  if (tunnel && dependencyRoot !== undefined) throw new Error('隧道回放不使用协枢归档依赖');
  const source = tunnel ? path.resolve(values['tunnel-root']) : root;
  const repository = tunnel ? 'wug7077-boop/dsh-tunnel-view' : 'wug7077-boop/xieshu-v2';
  if (tunnel && checkout(source).repository !== repository) throw new Error('历史回放与目标仓库不符');
  const modules = tunnel ? path.join(source,'node_modules') : archiveModules(source,dependencyRoot);
  const report = {schemaVersion: 1, mode: 'historical-fix-replay', repository,
    runId: randomUUID(), startedAt: new Date().toISOString(),
    environment: {node: process.version, platform: process.platform, arch: process.arch, sqlite: process.versions.sqlite,
      timezone: 'UTC', dependencies: tunnel ? 'local-node-modules'
        : dependencyRoot === undefined ? 'local-node-modules-with-archived-workspaces' : 'archive-node-modules-with-archived-workspaces',
      externalServices: tunnel ? 'local-opcua-simulation' : 'simulated'},
    groups: []};
  const temp = mkdtempSync(path.join(tmpdir(), 'quality-fix-replay-'));
  try {
    const env = {PATH: process.env.PATH, HOME: temp, TMPDIR: temp, TZ: 'UTC',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1'};
    const git = (...args) => execFileSync('git', args, {cwd: source, env, stdio: 'pipe'});
    for (const group of tunnel ? [tunnelComparison] : comparisons) {
      const {id, defect, file, base, fix, testDigest} = group;
      const trial = {id, defect, file, base, fix, testDigest};
      report.groups.push(trial);
      try {
        const testBytes = git('cat-file', 'blob', fix + ':' + file);
        trial.before = replay(group, base, testBytes, temp, env, git, modules);
        trial.after = replay(group, fix, testBytes, temp, env, git, modules);
        trial.checks = evaluateComparison(group, trial.before, trial.after);
      } catch (error) {
        trial.environmentError = typeof error.code === 'string' ? error.code : 'archive-or-prerequisite-unavailable';
      }
    }
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
  const statuses = report.groups.flatMap(trial => trial.checks?.map(row => row.verdict) ?? ['environment-error']);
  report.summary = Object.fromEntries([...Map.groupBy(statuses, item => item)].map(([key, items]) => [key, items.length]));
  process.exitCode = statuses.some(item => unavailable.has(item)) ? 2
    : statuses.every(item => ['reproduced', 'preserved'].includes(item)) ? 0 : 1;
  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.main) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode=2; }
}
