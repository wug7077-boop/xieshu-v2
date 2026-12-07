import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WorkflowNotFoundError } from '@temporalio/client';
import { machineCredential } from '../src/control/communication-access.mjs';
import { issueControllerLocation, issueControllerStarter, startIssueController,
  validateControllerTemporalAddress } from '../src/control/issue-controller.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { registerIssueTask } from '../src/control/run-issue-task.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const repository = 'example/supervision';
const address = '127.0.0.1:1';
const invalidAddress = 'https://127.0.0.1:7233';
const workflowId = issueTaskId(repository, 42);
const validProfile = {repository, baseBranch: 'main', workflow: 'check.yml', job: 'check', allowedPaths: ['README.md']};

function reservationFixture(f, overrides = {}) {
  const stateRoot = path.join(f.root, 'state');
  const binding = {workflowId, issue: 42, repository, baseBranch: 'main', profileDigest: projectDigest(validProfile),
    controllerHost: hostname(), stateRoot};
  const request = {...binding, engineVersion: 'v2', issueTitle: 'fixture', bindTaskConversation: true,
    gateManifest: {manifestDigest: 'fixture-manifest'}};
  const id = workflowId + '-intake';
  const reservation = {id, workflowId: id, type: 'issueTaskIntake', engineVersion: 'v2', address,
    profileDigest: binding.profileDigest, state: 'reserved', managed: {}, runId: 'original-run', intakeRequest: request, ...overrides};
  writeFileSync(f.profile, JSON.stringify(validProfile));
  const store = openProjectStore(f.projectState);
  try {
    store.put({profile: validProfile, state: 'active'});
    store.putOperation(repository, reservation);
  } finally { store.close(); }
  return {binding, reservation, request, id, stateRoot};
}

function signedEdit(contents, edit) {
  const newline = contents.indexOf('\n');
  const owner = contents.slice(0, contents.lastIndexOf(' ', newline));
  const body = edit(contents.slice(newline + 1));
  return owner + ' ' + createHash('sha256').update(body).digest('hex') + '\n' + body;
}

function retainOnlyLegacySupervision(contents) {
  return signedEdit(contents, body => body.split('\n')
    .filter(line => !/^(StartLimitIntervalSec|StartLimitBurst|RestartSteps|RestartMaxDelaySec|RestartPreventExitStatus)=/.test(line))
    .join('\n'));
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-controller-test-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const launcher = path.join(root, 'bin');
  const config = path.join(root, 'config');
  const projectState = path.join(root, 'registry.sqlite');
  const profile = path.join(root, 'profile.json');
  const materialized = path.join(root, 'profile-materialized');
  const calls = path.join(root, 'systemctl.jsonl');
  const unit = path.join(config, 'systemd', 'user', 'xieshu-' + workflowId + '.service');
  const active = path.join(root, 'active');
  const failed = path.join(root, 'failed');
  const cached = path.join(root, 'cached');
  const pendingReload = path.join(root, 'pending-reload');
  for (const dir of [launcher, config]) mkdirSync(dir);
  writeFileSync(path.join(launcher, 'package.json'), '{"type":"commonjs"}');
  symlinkSync(path.join(source, 'src'), path.join(root, 'src'), 'dir');
  copyFileSync(path.join(source, 'bin/xieshu.mjs'), path.join(launcher, 'xieshu.mjs'));
  writeFileSync(path.join(launcher, 'project.mjs'), `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(materialized)}, '');
console.log(${JSON.stringify(profile)});
`);
  writeFileSync(path.join(launcher, 'run-task.mjs'), "console.error('controller launched inside caller'); process.exit(73);");
  writeFileSync(profile, '{}');
  writeFileSync(calls, '');
  const store = openProjectStore(projectState);
  store.put({profile: {repository}, state: 'active'});
  store.close();
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git']);
  const env = {
    ...process.env, PATH: launcher + path.delimiter + process.env.PATH,
    HOME: root, XDG_CONFIG_HOME: config, XIESHU_PROJECT_STATE: projectState, TEMPORAL_ADDRESS: address,
    XIESHU_MANUAL_CONTINUATION: '1', GH_TOKEN: 'fixture-token-that-must-not-be-persisted',
  };
  delete env.XIESHU_STATE_DIR;
  delete env.ORCA_AGENT_SESSION_ID;
  delete env.XIESHU_COMMUNICATION_HOME;
  delete env.XIESHU_DELIVERY_ENGINE;
  delete env.XIESHU_ORCA_COORDINATOR_HANDLE;
  const manager = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const filename = process.env.TEST_SUPERVISOR_FRAGMENT || ${JSON.stringify(unit)};
const cached = ${JSON.stringify(cached)};
const pendingReload = ${JSON.stringify(pendingReload)};
const needReload = () => 'NeedDaemonReload=' + (fs.existsSync(pendingReload) ? 'yes' : 'no');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args.includes('show')) {
  if (process.env.TEST_SUPERVISOR_UNAVAILABLE) process.exit(1);
  if (args.some(arg => /^--property=(FragmentPath|NeedDaemonReload|RestartPreventExitStatus)/.test(arg))) {
    console.log('FragmentPath=' + filename + '\\n' + needReload() + '\\nRestartPreventExitStatus=' +
      (fs.existsSync(filename) && fs.lstatSync(filename).isFile() && fs.readFileSync(filename, 'utf8').includes('RestartPreventExitStatus=78') ? '78' : ''));
    process.exit();
  }
  if (fs.existsSync(${JSON.stringify(active)})) {
    console.log('LoadState=loaded\\nActiveState=active\\nFragmentPath=' + filename);
  } else if (fs.existsSync(filename) || fs.existsSync(cached)) {
    const subState = fs.existsSync(${JSON.stringify(failed)}) ? fs.readFileSync(${JSON.stringify(failed)}, 'utf8') : 'dead';
    const state = subState === 'auto-restart' ? 'activating' : ['failed', 'start-limit-hit'].includes(subState) ? 'failed' : 'inactive';
    console.log('LoadState=loaded\\nActiveState=' + state + '\\nSubState=' + subState + '\\nFragmentPath=' + filename);
  } else {
    console.log('LoadState=not-found\\nActiveState=inactive\\nSubState=dead\\nFragmentPath=');
  }
  console.log(needReload());
} else if (args.includes('stop')) {
  if (process.env.TEST_SUPERVISOR_UPGRADE_AT_STOP) fs.copyFileSync(process.env.TEST_SUPERVISOR_UPGRADE_AT_STOP, filename);
  fs.rmSync(${JSON.stringify(active)}, {force: true});
  fs.rmSync(${JSON.stringify(failed)}, {force: true});
} else if (args.includes('daemon-reload')) {
  if (process.env.TEST_SUPERVISOR_RELOAD_FAILURE) process.exit(1);
  fs.rmSync(cached, {force: true});
  fs.rmSync(pendingReload, {force: true});
} else if (args.includes('reset-failed')) {
  fs.rmSync(${JSON.stringify(failed)});
} else if (args.includes('disable')) {
  if (process.env.TEST_SUPERVISOR_EDIT_AT_DISABLE) fs.writeFileSync(filename, '# manually changed\\n');
} else if (args.includes('enable') && args.includes('--now')) {
  if (fs.existsSync(${JSON.stringify(failed)}) && fs.readFileSync(${JSON.stringify(failed)}, 'utf8') === 'start-limit-hit') process.exit(1);
  if (process.env.TEST_SUPERVISOR_FAIL_START) {
    fs.writeFileSync(${JSON.stringify(failed)}, process.env.TEST_SUPERVISOR_FAIL_START === 'auto-restart' ? 'auto-restart' : 'failed');
    process.exit(1);
  }
  fs.rmSync(${JSON.stringify(failed)}, {force: true});
  if (process.env.TEST_SUPERVISOR_FAST_CLEANUP) {
    fs.unlinkSync(filename);
    process.exit(0);
  }
  const line = fs.readFileSync(filename, 'utf8').split('\\n')
    .find(line => line.startsWith('Environment="XIESHU_COMMUNICATION_HOME='));
  const home = line && JSON.parse(line.slice('Environment='.length)).slice('XIESHU_COMMUNICATION_HOME='.length).replaceAll('%%', '%');
  fs.writeFileSync(${JSON.stringify(active)}, home || '');
  if (process.env.TEST_SUPERVISOR_LOST_REPLY) process.exit(1);
} else {
  console.error('unexpected systemctl operation');
  process.exit(1);
}
`;
  writeFileSync(path.join(launcher, 'systemctl'), manager, {mode: 0o755});
  return {
    run(overrides = {}, args = ['task', '42']) {
      return spawnSync(process.execPath, [path.join(launcher, 'xieshu.mjs'), ...args],
        {cwd: root, env: {...env, ...overrides}, encoding: 'utf8'});
    },
    unit, active, failed, cached, pendingReload, materialized, profile, env,
    calls: () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    projectState, root,
  };
}

const linux = {skip: process.platform !== 'linux'};

function controllerFixture(t) {
  const f = fixture(t);
  const {request, id, stateRoot, reservation} = reservationFixture(f);
  const setup = f.run({XIESHU_STATE_DIR: stateRoot});
  assert.equal(setup.status, 0, setup.stderr);
  const unit = path.basename(f.unit);
  const preload = path.join(f.root, 'controller-fixture.mjs');
  const trace = path.join(f.root, 'controller.log');
  // Keep the CLI, registry and unit files real. Substitute the host's cgroup,
  // Temporal responses and the systemd manager already provided by fixture().
  writeFileSync(preload, `
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const require = createRequire(${JSON.stringify(path.join(source, 'package.json'))});
const { Connection, WorkflowClient, WorkflowNotFoundError } = require('@temporalio/client');
const { NativeConnection, Worker } = require('@temporalio/worker');
const input = JSON.parse(process.env.TEST_CONTROLLER_INPUT);
const record = entry => appendFileSync(${JSON.stringify(trace)}, entry + '\\n');
const { mkdir, readFile, open, rename } = fs;
const fragment = process.env.TEST_SUPERVISOR_FRAGMENT || ${JSON.stringify(f.unit)};
let unitReads = 0;
fs.mkdir = async (filename, ...args) => {
  if (input.stateMkdirError && filename === ${JSON.stringify(stateRoot)}) {
    throw Object.assign(new Error('state directory fixture error'), {code: input.stateMkdirError});
  }
  return mkdir(filename, ...args);
};
fs.readFile = (filename, ...args) => filename === '/proc/self/cgroup'
  ? Promise.resolve(input.cgroup) : readFile(filename, ...args);
