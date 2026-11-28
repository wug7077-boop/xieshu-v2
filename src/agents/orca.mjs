import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseCandidateMarker } from '../domain/candidate-marker.mjs';
import { checkFeedbackWriter } from './delivery-writer-binding.mjs';

const execFileAsync = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const SESSION = /^[0-9a-f-]{36}$/i;

function cliPath() {
  return process.env.ORCA_CLI_COMMAND || (process.platform === 'linux' ? 'orca-ide' : 'orca');
}

async function run(input, executable, args, options = {}) {
  if (typeof input.commandRunner === 'function') {
    const result = await input.commandRunner(executable, args, options);
    return typeof result === 'string' ? result : result.stdout ?? JSON.stringify(result);
  }
  const result = await execFileAsync(executable, args, {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30_000, ...options,
  });
  return result.stdout;
}

function parseJson(text, label) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: invalid Orca JSON (${error.message})`);
  }
  if (value?.ok === false) throw new Error(value.error?.message || value.message || `${label} failed`);
  return value?.result ?? value;
}

function branchName(value) {
  return String(value ?? '').replace(/^refs\/heads\//, '');
}

function normalizedRepository(value) {
  return String(value ?? '').replace(/^github:/, '').replace(/\.git$/, '').toLowerCase();
}

function repositoryFromRemote(value) {
  const remote = String(value ?? '').trim();
  const match = /^(?:https?:\/\/)?(?:[^@/]+@)?github\.com[:/]([^/?#]+\/[^/?#]+?)(?:\.git)?(?:[?#].*)?$/i.exec(remote);
  return match?.[1]?.toLowerCase() ?? null;
}

function operationId(workflowId, key) {
  const hex = createHash('sha256').update(`${workflowId}\0${key}`).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function messageBody(input, receipt, runtime) {
  return [
    `workflowId: ${input.workflowId}`,
    `key: ${receipt.key}`,
    `sha: ${receipt.sha}`,
    ...(receipt.pathGate && receipt.pr == null ? [] : [`pr: ${receipt.pr ?? ''}`]),
    ...(receipt.pathGate ? [`pathGate: ${JSON.stringify(receipt.pathGate)}`] : []),
    `checkUrl: ${receipt.checkUrl ?? ''}`,
    `summary: ${receipt.summary ?? ''}`,
    '',
    '请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：',
    ...(runtime.instructions ?? []),
    `XIESHU_CANDIDATE ${runtime.candidateFor ?? input.workflowId} <完整SHA>`,
    '不要推送远端，也不要自行创建 PR。',
  ].join('\n');
}

// Link a fully written intent into place so only the winner can cross the transport boundary.
async function writeReceipt(file, record, exclusive = false) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true });
    if (exclusive) {
      try { await link(temp, file); }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    } else {
      await rename(temp, file);
    }
    return true;
  } finally {
    await rm(temp, { force: true });
  }
}

function messageId(result) {
  const value = result.message?.id ?? result.messageId ?? result.outcome?.message?.id ??
    (typeof result.id === 'string' && result.id.startsWith('msg_') ? result.id : null);
  return typeof value === 'string' && value ? value : null;
}

function validateInput(input, worktreePath = process.env.PILOT_WORKTREE) {
  const { workflowId, workspaceIdentity, sessionId, branch, repository } = input ?? {};
  if (!workflowId || !workspaceIdentity || !SESSION.test(sessionId ?? '') || !branch || !repository) {
    throw new TypeError('workflowId, workspaceIdentity, UUID sessionId, repository, and branch are required');
  }
  if (!worktreePath) throw new Error('PILOT_WORKTREE must name the local candidate worktree');
  return { workflowId, workspaceIdentity, sessionId, branch, repository, worktreePath };
}

/** Recheck native workspace, Git checkout, remote repository, branch, and unique session binding. */
async function verifyTarget(input, localPath) {
  const { workspaceIdentity, sessionId, repository, branch, worktreePath } = validateInput(input, localPath);
  const cli = cliPath();
  const identity = `identity:${workspaceIdentity}`;
  const worktreeText = await run(input, cli, ['worktree', 'show', '--worktree', identity, '--json']);
  const worktree = parseJson(worktreeText, 'orca worktree show').worktree;
  if (worktree?.identity?.key !== workspaceIdentity || !worktree.id) {
    throw new Error('Orca identity mismatch: requested identity is not the returned worktree identity');
  }

  const requestedRepository = normalizedRepository(repository);
  const projectRepository = normalizedRepository(worktree.projectId);
  if (requestedRepository !== projectRepository) {
    throw new Error('Orca repository mismatch: projectId does not match the requested repository');
  }

  const gitOptions = { cwd: worktreePath };
  const [root, actualBranch, head, remote] = await Promise.all([
    run(input, 'git', ['rev-parse', '--show-toplevel'], gitOptions),
    run(input, 'git', ['branch', '--show-current'], gitOptions),
    run(input, 'git', ['rev-parse', 'HEAD'], gitOptions),
    run(input, 'git', ['remote', 'get-url', 'origin'], gitOptions),
  ]);
  if (path.resolve(root.trim()) !== path.resolve(worktree.path ?? '') ||
      path.resolve(worktreePath) !== path.resolve(worktree.path ?? '')) {
    throw new Error('PILOT_WORKTREE does not resolve to the path returned by Orca for this identity');
  }
  const remoteRepository = repositoryFromRemote(remote);
  if (!remoteRepository || remoteRepository !== requestedRepository) {
    throw new Error('Git origin does not match the requested repository');
  }
  if (branchName(actualBranch.trim()) !== branchName(branch) ||
      branchName(worktree.branch) !== branchName(branch)) {
    throw new Error('Git and Orca branch do not match the requested branch');
  }
  const actualHead = head.trim();
  if (!SHA.test(actualHead) || worktree.head !== actualHead) {
    throw new Error('Git HEAD and Orca worktree HEAD do not match');
  }

  const listText = await run(input, cli,
    ['agent', 'list', '--worktree', identity, '--json']);
  const {agents: listed = [], truncated} = parseJson(listText, 'orca agent list');
  const matchingSessions = listed.filter(agent => agent.orcaSessionId === sessionId);
  if (truncated || listed.length !== 1 || matchingSessions.length !== 1 ||
      matchingSessions[0]?.worktreeId !== worktree.id) {
    throw new Error('Orca target session is not unique and bound to the requested worktree');
  }

  const session = `orca_session_id:${sessionId}`;
  const [showText, readText] = await Promise.all([
    run(input, cli, ['agent', 'show', session, '--json']),
    run(input, cli, ['agent', 'read', session, '--json', '--limit', '100']),
  ]);
  const shown = parseJson(showText, 'orca agent show');
  const history = parseJson(readText, 'orca agent read');
  const places = shown.places ?? [];
  if (shown.orcaSessionId !== sessionId ||
      !places.some(place => place.worktreeId === worktree.id) ||
      history.orcaSessionId !== sessionId) {
    throw new Error('Orca session is not bound to the requested worktree identity');
  }
  return { worktree, history, places, actualHead, session };
}

function candidateFromFinalEntry(history) {
  if (history.state !== 'done') return null;
  const entries = history.entries ?? [];
  let assistantIndex = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.kind === 'message' && entries[i]?.role === 'assistant') assistantIndex = i;
  }
  if (assistantIndex < 0) return null;
  const finalEntry = entries[assistantIndex];
  const finalText = typeof finalEntry.text === 'string' ? finalEntry.text.trimEnd() : '';
  const lastLine = finalText.split(/\r?\n/).at(-1)?.trim() ?? '';
  const candidate = parseCandidateMarker(lastLine);
  if (!candidate) return null;
  return {
    ...candidate,
    reportId: finalEntry.messageId ?? finalEntry.id ?? `${history.orcaSessionId}#entry:${assistantIndex}:${candidate.sha}`,
  };
}

