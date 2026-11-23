import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRepository } from '@xieshu-v2/ci-panorama/collect';

function runRow(overrides = {}) {
  return {
    id: 1,
    run_number: 1,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    head_branch: 'main',
    head_sha: 'a'.repeat(40),
    created_at: '2026-11-21T03:09:36Z',
    html_url: 'https://github.com/example/repo/actions/runs/1',
    display_title: 'run',
    ...overrides,
  };
}

function fakeRunner(repository, { workflows, repo = {} } = {}) {
  return async (endpoint) => {
    if (endpoint === 'repos/' + repository) {
      return {
        full_name: repository,
        name: repository.split('/')[1],
        default_branch: 'main',
        html_url: 'https://github.com/' + repository,
        description: null,
        ...repo,
      };
    }
    if (endpoint === `repos/${repository}/actions/workflows`) {
      return { workflows };
    }
    const list = /^repos\/[^/]+\/[^/]+\/actions\/workflows\/(\d+)\/runs\?per_page=100$/.exec(endpoint);
    if (list) {
      const workflow = workflows.find((w) => String(w.id) === list[1]);
      return { total_count: workflow.__total, workflow_runs: workflow.__runs };
    }
    const oldest = /^repos\/[^/]+\/[^/]+\/actions\/workflows\/(\d+)\/runs\?per_page=1&page=(\d+)$/.exec(endpoint);
    if (oldest) {
      const workflow = workflows.find((w) => String(w.id) === oldest[1]);
      const all = [...workflow.__runs].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      // API 按创建时间倒序：第 page 页首条 = 升序数组的倒数第 page 条。
      return { workflow_runs: [all[all.length - Number(oldest[2])]] };
    }
    throw new Error('unexpected endpoint ' + endpoint);
  };
}

test('collectRepository aggregates workflow totals, windows and first run', async () => {
  const runner = fakeRunner('example/repo', {
    workflows: [
      {
        id: 11, name: 'Experiment', path: '.github/workflows/experiment.yml', state: 'active',
        __total: 3,
        __runs: [
          runRow({ id: 3, run_number: 3, conclusion: 'success', created_at: '2026-11-23T04:00:00Z', event: 'push', head_branch: 'main' }),
          runRow({ id: 2, run_number: 2, conclusion: 'failure', created_at: '2026-11-22T04:30:00Z' }),
          runRow({ id: 1, run_number: 1, conclusion: 'success', created_at: '2026-11-21T03:09:36Z' }),
        ],
      },
      { id: 12, name: 'Draft', path: '.github/workflows/draft.yml', state: 'disabled_manually', __total: 0, __runs: [] },
    ],
  });
  const data = await collectRepository(runner, 'example/repo', { role: '产品仓' });
  assert.equal(data.workflows.length, 1); // 仅统计启用中的 workflow
  const [workflow] = data.workflows;
  assert.equal(workflow.name, 'Experiment');
  assert.equal(workflow.total, 3);
  assert.equal(workflow.windowExact, true);
  assert.deepEqual(workflow.byConclusion, { success: 2, failure: 1 });
  assert.deepEqual(workflow.events.sort(), ['pull_request', 'push']);
  assert.equal(workflow.firstRunAt, '2026-11-21T03:09:36Z');
  assert.equal(workflow.lastRunAt, '2026-11-23T04:00:00Z');
  assert.equal(data.totalRuns, 3);
  assert.equal(data.role, '产品仓');
  assert.equal(data.repository, 'example/repo');
});

test('first run is read from the fetched page unless history exceeds it', async () => {
  const calls = [];
  const runner = fakeRunner('example/first', {
    workflows: [
      {
        id: 71, name: 'Short', path: '.github/workflows/short.yml', state: 'active',
        __total: 2,
        __runs: [
          runRow({ id: 2, created_at: '2026-11-23T04:00:00Z' }),
          runRow({ id: 1, created_at: '2026-11-21T03:09:36Z' }),
        ],
      },
    ],
  });
  const data = await collectRepository(async (endpoint) => {
    calls.push(endpoint);
    return runner(endpoint);
  }, 'example/first');
  assert.equal(data.workflows[0].firstRunAt, '2026-11-21T03:09:36Z');
  // 一页已覆盖全部历史，不再额外请求最早一页。
  assert.ok(!calls.some((endpoint) => endpoint.includes('per_page=1&page=')));
});

test('markRetried flags failures followed by success on the same branch', async () => {
  const runner = fakeRunner('example/fix', {
    workflows: [
      {
        id: 21, name: 'Pilot CI', path: '.github/workflows/pilot.yml', state: 'active',
        __total: 3,
        __runs: [
          runRow({ id: 33, conclusion: 'success', head_branch: 'pilot/fix-01', created_at: '2026-11-23T05:00:00Z' }),
          runRow({ id: 32, conclusion: 'failure', head_branch: 'pilot/fix-01', created_at: '2026-11-23T04:00:00Z' }),
          runRow({ id: 31, conclusion: 'failure', head_branch: 'pilot/open-01', created_at: '2026-11-23T03:00:00Z' }),
        ],
      },
    ],
  });
  const data = await collectRepository(runner, 'example/fix');
  const { failures } = data.workflows[0];
  assert.equal(failures.length, 2);
  const fixed = failures.find((f) => f.id === 32);
  const open = failures.find((f) => f.id === 31);
  assert.equal(fixed.fixed, true);
  assert.equal(open.fixed, false);
  assert.equal(data.recentFailures.length, 2);
});

test('buildTimeline orders events newest first and keeps failure state', async () => {
  const runner = fakeRunner('example/timeline', {
    workflows: [
      {
        id: 41, name: 'Checks', path: '.github/workflows/check.yml', state: 'active',
        __total: 3,
        __runs: [
          runRow({ id: 52, conclusion: 'success', created_at: '2026-11-23T06:00:00Z' }),
          runRow({ id: 51, conclusion: 'failure', created_at: '2026-11-22T06:00:00Z' }),
          runRow({ id: 50, conclusion: 'success', created_at: '2026-11-21T03:09:36Z' }),
        ],
      },
    ],
  });
  const data = await collectRepository(runner, 'example/timeline');
  const kinds = data.timeline.map((item) => item.kind);
  assert.deepEqual(kinds, ['latest', 'failure', 'first-run']);
  const failure = data.timeline.find((item) => item.kind === 'failure');
  // 失败之后同分支出现成功运行，标记已重跑通过。
  assert.equal(failure.fixed, true);
  assert.match(failure.text, /Checks 失败/);
});

test('windowExact is false when history exceeds the fetched page', async () => {
  const runs = Array.from({ length: 100 }, (_, i) =>
    runRow({ id: 100 - i, run_number: 100 - i, conclusion: 'success', created_at: new Date(Date.parse('2026-11-01T00:00:00Z') + (100 - i) * 3600_000).toISOString() }),
  );
  const runner = fakeRunner('example/big', {
    workflows: [
      { id: 61, name: 'Big', path: '.github/workflows/big.yml', state: 'active', __total: 250, __runs: runs },
    ],
  });
  const calls = [];
  const data = await collectRepository(async (endpoint) => {
    calls.push(endpoint);
    return runner(endpoint);
  }, 'example/big');
  const [workflow] = data.workflows;
  assert.equal(workflow.windowExact, false);
  assert.equal(workflow.windowSize, 100);
  assert.equal(workflow.total, 250);
  // 历史超过一页时才请求最早一页。
  assert.ok(calls.some((endpoint) => endpoint.endsWith('?per_page=1&page=250')));
});