fs.open = async (filename, ...args) => {
  const handle = await open(filename, ...args);
  if (input.editAfterRecheck && filename === fragment && ++unitReads === 3) {
    writeFileSync(fragment + '.edit', '# replaced while reading\\n');
    renameSync(fragment + '.edit', fragment);
  }
  return handle;
};
fs.rename = async (from, to) => {
  if (input.directoryAtCleanupRename && from === fragment && to.endsWith('.tmp')) {
    renameSync(fragment, fragment + '.original');
    mkdirSync(fragment);
    writeFileSync(fragment + '/keep', 'replacement directory');
  }
  return rename(from, to);
};
syncBuiltinESMExports();
const connect = Connection.connect.bind(Connection);
Connection.connect = async options => {
  record('connect');
  if (input.realConnection) return connect(options);
  if (input.offline) throw new Error('Temporal fixture unavailable');
  if (input.replaceBeforeCleanup) {
    const archive = fragment + '.original';
    renameSync(fragment, archive);
    if (input.replaceBeforeCleanup === 'symlink') symlinkSync(archive, fragment);
    else execFileSync('mkfifo', [fragment]);
  }
  return {close: async () => {}};
};
WorkflowClient.prototype.getHandle = function(workflowId, runId) {
  return {workflowId,
    async describe() {
      record('describe ' + workflowId);
      if (input.missing || workflowId !== ${JSON.stringify(id)}) throw new WorkflowNotFoundError('fixture Run missing', workflowId);
      if (input.pinnedDescribeMissing && runId) throw new WorkflowNotFoundError('fixture Run expired before the Worker', workflowId, runId);
      return {runId: 'original-run', status: {name: input.status}};
    },
    async fetchHistory() {
      record('history');
      if (input.historyMissing) throw new WorkflowNotFoundError('fixture Run expired after describe', workflowId, runId);
      if (input.historyGrpcStatus) throw Object.assign(new Error('Temporal history gRPC fixture error'), {
        code: input.historyGrpcStatus, details: 'fixture status', metadata: {},
      });
      if (input.historyUnavailable) throw new Error('Temporal history fixture unavailable');
      return {events: [{workflowExecutionStartedEventAttributes: {
        workflowType: {name: input.workflowType}, taskQueue: {name: 'xieshu-v2-' + workflowId},
        originalExecutionRunId: 'original-run', input: {payloads: [{data: Buffer.from(JSON.stringify(input.request))}]},
      }}]};
    },
    async result(options) {
      record('result ' + options?.followRuns);
      if (input.terminalResultMissing) throw new WorkflowNotFoundError('fixture Run expired before terminal observation', workflowId, runId);
      if (input.status !== 'COMPLETED') throw new Error('original Run ended with ' + input.status);
      return {phase: 'closed'};
    },
  };
};
WorkflowClient.prototype.start = async function() { record('start'); throw new Error('unexpected second parent Run'); };
NativeConnection.connect = async () => {
  record('native-connect');
  return {close: async () => {}};
};
Worker.create = async () => {
  record('worker');
  return {runUntil: async () => { throw new Error(input.workerFailure || 'unexpected Worker'); }};
};
`);
  return {...f, request, reservation, unitName: unit,
    worker(input = {}, {args = ['42', f.profile, unit], env = {}, script = 'issue-task-controller.mjs'} = {}) {
      const offset = f.calls().length;
      writeFileSync(trace, '');
      const result = spawnSync(process.execPath, ['--import', preload, path.join(source, 'bin', script), ...args], {
        cwd: f.root, encoding: 'utf8', timeout: 15_000,
        env: {...f.env, XIESHU_STATE_DIR: stateRoot, XIESHU_ISSUE_CONTROLLER_STARTER: 'null', ...env,
          TEST_CONTROLLER_INPUT: JSON.stringify({request, workflowType: 'deliveryCoreV2', status: 'COMPLETED',
            cgroup: '0::/user.slice/user@' + process.getuid() + '.service/app.slice/' + unit + '\n', ...input})},
      });
      return {...result, calls: f.calls().slice(offset), trace: readFileSync(trace, 'utf8').trim()};
    },
  };
}

function assertStopped(result, unit, message) {
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, message);
  assert.deepEqual(result.calls.find(args => args.includes('disable')), ['--user', 'disable', '--no-reload', '--', unit]);
  assert.ok(!result.calls.some(args => args.includes('stop')), '78 must reach systemd as a failed exit');
  assert.doesNotMatch(result.trace, /^(start|worker)$/m);
}

test('the worker recovers the original session recorded by its controller', () => {
  const origin = {sessionId: '00000000-0000-4000-8000-000000000042', workspaceIdentity: 'fixture-worktree'};
  assert.deepEqual(issueControllerStarter(JSON.stringify(origin)), origin);
  assert.equal(issueControllerStarter('null'), null);
  assert.throws(() => issueControllerStarter('{"sessionId":"fake"}'), /原发起会话无效/);
});

test('registered task installs an independent persistent controller before reaching the worker entry', linux, t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.unit, 'xieshu-' + workflowId + '.service');
  assert.equal(receipt.workflowId, workflowId);
  const spec = readFileSync(f.unit, 'utf8');
  assert.match(spec, /\[Unit\][^[]*\nStartLimitIntervalSec=600\nStartLimitBurst=6\n/);
  assert.match(spec, /\[Service\][^[]*\nRestart=on-failure\nRestartSec=10s\nRestartSteps=4\nRestartMaxDelaySec=120s\nRestartPreventExitStatus=78\n/);
  assert.match(spec, /^WantedBy=default\.target$/m);
  assert.match(spec, /bin\/issue-task-controller\.mjs/);
  assert.doesNotMatch(spec, /fixture-token|ORCA_AGENT_SESSION_SPAWN_TOKEN/);
  assert.doesNotMatch(spec, /XIESHU_DELIVERY_ENGINE/);
  assert.equal(f.calls().filter(args => args.includes('enable')).length, 1);
});

test('controller address validation accepts hosts with or without an explicit port', () => {
  for (const host of ['localhost', 'temporal.example:7233', '127.0.0.1', '[::1]', '[::ffff:192.0.2.1]:7233']) {
    assert.doesNotThrow(() => validateControllerTemporalAddress(host));
  }
});

test('task rejects an invalid Temporal address before signing a unit and accepts the corrected retry', linux, t => {
  const f = fixture(t);
  for (const address of [invalidAddress, 'localhost:bad', 'localhost:65536', 'localhost:0', '[:::1]:7233', 'localhost\n']) {
    const result = f.run({TEMPORAL_ADDRESS: address});
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /TEMPORAL_ADDRESS.*无效/);
    assert.deepEqual(f.calls(), []);
    assert.throws(() => readFileSync(f.unit), {code: 'ENOENT'});
  }
  const corrected = f.run({TEMPORAL_ADDRESS: '[::1]:7233'});
  assert.equal(corrected.status, 0, corrected.stderr);
  assert.equal(JSON.parse(corrected.stdout).temporalAddress, '[::1]:7233');
  assert.match(readFileSync(f.unit, 'utf8'), /^Environment="TEMPORAL_ADDRESS=\[::1\]:7233"$/m);
});

test('a retained reservation with an expired Run cannot start a second parent', async t => {
  const f = fixture(t);
  const {binding, reservation} = reservationFixture(f);
  const starts = [];
  const client = {workflow: {
    getHandle: id => ({describe: async () => { throw new WorkflowNotFoundError('expired fixture Run', id); }}),
    start: async (...args) => {
      starts.push(args);
      throw new Error('fixture caught an unexpected second start');
    },
  }};
  await assert.rejects(registerIssueTask(client, binding, validProfile,
    {filename: f.projectState, address, engineVersion: 'v2', readIssue: () => assert.fail('must retain the original reservation')}),
  /查无原 Run.*original-run/);
  assert.deepEqual(starts, []);
  const store = openProjectStore(f.projectState, {readOnly: true});
  try { assert.equal(store.operation(repository, reservation.id).runId, 'original-run'); }
  finally { store.close(); }
  const writable = openProjectStore(f.projectState);
  try {
    writable.putOperation(repository, {...reservation, runId: undefined,
      intakeRequest: {...reservation.intakeRequest, pathPolicyDigest: 'invalid'}});
  } finally { writable.close(); }
  await assert.rejects(registerIssueTask(client, binding, validProfile, {filename: f.projectState, address, engineVersion: 'v2'}),
    /路径门禁与原登记版本不符/);
  assert.deepEqual(starts, []);
});

test('a Run recorded during another starter’s Temporal lookup is adopted', async t => {
  const f = fixture(t);
  const {binding, request, reservation, id} = reservationFixture(f, {runId: undefined});
  const runId = 'concurrent-run';
  const lookups = [];
  const client = {workflow: {
    getHandle(workflowId, pinnedRunId) {
      assert.equal(workflowId, id);
      return {workflowId, async describe() {
        assert.equal(pinnedRunId, undefined);
        lookups.push(workflowId);
        if (lookups.length === 1) {
          const store = openProjectStore(f.projectState);
          try { store.putOperation(repository, {...reservation, runId}); }
          finally { store.close(); }
          throw new WorkflowNotFoundError('fixture lookup captured before the other starter', workflowId);
        }
        return {runId};
      }, async fetchHistory() {
        assert.equal(pinnedRunId, runId);
        return {events: [{workflowExecutionStartedEventAttributes: {
          workflowType: {name: 'deliveryCoreV2'}, taskQueue: {name: 'xieshu-v2-' + id},
          originalExecutionRunId: runId, input: {payloads: [{data: Buffer.from(JSON.stringify(request))}]},
        }}]};
      }};
    },
    start: () => assert.fail('a recorded Run must be adopted without another start'),
  }};
  const adopted = await registerIssueTask(client, binding, validProfile, {
    filename: f.projectState, address, engineVersion: 'v2', readIssue: () => assert.fail('must retain the original reservation'),
  });
  assert.deepEqual(lookups, [id, id]);
  assert.equal(adopted.resumed, true);
  assert.equal(adopted.runId, runId);
});

test('registration refuses a different stored profile digest before the first start', async t => {
  const f = fixture(t);
  const {binding} = reservationFixture(f, {runId: undefined, profileDigest: 'different'});
  const client = {workflow: {
    getHandle: id => ({describe: async () => { throw new WorkflowNotFoundError('fixture Run missing', id); }}),
    start: () => assert.fail('a conflicting reservation must not start a Run'),
  }};
  await assert.rejects(registerIssueTask(client, binding, validProfile, {filename: f.projectState, address, engineVersion: 'v2',
    readIssue: () => assert.fail('must retain the original reservation')}), /工单预留的项目清单摘要与原登记输入不符/);
});

test('legacy inactive and failed units upgrade the manager fragment and reset a tripped fuse', linux, t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  rmSync(f.active);
  const original = readFileSync(f.unit, 'utf8');
  const dir = path.join(f.root, 'manager-fragment');
  mkdirSync(dir);
  const filename = path.join(dir, path.basename(f.unit));
  renameSync(f.unit, filename);
  for (const failed of [false, true]) {
    writeFileSync(filename, retainOnlyLegacySupervision(original));
    if (failed) writeFileSync(f.failed, 'start-limit-hit');
    const offset = f.calls().length;
    const retry = f.run({TEST_SUPERVISOR_FRAGMENT: filename});
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(readFileSync(filename, 'utf8'), original);
    assert.throws(() => readFileSync(f.unit), {code: 'ENOENT'});
    assert.deepEqual(f.calls().slice(offset).map(args => args[1]),
      ['show', 'daemon-reload', ...(failed ? ['reset-failed'] : []), 'enable', 'show']);
    assert.ok(f.calls().at(-2).includes(filename));
    rmSync(f.active);
  }
});

test('manual recovery adopts an auto-restart supervision upgrade that races with stop', linux, t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  rmSync(f.active);
  const original = readFileSync(f.unit, 'utf8');
  const upgraded = path.join(f.root, 'service-upgraded');
  writeFileSync(upgraded, original);
  writeFileSync(f.unit, retainOnlyLegacySupervision(original));
  writeFileSync(f.failed, 'auto-restart');
  const offset = f.calls().length;
  const retry = f.run({TEST_SUPERVISOR_UPGRADE_AT_STOP: upgraded});
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).controller, 'active');
  assert.equal(readFileSync(f.unit, 'utf8'), original);
  assert.deepEqual(f.calls().slice(offset).map(args => args[1]), ['show', 'stop', 'daemon-reload', 'enable', 'show']);
});

test('the launcher reloads a removed inactive fragment and accepts fast self-cleanup', linux, t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  rmSync(f.active);
  rmSync(f.unit);
  writeFileSync(f.cached, '');
  const offset = f.calls().length;
  const retry = f.run({TEST_SUPERVISOR_FAST_CLEANUP: '1'});
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).controller, 'inactive');
  assert.deepEqual(f.calls().slice(offset).map(args => args[1]), ['show', 'daemon-reload', 'show', 'enable', 'show']);
});

test('manual recovery reloads an already-upgraded fragment still waiting to auto-restart', linux, t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  rmSync(f.active);
  const upgraded = readFileSync(f.unit, 'utf8');
  writeFileSync(f.failed, 'auto-restart');
  writeFileSync(f.pendingReload, '');
  const offset = f.calls().length;
  const receipt = f.run();
  assert.equal(receipt.status, 0, receipt.stderr);
  assert.equal(JSON.parse(receipt.stdout).controller, 'activating');
  assert.deepEqual(f.calls().slice(offset).map(call => call[1]), ['show', 'daemon-reload']);
  assert.throws(() => readFileSync(f.pendingReload), {code:'ENOENT'});
  assert.equal(readFileSync(f.failed, 'utf8'), 'auto-restart');
  assert.equal(readFileSync(f.unit, 'utf8'), upgraded);
});

test('the controller stops a legacy unit by its actual cgroup and manager fragment', linux, t => {
  const f = controllerFixture(t);
  const original = readFileSync(f.unit, 'utf8');
  const dir = path.join(f.root, 'loaded');
  mkdirSync(dir);
  const fragment = path.join(dir, f.unitName);
  writeFileSync(fragment, retainOnlyLegacySupervision(original));
  const otherUnit = 'xieshu-issue-42-' + '0'.repeat(24) + '.service';
  const mismatch = f.worker({}, {env: {TEST_SUPERVISOR_FRAGMENT: fragment}, args: ['42', f.profile, otherUnit]});
  assertStopped(mismatch, f.unitName, /参数与 .*实际单元不符/);
  assert.deepEqual(mismatch.calls.map(args => args[1]), ['show', 'disable', 'daemon-reload', 'show']);
  assert.ok(mismatch.calls.every(args => !args.includes(otherUnit)));
  assert.equal(readFileSync(fragment, 'utf8'), original);
  assert.equal(readFileSync(f.unit, 'utf8'), original);
  const foreign = f.worker({cgroup: '0::/user.slice/user@1000.service/app.slice/other.scope\n'});
  assert.equal(foreign.status, 78, foreign.stderr);
  assert.deepEqual(foreign.calls, []);
});

test('permanent startup and registration errors use exit 78 without starting a Run', linux, t => {
  const f = controllerFixture(t);
  const invalidRegistry = path.join(f.root, 'invalid.sqlite');
  const invalidProfile = path.join(f.root, 'profile.fifo');
  writeFileSync(invalidRegistry, 'not sqlite');
  execFileSync('mkfifo', [invalidProfile]);
  for (const [input, options, message] of [
    [{}, {args: []}, /登记参数无效/],
    [{}, {env: {XIESHU_ISSUE_CONTROLLER_STARTER: undefined}}, /缺少发起会话配置/],
    [{}, {env: {XIESHU_ISSUE_CONTROLLER_STARTER: '{'}}, /原发起会话无效/],
    [{}, {args: ['42', f.profile + '.missing', f.unitName]}, /项目清单缺失或无效/],
    [{}, {args: ['42', invalidRegistry, f.unitName]}, /项目清单缺失或无效/],
    [{}, {args: ['42', invalidProfile, f.unitName]}, /项目清单缺失或无效/],
    [{}, {env: {XIESHU_PROJECT_STATE: undefined}}, /受管项目登记库/],
    [{}, {env: {XIESHU_DELIVERY_ENGINE: 'v1'}}, /V1 交付引擎已退场/],
    [{workflowType: 'issueTaskIntake'}, {}, /V1 交付引擎已退场.*original-run/],
    [{missing: true}, {}, /查无原 Run.*original-run/],
    [{request: {...f.request, stateRoot: f.root}}, {}, /工单已登记/],
  ]) {
    const result = f.worker(input, options);
    assertStopped(result, f.unitName, message);
    assert.match(readFileSync(f.unit, 'utf8'), /^RestartPreventExitStatus=78$/m);
  }
  const validRegistry = f.projectState + '.original';
  renameSync(f.projectState, validRegistry);
  try {
    writeFileSync(f.projectState, 'not sqlite');
    assertStopped(f.worker(), f.unitName, /登记库无法打开或无效/);
  } finally { renameSync(validRegistry, f.projectState); }
  const store = openProjectStore(f.projectState);
  try { store.putOperation(repository, {...f.reservation, managed: {pathPolicy: {mode: 'strict', digest: 'other'}}}); }
  finally { store.close(); }
  assertStopped(f.worker(), f.unitName, /路径门禁与原登记版本不符/);
  const legacy = openProjectStore(f.projectState);
  try { legacy.putOperation(repository, {...f.reservation, engineVersion: 'v1'}); }
  finally { legacy.close(); }
  const rejected = f.worker();
  assertStopped(rejected, f.unitName, /V1 交付引擎已退场.*original-run/);
  assert.equal(rejected.trace, '');
});

test('a controller stops on a retired intake reservation with no engine marker or snapshot', linux, t => {
  const f = controllerFixture(t);
  const original = readFileSync(f.unit, 'utf8');
  writeFileSync(f.unit, retainOnlyLegacySupervision(original));
  const store = openProjectStore(f.projectState);
  try {
    store.putOperation(repository, {...f.reservation, engineVersion: undefined, intakeRequest: undefined, runId: undefined});
    const result = f.worker({missing: true});
    assertStopped(result, f.unitName, /V1 交付引擎已退场.*新工单/);
    assert.equal(readFileSync(f.unit, 'utf8'), original);
    const retained = store.operation(repository, f.reservation.id);
    assert.equal(retained.intakeRequest, undefined);
    assert.equal(retained.runId, undefined);
  } finally { store.close(); }
});

test('a Run that expires after verified history stops before polling or observing the terminal result', linux, t => {
  const f = controllerFixture(t);
  const unit = readFileSync(f.unit, 'utf8');
  const {engineVersion, ...original} = f.request;
  const store = openProjectStore(f.projectState);
  try {
    for (const [workflowType, request] of [
      ['deliveryCoreV2', f.request],
      ['issueCoordination', {...original, coordinationOnly: true}],
      ['readOnlyAcceptance', {...original, acceptance: 'read-only'}],
    ]) {
      store.putOperation(repository, {...f.reservation, engineVersion: request.engineVersion, intakeRequest: request});
      for (const missing of [{pinnedDescribeMissing: true}, {terminalResultMissing: true}]) {
        const result = f.worker({workflowType, request, ...missing});
        assertStopped(result, f.unitName, /查无原 Run.*original-run/);
        assert.match(result.trace, /^history\ndescribe /m);
        assert.doesNotMatch(result.trace, /native-connect/);
        assert.equal(readFileSync(f.unit, 'utf8'), unit);
        assert.equal(store.operation(repository, f.reservation.id).runId, 'original-run');
      }
    }
  } finally { store.close(); }
});

test('a legacy unit signed with an invalid Temporal address stops before connecting', linux, t => {
  const f = controllerFixture(t);
  const stateRoot = f.request.stateRoot;
  const owner = issueControllerLocation(workflowId, {registry: f.projectState, address: invalidAddress, stateRoot}).owner;
  const original = retainOnlyLegacySupervision(readFileSync(f.unit, 'utf8'));
  const installed = signedEdit(original, body => body.replace('TEMPORAL_ADDRESS=' + address, 'TEMPORAL_ADDRESS=' + invalidAddress))
    .replace(/^# Managed by Xieshu: [a-f0-9]+/, owner);
  writeFileSync(f.unit, installed);
  const store = openProjectStore(f.projectState);
  try { store.putOperation(repository, {...f.reservation, address: invalidAddress}); }
  finally { store.close(); }

  const result = f.worker({realConnection: true}, {env: {TEMPORAL_ADDRESS: invalidAddress}});
  assertStopped(result, f.unitName, /TEMPORAL_ADDRESS.*无效/);
  assert.equal(result.trace, '');
  const persisted = readFileSync(f.unit, 'utf8');
  assert.equal(retainOnlyLegacySupervision(persisted), installed);
  assert.match(persisted, /^RestartPreventExitStatus=78$/m);
});

test('transient errors keep exit 1 and backfill supervision without disabling the unit', linux, t => {
  const f = controllerFixture(t);
  const original = readFileSync(f.unit, 'utf8');
  for (const [input, message] of [
    [{stateMkdirError: 'ENOSPC'}, /state directory fixture error/],
    [{offline: true}, /Temporal fixture unavailable/],
    [{historyUnavailable: true}, /Temporal history fixture unavailable/],
    [{historyGrpcStatus: 14}, /Temporal history gRPC fixture error/],
    [{status: 'RUNNING', workerFailure: '4330 fixture temporarily unavailable'}, /4330 fixture temporarily unavailable/],
  ]) {
    writeFileSync(f.unit, retainOnlyLegacySupervision(original));
    const result = f.worker(input);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.deepEqual(result.calls.map(args => args[1]), ['show', 'show', 'daemon-reload']);
    assert.equal(readFileSync(f.unit, 'utf8'), original);
  }
});

test('a managed service refuses a mismatched reservation before starting Temporal', linux, t => {
  const f = controllerFixture(t);
  const registry = openProjectStore(f.projectState);
  try {
    for (const [mismatch, diagnostic] of [
      [{workflowId: 'unrelated-intake'}, /工单登记与当前仓库或任务不符/],
      [{state: 'done'}, /原 v2 工单 Run 与预留不符/],
      [{profileDigest: 'different'}, /工单预留的项目清单摘要与原登记输入不符/],
    ]) {
      registry.putOperation(repository, {...f.reservation, ...mismatch, runId: undefined});
      assertStopped(f.worker({missing: true}), f.unitName, diagnostic);
    }
  } finally { registry.close(); }
});

test('a managed V2 reservation with a lost startup snapshot stops without rereading the Issue', linux, t => {
  const f = controllerFixture(t);
  const reads = path.join(f.root, 'issue-reads');
  const observed = {number: 42, state: 'open', html_url: 'https://github.com/' + repository + '/issues/42',
    title: 'Current Issue', body: '## 目标\n恢复启动\n## 范围\n工单控制服务\n## 验收条件\nAC1: 重入成功'};
  writeFileSync(path.join(f.root, 'bin', 'gh'), `#!${process.execPath}\n` +
    `require('node:fs').appendFileSync(${JSON.stringify(reads)}, 'read\\n');\n` +
    `console.log(${JSON.stringify(JSON.stringify(observed))});\n`, {mode: 0o700});
  const policy = bindWorktreeScope(repository, workflowId, ['README.md']);
  const store = openProjectStore(f.projectState);
  try {
    for (const intakeRequest of [undefined, null]) {
      const damaged = {...f.reservation, managed: {pathPolicy: policy}, runId: undefined, intakeRequest};
      store.putOperation(repository, damaged);
      const result = f.worker({missing: true});
      assertStopped(result, f.unitName, /受管 V2 工单预留缺少有效的冻结启动输入/);
      assert.equal(result.trace, '');
      assert.throws(() => readFileSync(reads), {code: 'ENOENT'});
      const retained = store.operation(repository, damaged.id);
      assert.equal(retained.intakeRequest, intakeRequest);
      assert.equal(retained.runId, undefined);
      assert.deepEqual(retained.managed, damaged.managed);
    }
  } finally { store.close(); }
});

