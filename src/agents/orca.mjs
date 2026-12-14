import { findOrcaStatusMessage } from './orca-mail.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { formatRepairHistoryBlock, formatReviewFeedbackBlock } from '../domain/author-feedback.mjs';
import { parseCandidateMarker } from '../domain/candidate-marker.mjs';
import { checkFeedbackWriter } from './delivery-writer-binding.mjs';
import { orcaTerminalEnvironment, terminalHandleFormat } from './native-orca.mjs';
import { readWorktreeWriter } from './writer-claims.mjs';

const execFileAsync = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const SESSION = /^[0-9a-f-]{36}$/i;

// 在创建发送意图、发起外部投递前就已确定原绑定会话/面板不可达或失去写权（零消息发出）。
export class FeedbackTargetUnavailable extends Error {}

function unavailableTarget(message) {
  return Object.assign(new Error(message), { targetUnavailable: true });
}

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

function nativeErrorFromEnvelope(envelope, label) {
  const detail = envelope?.error;
  const error = new Error(detail?.message || envelope?.message || `${label} failed`);
  if (/^[a-z][a-z0-9_]*$/.test(detail?.code ?? '')) error.nativeCode = detail.code;
  const data = detail?.data;
  if (data?.effectsApplied === false) error.effectsApplied = false;
  if (data?.requestSent === false) error.requestSent = false;
  const recovery = [data, data?.receipt, data?.result, data?.result?.receipt,
    { requestId: data?.orchestrationRequestId }, envelope?.result?.mutation];
  const receipt = {};
  for (const key of ['requestId', 'runId', 'taskId', 'dispatchId', 'turnStart']) {
    for (const source of recovery) {
      if (typeof source?.[key] === 'string' && source[key]) {
        receipt[key] = source[key];
        break;
      }
    }
  }
  if (Object.keys(receipt).length) error.receipt = receipt;
  return error;
}

function enrichNativeError(error, label) {
  if (error?.nativeCode || error?.effectsApplied === false || error?.requestSent === false) return error;
  for (const output of [error?.stdout, error?.stderr]) {
    if (typeof output !== 'string' || !output.trim()) continue;
    let reply;
    try { reply = JSON.parse(output); } catch { continue; }
    if (reply?.ok === false) return Object.assign(nativeErrorFromEnvelope(reply, label), { cause: error });
  }
  return error;
}

function isUnsentSendError(error) {
  if (!error) return false;
  if (error.nativeCode === 'no_active_sender_terminal' && !error.receipt?.requestId) return true;
  if (!error.receipt && (error.effectsApplied === false || error.requestSent === false)) return true;
  return ['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code) &&
    typeof error.syscall === 'string' && error.syscall.startsWith('spawn');
}

function parseJson(text, label) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: invalid Orca JSON (${error.message})`);
  }
  if (value?.ok === false) throw nativeErrorFromEnvelope(value, label);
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

const PRE_PUBLISH_BASE_DRIFT_PROMPT =
  '请根据以上反馈在当前工作树同步最新目标分支（rebase 或 merge），处理冲突并重新完成验证。若新主线导致原定契约或验收条件必须调整，请按任务卡输出 XIESHU_BLOCKED 并停止交卷；验证通过后，在本 Orca 会话的最终答复最后一行输出：';
const STANDARD_FEEDBACK_PROMPT =
  '请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：';

function publishedBaseDriftPrompt(input, receipt) {
  const prBranch = branchName(input.branch);
  return `请根据以上反馈在当前工作树使用 git merge 同步最新目标分支，处理冲突并重新完成验证。严禁 rebase、commit --amend 或任何改写已发布 PR #${receipt.pr} 历史的操作；提交前请先执行 git fetch origin ${prBranch} 核对远端分支 origin/${prBranch}（PR #${receipt.pr} 当前已发布头提交，未必与本次候选 ${receipt.sha} 相同），确保新提交同时保留 PR #${receipt.pr} 远端已发布头提交（若 ${receipt.sha} 已发布则为 ${receipt.sha}；若 ${receipt.sha} 未包含 origin/${prBranch}，须先合入或基于 origin/${prBranch} 恢复其祖先关系）与最新目标分支为祖先，以保证发布门禁快进推送原 PR。若新主线导致原定契约或验收条件必须调整，请按任务卡输出 XIESHU_BLOCKED 并停止交卷；验证通过后，在本 Orca 会话的最终答复最后一行输出：`;
}

