#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { compareScenarios, projectScenario } from '../src/lab/trace.mjs';
import { slicePrScenarios } from '@xieshu-v2/experiment-trace';
import { projectLayerTrace } from '@xieshu-v2/experiment-trace/layers';
import { renderReport } from '../src/lab/report.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const workflow = 'src/engine/delivery-core-v2.ts';
const harness = 'test/integration/delivery-core-v2-experiment.mjs';
const issueRunner = 'test/integration/issue-intake.mjs';
const issueScenario = 'issue-worktree-intake';
const writerRunner = 'test/integration/writer-contention.mjs';
const writerScenario = 'writer-contention';
const slicesRunner = 'test/integration/slice-collection.mjs';
const slicesScenario = 'parallel-slice-collection';
const slicePrRunner = 'test/integration/slice-pr-delivery.mjs';
const fixtures = [
  'test/integration/delivery-core-v2-experiment-fixture.mjs', 'test/integration/publication-fixture.mjs',
  issueRunner, 'test/integration/issue-intake-transport.mjs',
  writerRunner, 'test/integration/writer-contention-transport.mjs',
  slicesRunner, 'test/integration/slice-collection-transport.mjs',
  slicePrRunner, 'test/integration/slice-pr-delivery-fixture.mjs', 'test/integration/slice-pr-delivery-gh.cjs',
];
const cases = ['publish-green', 'publish-repair', 'publish-duplicate', 'publish-ambiguous', 'publish-repair-readback', 'merge-receipt-lost', 'create-pr-receipt-lost', 'initial-push-receipt-lost', 'known-pr-readback-unavailable', 'approved-ci-pending', issueScenario, writerScenario, slicesScenario, ...Object.keys(slicePrScenarios)];
const { values } = parseArgs({ options: { base: {type:'string'}, candidate:{type:'string'}, out: {type:'string'}, help: {type:'boolean'} } });
if (values.help) {
  console.log('npm run experiment -- [--base <git-ref>] [--candidate <git-ref>] [--out <new-directory>]\n候选默认为 HEAD，对照版默认为候选的第一父提交。两端运行同一组场景，报告写入独立目录。');
  process.exit(0);
}
const git = async (...args) => (await exec('git', args, {cwd:root,maxBuffer:16 * 1024 * 1024})).stdout.trim();
const commit = ref => git('rev-parse','--verify','--end-of-options',ref + '^{commit}');
const hash = value => createHash('sha256').update(value).digest('hex');
const message = error => error.message.split('\n')[0];
const controller = await commit('HEAD');
const candidate = await commit(values.candidate ?? 'HEAD');
const base = await commit(values.base ?? candidate+'^');
const stamp = new Date().toISOString();
const id = stamp.replace(/[:.]/g,'-') + '-' + randomUUID().slice(0,8);
const common = await git('rev-parse','--path-format=absolute','--git-common-dir');
const out = path.resolve(values.out ?? path.join(common,'experiments',id));
const scratch = await mkdtemp(path.join(os.tmpdir(),'xieshu-experiment-'));
const cachedCli = path.join(common,'experiment-tools','temporal');
const installed = await access(cachedCli).then(() => true, () => false);
const cli = process.env.TEMPORAL_CLI || (installed ? cachedCli : 'temporal');
const temporal = cli.includes(path.sep) ? path.resolve(cli) : cli;
const manifest = {
  formatVersion:1, id, startedAt:stamp, status:'running', experimentCommit:controller,
  workflow:'deliveryCoreV2', environment:'local-temporal-fixture-adapters', node:process.version,
  revisions:{base,candidate}, scenarioSet:cases, sides:{}, comparisons:{}
};
if (process.env.GITHUB_ACTIONS === 'true' && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(process.env.GITHUB_REPOSITORY ?? '') &&
    /^\d+$/.test(process.env.GITHUB_RUN_ID ?? '') && /^\d+$/.test(process.env.GITHUB_RUN_ATTEMPT ?? '')) {
  if (['pr-base','previous-pr-head','pr-base-previous-unavailable','before-push','manual'].includes(process.env.XIESHU_BASE_SELECTION)) {
    manifest.baseSelection = process.env.XIESHU_BASE_SELECTION;
  }
  manifest.repositoryUrl = 'https://github.com/' + process.env.GITHUB_REPOSITORY;
  manifest.actionsUrl = manifest.repositoryUrl + '/actions/runs/' + process.env.GITHUB_RUN_ID + '/attempts/' + process.env.GITHUB_RUN_ATTEMPT;
}
const sources = ['bin/experiment.mjs', harness, ...fixtures, 'src/lab/trace.mjs', 'src/lab/report.mjs',
  ...['index', 'layers', 'delivery-core', 'scenario-behavior', 'issue-intake', 'writer-contention', 'slice-collection', 'slice-pr-delivery',
    'publication', 'feedback-receipt', 'merge-receipt', 'replay-history', 'approved-ci-replay', 'initial-publication-replay']
    .map(name => 'packages/experiment-trace/' + name + '.mjs')];

