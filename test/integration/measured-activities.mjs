import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import * as orca from '../../src/agents/orca.mjs';
import { candidateMergeGate } from '../../src/domain/shadow.mjs';

// The comparison driver also runs against historical product checkouts.
export const supportsFeedbackReconciliation = typeof orca.reconcileFeedback === 'function';

const FIXTURE_WORKTREE_ID = 'measured-fixture::candidate-worktree';
const SHA = /^[a-f0-9]{40}$/;

// Native session and candidate responses are simulated. Writer checks inspect the real Git checkout.
if (!process.env.PILOT_WORKTREE) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'xieshu-v2-measured-candidate-'));
  process.once('exit', () => rmSync(directory, {recursive: true, force: true}));
  execFileSync('git', ['init', '--quiet', directory]);
  process.env.PILOT_WORKTREE = directory;
}

function record(observations, title, input, decision, output) {
  observations.push({ title, input, decision, output });
}

function workflowInput(input, extra = {}) {
  return {
    workflowId: input.workflowId,
    ...extra,
  };
}

function mismatch(title, input, output, observations) {
  record(observations, title, input, '模拟响应未匹配预期', { simulated: true, ...output });
  throw new Error(`deterministic measurement fixture mismatch: ${title}`);
}

// Both adapters see the same worktree, completed candidate and bound session.
function boundOrca(input, proposedSha, observations, transport) {
  const { repository, branch, workspaceIdentity, sessionId } = input;
  const worktreePath = process.env.PILOT_WORKTREE;
  const worktree = {
    id: FIXTURE_WORKTREE_ID,
    identity: { key: workspaceIdentity },
    projectId: `github:${repository}`,
    path: worktreePath,
    branch: `refs/heads/${branch}`,
    head: proposedSha,
  };
  const finalText = `XIESHU_CANDIDATE ${input.workflowId} ${proposedSha}`;
  const reportId = `${sessionId}#entry:0:${proposedSha}`;
  const stepInput = workflowInput(input);

  const commandRunner = async (executable, args, options = {}) => {
    if (executable === 'git') {
      if (options.cwd !== worktreePath) {
        return mismatch('读取 Git 仓根', stepInput, { rootMatched: false }, observations);
      }
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        record(observations, '读取工作树根目录', stepInput, '返回模拟仓根', { simulated: true, rootMatched: true });
        return { stdout: `${worktreePath}\n` };
      }
      if (args[0] === 'branch' && args[1] === '--show-current') {
        record(observations, '读取当前分支', stepInput, '返回模拟分支', { simulated: true, branchMatched: true });
        return { stdout: `${branch}\n` };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        record(observations, '读取 Git HEAD', stepInput, '返回模拟候选 SHA', {
          simulated: true, sha: proposedSha, shaMatches: true,
        });
        return { stdout: `${proposedSha}\n` };
      }
      if (args[0] === 'remote' && args[1] === 'get-url' && args[2] === 'origin') {
        record(observations, '读取 origin', stepInput, '返回模拟仓库绑定', {
          simulated: true, repositoryMatched: true,
        });
        return { stdout: `https://github.com/${repository}.git\n` };
      }
      return mismatch('读取 Git transport', stepInput, { commandMatched: false }, observations);
    }

    if (args[0] === 'worktree' && args[1] === 'show') {
      record(observations, '读取工作树绑定', stepInput, '返回模拟身份与项目绑定', {
        simulated: true, identityMatched: true, repositoryMatched: true, worktreeMatched: true,
      });
      return JSON.stringify({ ok: true, result: { worktree } });
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      record(observations, '列举会话数', stepInput, '返回唯一模拟会话', {
        simulated: true, count: 1, matchingCount: 1, worktreeBoundCount: 1,
      });
      return JSON.stringify({ ok: true, result: { agents: [{
        orcaSessionId: sessionId,
        worktreeId: FIXTURE_WORKTREE_ID,
        state: 'done',
      }] } });
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      record(observations, '回读会话位置', stepInput, '返回模拟工作树位置', {
        simulated: true, sessionMatched: true, worktreePlaceCount: 1, matchingWorktreePlaceCount: 1,
      });
      return JSON.stringify({ ok: true, result: {
        orcaSessionId: sessionId,
        places: [{ worktreeId: FIXTURE_WORKTREE_ID, state: 'done' }],
      } });
    }
    if (args[0] === 'orchestration' && args[1] === 'send' && transport) return transport.send(args);
    if (args[0] === 'agent' && args[1] === 'read') {
      assert.equal(args[2], `orca_session_id:${sessionId}`);
      if (!transport) record(observations, '回读最终候选', stepInput, '返回模拟完成态与候选标记', {
        simulated: true, sessionMatched: true, state: 'done', entryCount: 1,
        finalCandidateMatched: true, candidateSha: proposedSha,
      });
      const candidate = { kind: 'message', role: 'assistant', text: finalText, messageId: reportId };
      const entries = transport ? transport.historyEntries(candidate) : [candidate];
      return JSON.stringify({ ok: true, result: { orcaSessionId: sessionId, state: 'done', entries } });
    }
    return mismatch('读取 Orca transport', stepInput, { commandMatched: false }, observations);
  };

  return { ...input, commandRunner };
}