test('V2 admission refuses to recover a reservation that loses its snapshot during project checks', async t => {
  const f = fixture(t);
  const store = openProjectStore(f.projectState);
  const id = workflowId + '-intake';
  const binding = {workflowId, issue: 42, repository, baseBranch: 'main', profileDigest: projectDigest(validProfile),
    controllerHost: hostname(), stateRoot: path.join(f.root, 'state')};
  const damaged = {id, workflowId: id, type: 'issueTaskIntake', engineVersion: 'v2', address,
    profileDigest: binding.profileDigest, state: 'reserved', managed: {pathPolicy: bindWorktreeScope(repository, workflowId, ['README.md'])}};
  const client = {workflow: {
    getHandle: workflow => ({describe: async () => { throw new WorkflowNotFoundError('fixture Run missing', workflow); }}),
    start: () => assert.fail('a damaged V2 reservation must never reach Temporal start'),
  }};
  let reads = 0;
  try {
    store.put({profile: validProfile, state: 'active'});
    await assert.rejects(registerIssueTask(client, binding, validProfile, {
      filename: f.projectState, address,
      readIssue: async () => { reads++; return {observed: {title: 'Current Issue'}}; },
      health: async () => { store.putOperation(repository, damaged); return {checks: []}; },
    }), /受管 V2 工单预留缺少有效的冻结启动输入/);
    assert.equal(reads, 1);
    assert.equal(store.operation(repository, id).intakeRequest, undefined);
  } finally { store.close(); }
});

