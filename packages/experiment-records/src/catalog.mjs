import { sliceCollectionEvidence, slicePrExternalEvidence, slicePrScenarios, slicePrSourceEvent, writerEvidence } from '@xieshu-v2/experiment-trace';
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { realpath, readdir, readFile, stat } from 'node:fs/promises';

const execFile = promisify(execFileCallback);
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const SIDES = new Set(['base', 'candidate']);
const SCENARIOS = new Set(['publish-green', 'publish-repair', 'publish-duplicate', 'publish-ambiguous', 'publish-repair-readback', 'merge-receipt-lost', 'create-pr-receipt-lost', 'initial-push-receipt-lost', 'known-pr-readback-unavailable', 'approved-ci-pending', 'issue-worktree-intake', 'writer-contention', 'parallel-slice-collection', ...Object.keys(slicePrScenarios)]);
const ARCHIVE_MANIFEST = /^runs\/([0-9a-f]{40})\/([0-9]+-[0-9]+)\/manifest\.json$/;
const SAFE_TOKEN = /^[A-Za-z0-9_.:@+-]{1,160}$/;
const SHA = /^[0-9a-f]{40}$/i;
const MAX_SUBJECT = 160;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function boundedString(value, max = 200) {
  return typeof value === 'string' && value.length <= max && SAFE_TOKEN.test(value) ? value : undefined;
}

function safeStatus(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$/i.test(value) ? value : 'unknown';
}

// Commit subjects are display text from the repository, not trusted tokens.
function safeSubject(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, MAX_SUBJECT) : null;
}

function listSummary(manifest, fallbackId) {
  const revisions = manifest?.revisions || {};
  return {
    id: boundedString(manifest?.id, 240) || fallbackId,
    startedAt: typeof manifest?.startedAt === 'string' && manifest.startedAt.length <= 64 ? manifest.startedAt : null,
    status: safeStatus(manifest?.status),
    base: typeof revisions.base === 'string' && SHA.test(revisions.base) ? revisions.base.toLowerCase() : null,
    candidate: typeof revisions.candidate === 'string' && SHA.test(revisions.candidate) ? revisions.candidate.toLowerCase() : null,
  };
}

function keyFor(manifest, archiveIdentity = '') {
  const stable = [manifest?.id, manifest?.startedAt, manifest?.revisions?.base, manifest?.revisions?.candidate, archiveIdentity];
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 32);
}

function parseJson(bytes, label, maxBytes) {
  if (bytes.length > maxBytes) throw httpError(409, `${label} exceeds size limit`);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw httpError(409, `${label} is invalid JSON`); }
}

function errorMessage(error) {
  return error?.code === 'ENOENT' ? 'missing-file' : 'unreadable-source';
}

// Resolve only object ids from the pinned tree. Limit both the request count and
// the total uncompressed response, including a header and newline per blob.
async function gitBatch(repository, args, ids, limit) {
  const child = execFile('git', ['-C', repository, 'cat-file', ...args], {encoding: 'buffer', maxBuffer: limit});
  // An early exit (e.g. missing repository) is reported by execFile.
  child.child.stdin.on('error', () => {});
  child.child.stdin.end(ids.join('\n') + '\n');
  return (await child).stdout;
}