/** Read a newly completed candidate from the currently bound Orca chat and its Git worktree. */
export async function readCandidate(input, previousSha) {
  const target = await verifyTarget(input);
  if (!target.places.some(place => place.worktreeId === target.worktree.id && place.state === 'done')) return null;
  const candidate = candidateFromFinalEntry(target.history);
  if (!candidate || candidate.reportFor !== input.workflowId || candidate.sha === previousSha || candidate.sha !== target.actualHead ||
      target.worktree.head !== candidate.sha) return null;
  return {sha: candidate.sha, reportId: candidate.reportId};
}

/** Observe the report and current Git HEAD without interpreting the report's claimed slice. */
export async function observeSliceReport(input, worktreePath) {
  const target = await observeBoundCandidate(input, worktreePath);
  return target.report && {...target.report, head: target.head};
}

export async function observeBoundCandidate(input, worktreePath) {
  const target = await verifyTarget(input, worktreePath);
  const done = target.places.length === 1 && target.places[0].state === 'done' && target.history.state === 'done';
  return {done,head:target.actualHead,report:done ? candidateFromFinalEntry(target.history) : null};
}

function feedbackOperation(input, receipt, runtime) {
  if (typeof receipt?.key !== 'string' || !receipt.key || !SHA.test(receipt.sha ?? '')) {
    throw new TypeError('receipt.key and full receipt.sha are required');
  }
  const dir = runtime.receiptDir ?? process.env.V2_RECEIPT_DIR;
  if (!dir) throw new Error('V2_RECEIPT_DIR must explicitly name the local feedback receipt directory');
  const id = operationId(input.workflowId, receipt.key);
  return { id, file: path.join(dir, id + '.json'), body: messageBody(input, receipt, runtime), subject: '候选反馈 ' + receipt.key };
}