export async function observedCandidate(input, previousSha, proposedSha, observations) {
  if (!input || typeof input.workflowId !== 'string' || !input.workflowId.trim()) {
    throw new TypeError('input.workflowId is required');
  }
  if (!SHA.test(proposedSha ?? '') || (previousSha != null && !SHA.test(previousSha))) {
    throw new TypeError('previousSha and proposedSha must be full lowercase SHAs');
  }
  if (!Array.isArray(observations)) throw new TypeError('observations must be an array');

  const adapterInput = boundOrca(input, proposedSha, observations);
  let result;
  try {
    result = await orca.readCandidate(adapterInput, previousSha);
  } catch (error) {
    record(observations, '适配器候选判定', workflowInput(input, {
      previousSha: previousSha ?? null, proposedSha,
    }), '适配器拒绝模拟观测', { simulated: true, status: 'error' });
    throw error;
  }

  record(observations, '适配器候选判定', workflowInput(input, {
    previousSha: previousSha ?? null, proposedSha,
  }), result ? '适配器返回候选' : '适配器返回空值', {
    simulated: true,
    status: result ? 'accepted' : 'null',
    ...(result ? { candidateSha: result.sha } : {}),
  });
  return result;
}

// Read the adapter's own persisted intent, without reimplementing its key derivation.
async function readFeedbackIntent(input, receipt) {
  const dir = process.env.V2_RECEIPT_DIR;
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.json')) continue;
    const intent = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
    if (intent.workflowId === input.workflowId && intent.body.split('\n').includes(`key: ${receipt.key}`)) {
      assert.equal(intent.sessionId, input.sessionId);
      assert.equal(intent.workspaceIdentity, input.workspaceIdentity);
      assert.ok(intent.attemptedAt);
      return intent;
    }
  }
  throw new Error('expected a persisted feedback intent for this operation');
}

export async function observedFeedback(input, receipt, observations, ledger, {
  phase = 'initial', loseAcknowledgement = false, feedbackVisibleInHistory = true, readOnly = false,
} = {}) {
  const ledgerKey = `${input.workflowId}\0${receipt.key}`;
  const target = `orca_session_id:${input.sessionId}`;
  const context = { sessionId: input.sessionId, candidateSha: receipt.sha, pr: receipt.pr, operationKey: receipt.key };
  const lost = new Error('simulated feedback sent but acknowledgement was lost');
  let historyBodyMatched, historyMessageId;
  const transport = {
    historyEntries(candidate) {
      const previous = ledger.get(ledgerKey);
      const entries = [candidate];
      if (previous?.sessionId === input.sessionId && feedbackVisibleInHistory) {
        entries.push({ kind: 'message', role: 'user', text: previous.body, messageId: previous.messageId });
      }
      const matching = previous && entries.find(entry => entry.text.includes(previous.body));
      historyBodyMatched = Boolean(matching);
      historyMessageId = matching?.messageId;
      return entries;
    },
    async send(args) {
      // Record a forbidden transport call even if the Workflow turns its error into pending.
      if (readOnly) {
        record(observations, 'Orca 外部反馈传输', context, '核对期间发生额外的发送调用', { simulated: true, phase });
        throw new Error('a reconciliation Activity called the transport send');
      }
      const body = args[args.indexOf('--body') + 1];
      const recipient = args[args.indexOf('--to') + 1];
      assert.equal(recipient, target);
      for (const [field, value] of Object.entries(receipt)) {
        assert.ok(body.split('\n').includes(`${field}: ${value}`), `feedback body: ${field}`);
      }
      const intent = await readFeedbackIntent(input, receipt);
      assert.equal(intent.state, 'pending');
      assert.equal(intent.body, body);
      const sendCount = (ledger.get(ledgerKey)?.sendCount ?? 0) + 1;
      const messageId = `fixture-feedback-message-${sendCount}`;
      ledger.set(ledgerKey, { body, messageId, sendCount, sessionId: input.sessionId, candidateSha: receipt.sha,
        operationId: intent.operationId });
      record(observations, 'Orca 外部反馈传输', context, loseAcknowledgement ? '已发送，模拟回执丢失' : '已发送并返回回执', {
        simulated: true, targetSessionId: recipient.slice('orca_session_id:'.length), candidateSha: receipt.sha,
        operationId: intent.operationId, sendCount, acknowledgement: loseAcknowledgement ? 'lost' : 'received', phase,
      });
      if (loseAcknowledgement) throw lost;
      return JSON.stringify({ ok: true, result: { messageId } });
    },
  };
  if (phase === 'post-restart') {
    const pending = await readFeedbackIntent(input, receipt);
    assert.equal(pending.state, 'pending');
    assert.equal(pending.operationId, ledger.get(ledgerKey)?.operationId);
  }
  const adapterInput = boundOrca(input, receipt.sha, observations, transport);
  let result;
  try {
    result = readOnly ? await orca.reconcileFeedback(adapterInput, receipt) : await orca.sendFeedback(adapterInput, receipt);
  } catch (error) {
    if (error === lost || (phase === 'post-restart' && historyBodyMatched === false)) {
      const intent = await readFeedbackIntent(input, receipt);
      assert.equal(intent.state, 'pending');
      record(observations, '适配器反馈状态', context, '发送结果待核对', {
        status: intent.state, operationId: intent.operationId, sendCount: ledger.get(ledgerKey).sendCount, phase,
        ...(phase === 'post-restart' ? { historyBodyMatched, historyMessageMatched: Boolean(historyMessageId) } : {}),
      });
    }
    throw error;
  }
  const intent = await readFeedbackIntent(input, receipt);
  const delivery = ledger.get(ledgerKey);
  assert.equal(intent.operationId, delivery.operationId);
  if (readOnly && result.status === 'pending') {
    assert.equal(intent.state, 'pending');
    record(observations, '核对原操作回执', context, '原会话未提供匹配的反馈消息', {
      status: intent.state, operationId: intent.operationId, sendCount: delivery.sendCount,
      phase, historyBodyMatched, historyMessageMatched: Boolean(historyMessageId),
    });
    return result;
  }
  assert.equal(intent.state, 'complete');
  assert.equal(intent.messageId, delivery.messageId);
  assert.equal(result.messageId, delivery.messageId);
  record(observations, '适配器反馈恢复', context, '适配器确认已有回执', {
    status: intent.state, operationId: intent.operationId, messageId: result.messageId,
    sendCount: delivery.sendCount, phase,
    historyBodyMatched, historyMessageMatched: result.messageId === historyMessageId,
  });
  return result;
}

