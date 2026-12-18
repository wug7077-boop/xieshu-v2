/**
 * Unified orchestration HTTP & SSE routes mounted on xieshu-daemon (4330).
 * Exposes:
 *   GET  /api/runs                  -> list runs + locks + stats
 *   POST /api/runs                  -> start a run of any registered Flow (operator/workbench only)
 *   POST /api/quality-remediation/v1/runs -> start a scoped remediation run (operator only)
 *   GET  /api/runs/:runId           -> full run tree (runs, steps, waits, artifacts, sessions, locks, events)
 *   POST /api/runs/:runId/cancel    -> cascade cancel entire run tree + release locks (operator/workbench only)
 *   POST /api/waits/:waitId/resolve -> unified human decision endpoint (operator/workbench only)
 *   GET  /api/locks                 -> list active resource_locks
 *   GET  /api/events                -> SSE stream over run_events.event_seq (Last-Event-ID)
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { remediationRunPath, taskDigest } from '@xieshu-v2/quality-runtime/tasks';
import { communicationError } from '../../domain/communication.mjs';
import { reviewAcceptanceIds } from '../../domain/issue-card.mjs';
import { codingDecisionView } from './flows/coding-decisions.mjs';

const methodNotAllowed = allow => communicationError(405, 'method-not-allowed', '接口不支持该请求方法', { allow });

function sendJson(req, res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
}

function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw communicationError(400, 'invalid-path-parameter', '路径参数编码无效');
  }
}

function hasGlobalScope(grant) {
  return !grant || grant.scopes?.some(s => s.repository === 'global' && !s.threadId);
}

/** Repo-wide permission (excludes thread-scoped agent credentials). */
function permitsRepository(grant, repository) {
  if (!grant || hasGlobalScope(grant)) return true;
  if (!repository) return false;
  const target = repository.toLowerCase();
  return Boolean(grant.scopes?.some(s => s.repository === target && !s.threadId));
}

/** Run-level read permission: respects thread-scoped agent isolation. */
function permitsRun(grant, run) {
  if (!grant || hasGlobalScope(grant)) return true;
  if (!run?.repository) return false;
  const target = run.repository.toLowerCase();
  return Boolean(grant.scopes?.some(s =>
    s.repository === target && (!s.threadId || (run.threadId && s.threadId === run.threadId)),
  ));
}

function requireOperatorOrWorkbench(grant) {
  if (grant && !['operator', 'workbench'].includes(grant.role)) {
    throw communicationError(403, 'scope-denied', '只有 operator 或 workbench 凭据可执行该编排操作');
  }
}

function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

function redactWorktreeKey(resourceKey) {
  if (typeof resourceKey !== 'string' || !resourceKey.startsWith('worktree:')) return resourceKey;
  const rawPath = resourceKey.slice('worktree:'.length);
  const label = path.basename(rawPath) || 'worktree';
  return `worktree:${label}#${shortHash(rawPath)}`;
}

function redactPathToken(filePath) {
  if (typeof filePath !== 'string' || !filePath) return filePath;
  if (path.isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath) || filePath.includes('..')) {
    return path.basename(filePath);
  }
  return filePath;
}

function redactRunForWorkbench(run) {
  if (!run) return run;
  const { cwd: _cwd, worktreePath: _wt, ...safeContext } = run.context ?? {};
  if (run.configSnapshot?.qualityTask && safeContext.investigationScope) {
    safeContext.investigationScope={objective:safeContext.investigationScope.objective};
  }
  if (safeContext.delivery) {
    // The browser can join this identity to an independently approved card in
    // project-admin. Do not forward the coder's private snapshot or evidence.
    const { reviewCard, candidateEvidence, agreement, ...delivery } = safeContext.delivery;
    if (run.flowType === 'single-pr-delivery' && /^[a-f0-9]{64}$/.test(reviewCard?.revision ?? '') &&
        typeof reviewCard.acceptance === 'string') {
      delivery.agreement = {
        revision: reviewCard.revision,
        criteria: reviewAcceptanceIds(reviewCard).filter(id => /^AC[1-9]\d*$/.test(id)),
      };
    }
    safeContext.delivery = delivery;
  }
  return { ...run, context: safeContext };
}

// Old approval cards asserted a review pass even for skipped or waived reviews.
// Correct the projection of still-actionable cards without rewriting the journal.
function currentWait(wait, store) {
  if (wait.status === 'open' && wait.kind === 'user_input' && wait.stepId === 'coding') {
    return codingDecisionView(wait, store.getRun(wait.runId));
  }
  if (wait.status !== 'open' || wait.stepId !== 'awaiting_approval' || wait.kind !== 'approval' ||
      !wait.card || wait.card.reviewStatus || !wait.binding?.pr) return wait;
  const run = store.getRun(wait.runId);
  if (run?.flowType !== 'single-pr-delivery') return wait;
  const { riskAcceptance, requireReview } = run.context;
  const waived = riskAcceptance && riskAcceptance.sha === wait.binding.sha;
  const note = waived ? '人工已接受审查风险 · ' + riskAcceptance.reason :
    requireReview === false ? '已跳过独立审查' : '旧审批卡缺少逐项审查状态，请核对原审查证据';
  return { ...wait, card: { ...wait.card, reviewStatus: waived || requireReview === false ? 'waived' : 'pending',
    summary: note + ' · 等待人工合并批准' } };
}

