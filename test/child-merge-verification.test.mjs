import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {issueTaskId} from '../src/domain/issue-task.mjs';
import {normalizeContinuationPlan} from '../src/domain/issue-continuation-plan.mjs';
import {childMergeSummary, verifyChildMerge} from '../src/control/child-merge-verification.mjs';
import {issueContinuationClient} from '../src/control/issue-continuation-client.mjs';
import {communicationCommand} from '../src/control/communication-cli.mjs';
import {communicationService} from '../src/control/communication.mjs';
import {listenCommunication} from '../src/control/communication-http.mjs';
import {grantAccess} from '../src/control/communication-access.mjs';
import {openProjectStore} from '../src/control/project-store.mjs';

const repository = 'example/parent';
const actor = {role: 'agent', session: 'parent-session'};
const threadId = issueTaskId(repository, 77);
const child = issueTaskId(repository, 78);
const id = 'child:verify';
const evidence = {issue: 78, runId: '01a2778b-ef67-73b5-86f6-512059d4ebb9', state: 'ended',
  phase: 'merged', pr: 79, baseBranch: 'release/1', sha: '1'.repeat(40), mergeSha: '2'.repeat(40)};
const step = {id: 'verify', when: 'child-terminal', action: 'verify-merge', phase: 'merged', next: '核对合入',
  childIssue: evidence.issue, childRunId: evidence.runId};
const item = {id, kind: 'child', ready: true, step, evidence};
const pull = {number: 79, state: 'closed', merged: true, merge_commit_sha: evidence.mergeSha,
  body: `<!-- xieshu-v2-pilot ${child} -->`, base: {repo: {full_name: repository}, ref: 'release/1'},
  head: {repo: {full_name: repository}, ref: 'xieshu/' + child, sha: evidence.sha}};

test('健康检查归档后只允许回读同一父单原 Run，失效或不匹配的登记不可用', async () => {
  const binding = {repository, threadId, issue: 77, sessionId: actor.session, continuation: {intakeRunId: 'parent-run'}};
  const archived = {type: 'issueTaskIntake', state: 'done', workflowId: threadId + '-intake',
    onboardPlan: 'plan', address: 'local', runId: 'parent-run', intakeRequest: {coordinationOnly: true}};
  let operation = archived;
  let reads = 0;
  const invoke = issueContinuationClient({get: () => ({onboardPlan: 'plan'}), operation: () => operation},
    {open: async () => { reads++; return {mode: 'closed'}; }});
  assert.equal((await invoke(binding, 'read', {}, actor)).mode, 'closed');
  const denied = {code: 'continuation-not-registered'};
  await assert.rejects(invoke(binding, 'claim', {id}, actor), denied);
  await assert.rejects(invoke(binding, 'result', {id, operationKey: 'key', sequence: 1, outcome: 'completed'}, actor), denied);
  await assert.rejects(invoke({...binding, continuation: undefined}, 'read', {}, actor), denied);
  for (const change of [{discarded: true}, {runId: undefined}, {runId: 'another'}, {onboardPlan: 'other'},
    {intakeRequest: {}}, {state: 'unknown'}, {engineVersion: 'v2'}]) {
    operation = {...archived, ...change};
    await assert.rejects(invoke(binding, 'read', {}, actor), denied);
  }
  assert.equal(reads, 1);
});