function messageBody(input, receipt, runtime, { legacyPublishedBaseDriftPrompt = false } = {}) {
  const reviewBlock = receipt.reviewFeedback
    ? formatReviewFeedbackBlock(receipt.reviewFeedback, { wellFormed: runtime.wellFormedFeedback !== false })
    : '';
  const repairHistoryBlock = Array.isArray(receipt.repairHistory) && receipt.repairHistory.length > 0
    ? formatRepairHistoryBlock(receipt.repairHistory, receipt.repeat)
    : '';
  const prePublish = (receipt.pathGate || receipt.baseDrift || Boolean(reviewBlock)) && receipt.pr == null;
  const prompt = receipt.baseDrift
    ? (receipt.pr == null || legacyPublishedBaseDriftPrompt
      ? PRE_PUBLISH_BASE_DRIFT_PROMPT
      : publishedBaseDriftPrompt(input, receipt))
    : STANDARD_FEEDBACK_PROMPT;
  return [
    `workflowId: ${input.workflowId}`,
    `key: ${receipt.key}`,
    `sha: ${receipt.sha}`,
    ...(prePublish ? [] : [`pr: ${receipt.pr ?? ''}`]),
    ...(receipt.pathGate ? [`pathGate: ${JSON.stringify(receipt.pathGate)}`] : []),
    ...(receipt.baseDrift ? [`baseDrift: ${JSON.stringify(receipt.baseDrift)}`] : []),
    `checkUrl: ${receipt.checkUrl ?? ''}`,
    `summary: ${receipt.summary ?? ''}`,
    ...(reviewBlock ? ['', reviewBlock] : []),
    ...(repairHistoryBlock ? ['', repairHistoryBlock] : []),
    '',
    prompt,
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

async function readTargetCheckout(input, { workspaceIdentity, branch, worktreePath }, cli, identity, requestedRepository) {
  const worktreeText = await run(input, cli, ['worktree', 'show', '--worktree', identity, '--json']);
  const worktree = parseJson(worktreeText, 'orca worktree show').worktree;
  if (worktree?.identity?.key !== workspaceIdentity || !worktree.id) {
    throw new Error('Orca identity mismatch: requested identity is not the returned worktree identity');
  }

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
  return {worktree, actualHead};
}

/** Recheck native workspace, Git checkout, remote repository, branch, and unique session binding. */
async function verifyTarget(input, localPath, { allowClosedCandidate = false } = {}) {
  const validated = validateInput(input, localPath);
  const { workflowId, workspaceIdentity, sessionId, repository, worktreePath } = validated;
  const cli = cliPath();
  const identity = `identity:${workspaceIdentity}`;
  const requestedRepository = normalizedRepository(repository);
  const readCheckout = () => readTargetCheckout(input, validated, cli, identity, requestedRepository);
  const waitForHead = typeof input.waitForHead === 'function' ? input.waitForHead : delay;
  let {worktree, actualHead} = await readCheckout();
  for (const wait of [400, 800]) {
    if (actualHead === worktree.head || !SHA.test(actualHead) ||
        typeof worktree.head !== 'string' || !SHA.test(worktree.head)) break;
    await waitForHead(wait);
    ({worktree, actualHead} = await readCheckout());
  }
  if (!SHA.test(actualHead) || worktree.head !== actualHead) {
    throw new Error('Git HEAD and Orca worktree HEAD do not match');
  }

  const listText = await run(input, cli,
    ['agent', 'list', '--worktree', identity, '--json']);
  const {agents: listed = [], truncated} = parseJson(listText, 'orca agent list');
  if (truncated || !Array.isArray(listed) || listed.length > 1 || (!allowClosedCandidate && listed.length !== 1) ||
      listed.some(agent => agent.orcaSessionId !== sessionId || agent.worktreeId !== worktree.id)) {
    throw unavailableTarget('Orca target session is not unique and bound to the requested worktree');
  }

  const session = `orca_session_id:${sessionId}`;
  const [showText, readText] = await Promise.all([
    run(input, cli, ['agent', 'show', session, '--json']),
    run(input, cli, ['agent', 'read', session, '--json', '--limit', '100']),
  ]);
  const shown = parseJson(showText, 'orca agent show');
  const history = parseJson(readText, 'orca agent read');
  const places = shown.places ?? [];
  if (shown.orcaSessionId !== sessionId || history.orcaSessionId !== sessionId || !Array.isArray(places)) {
    throw unavailableTarget('Orca session is not bound to the requested worktree identity');
  }
  if (allowClosedCandidate && places.length === 0) {
    const {resource, operation} = await readWorktreeWriter(worktreePath, {repository: requestedRepository, workspaceIdentity});
    const expected = {...resource, workflowId, sessionId};
    if (history.state !== 'done' || operation?.launchState !== 'confirmed' ||
        Object.entries(expected).some(([field, value]) => operation[field] !== value)) {
      throw new Error('Orca session without a panel requires a matching confirmed writer claim and completed history');
    }
  } else if (listed.length !== 1 || places.length === 0 || places.some(place => place.worktreeId !== worktree.id)) {
    throw unavailableTarget('Orca session is not bound to the requested worktree identity');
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

function workingPanelHasFinalAnswer({places, history}) {
  if (places.length !== 1 || places[0].state !== 'working' ||
      history.state !== 'done' || !Array.isArray(history.entries)) return false;
  const lastEntry = history.entries.at(-1);
  return lastEntry?.kind === 'message' && lastEntry.role === 'assistant';
}

function candidateForCurrentHead(target, workflowId) {
  const report = candidateFromFinalEntry(target.history);
  // verifyTarget has already matched Orca's worktree HEAD to Git.
  return report?.reportFor === workflowId && report.sha === target.actualHead ? report : null;
}

/** Read a newly completed candidate from the bound Orca history and its Git worktree. */
export async function readCandidate(input, previousSha, worktreePath) {
  const target = await verifyTarget(input, worktreePath, {allowClosedCandidate: true});
  if (target.places.some(place => place.state !== 'done') && !workingPanelHasFinalAnswer(target)) return null;
  const candidate = candidateForCurrentHead(target, input.workflowId);
  if (!candidate || candidate.sha === previousSha) return null;
  return {sha: candidate.sha, reportId: candidate.reportId};
}

/** Observe the report and current Git HEAD without interpreting the report's claimed slice. */
export async function observeSliceReport(input, worktreePath) {
  const target = await observeBoundCandidate(input, worktreePath);
  return target.report && {...target.report, head: target.head};
}

export async function observeBoundCandidate(input, worktreePath) {
  const target = await verifyTarget(input, worktreePath, {allowClosedCandidate: true});
  const done = target.places.length <= 1 && target.places.every(place => place.state === 'done') && target.history.state === 'done';
  if (done) return {done, head: target.actualHead, report: candidateFromFinalEntry(target.history)};
  const report = workingPanelHasFinalAnswer(target) ? candidateForCurrentHead(target, input.workflowId) : null;
  return {done: report !== null, head: target.actualHead, report};
}

function feedbackOperation(input, receipt, runtime) {
  if (typeof receipt?.key !== 'string' || !receipt.key || !SHA.test(receipt.sha ?? '')) {
    throw new TypeError('receipt.key and full receipt.sha are required');
  }
  const dir = runtime.receiptDir ?? process.env.V2_RECEIPT_DIR;
  if (!dir) throw new Error('V2_RECEIPT_DIR must explicitly name the local feedback receipt directory');
  const id = operationId(input.workflowId, receipt.key);
  const body = messageBody(input, receipt, runtime);
  const compatibleBodies = receipt.baseDrift && receipt.pr != null
    ? [body, messageBody(input, receipt, runtime, { legacyPublishedBaseDriftPrompt: true })]
    : [body];
  return { id, file: path.join(dir, id + '.json'), body, compatibleBodies, subject: '候选反馈 ' + receipt.key };
}

async function readIntent(input, operation) {
  let text;
  try { text = await readFile(operation.file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const record = JSON.parse(text);
  if (record.operationId !== operation.id || record.workflowId !== input.workflowId ||
      record.sessionId !== input.sessionId || record.workspaceIdentity !== input.workspaceIdentity ||
      !operation.compatibleBodies.includes(record.body) || !['pending', 'complete'].includes(record.state)) {
    throw new Error('receipt key already has a different feedback payload or target');
  }
  return record;
}

async function readFeedbackResult(input, target, operation, record) {
  if (!record?.attemptedAt) return { status: 'pending' };
  if (record.state === 'complete' && typeof record.messageId === 'string' && record.messageId) {
    return { status: 'confirmed', messageId: record.messageId };
  }
  const expectedBody = record.body;
  let id = findOrcaStatusMessage(target.history, { ...operation, body: expectedBody });
  if (!id && record.nativeRequestId) {
    const result = parseJson(await run(input, cliPath(),
      ['orchestration', 'request-show', '--request', record.nativeRequestId, '--json', '--full']),
    'orca orchestration request-show');
    const message = result.receipt?.message;
    if (result.state === 'completed' && result.requestId === record.nativeRequestId &&
        result.method === 'orchestration.send' && message?.to_handle === target.session &&
        message.subject === operation.subject && message.body === expectedBody &&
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
  const validated = validateInput(input, runtime.worktreePath);
  const operation = feedbackOperation(validated, receipt, runtime);
  let record = await readIntent(input, operation);
  let target;
  try {
    target = await verifyTarget(input, runtime.worktreePath);
  } catch (error) {
    if (!record && error?.targetUnavailable) {
      throw new FeedbackTargetUnavailable(error.message, { cause: error });
    }
    throw error;
  }
  const checkWriter = runtime.checkWriter ?? (() => checkFeedbackWriter(target.worktree.path, input));
  let reserved = false;
  let coordinator;
  if (!record || (record.state === 'pending' && !record.attemptedAt)) {
    try {
      await checkWriter();
    } catch (error) {
      if (!record) throw new FeedbackTargetUnavailable(error.message, { cause: error });
      throw error;
    }
    if (runtime.resolveCoordinator || runtime.coordinator !== undefined) {
      coordinator = runtime.coordinator ?? await runtime.resolveCoordinator();
      if (!terminalHandleFormat.test(coordinator ?? '')) {
        throw new FeedbackTargetUnavailable('Orca 反馈投递需要可用协调终端（4330 发件终端不可用或未配置 XIESHU_ORCA_COORDINATOR_HANDLE）');
      }
    }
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
      record = { ...record, body: operation.body, attemptedAt };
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
  const sendArgs = ['orchestration', 'send', '--to', target.session,
    ...(coordinator ? ['--from', coordinator] : []),
    '--type', 'status', '--subject', operation.subject, '--body', record.body, '--json', '--full'];
  const sendOptions = coordinator ? (() => {
    const env = orcaTerminalEnvironment();
    delete env.ORCA_TERMINAL_HANDLE;
    return { env };
  })() : undefined;
  let result;
  try {
    result = parseJson(await run(input, cliPath(), sendArgs, sendOptions), 'orca orchestration send');
  } catch (error) {
    const enriched = enrichNativeError(error, 'orca orchestration send');
    if (isUnsentSendError(enriched)) {
      // Explicit pre-send refusal with zero external effects: release this newly reserved attempt so retries can resend.
      await rm(operation.file, { force: true });
      await rm(operation.file + '.attempt', { force: true });
      throw new FeedbackTargetUnavailable(enriched.message, { cause: enriched });
    }
    throw enriched;
  }
  const id = messageId(result);
  if (!id) throw new Error('Orca send returned no recoverable message id; intent remains unresolved');
  const nativeRequestId = result.mutation?.requestId ?? result.requestId ?? null;
  await writeReceipt(operation.file, {
    ...record, state: 'complete', messageId: id,
    ...(nativeRequestId ? { nativeRequestId } : {}), updatedAt: new Date().toISOString(),
  });
  return { messageId: id };
}
