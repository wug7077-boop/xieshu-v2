import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { planIssueWorktree } from '../src/agents/issue-worktree.mjs';
import { setAgentProfile } from '../src/control/agent-profiles.mjs';
import { issueReviewMaxRounds } from '../src/control/config-read.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { registerIssueTask, resolveIssueWorktreePlan } from '../src/control/run-issue-task.mjs';
import {
  DEFAULT_MAX_REVIEW_ROUNDS, MIN_MAX_REVIEW_ROUNDS, MAX_MAX_REVIEW_ROUNDS, isValidMaxReviewRounds, normalizeMaxReviewRounds,
} from '../src/domain/issue-review.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { projectDigest } from '../src/domain/project.mjs';
import { setSetting } from './fixtures/config-settings.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const projectCli = path.join(root, 'bin/project.mjs');

test('resolveIssueWorktreePlan reads current config for new runs without mutating earlier plans', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-config-intake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const previousState = process.env.XIESHU_PROJECT_STATE;
  process.env.XIESHU_PROJECT_STATE = statePath;
  t.after(() => {
    if (previousState === undefined) delete process.env.XIESHU_PROJECT_STATE;
    else process.env.XIESHU_PROJECT_STATE = previousState;
  });

  const repo = {
    id: 'repo-1',
    kind: 'git',
    path: '/sources/demo',
    gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' },
  };
  const baseSha = '1'.repeat(40);
  const run = async (executable, args, cwd) => {
    const [group, action] = args;
    if (executable === 'git' && group === 'remote' && cwd === repo.path) return 'git@github.com:acme/demo.git';
    if (executable === 'git' && group === 'rev-parse' && cwd === repo.path) return baseSha;
    if (group === 'repo' && action === 'list') return JSON.stringify({ ok: true, result: { repos: [repo] } });
    throw new Error('unexpected command ' + executable + ' ' + args.join(' '));
  };
  const request = {
    repository: 'acme/demo',
    issue: 14,
    workflowId: 'issue-14',
    baseBranch: 'main',
    issueTitle: '中文标题',
  };
  const project = { repository: 'acme/demo', baseBranch: 'main', allowedPaths: ['src/sum.mjs'] };
  const deps = {
    readTitle: async () => '中文标题',
    planWorktree: input => planIssueWorktree(input, { run }),
  };

  // Default enabled: new run freezes displayName into its plan.
  const firstPlan = await resolveIssueWorktreePlan(request, project, undefined, deps);
  assert.equal(firstPlan.displayName, '#14 中文标题');

  // Disabling takes effect immediately for the next new run, without altering firstPlan.
  await setSetting('orca.worktreeDisplayName', false, { filename: statePath });
  const disabledPlan = await resolveIssueWorktreePlan(request, project, undefined, deps);
  assert.equal(disabledPlan.displayName, undefined);
  assert.match(disabledPlan.prompt, /中文标题/);
  assert.equal(firstPlan.displayName, '#14 中文标题');

  // Re-enabling restores displayName for subsequent new runs.
  await setSetting('orca.worktreeDisplayName', true, { filename: statePath });
  const thirdPlan = await resolveIssueWorktreePlan(request, project, undefined, deps);
  assert.equal(thirdPlan.displayName, '#14 中文标题');

  // 项目级 Git 钩子开关同样固定在建树计划里：按仓库停用后，之后登记的工单不写任务绑定，先前计划不变。
  assert.equal(firstPlan.enableGitHooks, true);
  const registry = openProjectStore(statePath);
  try {
    registry.put({ profile: {...project, workflow: 'ci.yml', job: 'checks'}, state: 'active' });
  } finally {
    registry.close();
  }
  await setSetting('gitHooks.installationRequested', false, { filename: statePath, repository: 'acme/demo' });
  assert.equal((await resolveIssueWorktreePlan(request, project, undefined, deps)).enableGitHooks, false);
  assert.equal(firstPlan.enableGitHooks, true);
  await setSetting('gitHooks.installationRequested', true, { filename: statePath, repository: 'acme/demo' });
  assert.equal((await resolveIssueWorktreePlan(request, project, undefined, deps)).enableGitHooks, true);

  await setSetting('gitHooks.installationRequested', false, {
    filename: statePath, repository: request.repository, containerId: 'single-pr-default',
  });
  assert.equal((await resolveIssueWorktreePlan(request, project, undefined, deps)).enableGitHooks, false);
  assert.equal(firstPlan.enableGitHooks, true);
});

