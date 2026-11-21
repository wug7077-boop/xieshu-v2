import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deliverySourceTimeline } from '../packages/experiment-records/src/delivery-source-timeline.mjs';

const sha = '1'.repeat(40);
const fingerprint = (id) =>
  createHash('sha256').update(id).digest('hex').slice(0, 12);
const repository = 'acme/widget';
const ci = 'https://github.com/acme/widget/actions/runs/13';
const index = {
  repository,
  ci,
  workflowId: 'fix-parser',
  pr: 'https://github.com/acme/widget/pull/2',
  targetBranch: 'main',
  candidateSha: sha,
  mergeSha: '2'.repeat(40),
  requiredJob: 'candidate-test',
  binding: {
    agent: 'claude',
    sessionKind: 'structured',
    branch: 'fix/parser',
    initialHead: '0'.repeat(40),
    workspaceFingerprint: fingerprint('workspace-raw'),
    sessionFingerprint: fingerprint('session-raw'),
  },
};
const github = { merged: true, mergedAt: '2026-11-21T06:00:00Z' };
const report = `XIESHU_CANDIDATE ${index.workflowId} ${sha}`;
function evidence() {
  return {
    'orca-create.json': {
      ok: true,
      result: {
        worktree: {
          id: 'worktree-raw',
          identity: { key: 'workspace-raw' },
          createdAt: Date.parse('2026-11-21T05:00:00Z'),
          lastActivityAt: Date.parse('2026-11-23T05:00:00Z'),
          projectId: 'github:' + repository,
          branch: 'refs/heads/fix/parser',
          head: index.binding.initialHead,
          createdWithAgent: 'claude',
        },
        launch: {
          worktreeId: 'worktree-raw',
          outcome: { kind: 'structured', sessionId: 'session-raw' },
        },
      },
    },
    'session-candidate.json': {
      ok: true,
      result: {
        orcaSessionId: 'session-raw',
        state: 'done',
        agent: 'claude',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text: 'private message\n' + report,
          },
        ],
      },
    },
    'candidate-ci.json': {
      url: ci,
      headSha: sha,
      headBranch: index.binding.branch,
      jobs: [
        { name: 'other-job', status: 'completed', conclusion: 'success' },
        {
          name: index.requiredJob,
          status: 'completed',
          conclusion: 'success',
          startedAt: '2026-11-21T05:51:29Z',
          completedAt: '2026-11-21T05:51:40Z',
        },
      ],
    },
  };
}
const project = (files, receipt) =>
  deliverySourceTimeline(index, async (name) => files[name] ?? null, receipt);

test('external records keep their source times and project only the bound candidate and required CI', async () => {
  const timeline = await project(evidence(), github);
  assert.deepEqual(
    timeline.map(({ key, time }) => [key, time]),
    [
      ['orca-worktree-created', '2026-11-21T05:00:00.000Z'],
      ['orca-session-bound', null],
      ['orca-candidate-reported', null],
      ['github-check-started', '2026-11-21T05:51:29Z'],
      ['github-check-completed', '2026-11-21T05:51:40Z'],
      ['github-merged', github.mergedAt],
    ],
  );
  assert.equal(timeline[2].fields.candidateSha, sha);
  assert.equal(timeline[4].fields.conclusion, 'success');
  assert.equal(timeline[5].fields.mergeSha, index.mergeSha);
  assert.deepEqual(timeline.map(({ presentation: state }) => [state.icon, state.status, state.tone]), [
    ['✓', '已创建', 'success'],
    ['↩', '已回执', 'info'],
    ['✓', '已回报', 'success'],
    ['▶', '已开始', 'info'],
    ['✓', '已通过', 'success'],
    ['◆', '已合并', 'success'],
  ]);
  assert.equal(
    timeline[4].presentation.description,
    'GitHub 记录该检查成功完成。',
  );
  assert.equal(
    timeline.every(
      (row) => row.highlighted === false && row.evidenceFile.endsWith('.json'),
    ),
    true,
  );
  assert.doesNotMatch(
    JSON.stringify(timeline),
    /private message|other-job|session-raw|workspace-raw/,
  );
});

test('missing sources stay independent and absent timestamps stay unknown', async () => {
  assert.deepEqual(await project({}, null), []);
  assert.deepEqual(
    (await project({}, github)).map((item) => item.key),
    ['github-merged'],
  );
  const files = evidence();
  const ciRun = files['candidate-ci.json'];
  delete ciRun.jobs[1].startedAt;
  const [start, end] = await project({ 'candidate-ci.json': ciRun }, null);
  assert.equal(start.time, null);
  assert.equal(end.time, '2026-11-21T05:51:40Z');
});