test('a managed service requires a complete frozen path policy before starting V2', linux, t => {
  const f = controllerFixture(t);
  const noModePolicy = bindPathPolicy(repository, workflowId, {rules: [], exceptions: []});
  const store = openProjectStore(f.projectState);
  try {
    for (const [managed, intakeRequest] of [
      [{}, f.request],
      [{pathPolicy: noModePolicy}, {...f.request, pathPolicyDigest: noModePolicy.digest}],
    ]) {
      store.putOperation(repository, {...f.reservation, managed, intakeRequest, runId: undefined});
      assertStopped(f.worker({missing: true}), f.unitName, /受管 V2 工单缺少冻结的路径门禁/);
      const retained = store.operation(repository, f.reservation.id);
      assert.equal(retained.runId, undefined);
      assert.deepEqual(retained.intakeRequest, intakeRequest);
    }
  } finally { store.close(); }
});

test('a recorded Run that expires after describe stops the controller without a second start', linux, t => {
  const f = controllerFixture(t);
  const original = readFileSync(f.unit, 'utf8');
  for (const missing of [{historyMissing: true}, {historyGrpcStatus: 5}]) {
    writeFileSync(f.unit, retainOnlyLegacySupervision(original));
    const result = f.worker(missing);
    assertStopped(result, f.unitName, /查无原 Run.*original-run/);
    assert.match(result.trace, /^describe [^\n]+\nhistory$/m);
    assert.equal(readFileSync(f.unit, 'utf8'), original);
  }

  const store = openProjectStore(f.projectState);
  try {
    assert.equal(store.operation(repository, f.reservation.id).runId, 'original-run');
    store.putOperation(repository, {...f.reservation, runId: undefined});
  } finally { store.close(); }
  const unrecorded = f.worker({historyMissing: true});
  assert.equal(unrecorded.status, 1, unrecorded.stderr);
  assert.match(unrecorded.stderr, /fixture Run expired after describe/);
  assert.ok(!unrecorded.calls.some(args => args.includes('disable')));
  assert.doesNotMatch(unrecorded.trace, /^(start|worker)$/m);
});