function redactStepForWorkbench(step, rootRunId) {
  const { pendingOpMeta, output, ...rest } = step;
  if (step.stepId==='run_investigation' && /^qc-[a-f0-9]{64}$/.test(rootRunId)) {
    return {...rest,output:output ? {findings:output.findings} : null};
  }
  if (step.stepId !== 'opening') return pendingOpMeta?.sessionLaunch || pendingOpMeta?.reviewReceipt ? rest : step;
  // The native worktree plan includes the source checkout and the full private brief.
  const { worktreePath, ...safeOutput } = output ?? {};
  return { ...rest, output: output == null ? null : safeOutput };
}

function redactLockForWorkbench(lock) {
  if (!lock) return lock;
  const { worktreePath: _wt, cwd: _cwd, ...safeMeta } = lock.meta ?? {};
  return { ...lock, resourceKey: redactWorktreeKey(lock.resourceKey), meta: safeMeta };
}

function redactSessionForWorkbench(session) {
  if (!session) return session;
  const { worktreePath: _wt, ...rest } = session;
  return rest;
}

function redactArtifactForWorkbench(artifact) {
  if (!artifact || !['media', 'log'].includes(artifact.kind)) return artifact;
  return {
    ...artifact,
    payload: {
      ...artifact.payload,
      artifactPath: redactPathToken(artifact.payload?.artifactPath),
    },
  };
}

function redactEventForWorkbench(event) {
  if (!event || !event.data) return event;
  const data = { ...event.data };
  if (data.stepId==='run_investigation' && /^qc-[a-f0-9]{64}$/.test(event.rootRunId ?? event.runId) && data.output) {
    data.output={findings:data.output.findings};
  }
  if (data.output?.worktreePath) {
    const { worktreePath, ...safeOutput } = data.output;
    data.output = safeOutput;
  }
  if (typeof data.resourceKey === 'string') data.resourceKey = redactWorktreeKey(data.resourceKey);
  if (typeof data.worktreePath === 'string') delete data.worktreePath;
  if (typeof data.cwd === 'string') delete data.cwd;
  return { ...event, data };
}

function streamRunEvents(
  req,
  res,
  store,
  query,
  grant,
  { pollIntervalMs = 250, heartbeatIntervalMs = 15_000, subscriptions = null, reauthenticate = null } = {},
) {
  const rawAfter = req.headers['last-event-id'] ?? query.afterSeq ?? '0';
  if (!/^\d+$/.test(String(rawAfter))) {
    throw communicationError(400, 'invalid-sequence', 'afterSeq 须为非负整数');
  }
  let afterSeq = Number(rawAfter);
  const filter = {
    ...(query.rootRunId && { rootRunId: query.rootRunId }),
    ...(query.runId && { runId: query.runId }),
  };

  if (grant && !hasGlobalScope(grant)) {
    const checkRunId = filter.runId ?? filter.rootRunId;
    if (checkRunId) {
      const target = store.getRun(checkRunId);
      if (!target || !permitsRun(grant, target)) {
        throw communicationError(403, 'scope-denied', '接入身份未获该编排事件流授权');
      }
    }
  }

  res.shouldKeepAlive = false;
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  res.flushHeaders?.();

  let timer = null;
  let closed = false;
  let lastFrameAt = Date.now();

  function cleanup() {
    closed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    res.off('drain', pump);
    subscriptions?.delete(stop);
  }
  function stop() {
    cleanup();
    if (!res.destroyed) {
      res.end();
      res.destroy();
    }
  }
  subscriptions?.add(stop);
  req.once('close', cleanup);
  res.once('close', cleanup);

  function pump() {
    if (closed || res.destroyed) return;
    let activeGrant = grant;
    if (reauthenticate) {
      try {
        activeGrant = reauthenticate();
      } catch {
        stop();
        return;
      }
    }
    const isWorkbench = activeGrant?.role === 'workbench';
    try {
      const events = store.readEventsAfter(afterSeq, filter, 100);
      for (const ev of events) {
        afterSeq = ev.eventSeq;
        if (activeGrant && !hasGlobalScope(activeGrant)) {
          const run = store.getRun(ev.runId);
          if (!run || !permitsRun(activeGrant, run)) continue;
        }
        const out = isWorkbench ? redactEventForWorkbench(ev) : ev;
        lastFrameAt = Date.now();
        if (!res.write(`id: ${ev.eventSeq}\nevent: run-event\ndata: ${JSON.stringify(out)}\n\n`)) {
          if (!closed) res.once('drain', pump);
          return;
        }
      }
      if (Date.now() - lastFrameAt >= heartbeatIntervalMs) {
        lastFrameAt = Date.now();
        res.write(': keepalive\n\n');
      }
    } catch {
      stop();
      return;
    }
    if (!closed && !res.destroyed) {
      timer = setTimeout(pump, pollIntervalMs);
      timer.unref?.();
    }
  }
  pump();
}