async function archiveEntries(repository, ref, warnings) {
  const {stdout} = await execFile('git', ['-C', repository, 'ls-tree', '-rl', ref, '--', 'runs'], {maxBuffer: 8 * 1024 * 1024});
  const entries = [];
  let batch = [], bytes = 0;
  async function flush() {
    if (!batch.length) return;
    const response = await gitBatch(repository, ['--batch'], batch.map(row => row.oid), bytes + batch.length * 128);
    let offset = 0;
    for (const {oid, size, gitPath} of batch) {
      const end = response.indexOf(10, offset);
      if (end < 0 || response.toString('ascii', offset, end) !== `${oid} blob ${size}` ||
          response[end + 1 + size] !== 10) throw new Error('invalid archive batch');
      const raw = response.subarray(end + 1, end + 1 + size);
      offset = end + 2 + size;
      try {
        const manifest = parseJson(raw, 'archive manifest', MAX_MANIFEST_BYTES);
        if (typeof manifest?.status !== 'string') continue;
        const [, commit, run] = gitPath.match(ARCHIVE_MANIFEST);
        const record = typeof manifest.id === 'string' ? manifest : {...manifest, id: run};
        entries.push({key: keyFor(record, manifest.id ? '' : `${commit}/${run}`), ...listSummary(record, run),
          source: 'archive', oid, full: false});
      } catch { warnings.push('archive-manifest-invalid'); }
    }
    batch = [];
    bytes = 0;
  }
  for (const line of stdout.split('\n')) {
    const row = line.match(/^100[0-7]{3} blob ([0-9a-f]{40,64}) +(\d+)\t(.+)$/);
    if (!row || !ARCHIVE_MANIFEST.test(row[3])) continue;
    const size = Number(row[2]);
    if (size > MAX_MANIFEST_BYTES) { warnings.push('archive-manifest-invalid'); continue; }
    if (batch.length >= 128 || bytes + size > 12 * 1024 * 1024) await flush();
    batch.push({oid: row[1], size, gitPath: row[3]});
    bytes += size;
  }
  await flush();
  return entries;
}

