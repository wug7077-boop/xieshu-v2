import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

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

function messageBody(input, receipt) {
  return [
    `workflowId: ${input.workflowId}`,
    `key: ${receipt.key}`,
    `sha: ${receipt.sha}`,
    `pr: ${receipt.pr ?? ''}`,
    `checkUrl: ${receipt.checkUrl ?? ''}`,
    `summary: ${receipt.summary ?? ''}`,
    '',
    '请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：',
    `XIESHU_CANDIDATE ${input.workflowId} <完整SHA>`,
    '不要推送远端，也不要自行创建 PR。',
  ].join('\n');
}

async function atomicJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

async function createExclusiveJson(file, value) {
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function requestState(result) {
  return result.state ?? result.status ?? result.request?.state ?? result.request?.status ?? result.receipt?.state;
}

function messageId(result) {
  const value = result.message?.id ?? result.messageId ?? result.id ?? result.outcome?.message?.id;
  return typeof value === 'string' && value ? value : null;
}

function validateInput(input) {
  const { workflowId, workspaceIdentity, sessionId, branch, repository } = input ?? {};
  if (!workflowId || !workspaceIdentity || !SESSION.test(sessionId ?? '') || !branch || !repository) {
    throw new TypeError('workflowId, workspaceIdentity, UUID sessionId, repository, and branch are required');
  }
  const worktreePath = process.env.PILOT_WORKTREE;
  if (!worktreePath) throw new Error('PILOT_WORKTREE must name the local candidate worktree');
  return { workflowId, workspaceIdentity, sessionId, branch, repository, worktreePath };
}

/** Recheck native workspace, Git checkout, remote repository, branch, and unique session binding. */
async function verifyTarget(input) {
  const { workspaceIdentity, sessionId, repository, branch, worktreePath } = validateInput(input);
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
  const listed = parseJson(listText, 'orca agent list').agents ?? [];
  const matchingSessions = listed.filter(agent => agent.orcaSessionId === sessionId);
  if (listed.length !== 1 || matchingSessions.length !== 1 ||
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

function candidateFromFinalEntry(history, workflowId) {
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
  const candidate = /^XIESHU_CANDIDATE ([^\s]+) ([a-f0-9]{40})$/.exec(lastLine);
  if (!candidate || candidate[1] !== workflowId) return null;
  return {
    sha: candidate[2],
    reportId: finalEntry.messageId ?? finalEntry.id ?? `${history.orcaSessionId}#entry:${assistantIndex}:${candidate[2]}`,
  };
}

/** Read a newly completed candidate from the currently bound Orca chat and its Git worktree. */
export async function readCandidate(input, previousSha) {
  const target = await verifyTarget(input);
  if (!target.places.some(place => place.worktreeId === target.worktree.id && place.state === 'done')) return null;
  const candidate = candidateFromFinalEntry(target.history, input.workflowId);
  if (!candidate || candidate.sha === previousSha || candidate.sha !== target.actualHead ||
      target.worktree.head !== candidate.sha) return null;
  return candidate;
}

function findReportedMessage(history, body) {
  const entries = history.entries ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.kind === 'message' && typeof entry.text === 'string' && entry.text.includes(body)) {
      const id = entry.messageId ?? entry.id;
      if (typeof id === 'string' && id) return id;
    }
  }
  return null;
}

async function reconcileIntent(input, target, file, record, body, cli) {
  if (record.nativeRequestId) {
    const status = parseJson(await run(input, cli,
      ['orchestration', 'request-show', '--request', record.nativeRequestId, '--json', '--full']),
    'orca orchestration request-show');
    if (requestState(status) === 'completed') {
      const id = messageId(status);
      if (id) {
        await atomicJson(file, { ...record, state: 'complete', messageId: id, updatedAt: new Date().toISOString() });
        return { messageId: id };
      }
    }
  }
  const id = findReportedMessage(target.history, body);
  if (id) {
    await atomicJson(file, { ...record, state: 'complete', messageId: id, updatedAt: new Date().toISOString() });
    return { messageId: id };
  }
  throw new Error('feedback outcome is unresolved; original session/operation was reread and no resend was attempted');
}

/** Send feedback once behind an exclusive local intent; an uncertain send is only read back, never resent. */
export async function sendFeedback(input, receipt) {
  const target = await verifyTarget(input);
  const { workflowId, sessionId } = input;
  if (!receipt?.key || !SHA.test(receipt.sha ?? '')) {
    throw new TypeError('receipt.key and full receipt.sha are required');
  }
  const dir = process.env.V2_RECEIPT_DIR;
  if (!dir) throw new Error('V2_RECEIPT_DIR must explicitly name the local feedback receipt directory');
  const opId = operationId(workflowId, receipt.key);
  const file = path.join(dir, `${opId}.json`);
  const body = messageBody(input, receipt);
  const subject = `候选反馈 ${receipt.key}`;
  const cli = cliPath();

  await mkdir(dir, { recursive: true, mode: 0o700 });
  let record;
  try {
    record = JSON.parse(await readFile(file, 'utf8'));
    if (record.workflowId !== workflowId || record.sessionId !== sessionId ||
        record.workspaceIdentity !== input.workspaceIdentity || record.body !== body) {
      throw new Error('receipt key already has a different feedback payload or target');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    record = {
      operationId: opId, workflowId, workspaceIdentity: input.workspaceIdentity,
      sessionId, body, state: 'pending', createdAt: new Date().toISOString(),
    };
    try {
      await createExclusiveJson(file, record);
    } catch (createError) {
      if (createError.code !== 'EEXIST') throw createError;
      record = JSON.parse(await readFile(file, 'utf8'));
      if (record.workflowId !== workflowId || record.sessionId !== sessionId ||
          record.workspaceIdentity !== input.workspaceIdentity || record.body !== body) {
        throw new Error('receipt key already has a different feedback payload or target');
      }
    }
  }

  if (record.state === 'complete' && record.messageId) return { messageId: record.messageId };
  if (record.state === 'pending' && record.attemptedAt) {
    return reconcileIntent(input, target, file, record, body, cli);
  }
  if (record.attemptedAt) return reconcileIntent(input, target, file, record, body, cli);

  record = { ...record, attemptedAt: new Date().toISOString() };
  await atomicJson(file, record);
  const sendArgs = ['orchestration', 'send', '--to', `orca_session_id:${sessionId}`,
    '--type', 'status', '--subject', subject, '--body', body, '--json', '--full'];
  try {
    const result = parseJson(await run(input, cli, sendArgs), 'orca orchestration send');
    const id = messageId(result);
    if (!id) throw new Error('Orca send returned no recoverable message id; intent remains unresolved');
    const nativeRequestId = result.mutation?.requestId ?? result.requestId ?? null;
    await atomicJson(file, {
      ...record, state: 'complete', messageId: id,
      ...(nativeRequestId ? { nativeRequestId } : {}), updatedAt: new Date().toISOString(),
    });
    return { messageId: id };
  } catch (sendError) {
    // The exclusive attempted intent fences retries. Reconcile by read only on a later call.
    await atomicJson(file, { ...record, state: 'pending', lastError: sendError.message, updatedAt: new Date().toISOString() });
    throw sendError;
  }
}
