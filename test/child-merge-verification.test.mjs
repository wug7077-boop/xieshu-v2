import test from 'node:test';
import assert from 'node:assert/strict';
import {issueTaskId} from '../src/domain/issue-task.mjs';
import {normalizeContinuationPlan} from '../src/domain/issue-continuation-plan.mjs';
import {childMergeSummary, verifyChildMerge} from '../src/control/child-merge-verification.mjs';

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
