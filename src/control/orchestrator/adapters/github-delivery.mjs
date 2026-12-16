import { SHA_PATTERN, validateWaitResolution } from '../../../platform/contracts/orchestration.mjs';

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
}

/**
 * Thin naturally-idempotent GitHub/Git delivery adapter (K2 + K3).
 * Replaces the 228-line separated-gate-executor + gate_intents table with simple
 * target-native idempotency:
 * - `pushCandidate`: validates path/sensitive policy before push; git push of (branch, sha) is naturally idempotent.
 * - `ensurePullRequest`: checks existing open PR by `head=branch` BEFORE creating (never duplicates PRs).
 * - `readChecks`: reads CI check status for (pr, sha, baseSha).
 * - `triggerRerun`: triggers rerun only once per (pr, sha, baseSha) via pendingOpKey readback.
 * - `prepareMerge`: passes exact 40-char `sha` to GitHub Merge API (server rejects drift) and
 *   reads back `mergeSha` on ambiguous transport failures.
 */
export function createGitHubDeliveryAdapter({ client, job = 'delivery-checks' }) {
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

  function sameAttempt(receipt, { repository, pr, sha, baseBranch, baseSha, runId, attempt, operationKey }) {
    return Boolean(receipt && runId != null && receipt.runId === runId && receipt.attempt === attempt &&
      receipt.baseSha === baseSha && receipt.repository === repository && receipt.pr === pr &&
      SHA_PATTERN.test(sha) && (receipt.sha ?? receipt.headSha) === sha &&
      (receipt.headSha === undefined || receipt.headSha === sha) &&
      baseBranch && receipt.baseBranch === baseBranch && job && receipt.job === job &&
      receipt.operationKey === operationKey && (attempt === 1 || operationKey));
  }

  async function readChecks({ repository, pr, sha, baseBranch, baseSha, attempt = 1, runId, operationKey }) {
    const query = { repository, pr, sha, baseBranch, job, baseSha, attempt, ...(runId != null && { runId, operationKey }) };
    const res = await client.readChecks(query);
    if (res == null) return { status: 'unknown' };
    checkTarget(res, repository, pr, sha);
    if (runId != null) checkRerun(res, runId, attempt);
    if (!Number.isSafeInteger(res.runId) || res.runId < 1 ||
        !sameAttempt(res, { ...query, runId: runId ?? res.runId })) return { status: 'pending' };
    return {
      status: res.status, // 'pending' | 'passed' | 'failed'
      runId: res.runId ?? null,
      attempt: res.attempt ?? attempt,
      baseSha: res.baseSha?.toLowerCase() ?? baseSha,
      checks: Array.isArray(res.checks) ? res.checks : [],
      failureSummary: res.failureSummary ?? null,
    };
  }

  async function triggerRerun({ repository, pr, sha, baseBranch, ciRunId, expectedAttempt, pendingOpKey,
    operationKey, baseSha }) {
    if (!Number.isSafeInteger(ciRunId) || ciRunId <= 0 || !Number.isSafeInteger(expectedAttempt) || expectedAttempt < 2) {
      conflict('重测缺少原运行编号或下一轮次');
    }
    const liveBase = baseSha ?? await readBaseSha(repository, baseBranch);
    const target = { repository, pr, sha, baseBranch, job, baseSha: liveBase, runId: ciRunId,
      operationKey: pendingOpKey ?? operationKey };
    const query = { ...target, attempt: expectedAttempt };
    // A missing or older receipt is never a reason to repeat the POST.
    const receipt = pendingOpKey
      ? await client.readChecks?.(query)
      : await client.triggerRerun({ ...target, expectedAttempt });
    checkTarget(receipt, repository, pr, sha);
    checkRerun(receipt, ciRunId, expectedAttempt);
    if (!sameAttempt(receipt, query)) pendingReceipt();
    return { ok: true, runId: ciRunId, attempt: expectedAttempt, baseSha: liveBase, reconciled: Boolean(pendingOpKey) };
  }

  async function prepareMerge({ repository, pr, sha, baseBranch, baseSha, approval, pendingOpKey }) {
    if (approval?.action !== 'approve' || !Number.isSafeInteger(pr) || pr < 1 || !SHA_PATTERN.test(sha) ||
        !validateWaitResolution({ kind: 'approval', status: 'open', binding: { repository, pr, sha } }, approval).valid) {
      conflict('合并授权与仓库、PR 或完整候选 SHA 不匹配');
    }
    // A prior merge can itself advance the remote base. Read its receipt
    // before preflighting a write, and never resend an unconfirmed request.
    if (pendingOpKey) {
      const current = await client.getPullRequest?.({ repository, pr });
      checkTarget(current, repository, pr, sha);
      if (current?.pr !== pr || current.head !== sha) return { ok: false, pending: true };
      if (current.merged === true && SHA_PATTERN.test(String(current.mergeSha ?? '').toLowerCase())) {
        return { ok: true, mergeSha: current.mergeSha.toLowerCase(), reconciled: true };
      }
      if (current.state === 'closed' && current.merged === false) {
        return { ok: false, blocked: true, reason: 'pr-closed-unmerged' };
      }
      return { ok: false, pending: true };
    }
    const liveBase = await readBaseSha(repository, baseBranch);
    if (liveBase !== baseSha) return { ok: false, blocked: true, reason: '目标分支已变化，须重新核对并重测' };
    return { commit: async () => {
      const merged = await client.mergePullRequest({ repository, pr, sha, baseSha: liveBase, approval });
      checkTarget(merged, repository, pr, sha);
      if (merged?.merged === false) conflict('托管端拒绝合并候选');
      const mergeSha = String(merged?.mergeSha ?? '').toLowerCase();
      if (merged?.merged !== true || !SHA_PATTERN.test(mergeSha) ||
          (merged.baseSha !== undefined && merged.baseSha !== liveBase)) {
        return { ok: false, pending: true };
      }
      return { ok: true, mergeSha, reconciled: false };
    } };
  }

  // Existing adapter callers use a single call. The orchestrator uses the
  // split form above so it can persist its operation key after preflight.
  async function mergePullRequest(target) {
    const prepared = await prepareMerge(target);
    const result = prepared.commit ? await prepared.commit() : prepared;
    if (result.pending) pendingReceipt();
    return result;
  }

  return {
    readBaseSha,
    pushCandidate,
    ensurePullRequest,
    readChecks,
    triggerRerun,
    prepareMerge,
    mergePullRequest,
  };
}