test('a managed service refuses effective registry, Temporal and state overrides before connecting', linux, t => {
  const f = controllerFixture(t);
  const alternateRegistry = path.join(f.root, 'alternate.sqlite');
  const registry = openProjectStore(alternateRegistry);
  try { registry.put({profile: validProfile, state: 'active'}); }
  finally { registry.close(); }
  const installed = readFileSync(f.unit, 'utf8');
  const redirected = {XIESHU_PROJECT_STATE: alternateRegistry, TEMPORAL_ADDRESS: '127.0.0.1:2'};
  for (const env of [redirected, {XIESHU_STATE_DIR: path.join(f.root, 'alternate-state')}]) {
    writeFileSync(f.unit, retainOnlyLegacySupervision(installed));
    const result = f.worker({offline: true}, {env});
    assertStopped(result, f.unitName, /原单元.*绑定不符/);
    assert.equal(result.trace, '');
    assert.equal(readFileSync(f.unit, 'utf8'), installed);
  }
  const readback = openProjectStore(alternateRegistry, {readOnly:true});
  try { assert.deepEqual(readback.operations(repository), []); }
  finally { readback.close(); }
});

test('a managed service refuses changed path policy contents despite matching stored digests', linux, t => {
  const f = controllerFixture(t);
  const policy = bindWorktreeScope(repository, workflowId, ['README.md']);
  const request = {...f.request, pathPolicyDigest: policy.digest, pathMode: policy.mode};
  const registry = openProjectStore(f.projectState);
  try {
    for (const pathPolicy of [{...policy, allowlist: ['different.md']}, {...policy, rules: null}]) {
      registry.putOperation(repository, {...f.reservation, runId: undefined, intakeRequest: request, managed: {pathPolicy}});
      assertStopped(f.worker({missing: true}), f.unitName, /工单路径门禁与原登记版本不符/);
    }
  } finally { registry.close(); }
});

test('a managed service stops on damaged JSON in the registered project or reservation', linux, t => {
  const f = controllerFixture(t);
  // Keep the effective registry path pinned and replace only the disposable database contents.
  rmSync(f.projectState);
  for (const table of ['projects', 'operations']) {
    const db = new DatabaseSync(f.projectState);
    try {
      db.exec(`
        CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE operations(repository TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(repository,id));
      `);
      db.prepare('INSERT INTO projects VALUES (?, ?)').run(repository, table === 'projects'
        ? '{' : JSON.stringify({profile: validProfile, state: 'active'}));
      db.prepare('INSERT INTO operations VALUES (?, ?, ?)').run(repository, f.reservation.id, table === 'operations'
        ? '{' : JSON.stringify(f.reservation));
    } finally { db.close(); }
    const result = f.worker();
    assertStopped(result, f.unitName, /工单登记库.*无效/);
    assert.equal(result.trace, '', 'the corrupt local row must be rejected before connecting to Temporal');
    rmSync(f.projectState);
  }
});