export function createCatalog({ roots = [], repository } = {}) {
  if (!Array.isArray(roots) || roots.some(root => typeof root !== 'string' || !path.isAbsolute(root))) {
    throw new TypeError('roots must contain absolute paths');
  }
  if (typeof repository !== 'string' || !path.isAbsolute(repository)) throw new TypeError('repository must be an absolute path');
  let indexByKey;
  let refreshPromise;
  const subjectBySha = new Map();
  let archiveCache;

  // Display names are best-effort: a commit missing from this clone keeps its SHA.
  async function readSubjects(ids) {
    for (let i = 0; i < ids.length; i += 128) {
      const group = ids.slice(i, i + 128);
      try {
        const types = await gitBatch(repository, ['--batch-check=%(objecttype)'], group, 64 * 1024);
        const lines = types.toString('utf8').split('\n');
        const commits = group.filter((_, j) => lines[j] === 'commit');
        if (commits.length) {
          const {stdout} = await execFile('git', ['-C', repository, 'log', '--no-walk=unsorted',
            '--no-show-signature', '--format=%H%x00%s', ...commits, '--'], {maxBuffer: 8 * 1024 * 1024});
          for (const line of stdout.split('\n')) {
            const [sha, subject] = line.split('\0');
            if (commits.includes(sha)) subjectBySha.set(sha, safeSubject(subject));
          }
        }
        for (const sha of group) if (!subjectBySha.has(sha)) subjectBySha.set(sha, null);
      } catch { /* A later refresh can retry transient Git failures. */ }
    }
  }

  async function snapshot() {
    const warnings = [];
    const entries = [];
    for (const rootInput of roots) {
      let root;
      try { root = await realpath(rootInput); }
      catch (error) {
        if (error.code !== 'ENOENT') warnings.push('local-root-unreadable');
        continue;
      }
      let dirs;
      try { dirs = await readdir(root, { withFileTypes: true }); }
      catch { warnings.push('local-root-unreadable'); continue; }
      for (const dir of dirs) {
        if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
        const runDir = path.join(root, dir.name);
        try {
          const manifestPath = path.join(runDir, 'manifest.json');
          const realRunDir = await realpath(runDir);
          const realManifestPath = await realpath(manifestPath);
          if (realManifestPath === realRunDir || !realManifestPath.startsWith(realRunDir + path.sep)) { warnings.push('local-manifest-invalid'); continue; }
          const info = await stat(realManifestPath);
          if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) { warnings.push('local-manifest-invalid'); continue; }
          const manifest = parseJson(await readFile(realManifestPath), 'manifest', MAX_MANIFEST_BYTES);
          if (!manifest || typeof manifest !== 'object' || typeof manifest.id !== 'string') { warnings.push('local-manifest-invalid'); continue; }
          const summary = listSummary(manifest, 'unknown');
          entries.push({ key: keyFor(manifest), ...summary, source: 'local', manifest, runDir: realRunDir, full: countCaptures(manifest) > 0 });
        } catch (error) {
          if (error.code !== 'ENOENT') warnings.push('local-manifest-invalid');
        }
      }
    }

    try {
      let ref;
      for (const candidateRef of ['refs/remotes/origin/experiment-history', 'refs/heads/experiment-history']) {
        try {
          const { stdout } = await execFile('git', ['-C', repository, 'rev-parse', '--verify', candidateRef], { maxBuffer: 16 * 1024 });
          if (/^[0-9a-f]{40,64}\n?$/.test(stdout)) { ref = stdout.trim(); break; }
        } catch {}
      }
      if (ref && archiveCache?.ref === ref) {
        entries.push(...archiveCache.entries);
      } else if (ref) {
        const archived = await archiveEntries(repository, ref, warnings);
        entries.push(...archived);
        if (!warnings.includes('archive-manifest-invalid')) archiveCache = {ref, entries: archived};
      }
    } catch { warnings.push('archive-unavailable'); }

    const byKey = new Map();
    for (const entry of entries) {
      const prior = byKey.get(entry.key);
      if (!prior || (entry.source === 'local' && entry.full && !(prior.source === 'local' && prior.full)) || (entry.source === 'local' && !prior.full && prior.source === 'archive')) byKey.set(entry.key, entry);
    }
    const runs = [...byKey.values()].sort((a, b) => (Date.parse(b.startedAt || '') || 0) - (Date.parse(a.startedAt || '') || 0));
    return { entries: runs, warnings: [...new Set(warnings)] };
  }

  async function refreshIndex() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = snapshot().then(({ entries, warnings }) => {
      indexByKey = new Map(entries.map(entry => [entry.key, entry]));
      return { entries, warnings };
    }).finally(() => { refreshPromise = undefined; });
    return refreshPromise;
  }

  async function list() {
    const { entries, warnings } = await refreshIndex();
    // A large history must not launch one git process per run at once.
    const pending = [...new Set(entries.flatMap(entry => [entry.base, entry.candidate]))]
      .filter(sha => typeof sha === 'string' && SHA.test(sha) && !subjectBySha.has(sha));
    await readSubjects(pending);
    const runs = entries.map(({ key, id, startedAt, status, base, candidate, source }) => ({
      key, id, startedAt, status, base, candidate, source,
      baseSubject: subjectBySha.get(base) ?? null,
      candidateSubject: subjectBySha.get(candidate) ?? null,
    }));
    return { runs, warnings };
  }

  async function read(key) {
    const entry = await findEntry(key);
    return { manifest: entry.manifest, source: entry.source, rawAvailable: entry.source === 'local' && entry.full };
  }

  async function capture(key, side, scenario) {
    const { capture: value } = await loadCapture(key, side, scenario);
    if (!value) throw httpError(409, 'capture history is unavailable');
    return {
      history: value.history,
      state: value.state,
      observedRun: value.observedRun,
      adapterObservations: value.adapterObservations,
      recoveryObservations: value.recoveryObservations,
      duplicateReadObservation: value.duplicateReadObservation,
      deliveryCore: value.deliveryCore,
      issueIntake: value.issueIntake,
      writerContention: value.writerContention,
      sliceCollection: value.sliceCollection,
      slicePrDelivery: value.slicePrDelivery,
    };
  }

  async function event(key, side, scenario, eventId) {
    const writer = scenario === 'writer-contention';
    const slices = scenario === 'parallel-slice-collection';
    const slicePr = Object.hasOwn(slicePrScenarios, scenario);
    const external = /^(?:cli|transport)-[1-9]\d{0,8}$/.test(String(eventId));
    const rejectedApproval = /^approval-[12]$/.test(String(eventId));
    const linkedRun = /^(?:collection|child-[12])-[1-9]\d{0,11}$/.test(String(eventId));
    const temporal = /^[0-9]{1,12}$/.test(String(eventId));
    const validId = writer ? external || /^ledger-[1-9]\d{0,12}$/.test(String(eventId))
      : temporal || ((slices || slicePr) && external) || (slicePr && (linkedRun || rejectedApproval));
    if (!SIDES.has(side) || !SCENARIOS.has(scenario) || !validId) throw httpError(404, 'event not found');
    const { capture } = await loadCapture(key, side, scenario);
    if (writer) {
      const event = writerEvidence(capture?.writerContention ?? {}, eventId);
      if (!event) throw httpError(404, '写入权来源记录不存在');
      return {event};
    }
    if (slices && external) {
      const event = sliceCollectionEvidence(capture?.sliceCollection, eventId);
      if (!event) throw httpError(404, '双切片来源记录不存在');
      return {event};
    }
    if (slicePr && (external || rejectedApproval)) {
      const event = slicePrExternalEvidence(capture?.slicePrDelivery, eventId);
      if (!event) throw httpError(404, '切片 PR 来源记录不存在');
      return {event};
    }
    if (slicePr && linkedRun) {
      const source = slicePrSourceEvent(capture?.slicePrDelivery, eventId);
      if (!source || !/^EVENT_TYPE_[A-Z0-9_]+$/.test(source.eventType || '')) throw httpError(404, '切片 PR 关联事件不存在');
      return {event: {...safeEvent(source, true, true), evidenceId: eventId}};
    }
    const history = capture?.history;
    if (!Array.isArray(history?.events)) throw httpError(409, 'capture history is unavailable');
    const source = history.events.find(item => String(item?.eventId) === String(eventId));
    if (!source || !/^EVENT_TYPE_[A-Z0-9_]+$/.test(source.eventType || '')) throw httpError(404, 'event not found');
    return { event: safeEvent(source, slices || slicePr, slicePr) };
  }

  async function loadCapture(key, side, scenario) {
    const entry = await findEntry(key);
    if (entry.source === 'archive') throw httpError(404, 'archived capture is unavailable');
    if (!SIDES.has(side) || !SCENARIOS.has(scenario)) throw httpError(404, 'capture not found');
    const descriptor = entry.manifest.sides?.[side]?.scenarios?.[scenario];
    if (!descriptor || typeof descriptor.captureFile !== 'string' || !/^[A-Za-z0-9_-]+\.json$/.test(path.basename(descriptor.captureFile)) || path.isAbsolute(descriptor.captureFile)) {
      throw httpError(409, 'capture descriptor is invalid');
    }
    const realRunDir = await realpath(entry.runDir).catch(() => { throw httpError(404, 'capture is unavailable'); });
    const sideRoot = await realpath(path.join(realRunDir, side)).catch(() => { throw httpError(404, 'capture is unavailable'); });
    if (sideRoot === realRunDir || !sideRoot.startsWith(realRunDir + path.sep)) throw httpError(409, 'side directory escapes run directory');
    const capturePath = path.resolve(realRunDir, descriptor.captureFile);
    let resolved;
    try { resolved = await realpath(capturePath); } catch { throw httpError(404, 'capture is unavailable'); }
    if (resolved === sideRoot || !resolved.startsWith(sideRoot + path.sep)) throw httpError(409, 'capture path escapes side directory');
    let bytes;
    try {
      const info = await stat(resolved);
      if (!info.isFile() || info.size > MAX_CAPTURE_BYTES) throw httpError(409, 'capture size or type is invalid');
      bytes = await readFile(resolved);
    } catch (error) { if (error.status) throw error; throw httpError(404, 'capture is unavailable'); }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (typeof descriptor.captureSha256 !== 'string' || digest !== descriptor.captureSha256.toLowerCase()) throw httpError(409, 'capture digest mismatch');
    const capture = parseJson(bytes, 'capture', MAX_CAPTURE_BYTES);
    return { capture };
  }

  async function findEntry(key) {
    if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) throw httpError(404, 'run not found');
    const hadIndex = indexByKey !== undefined;
    if (!hadIndex) await refreshIndex();
    let entry = indexByKey?.get(key);
    if (!entry && hadIndex) {
      await refreshIndex();
      entry = indexByKey?.get(key);
    }
    if (!entry) throw httpError(404, 'run not found');
    if (entry.source === 'archive') {
      const {stdout} = await execFile('git', ['-C', repository, 'cat-file', 'blob', entry.oid],
        {encoding: 'buffer', maxBuffer: MAX_MANIFEST_BYTES + 1024});
      const manifest = parseJson(stdout, 'archive manifest', MAX_MANIFEST_BYTES);
      if (typeof manifest.id !== 'string') manifest.id = entry.id;
      return {...entry, manifest};
    }
    return entry;
  }

  return { list, read, event, capture };
}

