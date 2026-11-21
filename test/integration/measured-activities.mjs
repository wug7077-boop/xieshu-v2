import path from 'node:path';
import os from 'node:os';
import { readCandidate } from '../../src/agents/orca.mjs';
import { candidateMergeGate } from '../../src/domain/shadow.mjs';

const FIXTURE_WORKTREE = path.join(os.tmpdir(), 'xieshu-v2-measured-candidate-worktree');
const FIXTURE_SESSION_ID = '00000000-0000-4000-8000-000000000011';
const FIXTURE_IDENTITY = 'wt2:local:00000000-0000-4000-8000-000000000012';
const FIXTURE_WORKTREE_ID = 'measured-fixture::candidate-worktree';
const FIXTURE_BRANCH = 'measured/candidate';
const FIXTURE_REPOSITORY = 'xieshu-measured/fixture-repository';
const SHA = /^[a-f0-9]{40}$/;

// readCandidate reads this binding from process.env. Every adapter command is
// intercepted locally, so this synthetic path is never opened by Git or Orca.
process.env.PILOT_WORKTREE ||= FIXTURE_WORKTREE;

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

/**
 * Call the real Orca readCandidate adapter through deterministic local Git/Orca
 * responses. Observations contain only structured, explicitly simulated facts.
 */
export async function observedCandidate(input, previousSha, proposedSha, observations) {
  if (!input || typeof input.workflowId !== 'string' || !input.workflowId.trim()) {
    throw new TypeError('input.workflowId is required');
  }
  if (!SHA.test(proposedSha ?? '') || (previousSha != null && !SHA.test(previousSha))) {
    throw new TypeError('previousSha and proposedSha must be full lowercase SHAs');
  }
  if (!Array.isArray(observations)) throw new TypeError('observations must be an array');

  const repository = typeof input.repository === 'string' && input.repository.trim()
    ? input.repository
    : FIXTURE_REPOSITORY;
  const branch = typeof input.branch === 'string' && input.branch.trim()
    ? input.branch
    : FIXTURE_BRANCH;
  const worktreePath = process.env.PILOT_WORKTREE || FIXTURE_WORKTREE;
  const worktree = {
    id: FIXTURE_WORKTREE_ID,
    identity: { key: FIXTURE_IDENTITY },
    projectId: `github:${repository}`,
    path: worktreePath,
    branch: `refs/heads/${branch}`,
    head: proposedSha,
  };
  const finalText = `XIESHU_CANDIDATE ${input.workflowId} ${proposedSha}`;
  const reportId = `${FIXTURE_SESSION_ID}#entry:0:${proposedSha}`;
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
        orcaSessionId: FIXTURE_SESSION_ID,
        worktreeId: FIXTURE_WORKTREE_ID,
        state: 'done',
      }] } });
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      record(observations, '回读会话位置', stepInput, '返回模拟工作树位置', {
        simulated: true, sessionMatched: true, worktreePlaceCount: 1, matchingWorktreePlaceCount: 1,
      });
      return JSON.stringify({ ok: true, result: {
        orcaSessionId: FIXTURE_SESSION_ID,
        places: [{ worktreeId: FIXTURE_WORKTREE_ID, state: 'done' }],
      } });
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      record(observations, '回读最终候选', stepInput, '返回模拟完成态与候选标记', {
        simulated: true, sessionMatched: true, state: 'done', entryCount: 1,
        finalCandidateMatched: true, candidateSha: proposedSha,
      });
      return JSON.stringify({ ok: true, result: {
        orcaSessionId: FIXTURE_SESSION_ID,
        state: 'done',
        entries: [{ kind: 'message', role: 'assistant', text: finalText, messageId: reportId }],
      } });
    }
    return mismatch('读取 Orca transport', stepInput, { commandMatched: false }, observations);
  };

  const adapterInput = {
    ...input,
    repository,
    branch,
    workspaceIdentity: FIXTURE_IDENTITY,
    sessionId: FIXTURE_SESSION_ID,
    commandRunner,
  };
  let result;
  try {
    result = await readCandidate(adapterInput, previousSha);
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
