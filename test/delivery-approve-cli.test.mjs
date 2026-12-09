import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId, taskApprovalFile } from '../src/domain/issue-task.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const issue = 17;
const approval = {repository: 'example/approved', pr: 42, sha: 'a'.repeat(40),
  decisionId: 'operator-decision-42', source: 'operator'};
const taskId = issueTaskId(approval.repository, issue);
const intakeId = taskId + '-intake';
const record = {action: 'merge', workflowId: taskId, ...approval};

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-delivery-approve-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const ledger = path.join(dir, 'temporal.jsonl');
  const registry = path.join(dir, 'registry.sqlite');
  const preload = path.join(dir, 'temporal-stub.mjs');
  writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    const sdk = ${JSON.stringify(`
      import { appendFileSync } from 'node:fs';
      const log = (...call) => appendFileSync(process.env.TEMPORAL_LEDGER, JSON.stringify(call) + '\\n');
      export const Connection = {async connect({address}) {
        log('connect', address);
        return {async close() {}};
      }};
      export class Client {
        workflow = {getHandle: id => ({
          async executeUpdate(name, options) {
            log('update', id, name, options.args);
            return {status: 'accepted'};
          }
        })};
      }
    `)};
    registerHooks({resolve(specifier, context, nextResolve) {
      if (specifier === '@temporalio/client') {
        return {url: 'data:text/javascript,' + encodeURIComponent(sdk), shortCircuit: true};
      }
      return nextResolve(specifier, context);
    }});
  `);
  writeFileSync(ledger, '');
  const env = {...process.env, NODE_OPTIONS: '--import=' + JSON.stringify(preload),
    TEMPORAL_ADDRESS: '127.0.0.1:1', TEMPORAL_LEDGER: ledger, XIESHU_PROJECT_STATE: registry};
  delete env.PILOT_APPROVAL_FILE;
  function approve({id = intakeId, decision = approval, flags = [], approvalFile} = {}) {
    const result = spawnSync('npm', ['run', '--silent', 'delivery', '--', 'approve', id, JSON.stringify(decision), ...flags],
      {cwd: root, env: {...env, ...(approvalFile && {PILOT_APPROVAL_FILE: approvalFile})}, encoding: 'utf8', timeout: 10_000});
    assert.ifError(result.error);
    return result;
  }
  return {dir, registry, approve, calls: () => readFileSync(ledger, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)};
}

function rejected(result, expectedPath) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes(expectedPath), result.stderr);
  for (const key of Object.keys(record)) assert.ok(result.stderr.includes(`"${key}"`), result.stderr);
}

test('显式批准文件缺失、不合法或七项绑定任一失配时，CLI 在连接 Temporal 前拒绝', t => {
  const fixture = setup(t);
  const file = path.join(fixture.dir, 'requested approval.json');
  const args = {flags: ['--approval-file', file]};
  rejected(fixture.approve(args), file);
  writeFileSync(file, '{');
  rejected(fixture.approve(args), file);
  for (const [field, value] of Object.entries(record)) {
    writeFileSync(file, JSON.stringify({...record, [field]: typeof value === 'number' ? String(value) : value + '-other'}));
    rejected(fixture.approve(args), file);
  }
  assert.deepEqual(fixture.calls(), []);
});

test('批准文件严格匹配时提交原 Update，显式路径覆盖环境路径', t => {
  const fixture = setup(t);
  const file = path.join(fixture.dir, 'approval.json');
  writeFileSync(file, JSON.stringify(record));
  const result = fixture.approve({flags: ['--approval-file', file], approvalFile: path.join(fixture.dir, 'missing.json')});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {workflowId: intakeId, result: {status: 'accepted'}});
  assert.deepEqual(fixture.calls(), [
    ['connect', '127.0.0.1:1'], ['update', intakeId, 'approve', [approval]],
  ]);
});

test('非 intake 交付通过环境变量定位文件，并要求提交与原件匹配的 source', t => {
  const fixture = setup(t);
  const id = 'slice-delivery';
  const file = path.join(fixture.dir, 'approval.json');
  const args = {id, approvalFile: file};
  rejected(fixture.approve(args), file);
  writeFileSync(file, JSON.stringify({...record, workflowId: id}));
  const {source, ...decision} = approval;
  rejected(fixture.approve({...args, decision}), file);
  assert.deepEqual(fixture.calls(), []);
  const result = fixture.approve(args);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fixture.calls().at(-1), ['update', id, 'approve', [approval]]);
});

test('受管单 PR 从原登记定位批准文件，校验前后登记库内容一致', t => {
  const fixture = setup(t);
  const stateRoot = path.join(fixture.dir, 'recorded-state');
  const store = openProjectStore(fixture.registry);
  try {
    store.putOperation(approval.repository, {id: intakeId, workflowId: intakeId, type: 'issueTaskIntake',
      repository: approval.repository, intakeRequest: {workflowId: taskId, issue, stateRoot}});
  } finally {
    store.close();
  }
  const before = readFileSync(fixture.registry);
  const file = taskApprovalFile(stateRoot, taskId);
  rejected(fixture.approve(), file);
  assert.deepEqual(fixture.calls(), []);
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, JSON.stringify(record));
  const result = fixture.approve();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fixture.calls().at(-1), ['update', intakeId, 'approve', [approval]]);
  assert.deepEqual(readFileSync(fixture.registry), before);
});