function countCaptures(manifest) {
  let count = 0;
  for (const side of SIDES) for (const scenario of SCENARIOS) {
    if (typeof manifest?.sides?.[side]?.scenarios?.[scenario]?.captureFile === 'string' && /^[a-f0-9]{64}$/i.test(manifest.sides[side].scenarios[scenario].captureSha256 || '')) count++;
  }
  return count;
}

function safeEvent(source, slices, slicePr) {
  const event = { eventId: String(source.eventId), eventType: source.eventType };
  const time = source.eventTime;
  if (time && typeof time === 'object' && /^\d+$/.test(String(time.seconds)) && Number.isInteger(Number(time.nanos))) {
    event.eventTime = new Date(Number(time.seconds) * 1000 + Number(time.nanos) / 1e6).toISOString();
  }
  const attrs = Object.entries(source).find(([key, value]) => key.endsWith('Attributes') && value && typeof value === 'object')?.[1];
  if (attrs) {
    const scheduled = attrs.scheduledEventId ?? attrs.activityTaskScheduledEventAttributes?.scheduledEventId;
    if (scheduled !== undefined && /^\d+$/.test(String(scheduled))) event.scheduledEventId = String(scheduled);
    const type = attrs.activityType?.name ?? attrs.activityType;
    if (boundedString(type)) event.activityType = type;
    if (slicePr) {
      for (const key of ['workflowId', 'runId']) {
        if (boundedString(attrs.workflowExecution?.[key])) event[key] = attrs.workflowExecution[key];
        if (boundedString(attrs.parentWorkflowExecution?.[key])) event['parent' + (key === 'workflowId' ? 'WorkflowId' : 'RunId')] = attrs.parentWorkflowExecution[key];
      }
      const request = attrs.acceptedRequest?.input;
      const approval = request?.args?.payloads?.[0];
      if (request?.name === 'approve' && approval?.metadata?.encoding === 'anNvbi9wbGFpbg==') {
        try {
          const decision = JSON.parse(Buffer.from(approval.data, 'base64').toString('utf8'));
          if (boundedString(decision?.decisionId)) event.decisionId = decision.decisionId;
          if (Number.isSafeInteger(decision?.pr) && decision.pr > 0) event.pr = decision.pr;
          if (SHA.test(decision?.sha)) event.sha = decision.sha;
        } catch {}
      }
    }
    if (['fixture-publish-ambiguous-first', 'fixture-publish-ambiguous-resumed',
      'fixture-publish-repair-readback-first', 'fixture-publish-repair-readback-resumed',
      'fixture-merge-receipt-lost-first', 'fixture-merge-receipt-lost-resumed',
      'fixture-approved-ci-pending-first', 'fixture-approved-ci-pending-resumed',
      'fixture-initial-push-receipt-lost-first', 'fixture-initial-push-receipt-lost-resumed',
      'fixture-create-pr-receipt-lost-first', 'fixture-create-pr-receipt-lost-resumed'].includes(attrs.identity)) {
      event.worker = attrs.identity;
    }
    if (source.eventType === 'EVENT_TYPE_ACTIVITY_TASK_FAILED' && attrs.failure?.applicationFailureInfo?.type === 'MergeReceiptUncertain')
      event.failure = 'merge-receipt-uncertain';
    if (source.eventType === 'EVENT_TYPE_ACTIVITY_TASK_FAILED' && attrs.failure?.applicationFailureInfo?.type === 'InitialPushUncertain')
      event.failure = 'initial-push-uncertain';
    const attempt = attrs.attempt;
    if (Number.isSafeInteger(Number(attempt)) && Number(attempt) >= 0) event.attempt = Number(attempt);
    if (source.eventType === 'EVENT_TYPE_ACTIVITY_TASK_FAILED' &&
        attrs.failure?.message === 'simulated feedback sent but acknowledgement was lost') {
      event.failure = 'simulated-feedback-acknowledgement-lost';
    }
    const outcome = attrs.result?.payloads?.[0]?.data;
    if (typeof outcome === 'string') {
      try {
        const decoded = JSON.parse(Buffer.from(outcome, 'base64').toString('utf8'));
        if (source.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED' && typeof decoded?.phase === 'string') {
          event.phase = safeStatus(decoded.phase);
        }
        if (['pending', 'confirmed', 'conflict', 'created'].includes(decoded?.status)) event.status = decoded.status;
        if (slices) {
          if (['accepted', 'rejected'].includes(decoded?.status)) event.status = decoded.status;
          if (boundedString(decoded?.reason)) event.reason = decoded.reason;
          for (const field of ['workspaceIdentity', 'sessionId']) {
            if (boundedString(decoded?.binding?.[field])) event[field] = decoded.binding[field];
          }
          if (Number.isSafeInteger(decoded?.binding?.writerEventId)) event.writerLedgerEventId = decoded.binding.writerEventId;
          if (SHA.test(decoded?.candidate?.sha)) event.sha = decoded.candidate.sha;
          if (boundedString(decoded?.candidate?.reportId ?? decoded?.reportId))
            event.reportId = decoded?.candidate?.reportId ?? decoded.reportId;
        }
        if (typeof decoded?.head === 'string' && SHA.test(decoded.head)) event.head = decoded.head.toLowerCase();
        if (typeof decoded?.remoteHead === 'string' && SHA.test(decoded.remoteHead)) event.remoteHead = decoded.remoteHead.toLowerCase();
        if (typeof decoded?.verdict === 'string') event.verdict = safeStatus(decoded.verdict);
        if (typeof decoded?.state === 'string') event.state = safeStatus(decoded.state);
        if (Number.isSafeInteger(decoded?.pr) && decoded.pr > 0) event.pr = decoded.pr;
        if (typeof decoded?.sha === 'string' && SHA.test(decoded.sha)) event.sha = decoded.sha.toLowerCase();
        if (slicePr) {
          if (['passed', 'prepared', 'blocked'].includes(decoded?.status)) event.status = decoded.status;
          if (typeof decoded?.mergeSha === 'string' && SHA.test(decoded.mergeSha)) event.mergeSha = decoded.mergeSha;
        }
        if (typeof decoded?.checkUrl === 'string') {
          const url = new URL(decoded.checkUrl);
          if (url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname.endsWith('.github.com'))) event.checkUrl = url.href;
        }
      } catch {}
    }
  }
  return event;
}
