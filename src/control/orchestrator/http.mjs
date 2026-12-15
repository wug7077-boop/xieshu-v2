/**
 * Unified orchestration HTTP & SSE routes mounted on xieshu-daemon (4330).
 * Exposes:
 *   GET  /api/runs                  -> list runs + locks + stats
 *   POST /api/runs                  -> start a run of any registered Flow
 *   GET  /api/runs/:runId           -> full run tree (runs, steps, waits, artifacts, sessions, locks, events)
 *   POST /api/runs/:runId/cancel    -> cascade cancel entire run tree + release locks
 *   POST /api/waits/:waitId/resolve -> unified human decision endpoint
 *   GET  /api/locks                 -> list active resource_locks
 *   GET  /api/events                -> SSE stream over run_events.event_seq (Last-Event-ID)
 */
import { communicationError } from '../../domain/communication.mjs';

function sendJson(req, res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
}

function hasGlobalScope(grant) {
  return !grant || grant.scopes?.some(s => s.repository === 'global' && !s.threadId);
}

function permitsRepository(grant, repository) {
  if (!grant || hasGlobalScope(grant)) return true;
  if (!repository) return false;
  const target = repository.toLowerCase();
  return Boolean(grant.scopes?.some(s => s.repository === target));
}

function requireOperatorOrWorkbench(grant) {
  if (grant && !['operator', 'workbench'].includes(grant.role)) {
    throw communicationError(403, 'scope-denied', '只有 operator 或 workbench 凭据可执行该编排操作');
  }
}

function streamRunEvents(req, res, store, query, grant, { pollIntervalMs = 250, heartbeatIntervalMs = 15_000 } = {}) {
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
      if (!target || !permitsRepository(grant, target.repository)) {
        throw communicationError(403, 'scope-denied', '接入身份未获该编排事件流授权');
      }
    }
  }

  res.shouldKeepAlive = false;
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  res.flushHeaders?.();

  let timer;
  let lastFrameAt = Date.now();
  const stop = () => { if (timer) { clearTimeout(timer); timer = null; } };
  req.once('close', stop);
  res.once('close', stop);

  function pump() {
    if (res.destroyed) return;
    try {
      const events = store.readEventsAfter(afterSeq, filter, 100);
      for (const ev of events) {
        afterSeq = ev.eventSeq;
        if (grant && !hasGlobalScope(grant)) {
          const run = store.getRun(ev.runId);
          if (!run || !permitsRepository(grant, run.repository)) continue;
        }
        lastFrameAt = Date.now();
        if (!res.write(`id: ${ev.eventSeq}\nevent: run-event\ndata: ${JSON.stringify(ev)}\n\n`)) {
          res.once('drain', pump);
          return;
        }
      }
      if (Date.now() - lastFrameAt >= heartbeatIntervalMs) {
        lastFrameAt = Date.now();
        res.write(': keepalive\n\n');
      }
    } catch {
      return res.end();
    }
    timer = setTimeout(pump, pollIntervalMs);
    timer.unref?.();
  }
  pump();
}

/**
 * Returns `true` if the request matched an `/api/...` orchestration route, otherwise `false`.
 */