async function save() {
  const json = JSON.stringify(manifest) + '\n';
  for (const [name,body] of [['manifest.json',json],['report.html',renderReport(manifest)]]) {
    await writeFile(path.join(out,name + '.tmp'),body);
    await rename(path.join(out,name + '.tmp'),path.join(out,name));
  }
}

// The mock runner lives in its own process group, including its disposable Temporal server.
async function runSuite(cwd, runner, capture, logFile, args = [], revision, compileCache) {
  const home = path.join(cwd,'.lab-home');
  await mkdir(home, { recursive: true });
  const log = createWriteStream(logFile,{flags:'wx',mode:0o600});
  await new Promise((resolve,reject) => { log.once('open',resolve); log.once('error',reject); });
  const detached = process.platform !== 'win32';
  let child, timer, forceStop;
  try {
    child = spawn(process.execPath,[runner, ...args],{cwd,detached, stdio:['ignore',log.fd,log.fd],
      env:{PATH:process.env.PATH, HOME:home, TMPDIR:os.tmpdir(), LANG:'C.UTF-8', TEMPORAL_CLI:temporal,
        XIESHU_LAB_CAPTURE_DIR:capture, ...(compileCache && { NODE_COMPILE_CACHE: compileCache }),
        ...(revision && { XIESHU_EXPERIMENT_REVISION: revision })}});
    timer = setTimeout(() => {
      const group = detached ? -child.pid : child.pid;
      try { process.kill(group, 'SIGTERM'); } catch {}
      forceStop = setTimeout(() => { try { process.kill(group, 'SIGKILL'); } catch {} }, 5000);
    }, revision ? 360_000 : 240_000);
    return await new Promise((resolve,reject) => {
      child.once('error',reject);
      child.once('exit',(code,signal) => resolve(code === 0 ? null : '场景执行器退出 ' + (signal || code)));
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(forceStop);
    // A failed runner may leave its dev server behind.
    if (detached && child?.pid) { try { process.kill(-child.pid,'SIGTERM'); } catch {} }
    await new Promise(resolve => log.end(resolve));
  }
}

async function measureIssueIntake(snapshot, capture, revision, compileCache) {
  const dir = path.join(snapshot, '.issue-intake-measurement');
  const failure = await runSuite(snapshot, issueRunner, capture, path.join(capture, 'issue-runner.log'), [dir, '--experiment'], revision, compileCache);
  if (failure) return failure;
  const json = async filename => JSON.parse(await readFile(path.join(dir, filename), 'utf8'));
  const [report, history, state, transport, conversation] = await Promise.all(
    ['report.json', 'history.json', 'state.json', 'transport.json', 'task-conversation.json'].map(json));
  if (report.controllerCommit !== revision) throw new Error('S11 工单测量的产品提交不符');
  if (history.events[0]?.workflowExecutionStartedEventAttributes?.workflowType?.name !== manifest.workflow ||
      report.phaseAfterPublication !== 'checking-ci' || state.phase !== report.phaseAfterPublication) {
    throw new Error('S11 缺少原 V2 Run 的 PR 回读');
  }
  const record = {scenario: issueScenario, verdict: report.status, history, state, issueIntake: {report, transport, conversation}};
  await writeFile(path.join(capture, issueScenario + '.json'), JSON.stringify(record) + '\n');
  return null;
}

async function measureWriterContention(snapshot, capture, revision, compileCache) {
  const dir = path.join(snapshot, '.writer-contention-measurement');
  const failure = await runSuite(snapshot, writerRunner, capture, path.join(capture, 'writer-runner.log'), [dir], revision, compileCache);
  if (failure) return failure;
  const [report, ledger, cli, transport] = await Promise.all(['report', 'ledger', 'cli', 'transport'].map(
    async name => JSON.parse(await readFile(path.join(dir, name + '.json'), 'utf8'))));
  if (report.controllerCommit !== revision) throw new Error('S12 写入权测量的产品提交不符');
  const record = {scenario: writerScenario, writerContention: {report, ledger, cli, transport}};
  await writeFile(path.join(capture, writerScenario + '.json'), JSON.stringify(record) + '\n');
  return null;
}

async function measureSliceCollection(snapshot, capture, revision, compileCache) {
  const dir = path.join(snapshot, '.slice-collection-measurement');
  const failure = await runSuite(snapshot, slicesRunner, capture, path.join(capture, 'slices-runner.log'), [dir], revision, compileCache);
  if (failure) return failure;
  const json = async filename => JSON.parse(await readFile(path.join(dir, filename + '.json'), 'utf8'));
  const [report, transport, cli] = await Promise.all(['report', 'transport', 'cli'].map(json));
  if (report.controllerCommit !== revision) throw new Error('S13 双切片测量的产品提交不符');
  const history = report.status === 'passed' ? await json('history') : null;
  const record = {scenario: slicesScenario, history, sliceCollection: {report, cli, transport}};
  await writeFile(path.join(capture, slicesScenario + '.json'), JSON.stringify(record) + '\n');
  return null;
}

async function measureSlicePR(snapshot, capture, revision, compileCache, scenario, mode) {
  const dir = path.join(snapshot, '.' + scenario + '-measurement');
  const failure = await runSuite(snapshot, slicePrRunner, capture, path.join(capture, scenario + '.log'), [dir, mode], revision, compileCache);
  if (failure) return scenario + ' ' + failure;
  const json = async filename => JSON.parse(await readFile(path.join(dir, filename + '.json'), 'utf8'));
  const [report, cli, transport, collectionHistory, children] = await Promise.all(
    ['report', 'cli', 'transport', 'collection-history', 'children'].map(json));
  if (report.controllerCommit !== revision || report.mode !== mode) throw new Error('S14 切片 PR 测量的产品提交或模式不符');
  const history = report.status === 'unsupported' ? null : await json('history');
  const record = {scenario, history, slicePrDelivery: {report, cli, transport, collectionHistory, children}};
  await writeFile(path.join(capture, scenario + '.json'), JSON.stringify(record) + '\n');
  return null;
}

async function measure(label, revision, driverFiles) {
  const snapshot = path.join(scratch,label);
  const capture = path.join(out,label);
  const side = {commit:revision, status:'running', scenarios:{}};
  manifest.sides[label] = side;
  await mkdir(capture);
  try {
    const tracked = await git('ls-tree',revision,'--',workflow);
    if (!tracked) { side.status = 'unavailable'; side.reason = '该提交尚无 deliveryCoreV2 工作流'; return; }
    await mkdir(snapshot);
    const archive = path.join(scratch,label+'.tar');
    await git('archive','--format=tar','--output='+archive,revision);
    await exec('tar',['-xf',archive,'-C',snapshot]);
    side.workflowSha256 = hash(await readFile(path.join(snapshot,workflow)));
    side.lockSha256 = hash(await readFile(path.join(snapshot,'package-lock.json')));
    // Both product snapshots use the controller's identical test driver and their own locked SDK.
    await mkdir(path.dirname(path.join(snapshot,harness)),{recursive:true});
    for (const [source, contents] of driverFiles) {
      await writeFile(path.join(snapshot,source), contents);
    }
    await exec('npm',['ci','--ignore-scripts','--prefer-offline','--no-audit','--no-fund'],
      {cwd:snapshot,timeout:150_000,maxBuffer:4*1024*1024});
    const compileCache = path.join(scratch, '.node-compile-cache-' + label);
    await mkdir(compileCache, { recursive: true });
    // Longest-first (LPT) bounded worker pool matches 4-vCPU runners without CPU thrashing.
    const tasks = [
      ...Object.entries(slicePrScenarios)
        .sort(([a], [b]) => Number(b.includes('repair')) - Number(a.includes('repair')))
        .map(([scenario, mode]) => () => measureSlicePR(snapshot, capture, revision, compileCache, scenario, mode)),
      () => runSuite(snapshot, harness, capture, path.join(capture, 'runner.log'), [], undefined, compileCache),
      () => measureIssueIntake(snapshot, capture, revision, compileCache),
      () => measureSliceCollection(snapshot, capture, revision, compileCache),
      () => measureWriterContention(snapshot, capture, revision, compileCache),
    ];
    const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    const parsedConcurrency = Number(process.env.XIESHU_EXPERIMENT_CONCURRENCY);
    const concurrency = Number.isSafeInteger(parsedConcurrency) && parsedConcurrency > 0
      ? Math.min(tasks.length, parsedConcurrency)
      : Math.min(tasks.length, Math.min(4, Math.max(2, cpus)));
    const failures = [];
    const workers = Array.from({ length: concurrency }, async () => {
      while (tasks.length) {
        const task = tasks.shift();
        try {
          const failure = await task();
          if (failure) failures.push(failure);
        } catch (error) {
          failures.push(message(error));
        }
      }
    });
    await Promise.all(workers);
    if (failures.length) side.reason = failures.join(' · ');
  } catch (error) {
    side.reason = message(error);
  } finally {
    if (side.status !== 'unavailable') {
      for (const scenario of cases) {
        try {
          const raw = await readFile(path.join(capture,scenario+'.json'));
          const record = JSON.parse(raw);
          if (record.scenario !== scenario) throw new Error('场景 ID 不符');
          if (record.deliveryCore && record.deliveryCore.scenarioVersion !== 2) throw new Error('单 PR 试验采集版本不符');
          const row = projectScenario(record);
          const trace = projectLayerTrace({...record,environment:manifest.environment});
          if (row.workflow === manifest.workflow) {
            // Capture keeps full history. Archive the business checkpoints and their supporting rows.
            const checkpoints = new Set(row.steps.map(step => step.eventId));
            const related = trace.rows.filter(step => checkpoints.has(step.eventId)).flatMap(step => step.relatedEventIds);
            for (const eventId of related) checkpoints.add(eventId);
            trace.rows = trace.rows.filter(step => checkpoints.has(step.eventId));
          }
          row.layerTrace = trace;
          row.captureSha256 = hash(raw);
          row.captureFile = label + '/' + scenario + '.json';
          side.scenarios[scenario] = row;
        } catch (error) {
          side.scenarios[scenario] = {scenario,verdict:'failed',phase:null,steps:[],reason:message(error)};
        }
      }
      const checksPassed = Object.values(side.scenarios).every(row => {
        if (row.scenario === 'slice-pr-split-repair' && label === 'candidate' && row.phase !== 'merged') return false;
        if (row.scenario === writerScenario)
          return row.evidenceSource === 'writer-ledger' ? row.verdict === 'passed' :
            label === 'base' && row.evidenceSource === 'writer-cli' && row.verdict === 'writer-unsupported';
        if ((row.scenario === slicesScenario || Object.hasOwn(slicePrScenarios, row.scenario)) && row.verdict === 'unsupported')
          return label === 'base' && row.historyStatus === 'not-started';
        return row.verdict === 'passed' && row.historyStatus === 'available' &&
          (row.stateStatus === 'available' || row.observedRun?.status === 'RUNNING') && row.steps?.length;
      });
      side.status = side.reason || !checksPassed ? 'failed' : 'passed';
    }
  }
}

try {
  // Never attribute uncommitted instrumentation to the controller SHA. The tested product itself is exported from Git.
  if (await git('status','--porcelain','--',...sources)) throw new Error('请先提交试验驱动与轨迹投影的更改，再记录版本化证据');
  await mkdir(path.dirname(out),{recursive:true});
  await mkdir(out,{mode:0o700}); // A rerun gets a separate directory. Existing evidence is never overwritten.
  console.log('试验报告目录 ' + out);
  try {
    const driverFiles = new Map(await Promise.all([harness, ...fixtures]
      .map(async file => [file, await readFile(path.join(root,file))])));
    manifest.fixtureSha256 = hash(Buffer.concat(Array.from(driverFiles.values()).flatMap(source => [source,Buffer.from([0])])));
    await save();
    manifest.temporal = (await exec(temporal,['--version'],{timeout:10_000})).stdout.trim();
    for (const [label,revision] of [['base',base],['candidate',candidate]]) {
      console.log(label + ' ' + revision);
      await measure(label,revision,driverFiles);
      await save();
    }
    for (const scenario of cases) {
      const before = manifest.sides.base.scenarios[scenario];
      const after = manifest.sides.candidate.scenarios[scenario];
      manifest.comparisons[scenario] = before && after ? compareScenarios(before,after) :
        {status:'incomparable',firstDifference:null,reason:'该场景缺少一侧的轨迹'};
    }
    manifest.status = manifest.sides.candidate.status === 'passed' && ['passed','unavailable'].includes(manifest.sides.base.status) ? 'passed' : 'failed';
  } catch (error) { manifest.status='failed'; manifest.reason=message(error); }
  manifest.finishedAt = new Date().toISOString();
  await save();
  console.log(manifest.status + ' · ' + path.join(out,'report.html'));
  if (manifest.status !== 'passed') process.exitCode=1;
} finally {
  await rm(scratch,{recursive:true,force:true});
}