test('a managed service validates the decoded project profile before connecting', linux, t => {
  const f = controllerFixture(t);
  const store = openProjectStore(f.projectState);
  try { store.putOperation(repository, {...f.reservation, runId: undefined}); }
  finally { store.close(); }
  const db = new DatabaseSync(f.projectState);
  try {
    const update = db.prepare("UPDATE projects SET data=json_set(data, '$.profile', json(?)) WHERE repository=?");
    for (const [profile, diagnostic] of [
      [null, /工单登记库中的项目清单无效/],
      [{...validProfile, allowedPaths: false}, /工单登记库中的项目清单无效/],
      [{...validProfile, repository: 'example/other'}, /工单登记库中的项目清单与当前仓库不符/],
    ]) {
      update.run(JSON.stringify(profile), repository);
      const result = f.worker({missing: true});
      assertStopped(result, f.unitName, diagnostic);
      assert.equal(result.trace, '');
    }
  } finally { db.close(); }
});

test('terminal V2 runs synchronize observations and clean the actual unit without polling a Worker', linux, t => {
  const f = controllerFixture(t);
  const registry = openProjectStore(f.projectState);
  try {
    registry.putCommunicationThread({threadId: workflowId, repository, issue: 42, sessionId: '00000000-0000-4000-8000-000000000042'});
  } finally { registry.close(); }
  const contents = readFileSync(f.unit, 'utf8');
  const dir = path.join(f.root, 'loaded');
  mkdirSync(dir);
  const fragment = path.join(dir, f.unitName);
  for (const status of ['COMPLETED', 'CANCELLED', 'TERMINATED', 'FAILED', 'TIMED_OUT']) {
    writeFileSync(fragment, contents);
    const result = f.worker({status}, {env: {TEST_SUPERVISOR_FRAGMENT: fragment}});
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.trace, /native-connect|worker|start/);
    if (status === 'COMPLETED') assert.match(result.trace, /result false/);
    else assert.match(result.stdout, new RegExp('"engineStatus":"' + status + '"'));
    assert.deepEqual(result.calls.map(args => args[1]), ['show', 'show', 'disable', 'daemon-reload']);
    assert.deepEqual(result.calls[2], ['--user', 'disable', '--no-reload', '--', f.unitName]);
    assert.throws(() => readFileSync(fragment), {code: 'ENOENT'});
    assert.equal(readFileSync(f.unit, 'utf8'), contents);
  }
  const store = openProjectStore(f.projectState, {readOnly: true});
  try {
    assert.equal(store.threadDriveSnapshot(workflowId).terminal, 'closed');
    const event = store.latestTransitionEvent(workflowId, 'original-run');
    assert.equal(event.kind, 'delivery.terminal-observed');
    assert.equal(event.payload.continuation.mode, 'closed');
  } finally { store.close(); }
});

test('controller stops before Temporal when the configured state directory is a file', linux, t => {
  const f = controllerFixture(t);
  const unit = readFileSync(f.unit, 'utf8');
  writeFileSync(f.request.stateRoot, 'not a directory');
  const result = f.worker();
  assertStopped(result, f.unitName, /工单状态目录配置无效/);
  assert.equal(result.trace, '');
  assert.equal(readFileSync(f.request.stateRoot, 'utf8'), 'not a directory');
  assert.equal(readFileSync(f.unit, 'utf8'), unit);
});

test('controller rejects a changed frozen input before continuing or observing a non-delivery Run', linux, t => {
  const f = controllerFixture(t);
  const contents = readFileSync(f.unit, 'utf8');
  const {engineVersion, ...original} = f.request;
  for (const [workflowType, mode] of [
    ['issueCoordination', {coordinationOnly: true}],
    ['readOnlyAcceptance', {acceptance: 'read-only'}],
  ]) {
    const request = {...original, ...mode};
    const store = openProjectStore(f.projectState);
    try {
      store.putOperation(repository, {...f.reservation, engineVersion: undefined,
        intakeRequest: {...request, baseBranch: 'different-main'}});
      store.putCommunicationThread({threadId: workflowId, repository, issue: 42, sessionId: '00000000-0000-4000-8000-000000000042'});
    } finally { store.close(); }
    for (const status of ['RUNNING', 'TERMINATED']) {
      const result = f.worker({request, workflowType, status});
      assertStopped(result, f.unitName, /工单 Run 的启动输入与原预留不符/);
      assert.doesNotMatch(result.trace, /native-connect|result/);
      assert.equal(readFileSync(f.unit, 'utf8'), contents);
      const observed = openProjectStore(f.projectState, {readOnly: true});
      try { assert.ok(!observed.threadDriveSnapshot(workflowId)); }
      finally { observed.close(); }
    }
  }
});

test('terminal non-delivery runs synchronize with distinct foreground and controller exit codes', linux, t => {
  const f = controllerFixture(t);
  const contents = readFileSync(f.unit, 'utf8');
  for (const [workflowType, mode, args] of [
    ['issueCoordination', {coordinationOnly: true}, ['--coordinate', '42', f.profile]],
    ['readOnlyAcceptance', {acceptance: 'read-only'}, ['--issue', '42', f.profile, '--accept', 'read-only']],
  ]) {
    const {engineVersion, ...original} = f.request;
    const request = {...original, ...mode};
    const store = openProjectStore(f.projectState);
    try {
      store.putOperation(repository, {...f.reservation, engineVersion: undefined, intakeRequest: request});
      store.putCommunicationThread({threadId: workflowId, repository, issue: 42, sessionId: '00000000-0000-4000-8000-000000000042'});
    } finally { store.close(); }
    for (const controlled of [false, true]) {
      for (const [status, phase] of [
        ['COMPLETED', 'closed'], ['CANCELLED', 'cancelled'], ['TERMINATED', 'cancelled'],
        ['FAILED', 'failed'], ['TIMED_OUT', 'timed_out'],
      ]) {
        if (controlled) writeFileSync(f.unit, contents);
        const result = f.worker({request, workflowType, status}, controlled ? {} : {
          script: 'run-task.mjs', args, env: {XIESHU_ISSUE_CONTROLLER_STARTER: undefined},
        });
        const foregroundFailure = !controlled && status !== 'COMPLETED';
        assert.equal(result.status, foregroundFailure ? 1 : 0, result.stderr);
        if (foregroundFailure) assert.match(result.stderr, new RegExp('original Run ended with ' + status));
        if (status === 'COMPLETED' || foregroundFailure) assert.match(result.trace, /result false/);
        else assert.doesNotMatch(result.trace, /result/);
        assert.doesNotMatch(result.trace, /native-connect|worker|start/);
        if (controlled) {
          assert.deepEqual(result.calls.map(call => call[1]), ['show', 'show', 'disable', 'daemon-reload']);
          assert.throws(() => readFileSync(f.unit), {code: 'ENOENT'});
        } else assert.deepEqual(result.calls, []);
        const observed = openProjectStore(f.projectState, {readOnly: true});
        try { assert.equal(observed.threadDriveSnapshot(workflowId).terminal, phase); }
        finally { observed.close(); }
      }
    }
  }
});

test('successful cleanup preserves manual edits, symlinks and FIFOs', linux, t => {
  const f = controllerFixture(t);
  const original = readFileSync(f.unit, 'utf8');
  for (const [input, env, expected] of [
    [{}, {TEST_SUPERVISOR_EDIT_AT_DISABLE: '1'}, '# manually changed\n'],
    [{editAfterRecheck: true}, {}, '# replaced while reading\n'],
  ]) {
    writeFileSync(f.unit, original);
    const result = f.worker(input, {env});
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /完工清理.*(配置已变化|已有不同的登记配置)/);
    assert.equal(readFileSync(f.unit, 'utf8'), expected);
    assert.deepEqual(result.calls.map(args => args[1]), ['show', 'show', 'disable']);
  }
  for (const replacement of ['symlink', 'fifo']) {
    writeFileSync(f.unit, original);
    const result = f.worker({replaceBeforeCleanup: replacement});
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, replacement === 'fifo' ? /配置不是普通文件/ : /完工清理/);
    assert.equal(readFileSync(f.unit + '.original', 'utf8'), original);
    assert.deepEqual(result.calls.map(args => args[1]), ['show', 'show']);
    rmSync(f.unit);
  }
});