test('review rounds validate and freeze per issue; config unset restores the default', async t => {
  assert.equal(DEFAULT_MAX_REVIEW_ROUNDS, 3);
  assert.equal(MIN_MAX_REVIEW_ROUNDS, 1);
  assert.equal(MAX_MAX_REVIEW_ROUNDS, 20);
  for (const valid of [1, 3, 20]) {
    assert.equal(isValidMaxReviewRounds(valid), true);
    assert.equal(normalizeMaxReviewRounds(valid), valid);
  }
  for (const invalid of [0, -1, 21, 1.5, '3', NaN, Infinity, null, undefined]) {
    assert.equal(isValidMaxReviewRounds(invalid), false);
    assert.throws(() => normalizeMaxReviewRounds(invalid), { status: 422, code: 'invalid-review-rounds' });
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-review-rounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const repository = 'acme/breaker';
  const otherRepo = 'acme/default-repo';
  const profile = {
    repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['src/app.mjs'],
  };
  const store = openProjectStore(statePath);
  store.put({ profile, state: 'active', onboardPlan: 'plan-1', workflowBlob: 'a'.repeat(40), repositoryId: 101 });
  store.put({ profile: { ...profile, repository: otherRepo }, state: 'active', onboardPlan: 'plan-2', workflowBlob: 'b'.repeat(40), repositoryId: 102 });
  assert.deepEqual(issueReviewMaxRounds(store, repository), { maxReviewRounds: 3, source: 'default' });
  store.close();

  const env = {...process.env, XIESHU_PROJECT_STATE: statePath};
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [projectCli, ...args], {cwd: root, env})).stdout);
  const settings = ['--repository', repository];
  const set = (rounds, key) => cli('config', 'set', ...settings, '--expected-revision', '0',
    '--operation-key', key, 'review.maxReviewRounds=' + rounds);
  await assert.rejects(set(21, 'invalid-rounds'), /review.maxReviewRounds 须为 1 至 20 的安全整数/);
  const configured = await set(7, 'explicit-rounds');
  assert.equal(configured.effective.review.maxReviewRounds, 7);
  await setAgentProfile({repository, role: 'review', agent: 'codex', model: 'codex-pro'}, {filename: statePath});
  assert.equal((await cli('config', 'show', ...settings)).effective.review.maxReviewRounds, 7);

  // Freezing maxReviewRounds on new ordinary issue registration without mutating prior reservations.
  const startedArgs = [];
  const fakeClient = (runs = new Map()) => ({
    workflow: {
      getHandle(id, runId) {
        return {
          async describe() {
            const entry = runs.get(id);
            if (!entry) {
              const err = new Error('Workflow not found');
              err.name = 'WorkflowNotFoundError';
              const { WorkflowNotFoundError } = await import('@temporalio/client');
              throw new WorkflowNotFoundError('not found', id, runId);
            }
            return { runId: entry.runId, type: entry.type, status: { name: 'RUNNING' } };
          },
          async fetchHistory() {
            const entry = runs.get(id);
            return {
              events: [{
                workflowExecutionStartedEventAttributes: {
                  workflowType: { name: entry.type },
                  originalExecutionRunId: entry.runId,
                  taskQueue: { name: entry.taskQueue },
                  input: { payloads: [{ data: Buffer.from(JSON.stringify(entry.request)) }] },
                },
              }],
            };
          },
        };
      },
      async start(type, { workflowId, taskQueue, args }) {
        const runId = 'run-' + workflowId;
        startedArgs.push({ type, workflowId, request: args[0] });
        runs.set(workflowId, { runId, type, taskQueue, request: args[0] });
        return { firstExecutionRunId: runId };
      },
    },
  });
  const runs = new Map();
  const client = fakeClient(runs);
  const makeBinding = issue => ({
    workflowId: issueTaskId(repository, issue),
    issue,
    repository,
    baseBranch: 'main',
    profileDigest: projectDigest(profile),
    controllerHost: 'test-host',
    stateRoot: dir,
  });
  const registerOpts = {
    filename: statePath,
    address: '127.0.0.1:7233',
    health: async () => ({ checks: [] }),
    readIssue: async (_proj, issue) => ({ observed: { title: `Issue ${issue}` } }),
  };

  // Issue 1 freezes explicit maxReviewRounds=7.
  const first = await registerIssueTask(client, makeBinding(1), profile, registerOpts);
  assert.equal(first.request.maxReviewRounds, 7);

  // Reset repository back to default via CLI -> new issue 2 freezes default 3, while issue 1 keeps 7.
  const reset = await cli('config', 'unset', ...settings, '--expected-revision', '1',
    '--operation-key', 'default-rounds', 'review.maxReviewRounds');
  assert.equal(reset.effective.review.maxReviewRounds, 3);

  const second = await registerIssueTask(client, makeBinding(2), profile, registerOpts);
  assert.equal(second.request.maxReviewRounds, 3);
  const resumedFirst = await registerIssueTask(client, makeBinding(1), profile, registerOpts);
  assert.equal(resumedFirst.resumed, true);
  assert.equal(resumedFirst.request.maxReviewRounds, 7);

  // Pre-TD-01b reservation without maxReviewRounds continues cleanly without mismatch.
  const legacyBinding = makeBinding(3);
  const legacyWorkflowId = legacyBinding.workflowId + '-intake';
  const legacyReq = {
    ...legacyBinding,
    engineVersion: 'v2',
    gateManifest: first.request.gateManifest,
    issueTitle: 'Legacy Issue 3',
    bindTaskConversation: true,
    pathPolicyDigest: 'f'.repeat(64),
    pathMode: 'open',
  };
  const legacyDb = openProjectStore(statePath);
  legacyDb.putOperation(repository, {
    id: legacyWorkflowId, workflowId: legacyWorkflowId, type: 'issueTaskIntake', engineVersion: 'v2',
    repository, address: '127.0.0.1:7233', profileDigest: legacyBinding.profileDigest, onboardPlan: 'plan-1',
    state: 'reserved', managed: { pathPolicy: { digest: 'f'.repeat(64), mode: 'open' } }, intakeRequest: legacyReq,
  });
  legacyDb.close();
  const legacyStarted = await registerIssueTask(client, legacyBinding, profile, registerOpts);
  assert.equal(Object.hasOwn(legacyStarted.request, 'maxReviewRounds'), false);

  // Coordination-only workflow does NOT receive maxReviewRounds.
  const coord = await registerIssueTask(client, { ...makeBinding(4), coordinationOnly: true }, profile, registerOpts);
  assert.equal(coord.workflowType, 'issueCoordination');
  assert.equal(Object.hasOwn(coord.request, 'maxReviewRounds'), false);

  const currentDb = openProjectStore(statePath);
  try {
    const {projectId} = currentDb.projectIdentity(repository);
    currentDb.putProjectConfig(projectId, {set: {'review.maxReviewRounds': 8}}, {expectedRevision: 2});
    currentDb.putContainerConfigOverride(projectId, 'single-pr-default', {set: {'review.maxReviewRounds': 9}},
      {expectedRevision: 0});
    const current = await registerIssueTask(client, makeBinding(5), profile, registerOpts);
    assert.equal(current.request.maxReviewRounds, 9);
    assert.equal((await registerIssueTask(client, makeBinding(1), profile, registerOpts)).request.maxReviewRounds, 7);
  } finally {
    currentDb.close();
  }
});
