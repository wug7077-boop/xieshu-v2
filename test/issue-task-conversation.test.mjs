import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { issueTaskId } from '../src/domain/issue-task.mjs';
import { planIssueWorktree } from '../src/agents/issue-worktree.mjs';
import { communicationCommand } from '../src/control/communication-cli.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { resolveIssueWorktreePlan } from '../src/control/run-issue-task.mjs';

const REPO = 'acme/demo';
const WORKFLOW = issueTaskId(REPO, 14);
const OWNER = '44444444-4444-4444-8444-444444444444';
const baseSha = '1'.repeat(40);
const repo = { id: 'repo-1', kind: 'git', path: '/sources/demo',
  gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' } };
const project = { repository: REPO, baseBranch: 'main', workflow: 'checks.yml', job: 'tests', allowedPaths: ['src/sum.mjs'] };

function fakeRun() {
  return async (executable, args, cwd) => {
    if (executable === 'git' && args[0] === 'remote' && cwd === repo.path) return 'git@github.com:acme/demo.git';
    if (executable === 'git' && args[0] === 'rev-parse' && cwd === repo.path) return baseSha;
    if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: [repo] } });
    throw new Error('unexpected command ' + executable + ' ' + args.join(' '));
  };
}

function deps(stateFile) {
  const run = fakeRun();
  return { stateFile, readTitle: async () => '中文标题', readConfig: async () => ({enableDisplayName: false, enableGitHooks: false}),
    planWorktree: input => planIssueWorktree(input, { run }) };
}

test('launch brief follows the thread owner: the original main session reads it, the worker relays its report', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-task-conversation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(stateFile);
  try {
    store.put({ profile: { repository: REPO }, state: 'active' });
    store.putCommunicationThread({ threadId: WORKFLOW, repository: REPO, issue: 14, task: null,
      sessionId: OWNER, boundAt: '2026-11-28T00:00:00.000Z', readSequence: 0 });
  } finally {
    store.close();
  }
  const request = { repository: REPO, issue: 14, workflowId: WORKFLOW, baseBranch: 'main', issueTitle: '中文标题',
    bindTaskConversation: true, startupContinuation: { starter: { sessionId: OWNER } } };

  // 线程已绑定原主会话：提示不要求交付 Worker 访问任务对话，进展写进收尾报告并由原主会话转述。
  const relayed = await resolveIssueWorktreePlan(request, project, undefined, deps(stateFile));
  assert.doesNotMatch(relayed.prompt, /communication (show|message)/);
  assert.match(relayed.prompt, new RegExp(`原主会话 ${OWNER}`));
  assert.match(relayed.prompt, /写进收尾报告/);
  assert.match(relayed.prompt, /请由其或控制端转述/);

  // 没有已绑定的主会话、也没有可接续的发起会话：交付 Worker 自己承接线程，按原有命令办理。
  const freshFile = path.join(dir, 'fresh.sqlite');
  const fresh = openProjectStore(freshFile);
  fresh.put({profile: project, state: 'active'});
  fresh.close();
  const worker = await resolveIssueWorktreePlan({ ...request, startupContinuation: {} }, project, undefined, deps(freshFile));
  assert.match(worker.prompt, /communication show acme\/demo --issue 14/);
  assert.match(worker.prompt, /communication message acme\/demo --issue 14/);
  assert.match(worker.prompt, /再核对一次/);
});

test('a failed source baseline check leaves the starter available for another issue', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-owner-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const filename = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({profile: project, state: 'active'});
  const options = deps(filename);
  const request = {repository: REPO, issue: 14, workflowId: WORKFLOW, baseBranch: 'main',
    bindTaskConversation: true, startupContinuation: {starter: {sessionId: OWNER}}};
  const run = fakeRun();
  await assert.rejects(resolveIssueWorktreePlan(request, project, undefined, {...options,
    planWorktree: input => planIssueWorktree(input, {run: (bin, args, cwd) =>
      args[0] === 'rev-parse' ? '' : run(bin, args, cwd)})}), /完整基准提交/);
  assert.equal(store.communicationThreadBySession(OWNER), null);
  const winner = {...request, issue: 15, workflowId: issueTaskId(REPO, 15)};
  for (let retry = 0; retry < 2; retry++) {
    const plan = await resolveIssueWorktreePlan(winner, project, undefined, options);
    assert.ok(plan.prompt.includes('原主会话 ' + OWNER));
  }
  const other = await resolveIssueWorktreePlan(request, project, undefined, options);
  assert.match(other.prompt, /communication show/);
  assert.equal(store.communicationThreadBySession(OWNER).threadId, winner.workflowId);
  assert.equal(store.communicationEvents(winner.workflowId).length, 0);
});

test('concurrent issues sharing a starter keep the original owner and launch briefs on retry', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-concurrent-owner-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const filename = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({profile: project, state: 'active'});
  const requests = [14, 15].map(issue => ({repository: REPO, issue, workflowId: issueTaskId(REPO, issue),
    baseBranch: 'main', bindTaskConversation: true, startupContinuation: {starter: {sessionId: OWNER}}}));
  const resolve = request => resolveIssueWorktreePlan(request, project, undefined, deps(filename));
  const plans = await Promise.all(requests.map(resolve));
  const owner = store.communicationThreadBySession(OWNER);
  assert.ok(owner);
  assert.ok(requests.some(request => request.workflowId === owner.threadId));
  for (const [index, request] of requests.entries()) {
    const {prompt} = plans[index];
    if (request.workflowId === owner.threadId) {
      assert.ok(prompt.includes('原主会话 ' + OWNER));
      assert.match(prompt, /收尾报告[\s\S]*转述/);
      assert.doesNotMatch(prompt, /communication (show|message)/);
    } else {
      assert.equal(store.communicationThread(request.workflowId), null);
      assert.ok(prompt.includes('communication show acme/demo --issue ' + request.issue));
      assert.ok(prompt.includes('communication message acme/demo --issue ' + request.issue));
    }
  }
  // The original session becomes available between planning and launch.
  store.putCommunicationThread({...owner, sessionId: '55555555-5555-4555-8555-555555555555'});
  const delivery = requests.find(request => request.workflowId !== owner.threadId);
  assert.match((await resolve(delivery)).prompt, /communication show/);
  store.putCommunicationThread(owner);
  const [second, first] = await Promise.all([resolve(requests[1]), resolve(requests[0])]);
  const brief = plan => plan.prompt.replaceAll(plan.operationId, '<operationId>');
  assert.deepEqual([first, second].map(brief), plans.map(brief));
  assert.equal(store.communicationThreadBySession(OWNER).threadId, owner.threadId);
});

test('a missing machine credential names the relay owner instead of inviting retries', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-task-conversation-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ORCA_AGENT_SESSION_ID: '55555555-5555-4555-8555-555555555555', XIESHU_COMMUNICATION_HOME: dir };
  await assert.rejects(communicationCommand(['show', REPO, '--issue', '14'], { env }),
    /尚未获得沟通授权[\s\S]*请勿反复重试[\s\S]*收尾报告[\s\S]*转述/);
});
