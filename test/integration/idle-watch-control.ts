import { proxyActivities, sleep } from '@temporalio/workflow';

// 对照：沿用改动前的等待方式，每次读取都由 Workflow 发起并记入历史。
const reads = proxyActivities<{ readCandidate(): Promise<string | null> }>({
  scheduleToStartTimeout: '10 seconds', startToCloseTimeout: '30 seconds', retry: { maximumAttempts: 1 },
});

export async function pollInWorkflow(): Promise<{ sha: string }> {
  let sha: string | null = null;
  while (!sha) {
    try { sha = await reads.readCandidate(); } catch { /* 读不到时按原间隔重读 */ }
    if (!sha) await sleep(5);
  }
  return { sha };
}