async function readIntent(input, operation) {
  let text;
  try { text = await readFile(operation.file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const record = JSON.parse(text);
  if (record.operationId !== operation.id || record.workflowId !== input.workflowId ||
      record.sessionId !== input.sessionId || record.workspaceIdentity !== input.workspaceIdentity ||
      record.body !== operation.body || !['pending', 'complete'].includes(record.state)) {
    throw new Error('receipt key already has a different feedback payload or target');
  }
  return record;
}

function findReportedMessage(history, operation) {
  // Orca chat history can contain only the rendered inbox envelope, without a structured messageId.
  const content = `\nSubject: ${operation.subject}\n${operation.body}\n`;
  const ids = new Set();
  for (const entry of history.entries ?? []) {
    if (entry?.kind !== 'message' || entry.role !== 'user' || typeof entry.text !== 'string') continue;
    if (entry.text === operation.body) {
      const id = entry.messageId ?? entry.id;
      if (typeof id === 'string' && id) ids.add(id);
      continue;
    }
    const start = entry.text.indexOf('\n');
    if (start < 0 || !/^──── From: [^\r\n]+ \(status\) ────$/.test(entry.text.slice(0, start)) ||
        !entry.text.startsWith(content, start)) continue;
    const footer = entry.text.slice(start + content.length);
    const reply = /^\[Reply: orca orchestration reply --id (msg_[A-Za-z0-9_-]+) --from orca_session_id:([\da-f-]{36}) --body "\.\.\."\]\n─+\n?$/i.exec(footer);
    if (reply && reply[2].toLowerCase() === history.orcaSessionId.toLowerCase()) ids.add(reply[1]);
  }
  return ids.size === 1 ? ids.values().next().value : null;
}

async function readFeedbackResult(input, target, operation, record) {
  if (!record?.attemptedAt) return { status: 'pending' };
  if (record.state === 'complete' && typeof record.messageId === 'string' && record.messageId) {
    return { status: 'confirmed', messageId: record.messageId };
  }
  let id = findReportedMessage(target.history, operation);
  if (!id && record.nativeRequestId) {
    const result = parseJson(await run(input, cliPath(),
      ['orchestration', 'request-show', '--request', record.nativeRequestId, '--json', '--full']),
    'orca orchestration request-show');
    const message = result.receipt?.message;
    if (result.state === 'completed' && result.requestId === record.nativeRequestId &&
        result.method === 'orchestration.send' && message?.to_handle === target.session &&
        message.subject === operation.subject && message.body === operation.body &&
        typeof message.id === 'string' && message.id) id = message.id;
  }
  if (!id) return { status: 'pending' };
  await writeReceipt(operation.file, { ...record, state: 'complete', messageId: id, updatedAt: new Date().toISOString() });
  return { status: 'confirmed', messageId: id };
}

/** Check an existing delivery without creating an intent or calling the Orca transport. */
export async function reconcileFeedback(input, receipt, runtime = {}) {
  const target = await verifyTarget(input, runtime.worktreePath);
  const operation = feedbackOperation(input, receipt, runtime);
  return readFeedbackResult(input, target, operation, await readIntent(input, operation));
}

/** Send exactly once from the process that reserved the attempt; later callers may only read it back. */
export async function sendFeedback(input, receipt, runtime = {}) {
  const target = await verifyTarget(input, runtime.worktreePath);
  const operation = feedbackOperation(input, receipt, runtime);
  const checkWriter = runtime.checkWriter ?? (() => checkFeedbackWriter(target.worktree.path, input));
  let record = await readIntent(input, operation);
  let reserved = false;
  if (!record || (record.state === 'pending' && !record.attemptedAt)) {
    await checkWriter();
  }
  if (!record) {
    const now = new Date().toISOString();
    record = {
      operationId: operation.id, workflowId: input.workflowId, workspaceIdentity: input.workspaceIdentity,
      sessionId: input.sessionId, body: operation.body, state: 'pending', createdAt: now, attemptedAt: now,
    };
    await mkdir(path.dirname(operation.file), { recursive: true, mode: 0o700 });
    reserved = await writeReceipt(operation.file, record, true);
    if (!reserved) record = await readIntent(input, operation);
  } else if (record.state === 'pending' && !record.attemptedAt) {
    // Older versions created unattempted intents. Serialize their first send across workers too.
    const attemptedAt = new Date().toISOString();
    reserved = await writeReceipt(operation.file + '.attempt', { attemptedAt }, true);
    if (reserved) {
      record = { ...record, attemptedAt };
      await writeReceipt(operation.file, record);
    } else {
      record = await readIntent(input, operation);
    }
  }
  if (!reserved) {
    const result = await readFeedbackResult(input, target, operation, record);
    if (result.status === 'confirmed') return { messageId: result.messageId };
    throw new Error('feedback outcome is unresolved; original session/operation was reread and no resend was attempted');
  }

  // The initial intent remains pending if the send fails. A late error cannot roll back a matched receipt.
  await checkWriter();
  const result = parseJson(await run(input, cliPath(), ['orchestration', 'send', '--to', target.session,
    '--type', 'status', '--subject', operation.subject, '--body', operation.body, '--json', '--full']), 'orca orchestration send');
  const id = messageId(result);
  if (!id) throw new Error('Orca send returned no recoverable message id; intent remains unresolved');
  const nativeRequestId = result.mutation?.requestId ?? result.requestId ?? null;
  await writeReceipt(operation.file, {
    ...record, state: 'complete', messageId: id,
    ...(nativeRequestId ? { nativeRequestId } : {}), updatedAt: new Date().toISOString(),
  });
  return { messageId: id };
}