export async function handleOrchestratorHttp({
  req, res, pathname, query, readJson, orchestrator, store, grant = null, actor = 'operator',
}) {
  if (!pathname.startsWith('/api/')) return false;

  if (pathname === '/api/locks') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw communicationError(405, 'method-not-allowed', '仅支持 GET');
    const allLocks = store.listLocks(query.prefix || null);
    const locks = hasGlobalScope(grant)
      ? allLocks
      : allLocks.filter(lock => {
          const run = store.getRun(lock.ownerRunId);
          return run && permitsRepository(grant, run.repository);
        });
    sendJson(req, res, 200, { locks, stats: orchestrator.stats() });
    return true;
  }

  if (pathname === '/api/events') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw communicationError(405, 'method-not-allowed', '仅支持 GET');
    streamRunEvents(req, res, store, query, grant);
    return true;
  }

  if (pathname === '/api/runs') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (query.repository && !permitsRepository(grant, query.repository)) {
        throw communicationError(403, 'scope-denied', '接入身份未获该仓库授权');
      }
      const status = query.status ? query.status.split(',').filter(Boolean) : undefined;
      const runs = store.listRuns({
        repository: query.repository || undefined,
        status,
        rootOnly: query.rootOnly === '1' || query.rootOnly === 'true',
        limit: query.limit ? Math.min(500, Math.max(1, Number(query.limit) || 100)) : 100,
      }).filter(run => permitsRepository(grant, run.repository));
      const allowedRunIds = new Set(runs.map(r => r.runId));
      const openWaits = store.listOpenWaits().filter(w => {
        if (hasGlobalScope(grant)) return true;
        const run = store.getRun(w.runId);
        return run && permitsRepository(grant, run.repository);
      });
      const locks = store.listLocks().filter(lock => {
        if (hasGlobalScope(grant)) return true;
        if (allowedRunIds.has(lock.ownerRunId)) return true;
        const run = store.getRun(lock.ownerRunId);
        return run && permitsRepository(grant, run.repository);
      });
      sendJson(req, res, 200, {
        runs,
        openWaits,
        locks,
        flows: orchestrator.listFlows(),
        stats: orchestrator.stats(),
      });
      return true;
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (!body?.flowType || !body?.repository) {
        throw communicationError(400, 'invalid-run-request', '启动编排需要 flowType 和 repository');
      }
      if (!permitsRepository(grant, body.repository)) {
        throw communicationError(403, 'scope-denied', '接入身份未获该仓库启动编排授权');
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
      sendJson(req, res, 201, { run });
      return true;
    }
    throw communicationError(405, 'method-not-allowed', '支持 GET / POST');
  }

  const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
  if (runMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw communicationError(405, 'method-not-allowed', '仅支持 GET');
    const view = store.runTreeView(decodeURIComponent(runMatch[1]));
    if (!view) throw communicationError(404, 'run-not-found', '找不到对应编排 Run');
    if (!permitsRepository(grant, view.target.repository)) {
      throw communicationError(403, 'scope-denied', '接入身份未获该编排详情授权');
    }
    sendJson(req, res, 200, view);
    return true;
  }

  const cancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelMatch) {
    if (req.method !== 'POST') throw communicationError(405, 'method-not-allowed', '仅支持 POST');
    requireOperatorOrWorkbench(grant);
    const runId = decodeURIComponent(cancelMatch[1]);
    const existing = store.getRun(runId);
    if (!existing) throw communicationError(404, 'run-not-found', '找不到对应编排 Run');
    if (!permitsRepository(grant, existing.repository)) {
      throw communicationError(403, 'scope-denied', '接入身份未获该编排取消授权');
    }
    const body = await readJson(req).catch(() => ({}));
    const result = orchestrator.cancelRun(runId, {
      actor: body?.actor ?? actor,
      reason: body?.reason ?? 'cancelled-by-operator',
    });
    sendJson(req, res, 200, result);
    return true;
  }

  const waitMatch = /^\/api\/waits\/([^/]+)\/resolve$/.exec(pathname);
  if (waitMatch) {
    if (req.method !== 'POST') throw communicationError(405, 'method-not-allowed', '仅支持 POST');
    requireOperatorOrWorkbench(grant);
    const waitId = decodeURIComponent(waitMatch[1]);
    const wait = store.getWait(waitId);
    if (!wait) throw communicationError(404, 'wait-not-found', '找不到对应等待项');
    const run = store.getRun(wait.runId);
    if (run && !permitsRepository(grant, run.repository)) {
      throw communicationError(403, 'scope-denied', '接入身份未获该等待项裁决授权');
    }
    const body = await readJson(req);
    const { resolvedBy, ...resolution } = body ?? {};
    const result = orchestrator.resolveWait(waitId, resolution, resolvedBy ?? actor);
    sendJson(req, res, 200, result);
    return true;
  }

  return false;
}