test('子单摘要使用登记目标分支，每个完整 SHA 只出现一次，不采纳 PR 正文里的其他文本', () => {
  const text = childMergeSummary(repository, evidence, {...pull, body: pull.body + '\n错误 SHA ' + 'a'.repeat(37)});
  assert.match(text, /子单 #78 .*example\/parent.*PR #79.*release\/1/);
  assert.ok(text.includes(evidence.runId));
  assert.deepEqual(text.match(/[a-f0-9]{32,}/g), [evidence.sha, evidence.mergeSha]);
  for (const change of [{merged: false}, {number: 80}, {base: {...pull.base, ref: 'main'}},
    {head: {...pull.head, sha: '3'.repeat(40)}}, {body: ''}, {merge_commit_sha: evidence.mergeSha.slice(3)}]) {
    assert.throws(() => childMergeSummary(repository, evidence, {...pull, ...change}), /合并回执/);
  }
});

test('专用合入核对只接受 merged 终点，通用核对保留其他终点', () => {
  const normalize = entry => normalizeContinuationPlan({steps: [entry]}, {issue: 77, coordinationOnly: true});
  assert.deepEqual(normalize(step).steps, [step]);
  const failed = {...step, phase: 'reconciliation-required'};
  assert.throws(() => normalize(failed), /merged/);
  assert.equal(normalize({...failed, action: 'verify'}).steps[0].phase, failed.phase);
});

test('暂停、终点未到、错 Run、缺目标分支或非合入核对计划均不认领', async () => {
  for (const [mode, change] of [['paused', {}], ['closed', {}], ['active', {ready: false}],
    ['active', {evidence: {...evidence, runId: 'other'}}], ['active', {evidence: {...evidence, baseBranch: undefined}}],
    ['active', {step: {...step, action: 'verify', next: '核实部署是否已达约定版本'}}],
    ['active', {step: {...step, action: 'deployment'}}], ['active', {step: {...step, action: 'start-issue'}}]]) {
    const client = {continuation: async () => ({mode, items: [{...item, ...change}]})};
    await assert.rejects(verifyChildMerge({client, actor, threadId, repository, id}), /只可核对/);
  }
});

test('结果消息已写入但确认丢失，重试按认领键找回原事件，不用唤醒键也不重发', async () => {
  const claim = {operationKey: 'continuation-original'};
  const events = [];
  const client = {
    continuation: async () => ({mode: 'active', items: [item], wakes: [{operationKey: 'other'}]}),
    changeContinuation: async (thread, action, body) => {
      assert.equal(thread, threadId);
      if (action === 'claim') return {status: events.length ? 'already-claimed' : 'claimed', claim, item, canProceed: true};
      assert.equal(action, 'result');
      assert.deepEqual(body, {id, operationKey: claim.operationKey, sequence: 4, outcome: 'completed'});
      return {status: 'settled', result: body};
    },
    message: async (thread, {operationKey, text}) => {
      assert.equal(thread, threadId);
      assert.equal(operationKey, claim.operationKey);
      events.push({type: 'message.recorded', actor, operationKey, sequence: 4, message: {text}});
      throw new Error('lost reply');
    },
    view: async () => ({events}),
  };
  const run = () => verifyChildMerge({client, actor, threadId, repository, id, request: async () => pull});
  await assert.rejects(run(), /lost reply/);
  assert.equal((await run()).summary, events[0].message.text);
  assert.equal(events.length, 1);
  events[0].message.text = '另有需人工核对的结果';
  await assert.rejects(run(), /已有其他结果/);
});

test('健康检查归档后的普通 V2 子单仅可沿原 Run 只读回看，不可认领或恢复写入', async () => {
  const childBinding = {repository, threadId: child, issue: 78, sessionId: actor.session,
    continuation: {intakeRunId: evidence.runId, sessionId: actor.session}};
  const archived = {type: 'issueTaskIntake', engineVersion: 'v2', state: 'done', workflowId: child + '-intake',
    onboardPlan: 'plan', address: 'local', runId: evidence.runId, intakeRequest: {engineVersion: 'v2'}};
  let operation = archived;
  let reads = 0;
  const invoke = issueContinuationClient({get: () => ({onboardPlan: 'plan'}), operation: () => operation},
    {openV2: async (_reservation, action) => { reads++; assert.equal(action, 'read'); return {mode: 'closed', items: []}; }});
  assert.equal((await invoke(childBinding, 'read', {}, actor)).mode, 'closed');
  const denied = {code: 'continuation-not-registered'};
  await assert.rejects(invoke(childBinding, 'claim', {id}, actor), denied);
  await assert.rejects(invoke(childBinding, 'result', {id, operationKey: 'key', sequence: 1, outcome: 'completed'}, actor), denied);
  await assert.rejects(invoke({...childBinding, continuation: undefined}, 'read', {}, actor), denied);
  for (const change of [{discarded: true}, {runId: undefined}, {runId: 'other-run'}, {onboardPlan: 'other'},
    {intakeRequest: {coordinationOnly: true, engineVersion: 'v2'}}, {intakeRequest: {acceptance: 'read-only', engineVersion: 'v2'}},
    {intakeRequest: {engineVersion: 'v1'}}, {state: 'unknown'}]) {
    operation = {...archived, ...change};
    await assert.rejects(invoke(childBinding, 'read', {}, actor), denied);
  }
  assert.equal(reads, 1);
});

test('父单仅有 verify-merge 待办时 continuation 直接给出与唤醒一致的直连核对命令', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'xieshu-parent-cli-'));
  const statePath = path.join(home, 'registry.sqlite');
  const store = openProjectStore(statePath);
  const session = '11111111-1111-4111-8111-111111111111';
  store.put({profile: {repository}, state: 'active'});
  const service = communicationService(store);
  service.bind({repository, issue: 77, session});
  let current = {mode: 'active', items: [item]};
  const listening = await listenCommunication(service, {port: 0, continuation: async () => current});
  t.after(async () => { await listening.close(); store.close(); await rm(home, {recursive: true, force: true}); });
  const env = {XIESHU_COMMUNICATION_HOME: home, XIESHU_PROJECT_STATE: statePath, ORCA_AGENT_SESSION_ID: session};
  grantAccess(store, {role: 'agent', repository, issue: 77, threadId, session, api: listening.url, env});

  const onlyVerify = await communicationCommand(['continuation', repository, '--issue', '77', '--api', listening.url], {env});
  assert.equal(onlyVerify.instructions.length, 1);
  assert.match(onlyVerify.instructions[0], new RegExp(`XIESHU_PROJECT_STATE='${statePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
  assert.match(onlyVerify.instructions[0], /bin\/project\.mjs' communication continuation-verify /);
  assert.match(onlyVerify.instructions[0], new RegExp(`--api '${listening.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' --item 'child:verify'`));
  assert.doesNotMatch(onlyVerify.instructions[0], /npm --prefix/);

  current = {mode: 'active', items: [item, {id: 'reply:req-1', kind: 'reply', ready: true, step: {id: 'r'}}]};
  const mixed = await communicationCommand(['continuation', repository, '--issue', '77', '--api', listening.url], {env});
  assert.ok(mixed.instructions.some(line => line.includes('continuation-verify')));
  assert.ok(mixed.instructions.some(line => line.includes('continuation-claim')));
  assert.ok(mixed.instructions.every(line => !line.includes('npm --prefix')));
});
