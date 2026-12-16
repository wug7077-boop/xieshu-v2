import { SHA_PATTERN } from '../../../platform/contracts/orchestration.mjs';

function pendingReceipt() {
  throw Object.assign(new Error('原操作回执尚未确认，仅继续回读'), { retryable: true, code: 'receipt-pending' });
}

function conflict(message) {
  throw Object.assign(new Error(message), { retryable: false, code: 'delivery-binding-conflict' });
}

function checkTarget(receipt, repository, pr, sha) {
  if ((receipt?.repository != null && receipt.repository !== repository) ||
      (receipt?.pr != null && receipt.pr !== pr) ||
      [receipt?.head, receipt?.headSha, receipt?.sha].some(head => head != null && head !== sha)) {
    conflict('回执与仓库、PR 或候选 SHA 不符');
  }
}

function checkRerun(receipt, runId, expectedAttempt) {
  if ((receipt?.runId != null && receipt.runId !== runId) || receipt?.attempt > expectedAttempt) {
    conflict('重测回执与原运行或预期轮次不符');
  }
  if (receipt?.runId !== runId || receipt?.attempt !== expectedAttempt) pendingReceipt();
}

/**
 * Thin naturally-idempotent GitHub/Git delivery adapter (K2 + K3).
 * Replaces the 228-line separated-gate-executor + gate_intents table with simple
 * target-native idempotency:
 * - `pushCandidate`: validates path/sensitive policy before push; git push of (branch, sha) is naturally idempotent.
 * - `ensurePullRequest`: checks existing open PR by `head=branch` BEFORE creating (never duplicates PRs).
 * - `readChecks`: reads CI check status for (pr, sha, baseSha).
 * - `triggerRerun`: triggers rerun only once per (pr, sha, baseSha) via pendingOpKey readback.
 * - `mergePullRequest`: passes exact 40-char `sha` to GitHub Merge API (server rejects drift) and
 *   reads back `mergeSha` on ambiguous transport failures.
 */
export function createGitHubDeliveryAdapter({ client }) {
  if (!client) throw new TypeError('createGitHubDeliveryAdapter 需要 client');

  async function readBaseSha(repository, baseBranch) {
    const sha = await client.readBaseSha({ repository, baseBranch });
    if (!SHA_PATTERN.test(String(sha ?? '').toLowerCase())) {
      throw Object.assign(new Error('无法确认远端目标分支 SHA'), { retryable: true });
    }
    return sha.toLowerCase();
  }

  async function pushCandidate({ repository, worktreePath, branch, sha, baseSha, pathPolicy }) {
    if (!SHA_PATTERN.test(sha)) throw Object.assign(new Error('无效候选 SHA'), { retryable: false });
    if (typeof client.checkPathPolicy === 'function') {
      const check = await client.checkPathPolicy({ repository, worktreePath, sha, baseSha, pathPolicy });
      if (check && !check.ok) {
        return {
          ok: false,
          rejected: true,
          reason: check.reason ?? 'path-policy-violation',
          violations: check.violations ?? [],
        };
      }
    }
    const pushed = await client.pushBranch({ repository, worktreePath, branch, sha });
    return { ok: true, head: String(pushed?.head ?? sha).toLowerCase() };
  }

  async function ensurePullRequest({ repository, branch, baseBranch, sha, title, body, existingPr = null }) {
    // Check existing open PR for this branch first -> naturally idempotent across retries/restarts!
    const found = existingPr
      ? await client.getPullRequest({ repository, pr: existingPr })
      : await client.findOpenPullRequest({ repository, branch, baseBranch });

    if (found?.pr) {
      if (found.state === 'closed' && !found.merged) {
        return { ok: false, blocked: true, reason: 'pr-closed-unmerged', pr: found.pr };
      }
      return {
        ok: true,
        pr: found.pr,
        head: String(found.head ?? sha).toLowerCase(),
        url: found.url ?? null,
        created: false,
      };
    }

    const created = await client.createPullRequest({ repository, branch, baseBranch, title, body, sha });
    return {
      ok: true,
      pr: created.pr,
      head: String(created.head ?? sha).toLowerCase(),
      url: created.url ?? null,
      created: true,
    };
  }

  async function readChecks({ repository, pr, sha, baseSha, attempt = 1, runId }) {
    const res = await client.readChecks({ repository, pr, sha, baseSha, attempt, runId });
    checkTarget(res, repository, pr, sha);
    if (runId != null && ['passed', 'failed'].includes(res?.status)) checkRerun(res, runId, attempt);
    if (res == null) return { status: 'unknown' };
    return {
      status: res.status, // 'pending' | 'passed' | 'failed'
      runId: res.runId ?? null,
      attempt: res.attempt ?? attempt,
      baseSha: res.baseSha?.toLowerCase() ?? baseSha,
      checks: Array.isArray(res.checks) ? res.checks : [],
      failureSummary: res.failureSummary ?? null,
    };
  }

  async function triggerRerun({ repository, pr, sha, baseBranch, baseSha, ciRunId, expectedAttempt, pendingOpKey }) {
    if (!Number.isSafeInteger(ciRunId) || ciRunId <= 0 || !Number.isSafeInteger(expectedAttempt) || expectedAttempt < 2) {
      conflict('重测缺少原运行编号或下一轮次');
    }
    baseSha ??= await readBaseSha(repository, baseBranch);
    const target = { repository, pr, sha, baseSha, runId: ciRunId };
    const receipt = pendingOpKey
      ? await client.readChecks?.(target)
      : await client.triggerRerun({ ...target, expectedAttempt });
    checkTarget(receipt, repository, pr, sha);
    checkRerun(receipt, ciRunId, expectedAttempt);
    return { ok: true, runId: ciRunId, attempt: expectedAttempt, baseSha, reconciled: Boolean(pendingOpKey) };
  }

  async function mergePullRequest({ repository, pr, sha, baseBranch, baseSha, approval, pendingOpKey }) {
    if (!SHA_PATTERN.test(sha) || typeof approval?.sha !== 'string' || approval.sha.toLowerCase() !== sha ||
        approval.pr !== pr || typeof approval.repository !== 'string' || approval.repository.toLowerCase() !== repository.toLowerCase()) {
      conflict('合并授权与仓库、PR 或完整候选 SHA 不匹配');
    }
    if (pendingOpKey) {
      const current = await client.getPullRequest?.({ repository, pr });
      checkTarget(current, repository, pr, sha);
      if (current?.state === 'closed' && current.merged === false) {
        return { ok: false, blocked: true, reason: 'pr-closed-unmerged' };
      }
      if (current?.pr !== pr || current.head !== sha || current.merged !== true ||
          !SHA_PATTERN.test(current.mergeSha)) pendingReceipt();
      return { ok: true, mergeSha: current.mergeSha, reconciled: true };
    }
    baseSha ??= await readBaseSha(repository, baseBranch);
    const merged = await client.mergePullRequest({ repository, pr, sha, baseSha, approval });
    checkTarget(merged, repository, pr, sha);
    if (merged?.merged === false) conflict('托管端拒绝合并候选');
    if (!SHA_PATTERN.test(merged?.mergeSha)) pendingReceipt();
    return { ok: true, mergeSha: merged.mergeSha, reconciled: false };
  }

  return {
    readBaseSha,
    prepareWrite: async (repository, branch) => ({ baseSha: await readBaseSha(repository, branch) }),
    pushCandidate,
    ensurePullRequest,
    readChecks,
    triggerRerun,
    mergePullRequest,
  };
}
