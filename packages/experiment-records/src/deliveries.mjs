import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { deliveryGateEvidence } from './delivery-gates.mjs';
import { readDeliveryCodeGovernanceSummary } from './code-governance-evidence.mjs';
import path from 'node:path';
import { projectHistoryStep } from '@xieshu-v2/experiment-trace/layers';
import {
  projectDeliveryEvent,
  temporalEventDetail,
  temporalTimeline,
} from './delivery-event.mjs';
import { deliverySourceTimeline } from './delivery-source-timeline.mjs';
import { BRANCH, REPOSITORY } from './project-fields.mjs';

const WORKFLOW_ID = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const RUN_ID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const SHA = /^[a-f\d]{40}$/;
const HASH = /^[a-f\d]{64}$/;
const FINGERPRINT = /^[a-f\d]{12}$/;
const NAME = /^[a-zA-Z0-9][\w.:-]{0,199}$/;
const EVENT_TYPE = /^EVENT_TYPE_[A-Z_]+$/;
const INDEX_LIMIT = 256 * 1024;
const HISTORY_LIMIT = 8 * 1024 * 1024;
const SOURCE_FILES = new Set([
  'orca-create.json',
  'session-candidate.json',
  'candidate-ci.json',
]);

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function checked(value, format, label) {
  if (typeof value !== 'string' || !format.test(value))
    throw problem(422, '签收字段无效：' + label);
  return value;
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

async function directoryExists(dir) {
  try {
    if (!(await lstat(dir)).isDirectory())
      throw problem(422, '签收目录须为本机普通目录');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function readBytes(file, limit) {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (!stat.isFile()) throw problem(422, '证据须为普通文件');
    if (stat.size > limit) throw problem(413, '证据超过大小限制');
    const bytes = await handle.readFile();
    if (bytes.length > limit) throw problem(413, '证据超过大小限制');
    return bytes;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw problem(422, '证据须为普通文件');
    throw error;
  } finally {
    await handle?.close();
  }
}

function parse(bytes) {
  try {
    return JSON.parse(bytes);
  } catch {
    throw problem(422, '签收证据 JSON 无效');
  }
}

function githubUrl(value, repository, segment) {
  const prefix = 'https://github.com/' + repository + '/' + segment + '/';
  if (
    typeof value !== 'string' ||
    !value.startsWith(prefix) ||
    !/^[1-9]\d{0,15}$/.test(value.slice(prefix.length))
  )
    throw problem(422, '签收链接与目标仓库不符');
  return value;
}

function eventSummary(row) {
  if (!positive(row?.eventId)) throw problem(422, '签收事件号无效');
  const fields = {
    eventId: row.eventId,
    eventType: checked(row.eventType, EVENT_TYPE, 'eventType'),
  };
  for (const key of ['scheduledEventId', 'acceptedEventId', 'pr', 'issue',
    'verificationRunId', 'verificationAttempt', 'expectedAttempt']) {
    if (row[key] !== undefined) {
      if (!positive(row[key])) throw problem(422, '签收事件字段无效：' + key);
      fields[key] = row[key];
    }
  }
  for (const key of [
    'workflowType',
    'activity',
    'verificationStage',
    'status',
    'update',
    'decisionId',
    'phase',
  ]) {
    if (row[key] !== undefined) fields[key] = checked(row[key], NAME, key);
  }
  for (const key of ['head', 'candidateSha', 'mergeSha', 'baseSha', 'testedSha']) {
    if (row[key] !== undefined) fields[key] = checked(row[key], SHA, key);
  }
  return fields;
}

function summary(record) {
  const workflowId = checked(record?.workflowId, WORKFLOW_ID, 'workflowId');
  const runId = checked(record.runId, RUN_ID, 'runId');
  const repository = checked(record.repository, REPOSITORY, 'repository');
  const start = Array.isArray(record.events) && record.events.find(event => event?.eventId === 1 && event.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED');
  const issue = record.issue === undefined ? start?.issue : record.issue;
  if ((issue !== undefined && !positive(issue)) || (start?.issue !== undefined && start.issue !== issue))
    throw problem(422, '签收工单与启动事件不符');
  return {
    workflowId,
    runId,
    repository,
    ...(issue !== undefined && { issue }),
    pr: githubUrl(record.pr, repository, 'pull'),
    candidateSha: checked(record.candidateSha, SHA, 'candidateSha'),
    mergeSha: checked(record.mergeSha, SHA, 'mergeSha'),
  };
}

function projectIndex(record) {
  const result = summary(record);
  const binding = record.binding ?? {};
  if (
    record.entrypoint !== 'npm run task' ||
    !positive(record.eventCount) ||
    !Array.isArray(record.events) ||
    !record.events.length
  )
    throw problem(422, '真实交付签收索引不完整');
  const events = record.events.map(eventSummary);
  if (
    events.some((event) => event.eventId > record.eventCount) ||
    new Set(events.map((event) => event.eventId)).size !== events.length
  )
    throw problem(422, '签收事件号超出历史或有重复');
  return {
    ...result,
    entrypoint: record.entrypoint,
    controllerCommit: checked(record.controllerCommit, SHA, 'controllerCommit'),
    profileDigest: checked(record.profileDigest, HASH, 'profileDigest'),
    binding: {
      agent: checked(binding.agent, NAME, 'agent'),
      sessionKind: checked(binding.sessionKind, NAME, 'sessionKind'),
      workspaceFingerprint: checked(
        binding.workspaceFingerprint,
        FINGERPRINT,
        'workspaceFingerprint',
      ),
      sessionFingerprint: checked(
        binding.sessionFingerprint,
        FINGERPRINT,
        'sessionFingerprint',
      ),
      branch: checked(binding.branch, BRANCH, 'branch'),
      initialHead: checked(binding.initialHead, SHA, 'initialHead'),
    },
    ci: githubUrl(record.ci, result.repository, 'actions/runs'),
    requiredJob: checked(
      record.requiredJob,
      /^[\w][\w .()+/-]{0,159}$/,
      'requiredJob',
    ),
    targetBranch: checked(record.targetBranch, BRANCH, 'targetBranch'),
    decisionId: checked(record.decisionId, NAME, 'decisionId'),
    offlineReplay:
      record.offlineReplay == null
        ? null
        : checked(record.offlineReplay, /^(passed|failed)$/, 'offlineReplay'),
    eventCount: record.eventCount,
    events,
  };
}

async function verifiedJson(dir, name, limit, hashes) {
  if (!dir) return null;
  const bytes = await readBytes(path.join(dir, name), limit);
  if (!bytes) return null;
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== hashes?.[name])
    throw problem(422, name + ' 与签收索引的 SHA-256 不符');
  const data = parse(bytes);
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw problem(422, name + ' 证据格式无效');
  return data;
}

function confirmFields(fields, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (fields[key] !== value)
      throw problem(422, 'Temporal 历史与签收字段不符：' + key);
  }
}

function verifyHistory(history, index) {
  const events = history.events;
  const start = events?.[0]?.workflowExecutionStartedEventAttributes;
  if (
    !Array.isArray(events) ||
    events.length !== index.eventCount ||
    start?.workflowId !== index.workflowId ||
    start?.originalExecutionRunId !== index.runId
  )
    throw problem(422, 'Temporal 历史与签收的 Workflow、Run 或事件数不符');
  if (events.some((event, i) => Number(event?.eventId) !== i + 1))
    throw problem(422, 'Temporal 历史事件号不连续');
  const projected = new Map();
  for (const { eventId, eventType, ...expected } of index.events) {
    if (events[eventId - 1]?.eventType !== eventType)
      throw problem(422, 'Temporal 历史与签收事件引用不符');
    const event = projectDeliveryEvent(history, eventId);
    confirmFields(event.fields, expected);
    projected.set(eventId, event);
  }
  const binding = index.binding;
  const first = projected.get(1) ?? projectDeliveryEvent(history, 1);
  confirmFields(first.fields, {
    repository: index.repository,
    targetBranch: index.targetBranch,
    branch: binding.branch,
    initialHead: binding.initialHead,
    workspaceFingerprint: binding.workspaceFingerprint,
    sessionFingerprint: binding.sessionFingerprint,
    ...(index.issue !== undefined && { issue: index.issue }),
  });
  const last =
    projected.get(index.eventCount) ??
    projectDeliveryEvent(history, index.eventCount);
  if (last.eventType !== 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED')
    throw problem(422, 'Temporal 历史缺少 Workflow 完成事件');
  confirmFields(last.fields, {
    phase: 'merged',
    repository: index.repository,
    pr: Number(index.pr.split('/').at(-1)),
    candidateSha: index.candidateSha,
    mergeSha: index.mergeSha,
  });
  return first.fields;
}

function githubReadback(receipt, index) {
  if (!receipt) return null;
  const { merged_at: mergedAt } = receipt;
  if (
    receipt.repository !== index.repository ||
    receipt.url !== index.pr ||
    !positive(receipt.number) ||
    !index.pr.endsWith('/' + receipt.number) ||
    receipt.base !== index.targetBranch ||
    receipt.head !== index.candidateSha ||
    receipt.mergeSha !== index.mergeSha ||
    receipt.merged !== true ||
    typeof mergedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(mergedAt) ||
    !Number.isFinite(Date.parse(mergedAt))
  )
    throw problem(422, 'GitHub 回读与签收的合并记录不符');
  return { merged: true, mergedAt };
}

async function loadSources({ index, dir, hashes }) {
  const receipt = await verifiedJson(dir, 'github-final.json', INDEX_LIMIT, hashes);
  const readback = githubReadback(receipt, index);
  const readVerified = async (name) => {
    if (!SOURCE_FILES.has(name)) throw problem(422, '未知的签收证据类型');
    if (!Object.hasOwn(hashes ?? {}, name)) return null;
    return verifiedJson(dir, name, HISTORY_LIMIT, hashes);
  };
  const sources = await deliverySourceTimeline(index, readVerified, readback);
  return { readback, sources };
}

// Date.parse handles time zones but truncates Temporal's sub-millisecond fraction.
function epochNanoseconds(time) {
  if (time == null) return null;
  const milliseconds = Date.parse(time);
  if (!Number.isFinite(milliseconds)) throw problem(422, '时间线事件时间无效');
  const fraction = time.match(/\.(\d+)/)?.[1] ?? '';
  return BigInt(milliseconds) * 1_000_000n + BigInt(fraction.padEnd(9, '0').slice(3, 9));
}

export function orderedTimeline(rows) {
  const stamped = rows.map((row) => ({ row, stamp: epochNanoseconds(row.time) }));
  stamped.sort((a, b) => {
    if (a.stamp === b.stamp) return 0;
    if (a.stamp === null) return 1;
    if (b.stamp === null) return -1;
    return a.stamp < b.stamp ? -1 : 1;
  });
  let previous = null;
  return stamped.map(({ row, stamp }) => {
    const elapsedMs = stamp === null || previous === null ? null : Number(stamp - previous) / 1e6;
    previous = stamp;
    return { ...row, elapsedMs };
  });
}

export function createDeliveryCatalog({ repository, signoffRoot, statePath }) {
  const docs = path.join(repository, 'docs');
  const indexes = path.join(docs, 'history');
  async function entries() {
    if (!(await directoryExists(docs)) || !(await directoryExists(indexes)))
      return [];
    const names = (await readdir(indexes))
      .filter((name) => name.endsWith('-signoff.json'))
      .sort();
    const records = [];
    const ids = new Set();
    for (const name of names) {
      const bytes = await readBytes(path.join(indexes, name), INDEX_LIMIT);
      if (!bytes) continue;
      const record = parse(bytes);
      const { workflowId } = summary(record);
      if (ids.has(workflowId))
        throw problem(409, '同一 Workflow 对应多个签收索引');
      ids.add(workflowId);
      records.push(record);
    }
    return records;
  }

  async function load(id) {
    if (typeof id !== 'string' || !WORKFLOW_ID.test(id))
      throw problem(404, '没有此交付');
    const record = (await entries()).find((record) => record.workflowId === id);
    if (!record) throw problem(404, '没有此交付');
    const index = projectIndex(record);
    let dir = null;
    if (signoffRoot && (await directoryExists(signoffRoot))) {
      const taskDir = path.join(signoffRoot, id);
      if (await directoryExists(taskDir)) dir = taskDir;
    }
    const history = await verifiedJson(
      dir,
      'history-final.json',
      HISTORY_LIMIT,
      record.rawEvidenceSha256,
    );
    if (history) {
      const startFields = verifyHistory(history, index);
      if (startFields.issue !== undefined) index.issue = startFields.issue;
    }
    return { index, history, dir, hashes: record.rawEvidenceSha256 };
  }

  return {
    async list() {
      return (await entries()).map(summary);
    },
    async read(id) {
      const loaded = await load(id);
      const { index, history, dir, hashes } = loaded;
      const { readback, sources } = await loadSources(loaded);
      const rows = temporalTimeline(history, index);
      for (const { key, displayId, layer, source, time, title, highlighted, presentation } of sources)
        rows.push({ key, displayId, layer, source, time, title, highlighted, presentation });
      const codeGovernanceSummary = readDeliveryCodeGovernanceSummary({
        repository: index.repository,
        candidateSha: index.candidateSha,
        repoDir: repository,
        signoffDir: dir,
        hashes,
        statePath,
      });
      return {
        ...index,
        gateEvidence: deliveryGateEvidence(history, index),
        ...(codeGovernanceSummary && { codeGovernanceSummary }),
        evidenceSource: history ? 'history' : 'index',
        githubReadback: readback,
        timeline: orderedTimeline(rows),
      };
    },
    async event(id, requestedEventId) {
      const key = String(requestedEventId);
      if (!/^(?:[1-9]\d{0,15}|(?:orca|github)-[a-z0-9-]{1,80})$/.test(key))
        throw problem(404, '没有此交付事件');
      const loaded = await load(id);
      const { index, history } = loaded;
      if (!/^\d/.test(key)) {
        const { sources } = await loadSources(loaded);
        const row = sources.find((entry) => entry.key === key);
        if (!row) throw problem(404, '没有此交付事件');
        const { source, time, fields, evidenceFile } = row;
        return { key, source, time, fields, evidenceFile };
      }
      const eventNumber = Number(key);
      if (history) {
        const detail = temporalEventDetail(history, index, eventNumber);
        return { ...detail, step: projectHistoryStep(history, eventNumber) };
      }
      const row = index.events.find((event) => event.eventId === eventNumber);
      if (!row) throw problem(404, '没有此交付事件');
      const { eventId, eventType, ...fields } = row;
      return { eventId, eventType, fields, source: 'index' };
    },
  };
}
