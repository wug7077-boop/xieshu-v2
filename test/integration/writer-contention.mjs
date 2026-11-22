// node test/integration/writer-contention.mjs <new-evidence-directory>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { git } from './publication-fixture.mjs';

const output = path.resolve(process.argv[2] ?? 'writer-contention-evidence');
await mkdir(output);
const control = fileURLToPath(new URL('../../', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-writer-'));
const base = path.join(root, 'base');
const profile = path.join(root, 'project.json');
const shim = path.join(root, 'orca.mjs');
const repository = 'example/writer-trial';
const cli = [];
const running = new Set();
const json = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n');
const points = {};
const uuid = n => 'c79ec3eb-f02e-48b1-a741-' + String(n).padStart(12, '0');
const resources = Object.fromEntries(['left', 'right', 'shared'].map((name, i) => [name, 'wt2:local:' + uuid(10+i)]));
const owner = (name, sliceId, n) => ({
  workflowId: 'writer-' + name, sliceId, operationId: uuid(n), marker: 'S12 brief ' + name + ';',
});
const left = owner('left', 'A', 101), right = owner('right', 'B', 102);
const first = owner('first', 'A', 103), second = owner('second', 'B', 104);
const owners = [left, right, first, second];
const keyFor = o => ({workflowId:o.workflowId, sliceId:o.sliceId, operationId:o.operationId});
const transportFile = path.join(root, 'transport.jsonl');
async function transport() {
  const data = (await readFile(transportFile, 'utf8')).trimEnd();
  return data ? data.split('\n').map(line => JSON.parse(line)) : [];
}
const launches = (rows, key) => rows.filter(row => row.action === 'launch' && (!key || row.workspaceIdentity === key));
const brief = o => path.join(root, o.operationId + '.txt');

function terminate(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
}
async function cleanup() {
  for (const p of running) terminate(p);
  await Promise.allSettled([...running].map(child => child.result));
}
process.once('SIGTERM', () => cleanup().finally(() => process.exit(143)));
process.once('SIGINT', () => cleanup().finally(() => process.exit(130)));

function invoke(step, action, workspaceIdentity, o, stateDir = 'tasks') {
  const args = ['run', '--silent', 'task', '--', 'writer', action, profile, workspaceIdentity];
  if (o) args.push(o.workflowId, o.sliceId, o.operationId);
  if (action === 'start') args.push(brief(o));
  const child = spawn('npm', args, {
    cwd: control, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, TEMPORAL_ADDRESS:'127.0.0.1:1', XIESHU_STATE_DIR:path.join(root,stateDir),
      ORCA_CLI_COMMAND:shim, WRITER_FIXTURE_DIR:root, GIT_ALLOW_PROTOCOL:'file'},
  });
  running.add(child);
  const row = {step, action, workspaceIdentity, ...(o && {requester:keyFor(o)})};
  cli.push(row);
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const timeout = setTimeout(() => terminate(child), 50_000);
  child.result = once(child, 'close').then(async ([exitCode, signal]) => {
    Object.assign(row, {exitCode, signal});
    await writeFile(path.join(output, step + '.log'), stdout + '\n' + stderr);
    const line = stdout.trim().split('\n').filter(value => value.startsWith('{')).at(-1);
    if (line) row.result = JSON.parse(line);
    return row;
  }).finally(() => { clearTimeout(timeout); running.delete(child); });
  return child;
}

function expect(row, status, success) {
  assert.equal(row.signal, null, row.step + ' was interrupted');
  assert.equal(row.exitCode === 0, success, row.step + ' unexpected CLI exit (' + row.exitCode + ')');
  assert.ok([status].flat().includes(row.result?.status), row.step + ': ' + JSON.stringify(row.result));
  return row.result;
}

async function setup() {
  await Promise.all([mkdir(base), mkdir(path.join(root, 'sessions'))]);
  await git(base, 'init', '-b', 'main');
  await git(base, 'config', 'user.name', 'Writer trial');
  await git(base, 'config', 'user.email', 'writer@example.invalid');
  await git(base, 'commit', '--allow-empty', '-m', 'S12 base');
  await git(base, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  const head = await git(base, 'rev-parse', 'HEAD');
  const repo = {id:uuid(1), kind:'git', path:base, projectId:'github:' + repository,
    gitRemoteIdentity:{canonicalKey:'github.com/' + repository, remoteName:'origin'}};
  const trees = [];
  for (const [name, key] of Object.entries(resources)) {
    const dir = path.join(root, name);
    const branch = 'writer-trial/' + name;
    await git(base, 'worktree', 'add', '-b', branch, dir, 'main');
    trees.push({id:repo.id + '::' + dir, repoId:repo.id, projectId:repo.projectId, displayName:name,
      path:dir, head, branch:'refs/heads/' + branch, baseRef:'refs/heads/main', identity:{key,executionHostId:'local'}});
  }
  await Promise.all([
    json(profile, {repository,baseBranch:'main',workflow:'test.yml',job:'test',allowedPaths:['example.mjs']}),
    json(path.join(root,'native.json'),{repo,trees,owners}),
    ...owners.map(o => writeFile(brief(o),o.marker + ' Work in your assigned tree.')),
    copyFile(new URL('./writer-contention-transport.mjs',import.meta.url),shim),
    writeFile(transportFile,''),
  ]);
  await chmod(shim, 0o755);
}

async function changeSession(row, fields) {
  const file = path.join(root,'sessions',row.sessionId + '.json');
  const session = JSON.parse(await readFile(file,'utf8'));
  await json(file,{...session,...fields});
  await appendFile(transportFile,JSON.stringify({action:'fixture-session-observation',sessionId:row.sessionId,
    workspaceIdentity:row.workspaceIdentity,...fields}) + '\n');
}

async function trial() {
  await setup();
  const controllerCommit = process.env.XIESHU_EXPERIMENT_REVISION || await git(control,'rev-parse','HEAD');
  assert.match(controllerCommit,/^[0-9a-f]{40}$/);
  const parallel = await Promise.all([
    invoke('independent-left','start',resources.left,left).result,
    invoke('independent-right','start',resources.right,right,'other-state').result,
  ]);
  if (parallel[0].exitCode !== 0 && !parallel[0].result) {
    for (const row of parallel) {
      assert.notEqual(row.exitCode,0);
      const message = (await readFile(path.join(output,row.step+'.log'),'utf8'))
        .match(/Error: 用法：npm run task -- <任务 ID> <Orca 回执> \[项目清单\] \[工单号\]/);
      assert.ok(message,'Unexpected baseline refusal');
      row.observedError = message[0];
    }
    assert.deepEqual(await transport(),[]);
    await json(path.join(output,'ledger.json'),[]);
    return {status:'unsupported',controllerCommit,repository,resources,exitCode:parallel[0].exitCode,
      probeStep:parallel[0].step,reason:'原 task 命令要求已有 Orca 回执',launchCount:0};
  }
  points.independent = parallel.map(row => expect(row,'confirmed',true).eventId);
  assert.equal(launches(await transport(),resources.left).length,1);
  assert.equal(launches(await transport(),resources.right).length,1);

  const gate = path.join(root,'hold-shared-receipt');
  await writeFile(gate,'');
  const p1 = invoke('race-first','start',resources.shared,first);
  const p2 = invoke('race-second','start',resources.shared,second,'other-state');
  // Only the denied contender can finish while the accepted Orca response is held.
  const denied = await Promise.race([p1.result,p2.result]);
  points.raceDenied = expect(denied,'busy',false).eventId;
  const winner = denied.step === 'race-first' ? second : first;
  const loser = denied.step === 'race-first' ? first : second;
  const winningProcess = winner === first ? p1 : p2;
  let accepted;
  const deadline = Date.now()+20_000;
  while (Date.now()<deadline) {
    accepted = launches(await transport(),resources.shared)[0];
    if (accepted) break;
    await delay(50);
  }
  assert.equal(accepted?.operationId,winner.operationId);
  assert.equal(denied.result.holder.operationId,winner.operationId);
  terminate(winningProcess);
  const killed = await winningProcess.result;
  assert.equal(killed.signal,'SIGKILL');
  await rm(gate);
  const sharedCount = async () => launches(await transport(),resources.shared).length;
  const sharedBeforeRestart = await sharedCount();
  const hidden = path.join(root,'hide-session-list');
  await writeFile(hidden,'');
  const pending = expect(await invoke('pending-recovery','start',resources.shared,winner,'resumed-state').result,'pending',false);
  assert.equal(pending.holder.operationId,winner.operationId);
  points.pending = pending.eventId;
  assert.equal(await sharedCount(),1);
  await rm(hidden);
  const resumed = expect(await invoke('restart-owner','start',resources.shared,winner,'resumed-state').result,'confirmed',true);
  assert.equal(resumed.holder.sessionId,accepted.sessionId);
  points.restarted = resumed.eventId;
  points.stillDenied = expect(await invoke('still-denied','start',resources.shared,loser).result,'busy',false).eventId;
  const sharedAfterRestart = await sharedCount();
  assert.equal(sharedBeforeRestart,1);
  assert.equal(sharedAfterRestart,1);

  const badRelease = await invoke('wrong-release','release',resources.shared,loser).result;
  points.invalidRelease = expect(badRelease,['busy','stale','conflict'],false).eventId;
  const refuseLive = async step => {
    const row = await invoke(step,'release',resources.shared,winner).result;
    assert.notEqual(row.exitCode,0,step + ' detached an attached session');
    assert.notEqual(row.result?.status,'released');
  };
  await writeFile(hidden, 'temporarily incomplete inventory');
  const missing = expect(await invoke('confirmed-but-hidden','start',resources.shared,winner).result,'pending',false);
  assert.equal(missing.reason,'confirmed-session-not-attached');
  await refuseLive('release-while-working');
  await rm(hidden);
  await changeSession(accepted,{state:'done'});
  await refuseLive('release-while-attached');
  await changeSession(accepted,{detached:true});
  points.released = expect(await invoke('release-owner','release',resources.shared,winner).result,'released',true).eventId;
  // The previously rejected owner is still entitled to apply with its own unused launch operation.
  const next = expect(await invoke('successor','start',resources.shared,loser).result,'confirmed',true);
  assert.notEqual(next.holder.sessionId,accepted.sessionId);
  points.successor = next.eventId;
  const stale = await invoke('stale-release','release',resources.shared,winner).result;
  assert.ok(['stale','conflict','already-released','busy'].includes(stale.result?.status));
  points.staleRelease = stale.result.eventId;
  const oldStart = await invoke('stale-restart','start',resources.shared,winner).result;
  expect(oldStart,['busy','stale','conflict'],false);
  const last = await invoke('current-owner','status',resources.shared,null).result;
  assert.equal(last.exitCode,0);
  assert.equal(last.result.holder.operationId,loser.operationId);
  assert.equal(last.result.holder.sessionId,next.holder.sessionId);

  // Read back the shared SQLite record through the same public CLI as an operator on a fresh process.
  const views = await Promise.all([
    invoke('left-ledger','status',resources.left,null).result,
    invoke('right-ledger','status',resources.right,null).result,
    Promise.resolve(last),
  ]);
  const ledger = views.flatMap(row => {
    assert.equal(row.exitCode,0);
    assert.ok(Array.isArray(row.result?.events),'status must include resource evidence');
    return row.result.events;
  }).sort((a,b) => a.eventId-b.eventId);
  points.raceGranted = ledger.find(e => e.action === 'acquire' && e.status === 'acquired' && e.requester.operationId === winner.operationId)?.eventId;
  points.launchAttempt = ledger.find(e => e.action === 'begin-launch' && e.status === 'launch' && e.requester.operationId === winner.operationId)?.eventId;
  const ids = new Set(ledger.map(e => e.eventId));
  assert.equal(ids.size,ledger.length);
  for (const id of Object.values(points).flat()) assert.ok(ids.has(id),'No matching ledger event for ' + id);
  await json(path.join(output,'ledger.json'),ledger);
  const sharedAfterHandoff = await sharedCount();
  assert.equal(sharedAfterHandoff,2);
  return {status:'passed',controllerCommit,repository,resources,winner:keyFor(winner),loser:keyFor(loser),successor:keyFor(loser),
    points,launchCounts:{independent:2,sharedBeforeRestart,sharedAfterRestart,sharedAfterHandoff}};
}

let succeeded = false;
try {
  const report = await trial();
  await json(path.join(output,'report.json'),report);
  console.log(JSON.stringify(report));
  succeeded = true;
} finally {
  await cleanup();
  await Promise.all([json(path.join(output,'cli.json'),cli), json(path.join(output,'transport.json'),await transport().catch(() => []))]);
  if (succeeded) await rm(root,{recursive:true,force:true});
  else console.error('S12 diagnostic workspace:',root);
}
