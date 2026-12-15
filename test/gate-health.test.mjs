import assert from 'node:assert/strict';
import test from 'node:test';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';
import sensitivePath from '../src/control/gate-providers/sensitive-path.mjs';
import { publicationEvidence, readPublication, worktreePathPolicy } from '../src/control/gate-publication-evidence.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repository = 'owner/repo';
const taskId = issueTaskId(repository, 17);
const policy = bindPathPolicy(repository, taskId,
  parsePathPolicy(repository, { rules: [{ id: 'project.private', path: 'private/' }] }));
const profile = { repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md'] };
const identity = { key: 'wt2:local:test' };
const tree = { identity, linkedIssue: 17, branch: 'refs/heads/xieshu/' + taskId };
const scope = {
  repository, workflowId: taskId, issue: tree.linkedIssue, baseBranch: profile.baseBranch,
  profileDigest: projectDigest(profile), pathPolicyDigest: policy.digest,
};

test('publicationEvidence extracts passed and blocked publishing events from SQLite orchestrator events', () => {
  const events = [
    {
      eventSeq: 1,
      eventType: 'step.failed',
      createdAt: '2026-12-16T00:00:00.000Z',
      data: {
        stepId: 'publishing',
        error: {
          reason: 'path-policy-violation',
          sha: 'a'.repeat(40),
          violations: [{ path: 'private/key', rule: 'project.private' }],
        },
      },
    },
    {
      eventSeq: 2,
      eventType: 'step.completed',
      createdAt: '2026-12-16T00:01:00.000Z',
      data: { stepId: 'publishing', output: { head: 'b'.repeat(40) } },
    },
  ];
  const evidence = publicationEvidence(events, { scope, policy, runId: 'run-1' });
  assert.equal(evidence.status, 'verified');
  assert.deepEqual(evidence.events.map(row => row.outcome), ['blocked', 'passed']);
  assert.equal(evidence.events[0].sha, 'a'.repeat(40));
  assert.equal(evidence.events[1].sha, 'b'.repeat(40));
  assert.equal(publicationEvidence([], { scope, policy, runId: 'run-1' }).status, 'pending');
  assert.equal(publicationEvidence(null, { scope, policy, runId: 'run-1' }).status, 'invalid');
});

test('readPublication reads directly from store.orchestrator without Temporal', async t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  assert.equal((await readPublication({ profile, tree, policy })).status, 'pending');
  assert.equal((await readPublication({ profile, tree, policy, store })).status, 'pending');

  const run = store.orchestrator.createRun({
    flowType: 'single-pr-delivery',
    repository,
    externalRef: 'issue:17',
    status: 'running',
    context: {},
    steps: [],
  });
  store.orchestrator.appendEvent({
    runId: run.runId,
    rootRunId: run.rootRunId,
    eventType: 'step.completed',
    summary: 'published',
    data: { stepId: 'publishing', output: { head: 'c'.repeat(40) } },
  });
  const verified = await readPublication({ profile, tree, policy, store });
  assert.equal(verified.status, 'verified');
  assert.equal(verified.events[0].sha, 'c'.repeat(40));
});

test('worktreePathPolicy validates bound issue worktrees and rejects foreign policies', () => {
  const registration = { profile, onboardPlan: 'plan' };
  const intake = (managed, onboardPlan = 'plan', type = 'issueTaskIntake') => () => ({ type, onboardPlan, managed });
  assert.equal(worktreePathPolicy(registration, tree, intake({ pathPolicy: policy })), policy);
  for (const other of [{ ...tree, branch: 'refs/heads/feature/x' }, { ...tree, linkedIssue: undefined }, { ...tree, linkedIssue: 0 }]) {
    assert.equal(worktreePathPolicy(registration, other, intake({ pathPolicy: policy })), undefined);
  }
  assert.equal(worktreePathPolicy(registration, tree, intake({ pathPolicy: policy }, 'old-plan')), undefined);
  for (const foreign of [{ ...policy, repository: 'other/repo' }, { ...policy, taskId: issueTaskId(repository, 18) }]) {
    assert.throws(() => worktreePathPolicy(registration, tree, intake({ pathPolicy: foreign })), /工作树与原工单路径门禁绑定不符/);
  }
});

test('sensitivePath health reports unavailable outside issue worktrees and healthy on verified evidence', async () => {
  const intake = { type: 'issueTaskIntake', onboardPlan: 'plan', managed: { pathPolicy: policy } };
  const context = { registration: { profile, onboardPlan: 'plan' }, tree, readOperation: () => intake };
  const outside = await sensitivePath.health({ ...context, tree: { ...tree, branch: 'refs/heads/feature/x' } });
  assert.equal(outside.status, 'unavailable');
  const verified = await sensitivePath.health({
    ...context,
    readHistory: async () => [{ eventSeq: 1, eventType: 'step.completed', data: { stepId: 'publishing', output: { head: 'd'.repeat(40) } } }],
  });
  assert.equal(verified.status, 'healthy');
});
