import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { projectDeliveryEvent } from './delivery-event.mjs';

const WORKFLOW_ID = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const RUN_ID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const SHA = /^[a-f\d]{40}$/;
const HASH = /^[a-f\d]{64}$/;
const FINGERPRINT = /^[a-f\d]{12}$/;
const NAME = /^[a-zA-Z0-9][\w.:-]{0,199}$/;
const BRANCH = /^(?!.*\.\.)(?!.*\/\/)[\w-][\w./-]{0,199}$/;
const REPOSITORY = /^[a-zA-Z0-9][\w-]*\/[a-zA-Z0-9][\w.-]*$/;
const EVENT_TYPE = /^EVENT_TYPE_[A-Z_]+$/;
const INDEX_LIMIT = 256 * 1024;
const HISTORY_LIMIT = 8 * 1024 * 1024;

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
  for (const key of ['scheduledEventId', 'acceptedEventId', 'pr']) {
    if (row[key] !== undefined) {
      if (!positive(row[key])) throw problem(422, '签收事件字段无效：' + key);
      fields[key] = row[key];
    }
  }
  for (const key of [
    'workflowType',
    'activity',
    'status',
    'update',
    'decisionId',
    'phase',
  ]) {
    if (row[key] !== undefined) fields[key] = checked(row[key], NAME, key);
  }
  for (const key of ['head', 'candidateSha', 'mergeSha']) {
    if (row[key] !== undefined) fields[key] = checked(row[key], SHA, key);
  }
  return fields;
}

function summary(record) {
  const workflowId = checked(record?.workflowId, WORKFLOW_ID, 'workflowId');
  const runId = checked(record.runId, RUN_ID, 'runId');
  const repository = checked(record.repository, REPOSITORY, 'repository');
  return {
    workflowId,
    runId,
    repository,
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

function verifiedEvents(history, index) {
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
  return projected;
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

export function createDeliveryCatalog({ repository, signoffRoot }) {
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
    const evidence = history ? verifiedEvents(history, index) : null;
    return { index, evidence, dir, hashes: record.rawEvidenceSha256 };
  }

  return {
    async list() {
      return (await entries()).map(summary);
    },
    async read(id) {
      const { index, evidence, dir, hashes } = await load(id);
      const receipt = await verifiedJson(
        dir,
        'github-final.json',
        INDEX_LIMIT,
        hashes,
      );
      return {
        ...index,
        evidenceSource: evidence ? 'history' : 'index',
        githubReadback: githubReadback(receipt, index),
      };
    },
    async event(id, requestedEventId) {
      const eventNumber = Number(requestedEventId);
      if (
        !positive(eventNumber) ||
        String(eventNumber) !== String(requestedEventId)
      )
        throw problem(404, '没有此签收事件');
      const { index, evidence } = await load(id);
      const row = index.events.find((event) => event.eventId === eventNumber);
      if (!row) throw problem(404, '没有此签收事件');
      if (evidence) return { ...evidence.get(eventNumber), source: 'history' };
      const { eventId, eventType, ...fields } = row;
      return { eventId, eventType, fields, source: 'index' };
    },
  };
}
