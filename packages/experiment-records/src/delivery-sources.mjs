import { orderedTimeline } from './deliveries.mjs';

const workflowIdFormat = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const runIdFormat = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function missing() {
  return Object.assign(new Error('没有此交付运行'), { status: 404 });
}

export function combineDeliverySources(archive, live) {
  async function listWithStatus() {
    const signed = await archive.list();
    if (!live) return { deliveries: signed, liveStatus: { status: 'disabled' } };
    let active;
    try {
      active = await live.list();
    } catch (error) {
      if (error.status !== 503) throw error;
      return { deliveries: signed, liveStatus: { status: 'offline', message: '暂时无法读取 Temporal，当前列表仅含签收归档。' } };
    }
    const tasks = new Map(active.map(row => [row.workflowId, row]));
    for (const row of signed) {
      const current = tasks.get(row.workflowId);
      if (!current) {
        tasks.set(row.workflowId, row);
      } else if (row.runId === current.runId) {
        const issue = current.repository === row.repository ? current.issue : undefined;
        tasks.set(row.workflowId, {
          ...(issue !== undefined && { issue }), ...row,
          ...(current.runs?.length > 1 && { runs: current.runs }),
        });
      } else if (current.runs && !current.runs.some(run => run.runId === row.runId)) {
        tasks.set(row.workflowId, { ...current, runs: [...current.runs, { runId: row.runId, status: 'COMPLETED' }] });
      }
    }
    return { deliveries: [...tasks.values()], liveStatus: { status: 'available' } };
  }

  async function fromArchive(id, signed, eventKey, online) {
    if (!live) return eventKey == null ? archive.read(id) : archive.event(id, eventKey);
    if (eventKey != null) {
      let detail;
      try {
        detail = await archive.event(id, eventKey);
        if (detail.source !== 'index') return detail;
      } catch (error) {
        if (error.status !== 404 || !/^[1-9]\d*$/.test(eventKey)) throw error;
      }
      try {
        return await live.event(id, eventKey, signed.runId);
      } catch (error) {
        if (detail && [404, 503].includes(error.status)) return detail;
        throw error;
      }
    }
    const record = await archive.read(id);
    if (record.evidenceSource !== 'index') return record;
    // A machine may have the signed summary without its local history file.
    try {
      online ??= await live.read(id, signed.runId);
    } catch (error) {
      if ([404, 503].includes(error.status)) return record;
      throw error;
    }
    if (online.runId !== record.runId || online.repository !== record.repository ||
        online.mergeSha !== record.mergeSha || online.candidateSha !== record.candidateSha ||
        online.pr !== record.pr || (record.issue !== undefined && online.issue !== record.issue) ||
        online.timeline.length !== record.eventCount) {
      throw Object.assign(new Error('在线运行与签收索引不一致'), { status: 422 });
    }
    const highlighted = new Set(record.events.map(event => String(event.eventId)));
    const temporal = online.timeline.map(row => ({ ...row, highlighted: highlighted.has(row.key) }));
    const external = record.timeline.filter(row => row.source !== 'index');
    const codeGovernanceSummary = online.codeGovernanceSummary ?? record.codeGovernanceSummary ?? null;
    return { ...record, ...(online.issue !== undefined && { issue: online.issue }),
      evidenceSource: 'live', phase: online.phase, ciStatus: online.ciStatus,
      gateEvidence: online.gateEvidence,
      ...(codeGovernanceSummary && { codeGovernanceSummary }),
      evidenceEvents: online.evidenceEvents, githubReadback: record.githubReadback ?? online.githubReadback,
      timeline: orderedTimeline([...temporal, ...external]) };
  }

  async function select(id, runId, eventKey) {
    if (!workflowIdFormat.test(id) || (runId != null && !runIdFormat.test(runId))) throw missing();
    const signed = (await archive.list()).find(row => row.workflowId === id);
    if (signed && runId === signed.runId) return fromArchive(id, signed, eventKey);
    if (!live) {
      if (signed && runId == null) return fromArchive(id, signed, eventKey);
      throw missing();
    }
    // A signed run stays addressable even after a reset creates a new run of the same task.
    if (signed && runId == null) {
      let latest;
      try {
        latest = await live.read(id);
      } catch (error) {
        if ([404, 503].includes(error.status)) return eventKey == null ? archive.read(id) : archive.event(id, eventKey);
        throw error;
      }
      if (signed.runId === latest.runId) return fromArchive(id, signed, eventKey, latest);
      return eventKey == null ? latest : live.event(id, eventKey, latest.runId);
    }
    return eventKey == null ? live.read(id, runId) : live.event(id, eventKey, runId);
  }

  return {
    listWithStatus,
    async list() { return (await listWithStatus()).deliveries; },
    read: (id, runId) => select(id, runId),
    event: (id, key, runId) => select(id, runId, key),
  };
}