/**
 * Returns `true` if the request matched an `/api/...` orchestration route, otherwise `false`.
 */
export async function handleOrchestratorHttp({
  req, res, pathname, query, readJson, orchestrator, store, verifyQuality, grant = null, actor = 'operator',
  subscriptions = null, reauthenticate = null,
}) {
  if (!pathname.startsWith('/api/')) return false;
  const isWorkbench = grant?.role === 'workbench';

  if (pathname === '/api/locks') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw methodNotAllowed('GET, HEAD');
    const allLocks = store.listLocks(query.prefix || null);
    const locks = (hasGlobalScope(grant)
      ? allLocks
      : allLocks.filter(lock => {
          const run = store.getRun(lock.ownerRunId);
          return run && permitsRun(grant, run);
        })
    ).map(lock => (isWorkbench ? redactLockForWorkbench(lock) : lock));
    sendJson(req, res, 200, { locks, stats: orchestrator.stats() });
    return true;
  }

  if (pathname === '/api/events') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw methodNotAllowed('GET, HEAD');
    streamRunEvents(req, res, store, query, grant, { subscriptions, reauthenticate });
    return true;
  }

  const remediation = pathname === remediationRunPath;
  if (remediation && req.method !== 'POST') throw methodNotAllowed('POST');
  if (remediation || pathname === '/api/runs') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (query.repository && !permitsRepository(grant, query.repository)) {
        const repoLower = query.repository.toLowerCase();
        const hasScopedRepo = Boolean(grant?.scopes?.some(s => s.repository === repoLower));
        if (!hasScopedRepo) throw communicationError(403, 'scope-denied', '接入身份未获该仓库授权');
      }
      const status = query.status ? query.status.split(',').filter(Boolean) : undefined;
      const runs = store.listRuns({
        repository: query.repository || undefined,
        status,
        rootOnly: query.rootOnly === '1' || query.rootOnly === 'true',
        limit: query.limit ? Math.min(500, Math.max(1, Number(query.limit) || 100)) : 100,
      }).filter(run => permitsRun(grant, run));
      const allowedRunIds = new Set(runs.map(r => r.runId));
      const openWaits = store.listOpenWaits().filter(w => {
        if (hasGlobalScope(grant)) return true;
        const run = store.getRun(w.runId);
        return run && permitsRun(grant, run);
      });
      const locks = store.listLocks().filter(lock => {
        if (hasGlobalScope(grant)) return true;
        if (allowedRunIds.has(lock.ownerRunId)) return true;
        const run = store.getRun(lock.ownerRunId);
        return run && permitsRun(grant, run);
      });
      sendJson(req, res, 200, {
        runs: isWorkbench ? runs.map(redactRunForWorkbench) : runs,
        openWaits: openWaits.map(wait => currentWait(wait, store)),
        locks: isWorkbench ? locks.map(redactLockForWorkbench) : locks,
        flows: orchestrator.listFlows(),
        stats: orchestrator.stats(),
      });
      return true;
    }
    if (req.method === 'POST') {
      requireOperatorOrWorkbench(grant);
      const body = await readJson(req);
      if (!body?.flowType || !body?.repository) {
        throw communicationError(400, 'invalid-run-request', '启动编排需要 flowType 和 repository');
      }
      const qualityTask = Boolean(body.configSnapshot?.qualityTask);
      if ((remediation || qualityTask) && grant?.role!=='operator') {
        throw communicationError(403,'scope-denied','整改委派仅由操作员确认');
      }
      if (remediation !== qualityTask) {
        throw communicationError(400,'quality-route-mismatch','整改任务必须携带确认范围并通过专用入口提交');
      }
      if (!permitsRepository(grant, body.repository)) {
        throw communicationError(403, 'scope-denied', '接入身份未获该仓库启动编排授权');
      }
      if (remediation) {
        let digest;
        if (typeof body.runId === 'string' && /^qc-[a-f0-9]{64}$/.test(body.runId)) {
          try { digest = await verifyQuality?.(body.runId); } catch { /* fail closed */ }
        }
        if (!digest || taskDigest(body) !== digest) {
          throw communicationError(403,'quality-confirmation-required','整改预留缺失、范围不符或已失效，请重新核验');
        }
      }
      if (body.parentRunId) {
        const parent = store.getRun(body.parentRunId);
        if (!parent) throw communicationError(404, 'parent-run-not-found', '找不到对应的父编排 Run');
        if (!permitsRepository(grant, parent.repository)) {
          throw communicationError(403, 'scope-denied', '接入身份未获父编排所属仓库授权');
        }
      }
      const run = orchestrator.startRun({
        runId: body.runId,
        flowType: body.flowType,
        repository: body.repository,
        externalRef: body.externalRef ?? null,
        threadId: body.threadId ?? null,
        parentRunId: body.parentRunId ?? null,
        configSnapshot: body.configSnapshot ?? {},
        input: body.input ?? {},
        priority: body.priority ?? 0,
      });
      sendJson(req, res, 201, { run: isWorkbench ? redactRunForWorkbench(run) : run });
      return true;
    }
    throw methodNotAllowed('GET, HEAD, POST');
  }

  const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
  if (runMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw methodNotAllowed('GET, HEAD');
    const view = store.runTreeView(safeDecodeSegment(runMatch[1]));
    if (!view) throw communicationError(404, 'run-not-found', '找不到对应编排 Run');
    if (!permitsRun(grant, view.target)) {
      throw communicationError(403, 'scope-denied', '接入身份未获该编排详情授权');
    }
    const allowedRuns = view.runs.filter(r => permitsRun(grant, r));
    const allowedIds = new Set(allowedRuns.map(r => r.runId));
    const filteredView = {
      rootRunId: view.rootRunId,
      target: isWorkbench ? redactRunForWorkbench(view.target) : view.target,
      runs: isWorkbench ? allowedRuns.map(redactRunForWorkbench) : allowedRuns,
      stepsByRun: Object.fromEntries(
        Object.entries(view.stepsByRun).filter(([id]) => allowedIds.has(id))
          .map(([id, steps]) => [id, isWorkbench ? steps.map(step=>redactStepForWorkbench(step,view.rootRunId)) : steps]),
      ),
      waitsByRun: Object.fromEntries(
        Object.entries(view.waitsByRun).filter(([id]) => allowedIds.has(id))
          .map(([id, waits]) => [id, waits.map(wait => currentWait(wait, store))]),
      ),
      artifacts: view.artifacts
        .filter(a => allowedIds.has(a.runId))
        .map(a => (isWorkbench ? redactArtifactForWorkbench(a) : a)),
      sessions: view.sessions
        .filter(s => allowedIds.has(s.runId))
        .map(s => (isWorkbench ? redactSessionForWorkbench(s) : s)),
      locks: view.locks
        .filter(l => allowedIds.has(l.ownerRunId))
        .map(l => (isWorkbench ? redactLockForWorkbench(l) : l)),
      events: view.events
        .filter(e => allowedIds.has(e.runId))
        .map(e => (isWorkbench ? redactEventForWorkbench(e) : e)),
    };
    sendJson(req, res, 200, filteredView);
    return true;
  }

  const cancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelMatch) {
    if (req.method !== 'POST') throw methodNotAllowed('POST');
    requireOperatorOrWorkbench(grant);
    const runId = safeDecodeSegment(cancelMatch[1]);
    const existing = store.getRun(runId);
    if (!existing) throw communicationError(404, 'run-not-found', '找不到对应编排 Run');
    if (!permitsRepository(grant, existing.repository)) {
      throw communicationError(403, 'scope-denied', '接入身份未获该编排取消授权');
    }
    const body = await readJson(req).catch(() => ({}));
    const result = orchestrator.cancelRun(runId, {
      actor,
      reason: body?.reason ?? 'cancelled-by-operator',
    });
    sendJson(req, res, result.cancellingRunIds.length ? 202 : 200, result);
    return true;
  }

  const waitMatch = /^\/api\/waits\/([^/]+)\/resolve$/.exec(pathname);
  if (waitMatch) {
    if (req.method !== 'POST') throw methodNotAllowed('POST');
    requireOperatorOrWorkbench(grant);
    const waitId = safeDecodeSegment(waitMatch[1]);
    const wait = store.getWait(waitId);
    if (!wait) throw communicationError(404, 'wait-not-found', '找不到对应等待项');
    const run = store.getRun(wait.runId);
    if (run && !permitsRepository(grant, run.repository)) {
      throw communicationError(403, 'scope-denied', '接入身份未获该等待项裁决授权');
    }
    const body = await readJson(req);
    const { resolvedBy: _ignored, ...resolution } = body ?? {};
    const result = orchestrator.resolveWait(waitId, resolution, actor);
    sendJson(req, res, 200, {
      wait: result.wait,
      run: isWorkbench ? redactRunForWorkbench(result.run) : result.run,
    });
    return true;
  }

  return false;
}