test('completed controller preserves a directory swapped in at the final cleanup rename', linux, t => {
  const f = controllerFixture(t);
  const original = readFileSync(f.unit, 'utf8');
  const result = f.worker({directoryAtCleanupRename: true});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /完工清理跳过/);
  assert.equal(readFileSync(path.join(f.unit, 'keep'), 'utf8'), 'replacement directory');
  assert.equal(readFileSync(f.unit + '.original', 'utf8'), original);
  assert.ok(!readdirSync(path.dirname(f.unit)).some(filename => filename.endsWith('.tmp')));
  assert.deepEqual(result.calls.map(args => args[1]), ['show', 'show', 'disable']);
});

test('managed launcher and controller reject retired and unknown engines before starting a service', linux, async t => {
  const f = fixture(t);
  const invalid = f.run({XIESHU_DELIVERY_ENGINE: 'v99'});
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /不支持的交付引擎版本：v99（仅支持 v2）/);
  const retired = f.run({XIESHU_DELIVERY_ENGINE: 'v1'});
  assert.equal(retired.status, 1);
  assert.match(retired.stderr, /V1 交付引擎已退场.*deliveryCoreV2/);
  await assert.rejects(startIssueController({repository, issue: 42, root: f.root, profile: f.profile,
    registry: f.projectState, env: {...f.env, XIESHU_DELIVERY_ENGINE: 'v1'},
  }, {run: () => assert.fail('retired engine must not reach systemctl')}), /V1 交付引擎已退场/);
  assert.throws(() => readFileSync(f.materialized), {code: 'ENOENT'});
  assert.deepEqual(f.calls(), []);
  const v2 = f.run({XIESHU_DELIVERY_ENGINE: 'v2'});
  assert.equal(v2.status, 0, v2.stderr);
  assert.doesNotMatch(readFileSync(f.unit, 'utf8'), /XIESHU_DELIVERY_ENGINE/);
});

test('recovery removes a persisted v1 switch from a controller with no registered Run', linux, t => {
  const f = fixture(t);
  const initial = f.run({TEST_SUPERVISOR_FAIL_START: 'auto-restart'});
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(JSON.parse(initial.stdout).controller, 'activating');
  const original = readFileSync(f.unit, 'utf8');
  const newline = original.indexOf('\n');
  const owner = original.slice(0, original.lastIndexOf(' ', newline));
  const body = original.slice(newline + 1).replace('[Service]\n', '[Service]\nEnvironment="XIESHU_DELIVERY_ENGINE=v1"\n');
  const digest = createHash('sha256').update(body).digest('hex');
  writeFileSync(f.unit, owner + ' ' + digest + '\n' + body);
  const offset = f.calls().length;
  const retry = f.run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).controller, 'active');
  assert.deepEqual(f.calls().slice(offset).map(args => args[1]), ['show', 'stop', 'daemon-reload', 'enable', 'show']);
  assert.equal(readFileSync(f.unit, 'utf8'), original);
});

test('managed task reports a retired registration before materializing a profile', linux, t => {
  const f = fixture(t);
  const store = openProjectStore(f.projectState);
  const id = workflowId + '-intake';
  try {
    store.putOperation(repository, {id, workflowId: id, type: 'issueTaskIntake', address, runId: 'original',
      intakeRequest: {workflowId, issue: 42, stateRoot: path.join(f.root, 'original-state')}});
  } finally { store.close(); }
  const retry = f.run();
  assert.equal(retry.status, 1, retry.stderr);
  assert.match(retry.stderr, /V1 交付引擎已退场.*original.*新工单/);
  assert.throws(() => readFileSync(f.materialized), {code: 'ENOENT'});
  assert.deepEqual(f.calls(), []);
});

test('foreground CLIs reject retired forms before opening a Temporal connection', () => {
  const env = {...process.env, TEMPORAL_ADDRESS: ''};
  delete env.XIESHU_DELIVERY_ENGINE;
  const run = (script, args, overrides) => spawnSync(process.execPath, [path.join(source, 'bin', script), ...args],
    {env: {...env, ...overrides}, encoding: 'utf8'});
  const positional = run('run-task.mjs', ['task-id', 'old-receipt.json']);
  assert.equal(positional.status, 1);
  assert.match(positional.stderr, /V1 位置参数开工已退场.*--issue.*--slices.*--publish-slices.*--coordinate/);
  const flagged = run('run-task.mjs', ['--issue', '42'], {XIESHU_DELIVERY_ENGINE: 'v1'});
  assert.equal(flagged.status, 1);
  assert.match(flagged.stderr, /V1 交付引擎已退场.*deliveryCoreV2/);
  const retiredDeliveryCommands = [
    ['worker'], ['start'], ['stop-base-sync', 'fixture-run'],
    ...['reconcile-feedback', 'reconcile-publication', 'reconcile-merge'].map(command => [command, 'fixture-run', 'a'.repeat(40)]),
    ...['candidate', 'ci'].map(kind => ['event', 'fixture-run', kind, '{}']),
  ];
  for (const args of retiredDeliveryCommands) {
    const retired = run('delivery.mjs', args);
    assert.equal(retired.status, 1);
    assert.equal(retired.stdout, '');
    assert.match(retired.stderr, new RegExp(`V1 交付子命令 ${args[0]} 已退场.*deliveryCoreV2.*get 与 approve`));
  }
  for (const args of [['get', 'fixture-run'], ['approve', 'fixture-run', '{}']]) {
    const active = run('delivery.mjs', args);
    assert.equal(active.status, 1);
    assert.match(active.stderr, /Set TEMPORAL_ADDRESS/);
  }
});

test('the service retains the original Orca chat identity even in manual continuation mode', linux, t => {
  const f = fixture(t);
  const original = '00000000-0000-4000-8000-000000000042';
  const other = '00000000-0000-4000-8000-000000000043';
  const launched = f.run({ORCA_AGENT_SESSION_ID: original, ORCA_AGENT_SESSION_SPAWN_TOKEN: 'fixture-spawn-token'});
  assert.equal(launched.status, 0, launched.stderr);
  const spec = readFileSync(f.unit, 'utf8');
  assert.ok(spec.includes('Environment="ORCA_AGENT_SESSION_ID=' + original + '"'));
  assert.ok(spec.includes('Environment="XIESHU_ISSUE_CONTROLLER_STARTER=null"'));
  assert.doesNotMatch(spec, /fixture-spawn-token/);
  const resumed = f.run({ORCA_AGENT_SESSION_ID: other});
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFileSync(f.unit, 'utf8'), spec);
});

test('the service omits malformed Orca chat identity', linux, t => {
  const f = fixture(t);
  const result = f.run({ORCA_AGENT_SESSION_ID: 'invalid'});
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(readFileSync(f.unit, 'utf8'), /ORCA_AGENT_SESSION_ID/);
});

test('#309 the controller unit forwards the configured Orca coordinator handle', linux, t => {
  const f = fixture(t);
  const result = f.run({XIESHU_ORCA_COORDINATOR_HANDLE: 'term_service-309', ORCA_TERMINAL_HANDLE: 'term_launcher'});
  assert.equal(result.status, 0, result.stderr);
  const spec = readFileSync(f.unit, 'utf8');
  assert.match(spec, /Environment="XIESHU_ORCA_COORDINATOR_HANDLE=term_service-309"/);
  assert.doesNotMatch(spec, /ORCA_TERMINAL_HANDLE|term_launcher/);
});

test('the same task retains its first controller configuration and rejects a different Temporal address', linux, t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const spec = readFileSync(f.unit, 'utf8');
  const repeat = f.run({XIESHU_ORCA_AGENT: 'codex'});
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(JSON.parse(repeat.stdout).controller, 'active');
  assert.equal(readFileSync(f.unit, 'utf8'), spec);
  const different = f.run({TEMPORAL_ADDRESS: '127.0.0.1:2'});
  assert.equal(different.status, 1);
  assert.match(different.stderr, /控制服务.*配置/);
  assert.equal(f.calls().filter(args => args.includes('enable')).length, 1);
});

