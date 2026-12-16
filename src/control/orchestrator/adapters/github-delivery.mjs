import { SHA_PATTERN } from '../../../platform/contracts/orchestration.mjs';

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

  async function readChecks({ repository, pr, sha, baseSha, attempt = 1 }) {
    const res = await client.readChecks({ repository, pr, sha, baseSha, attempt });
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

  async function triggerRerun({ repository, pr, sha, baseBranch, ciRunId, expectedAttempt, pendingOpKey }) {
    const liveBase = await readBaseSha(repository, baseBranch);
    // Reconcile before posting if we already attempted rerun under pendingOpKey.
    if (pendingOpKey && typeof client.readChecks === 'function') {
      const current = await client.readChecks({ repository, pr, sha, baseSha: liveBase, runId: ciRunId });
      if (current && Number(current.attempt) >= expectedAttempt) {
        return { ok: true, runId: current.runId ?? ciRunId, attempt: current.attempt, baseSha: liveBase, reconciled: true };
      }
    }
    const res = await client.triggerRerun({ repository, pr, sha, baseSha: liveBase, runId: ciRunId, expectedAttempt });
    return {
      ok: true,
      runId: res?.runId ?? ciRunId,
      attempt: res?.attempt ?? expectedAttempt,
      baseSha: liveBase,
      reconciled: false,
    };
  }

  async function mergePullRequest({ repository, pr, sha, baseBranch, approval, pendingOpKey }) {
    if (!approval || String(approval.sha ?? '').toLowerCase() !== sha.toLowerCase() || approval.pr !== pr ||
        String(approval.repository ?? '').toLowerCase() !== repository.toLowerCase()) {
      throw Object.assign(new Error('合并授权与仓库、PR 或完整候选 SHA 不匹配'), { retryable: false });
    }
    // Reconcile first if prior attempt timed out after sending the merge request.
    if (pendingOpKey && typeof client.getPullRequest === 'function') {
      const current = await client.getPullRequest({ repository, pr });
      if (current?.merged && SHA_PATTERN.test(String(current.mergeSha ?? '').toLowerCase())) {
        return { ok: true, mergeSha: current.mergeSha.toLowerCase(), reconciled: true };
      }
      if (current?.state === 'closed' && !current.merged) {
        return { ok: false, blocked: true, reason: 'pr-closed-unmerged' };
      }
    }
    const liveBase = await readBaseSha(repository, baseBranch);
    const merged = await client.mergePullRequest({ repository, pr, sha, baseSha: liveBase, approval });
    const mergeSha = String(merged?.mergeSha ?? '').toLowerCase();
    if (!SHA_PATTERN.test(mergeSha)) {
      throw Object.assign(new Error('合并回执缺少完整 mergeSha，等待核对'), { retryable: true });
    }
    return { ok: true, mergeSha, reconciled: false };
  }

  return {
    readBaseSha,
    pushCandidate,
    ensurePullRequest,
    readChecks,
    triggerRerun,
    mergePullRequest,
  };
}
