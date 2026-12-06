import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { machineCredential } from '../src/control/communication-access.mjs';
import { issueControllerStarter, startIssueController } from '../src/control/issue-controller.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const repository = 'example/supervision';
const address = '127.0.0.1:1';
const workflowId = issueTaskId(repository, 42);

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
  for (const dir of [launcher, config]) mkdirSync(dir);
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
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args.includes('show')) {
  if (process.env.TEST_SUPERVISOR_UNAVAILABLE) process.exit(1);
  if (fs.existsSync(${JSON.stringify(active)})) {
    console.log('LoadState=loaded\\nActiveState=active\\nFragmentPath=' + ${JSON.stringify(unit)});
  } else if (fs.existsSync(${JSON.stringify(unit)})) {
    const subState = fs.existsSync(${JSON.stringify(failed)}) ? fs.readFileSync(${JSON.stringify(failed)}, 'utf8') : 'dead';
    const state = subState === 'auto-restart' ? 'activating' : subState === 'failed' ? 'failed' : 'inactive';
    console.log('LoadState=loaded\\nActiveState=' + state + '\\nSubState=' + subState + '\\nFragmentPath=' + ${JSON.stringify(unit)});
  } else {
    console.log('LoadState=not-found\\nActiveState=inactive\\nSubState=dead\\nFragmentPath=');
  }
} else if (args.includes('stop')) {
  fs.rmSync(${JSON.stringify(active)}, {force: true});
  fs.rmSync(${JSON.stringify(failed)}, {force: true});
} else if (args.includes('daemon-reload')) {
  if (process.env.TEST_SUPERVISOR_RELOAD_FAILURE) process.exit(1);
} else if (args.includes('enable') && args.includes('--now')) {
  if (process.env.TEST_SUPERVISOR_FAIL_START) {
    fs.writeFileSync(${JSON.stringify(failed)}, process.env.TEST_SUPERVISOR_FAIL_START === 'auto-restart' ? 'auto-restart' : 'failed');
    process.exit(1);
  }
  fs.rmSync(${JSON.stringify(failed)}, {force: true});
  const line = fs.readFileSync(${JSON.stringify(unit)}, 'utf8').split('\\n')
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
    unit, active, materialized, profile, env,
    calls: () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    projectState, root,
  };
}

const linux = {skip: process.platform !== 'linux'};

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
  assert.match(spec, /^Restart=on-failure$/m);
  assert.match(spec, /^WantedBy=default\.target$/m);
  assert.match(spec, /bin\/issue-task-controller\.mjs/);
  assert.doesNotMatch(spec, /fixture-token|ORCA_AGENT_SESSION_SPAWN_TOKEN/);
  assert.doesNotMatch(spec, /XIESHU_DELIVERY_ENGINE/);
  assert.equal(f.calls().filter(args => args.includes('enable')).length, 1);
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