test('the launcher rereads an uncertain start and stops before starting on an unavailable manager', linux, t => {
  const f = fixture(t);
  const blocked = f.run({TEST_SUPERVISOR_UNAVAILABLE: '1'});
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /systemd 用户服务管理器/);
  assert.throws(() => readFileSync(f.unit), {code: 'ENOENT'});
  const uncertain = f.run({TEST_SUPERVISOR_LOST_REPLY: '1'});
  assert.equal(uncertain.status, 0, uncertain.stderr);
  assert.equal(JSON.parse(uncertain.stdout).controller, 'active');
  assert.equal(f.calls().filter(args => args.includes('enable')).length, 1);
});

test('a V2 reservation supplies the original state directory for adoption', linux, t => {
  const f = fixture(t);
  const store = openProjectStore(f.projectState);
  const id = workflowId + '-intake';
  try {
    store.putOperation(repository, {id, workflowId: id, type: 'issueTaskIntake', address, engineVersion: 'v2',
      intakeRequest: {stateRoot: path.join(f.root, 'original-state')}});
  } finally { store.close(); }
  const launched = f.run();
  assert.equal(launched.status, 0, launched.stderr);
  assert.match(readFileSync(f.unit, 'utf8'), /XIESHU_STATE_DIR=.*original-state/);
});

test('task uses the registered Temporal default, and a reserved task uses its original address and approval path', linux, t => {
  const f = fixture(t);
  const noOverride = {TEMPORAL_ADDRESS: ''};
  const missing = f.run(noOverride);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /project -- temporal-address example\/supervision/);
  assert.deepEqual(f.calls(), []);

  const configure = (...args) => spawnSync(process.execPath,
    [path.join(source, 'bin/project.mjs'), 'temporal-address', repository, ...args],
    {env: {...process.env, XIESHU_PROJECT_STATE: f.projectState}, encoding: 'utf8'});
  const roundTrip = configure(address);
  assert.equal(roundTrip.status, 0, roundTrip.stderr);
  assert.equal(JSON.parse(configure().stdout).temporalAddress, address);
  assert.equal(configure('https://example.org:7233').status, 1);
  assert.equal(JSON.parse(configure().stdout).temporalAddress, address);

  const started = f.run(noOverride);
  assert.equal(started.status, 0, started.stderr);
  const receipt = JSON.parse(started.stdout);
  assert.equal(receipt.temporalAddress, address);
  assert.equal(receipt.approvalFile, path.join(receipt.stateRoot, workflowId, 'approval.json'));
  assert.match(readFileSync(f.unit, 'utf8'), /TEMPORAL_ADDRESS=127\.0\.0\.1:1"/);

  const id = workflowId + '-intake';
  const store = openProjectStore(f.projectState);
  try {
    store.putOperation(repository, {id, workflowId: id, repository, type: 'issueTaskIntake', address, engineVersion: 'v2',
      intakeRequest: {workflowId, issue: 42, stateRoot: receipt.stateRoot}});
  } finally { store.close(); }
  assert.equal(configure('127.0.0.1:2').status, 0);
  const resumed = f.run(noOverride);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).temporalAddress, address);
  const pathReceipt = f.run({XIESHU_STATE_DIR: '/unrelated'}, ['approval-path', '42']);
  assert.equal(pathReceipt.status, 0, pathReceipt.stderr);
  assert.equal(pathReceipt.stdout.trim(), receipt.approvalFile);
  assert.equal(f.run(noOverride, ['approval-path', '43']).status, 1);
  const rejected = f.run({TEMPORAL_ADDRESS: '127.0.0.1:2'});
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /原登记的 Temporal 地址/);
  assert.equal(f.calls().filter(args => args.includes('enable')).length, 1);
});

test('a detached controller installs its issue-scoped credential and only forwards the configured directory', linux, t => {
  const f = fixture(t);
  const directory = path.join(f.root, 'communication');
  const args = {XIESHU_COMMUNICATION_HOME: directory, XIESHU_MANUAL_CONTINUATION: '0',
    ORCA_AGENT_SESSION_ID: '', ORCA_TERMINAL_HANDLE: '', ORCA_WORKTREE_ID: ''};
  const launched = f.run(args);
  assert.equal(launched.status, 0, launched.stderr);
  const spec = readFileSync(f.unit, 'utf8');
  const file = path.join(directory, 'controllers', workflowId, 'controller.json');
  const credential = JSON.parse(readFileSync(file));
  assert.ok(spec.includes('Environment="XIESHU_COMMUNICATION_HOME=' + directory + '"'));
  assert.equal(spec.includes(credential.token), false);
  assert.equal(f.run(args).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file)), credential);
  assert.equal(readFileSync(f.unit, 'utf8'), spec);
});

test('#309 a manual-continuation controller provisions and restores its discovery credential', linux, t => {
  const f = fixture(t);
  const directory = path.join(f.root, 'manual "100%"');
  const api = 'http://127.0.0.1:4331';
  const settings = {XIESHU_COMMUNICATION_HOME: directory, XIESHU_COMMUNICATION_API: api};
  const first = f.run(settings);
  assert.equal(first.status, 0, first.stderr);
  const unit = readFileSync(f.unit, 'utf8');
  assert.match(unit, /XIESHU_MANUAL_CONTINUATION=1/);
  const file = path.join(directory, 'controllers', workflowId, 'controller.json');
  assert.equal(JSON.parse(readFileSync(file)).api, api);
  rmSync(file);
  const relaunched = f.run();
  assert.equal(relaunched.status, 0, relaunched.stderr);
  assert.equal(JSON.parse(readFileSync(file)).api, api);
  assert.equal(readFileSync(f.unit, 'utf8'), unit);
});

test('upgrading an existing controller adopts a custom credential home on active and inactive units', linux, t => {
  const f = fixture(t);
  const env = {HOME: f.root, XIESHU_MANUAL_CONTINUATION: '0',
    ORCA_AGENT_SESSION_ID: '', ORCA_TERMINAL_HANDLE: '', ORCA_WORKTREE_ID: ''};
  const first = f.run(env);
  assert.equal(first.status, 0, first.stderr);
  const original = readFileSync(f.unit, 'utf8');
  assert.doesNotMatch(original, /XIESHU_COMMUNICATION_HOME/);

  for (const [index, name] of ['custom "100%"', 'relocated'].entries()) {
    if (index === 1) rmSync(f.active);
    const directory = path.join(f.root, name);
    const settings = {...env, XIESHU_COMMUNICATION_HOME: directory};
    const upgrade = f.run(settings);
    assert.equal(upgrade.status, 0, upgrade.stderr);
    const serviceHome = readFileSync(f.active, 'utf8');
    assert.equal(serviceHome, directory);
    const credential = machineCredential('controller', workflowId, {XIESHU_COMMUNICATION_HOME: serviceHome});
    assert.match(credential.token, /^[a-f0-9]{64}$/);
    const updated = readFileSync(f.unit, 'utf8');
    const retainedLines = spec => spec.split('\n').slice(1).filter(line => !line.startsWith('Environment="XIESHU_COMMUNICATION_HOME='));
    assert.deepEqual(retainedLines(updated), retainedLines(original));
    assert.equal(updated.includes(credential.token), false);
    assert.doesNotMatch(updated, /GH_TOKEN|fixture-token|SPAWN_TOKEN/);
    const calls = f.calls().length;
    assert.equal(f.run(settings).status, 0);
    assert.deepEqual(f.calls().slice(calls).map(args => args[1]), ['show']);
    assert.equal(readFileSync(f.unit, 'utf8'), updated);
    assert.deepEqual(machineCredential('controller', workflowId, settings), credential);
  }
});

test('a retry reloads the upgraded configuration after an interrupted controller restart', linux, t => {
  const f = fixture(t);
  const directory = path.join(f.root, 'custom');
  assert.equal(f.run().status, 0);
  const failed = f.run({XIESHU_COMMUNICATION_HOME: directory, TEST_SUPERVISOR_RELOAD_FAILURE: '1'});
  assert.equal(failed.status, 1);
  const installed = readFileSync(f.unit, 'utf8');
  const offset = f.calls().length;
  const retried = f.run({XIESHU_COMMUNICATION_HOME: directory});
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(f.calls().slice(offset).map(args => args[1]), ['show', 'daemon-reload', 'enable', 'show']);
  assert.equal(readFileSync(f.unit, 'utf8'), installed);
  assert.equal(readFileSync(f.active, 'utf8'), directory);
});
