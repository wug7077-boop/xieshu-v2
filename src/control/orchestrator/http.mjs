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

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function streamRunEvents(req, res, store, query, { pollIntervalMs = 250, heartbeatIntervalMs = 15_000 } = {}) {
  const rawAfter = req.headers['last-event-id'] ?? query.afterSeq ?? '0';
  if (!/^\d+$/.test(String(rawAfter))) {
    throw communicationError(400, 'invalid-sequence', 'afterSeq 须为非负整数');
  }
  let afterSeq = Number(rawAfter);
  const filter = {
    ...(query.rootRunId && { rootRunId: query.rootRunId }),
    ...(query.runId && { runId: query.runId }),
  };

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
  req, res, pathname, query, readJson, orchestrator, store, actor = 'operator',
}) {
  if (!pathname.startsWith('/api/')) return false;

  if (pathname === '/api/locks') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw communicationError(405, 'method-not-allowed', '仅支持 GET');
    const locks = store.listLocks(query.prefix || null);
    sendJson(res, 200, { locks, stats: orchestrator.stats() });
    return true;
  }

  if (pathname === '/api/events') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw communicationError(405, 'method-not-allowed', '仅支持 GET');
    streamRunEvents(req, res, store, query);
    return true;
  }

  if (pathname === '/api/runs') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const status = query.status ? query.status.split(',').filter(Boolean) : undefined;
      const runs = store.listRuns({
        repository: query.repository || undefined,
        status,
        rootOnly: query.rootOnly === '1' || query.rootOnly === 'true',
        limit: query.limit ? Math.min(500, Math.max(1, Number(query.limit) || 100)) : 100,
      });
      const openWaits = store.listOpenWaits();
      const locks = store.listLocks();
      sendJson(res, 200, {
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
      sendJson(res, 201, { run });
      return true;
    }
    throw communicationError(405, 'method-not-allowed', '支持 GET / POST');
  }

  const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
  if (runMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw communicationError(405, 'method-not-allowed', '仅支持 GET');
    const view = store.runTreeView(decodeURIComponent(runMatch[1]));
    if (!view) throw communicationError(404, 'run-not-found', '找不到对应编排 Run');
    sendJson(res, 200, view);
    return true;
  }

  const cancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelMatch) {
    if (req.method !== 'POST') throw communicationError(405, 'method-not-allowed', '仅支持 POST');
    const body = await readJson(req).catch(() => ({}));
    const result = orchestrator.cancelRun(decodeURIComponent(cancelMatch[1]), {
      actor: body?.actor ?? actor,
      reason: body?.reason ?? 'cancelled-by-operator',
    });
    sendJson(res, 200, result);
    return true;
  }

  const waitMatch = /^\/api\/waits\/([^/]+)\/resolve$/.exec(pathname);
  if (waitMatch) {
    if (req.method !== 'POST') throw communicationError(405, 'method-not-allowed', '仅支持 POST');
    const body = await readJson(req);
    const { resolvedBy, ...resolution } = body ?? {};
    const result = orchestrator.resolveWait(decodeURIComponent(waitMatch[1]), resolution, resolvedBy ?? actor);
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