function probeGate(observations, input, pr, sha, approval, name, args, expected, title) {
  let verdict;
  try {
    verdict = candidateMergeGate({
      repository: input.repository,
      pr,
      sha,
      ...args,
    });
  } catch {
    record(observations, title, {
      workflowId: input.workflowId,
      repository: input.repository,
      pr,
      candidateSha: sha,
    }, '探针调用异常', { simulated: true, probe: name, expected });
    throw new Error(`candidateMergeGate counterexample probe threw: ${name}`);
  }
  const passed = verdict === expected;
  record(observations, title, {
    workflowId: input.workflowId,
    repository: input.repository,
    pr,
    candidateSha: sha,
  }, passed ? '探针观察到预期拒绝' : '探针未观察到预期拒绝', {
    simulated: true,
    probe: name,
    expected,
    verdict,
  });
  if (!passed) throw new Error(`candidateMergeGate counterexample probe failed: ${name} (${verdict})`);
}

/** Use the workflow's actual approval with explicitly local CI and HEAD fixtures. */
export function observedMergeGate(input, pr, sha, observations) {
  if (!input || !Array.isArray(observations)) {
    throw new TypeError('input and observations array are required');
  }
  if (!SHA.test(sha ?? '')) throw new TypeError('sha must be a full lowercase SHA');

  const repository = typeof input.repository === 'string' ? input.repository : '';
  const approval = input.approval;
  const headFixture = sha;
  const ciFixture = { head: sha, status: 'passed' };
  const decisionIdPresent = typeof approval?.decisionId === 'string' && approval.decisionId.trim().length > 0;
  const verdict = candidateMergeGate({
    repository,
    pr,
    sha,
    currentHead: headFixture,
    approval,
    check: ciFixture,
  });
  record(observations, '执行真实候选合并门禁', {
    workflowId: typeof input.workflowId === 'string' ? input.workflowId : null,
    repository,
    pr,
    candidateSha: sha,
    approvalPresent: Boolean(approval),
    approvalRepositoryMatched: approval?.repository === repository,
    approvalPrMatched: approval?.pr === pr,
    approvalShaMatched: approval?.sha === sha,
    decisionIdPresent,
    headSource: 'local-fixture',
    ciSource: 'local-fixture',
  }, verdict === 'eligible' ? '门禁准入' : '门禁拒绝', {
    verdict,
    headMatchesCandidate: headFixture === sha,
    ciStatus: ciFixture.status,
    ciHeadMatchesCandidate: ciFixture.head === sha,
  });

  probeGate(observations, { ...input, repository }, pr, sha, approval,
    '过期 SHA', { currentHead: 'f'.repeat(40), approval, check: ciFixture },
    'stale-candidate', '反例探针：过期候选 SHA');
  probeGate(observations, { ...input, repository }, pr, sha, approval,
    '未授权', { currentHead: headFixture, approval: null, check: ciFixture },
    'missing-approval', '反例探针：缺少人工授权');
  probeGate(observations, { ...input, repository }, pr, sha, approval,
    '失败 CI', { currentHead: headFixture, approval, check: { head: sha, status: 'failed' } },
    'unverified-candidate', '反例探针：CI 未通过');

  if (verdict !== 'eligible') throw new Error(`candidateMergeGate rejected workflow approval: ${verdict}`);
  return verdict;
}
