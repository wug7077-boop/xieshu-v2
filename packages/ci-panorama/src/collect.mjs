import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// 与 src/github/api.mjs 相同的读取通道：gh CLI 自带鉴权。
// gh 偶发 TLS/网络抖动，读取请求做少量重试。
export function createGhRunner() {
  return async (endpoint) => {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, attempt * 800));
      try {
        const { stdout } = await exec(
          'gh',
          ['api', '--hostname', 'github.com', endpoint],
          { timeout: 45_000, maxBuffer: 8_000_000 },
        );
        return JSON.parse(stdout);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  };
}

export const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function slimRun(run) {
  return {
    id: run.id,
    event: run.event,
    conclusion: run.conclusion,
    branch: run.head_branch,
    createdAt: run.created_at,
    url: run.html_url,
  };
}

function byConclusion(runs) {
  const counts = {};
  for (const run of runs) {
    const key = run.conclusion ?? 'running';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

async function collectWorkflow(runner, repository, workflow, workflowNotes) {
  const base = `repos/${repository}/actions/workflows/${workflow.id}/runs`;
  const page = await runner(base + '?per_page=100');
  const recent = page.workflow_runs.map(slimRun);
  let firstRunAt = null;
  if (page.total_count > 0) {
    // 列表按创建时间倒序：一页已覆盖全部历史时，最早一条就在本页末尾；
    // 只有历史超过窗口才额外请求最早一页。
    firstRunAt =
      page.total_count <= recent.length
        ? recent[recent.length - 1].createdAt
        : (await runner(base + '?per_page=1&page=' + page.total_count))
            .workflow_runs[0]?.created_at ?? null;
  }
  const failures = recent
    .filter((run) => run.conclusion === 'failure')
    .map((run) => ({ ...run, workflowName: workflow.name }));
  return {
    id: workflow.id,
    name: workflow.name,
    path: workflow.path,
    state: workflow.state,
    note: workflowNotes?.[workflow.path] ?? null,
    total: page.total_count,
    windowSize: recent.length,
    // 窗口内结论是否覆盖了全部历史（超过 100 次时统计仅反映最近一页）。
    windowExact: page.total_count <= recent.length,
    byConclusion: byConclusion(recent),
    events: [...new Set(recent.map((run) => run.event))],
    firstRunAt,
    lastRunAt: recent[0]?.createdAt ?? null,
    failures: markRetried(failures, recent),
  };
}

function markRetried(failures, recent) {
  return failures.map((failure) => ({
    ...failure,
    // 同一工作流、同一分支在失败之后出现过成功运行（窗口指最近 100 条）。
    fixed: recent.some(
      (run) =>
        run.conclusion === 'success' && failure.branch &&
        run.branch === failure.branch &&
        Date.parse(run.createdAt) > Date.parse(failure.createdAt),
    ),
  }));
}

function buildTimeline(workflows) {
  const events = [];
  for (const workflow of workflows) {
    if (workflow.firstRunAt)
      events.push({
        time: workflow.firstRunAt,
        kind: 'first-run',
        text: workflow.name + ' 首次运行',
      });
    if (workflow.lastRunAt)
      events.push({
        time: workflow.lastRunAt,
        kind: 'latest',
        text: workflow.name + ' 最近一次运行',
      });
    for (const failure of workflow.failures)
      events.push({
        time: failure.createdAt,
        kind: 'failure',
        text: workflow.name + ' 失败（' + (failure.branch ?? '?') + '）',
        fixed: failure.fixed,
        url: failure.url,
      });
  }
  return events
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
    .slice(0, 12);
}

export async function collectRepository(runner, repository, meta = {}) {
  const repo = await runner('repos/' + repository);
  const canonical = typeof repo.full_name === 'string' ? repo.full_name : repository;
  const list = await runner(`repos/${canonical}/actions/workflows`);
  const active = list.workflows.filter((workflow) => workflow.state === 'active');
  // 颜色跟实体绑定：按 workflow id 升序分配色板序号，刷新之间不会漂移。
  const colorOrder = [...active].sort((a, b) => a.id - b.id);
  const colorIndexById = new Map(colorOrder.map((workflow, index) => [workflow.id, index]));
  const collected = await Promise.all(
    active.map(async (workflow) => ({
      colorIndex: colorIndexById.get(workflow.id),
      ...(await collectWorkflow(runner, canonical, workflow, meta.workflowNotes)),
    })),
  );
  const totalRuns = collected.reduce((sum, workflow) => sum + workflow.total, 0);
  const times = collected
    .flatMap((workflow) => [workflow.firstRunAt, workflow.lastRunAt])
    .filter(Boolean);
  return {
    repository: canonical,
    name: repo.name,
    defaultBranch: repo.default_branch,
    htmlUrl: repo.html_url,
    githubDescription: typeof repo.description === 'string' ? repo.description : null,
    ...meta,
    totalRuns,
    workflowCount: collected.length,
    firstRunAt: times.length ? times.reduce((a, b) => (a < b ? a : b)) : null,
    lastRunAt: times.length ? times.reduce((a, b) => (a > b ? a : b)) : null,
    workflows: collected,
    recentFailures: collected
      .flatMap((workflow) => workflow.failures)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 10),
    timeline: buildTimeline(collected),
  };
}