test('mismatched workspace, report and check receipts cannot describe this signed delivery', async () => {
  for (const mutate of [
    (files) => {
      files['orca-create.json'].result.worktree.identity.key =
        'different-workspace';
    },
    (files) => {
      files['session-candidate.json'].result.orcaSessionId =
        'different-session';
    },
    (files) => {
      files['session-candidate.json'].result.entries.push({
        kind: 'message',
        role: 'assistant',
        text: 'later report',
      });
    },
    (files) => {
      files['candidate-ci.json'].headSha = '3'.repeat(40);
    },
    (files) => {
      files['candidate-ci.json'].jobs[1].completedAt = '2026-11-21T05:20:00Z';
    },
  ]) {
    const files = evidence();
    mutate(files);
    await assert.rejects(project(files, github), { status: 422 });
  }
});

test('CI projection preserves the recorded conclusion or a still-running job', async () => {
  const run = evidence()['candidate-ci.json'];
  const files = { 'candidate-ci.json': run };
  const job = run.jobs[1];
  job.conclusion = 'failure';
  const [started, failed] = await project(files, null);
  assert.equal(failed.fields.conclusion, 'failure');
  assert.deepEqual(
    [failed.presentation.icon, failed.presentation.status, failed.presentation.tone],
    ['×', '失败', 'danger'],
  );
  assert.match(failed.presentation.description, /执行失败/);
  job.status = 'in_progress';
  delete job.completedAt;
  const [running] = await project(files, null);
  assert.equal(running.key, 'github-check-started');
  assert.deepEqual(
    [running.presentation.icon, running.presentation.status, running.presentation.tone],
    ['▶', '已开始', 'info'],
  );
  job.status = 'queued';
  assert.deepEqual(await project(files, null), []);
  assert.equal(started.presentation.description, 'GitHub 已开始本次候选要求的检查。');
});

test('GitHub job steps keep their original numbers, timestamp precision and safe display names', async () => {
  const ciRun = evidence()['candidate-ci.json'];
  const time = '2026-11-21T05:51:30Z';
  const completedAt = '2026-11-21T05:51:32Z';
  const fixture = {
    status: 'completed',
    conclusion: 'success',
    startedAt: time,
    completedAt,
  };
  ciRun.jobs[1].steps = [
    { ...fixture, number: 1, name: 'Run actions/checkout@v4' },
    { ...fixture, number: 3, name: 'Run node --test', completedAt: time },
    { ...fixture, number: 4, name: 'Run cat /tmp/private\n$SECRET' },
    { ...fixture, number: 5, name: 'Run echo HIDDEN' },
    { number: 7, status: 'queued', name: 'Waiting' },
    {
      ...fixture,
      number: 8,
      name: '验收',
      startedAt: null,
      conclusion: 'skipped',
    },
  ];
  const rows = (await project({ 'candidate-ci.json': ciRun }, null)).filter(
    (item) => item.fields.stepNumber,
  );
  assert.deepEqual(
    rows.map((row) => row.key),
    [1, 3, 4, 5].map((n) => 'github-check-step-' + n),
  );
  assert.equal(rows[0].fields.completedAt, completedAt);
  assert.equal(rows[1].fields.stepName, 'Run node --test');
  assert.equal(rows[1].time, time);
  assert.equal(rows[1].fields.completedAt, time);
  assert.equal(rows[1].fields.conclusion, 'success');
  assert.deepEqual(
    [rows[1].presentation.icon, rows[1].presentation.status, rows[1].presentation.tone],
    ['✓', '已通过', 'success'],
  );
  assert.equal(rows[2].title, 'CI 步骤 4');
  assert.doesNotMatch(JSON.stringify(rows), /tmp|private|SECRET|HIDDEN/);
  ciRun.jobs[1].steps.push({ ...fixture, number: 3 });
  await assert.rejects(project({ 'candidate-ci.json': ciRun }, null), {
    status: 422,
  });
});

test('every recorded CI conclusion has status text that reflects its outcome', async () => {
  const cases = [
    ['success', '已通过', 'success'],
    ['failure', '失败', 'danger'],
    ['neutral', '已结束', 'neutral'],
    ['cancelled', '已取消', 'waiting'],
    ['skipped', '已跳过', 'waiting'],
    ['timed_out', '超时', 'danger'],
    ['action_required', '需处理', 'waiting'],
    ['stale', '已过期', 'waiting'],
    ['startup_failure', '启动失败', 'danger'],
  ];
  for (const [conclusion, status, tone] of cases) {
    const run = evidence()['candidate-ci.json'];
    run.jobs[1].conclusion = conclusion;
    const row = (await project({ 'candidate-ci.json': run }, null)).at(-1);
    assert.deepEqual(
      [row.presentation.status, row.presentation.tone],
      [status, tone],
      conclusion,
    );
    assert.ok(row.presentation.icon);
    assert.ok(row.presentation.description);
  }
});
