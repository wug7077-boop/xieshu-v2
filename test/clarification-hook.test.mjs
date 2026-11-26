import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { manageClarificationHooks, runClarificationHook } from '../src/control/clarification-hook.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hookCli = path.join(root, 'bin/clarification-hook.mjs');
const projectCli = path.join(root, 'bin/project.mjs');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function setupRepoFixture(t, repository = 'acme/demo') {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'xieshu-clarification-hook-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const repoDir = path.join(temp, 'repo');
  mkdirSync(repoDir);
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'Hook Test');
  git(repoDir, 'config', 'user.email', 'hook@example.invalid');
  git(repoDir, 'remote', 'add', 'origin', `https://github.com/${repository}.git`);
  writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n');
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '-m', 'init');

  const statePath = path.join(temp, 'registry.sqlite');
  const transcriptPath = path.join(temp, 'transcript.jsonl');
  return { temp, repoDir, statePath, transcriptPath, repository };
}

test('hook stays silent without creating SQLite when registry is absent or plugin is disabled', async t => {
  const { repoDir, statePath } = setupRepoFixture(t);

  const missingDb = runClarificationHook({
    stdinText: JSON.stringify({ cwd: repoDir, hook_event_name: 'UserPromptSubmit', prompt: '加一个导出功能' }),
    agent: 'claude',
    filename: statePath,
  });
  assert.equal(missingDb.decision.action, 'skip');
  assert.equal(missingDb.decision.reason, 'unregistered-repository');
  assert.deepEqual(missingDb.output, {});
  assert.equal(existsSync(statePath), false);

  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository: 'acme/demo', baseBranch: 'main' }, state: 'active' });
  } finally {
    store.close();
  }

  const disabled = runClarificationHook({
    stdinText: JSON.stringify({ cwd: repoDir, hook_event_name: 'UserPromptSubmit', prompt: '加一个导出功能' }),
    agent: 'codex',
    filename: statePath,
  });
  assert.equal(disabled.decision.action, 'skip');
  assert.equal(disabled.decision.reason, 'plugin-disabled');
  assert.deepEqual(disabled.output, {});
});

test('hook injects grilling context across Claude, Codex, and Antigravity, deduplicates via transcript, and emits one-shot deactivation', async t => {
  const { repoDir, statePath, transcriptPath, repository } = setupRepoFixture(t);
  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
    store.putClarificationTopic({
      repository,
      topic: 'export-report',
      draft: { title: '导出试验报告' },
      needsClarification: true,
      closure: null,
    });
  } finally {
    store.close();
  }
  await setFlowPluginEnabled('requirement-clarification', true, { filename: statePath, repository });

  // 1. Claude UserPromptSubmit wire format.
  const claudeRes = runClarificationHook({
    stdinText: JSON.stringify({
      cwd: repoDir,
      hook_event_name: 'UserPromptSubmit',
      transcript_path: transcriptPath,
      prompt: '我想支持导出试验报告',
    }),
    agent: 'claude',
    filename: statePath,
  });
  assert.equal(claudeRes.decision.action, 'inject');
  assert.equal(claudeRes.output.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /A 阶段 grilling 会话指引/);
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /export-report/);
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /clarification open acme\/demo/);

  // 2. Codex CLI subprocess wire format.
  const codexStdout = execFileSync(
    process.execPath,
    [hookCli, '--agent', 'codex'],
    {
      cwd: root,
      env: { ...process.env, XIESHU_PROJECT_STATE: statePath },
      input: JSON.stringify({
        cwd: repoDir,
        hook_event_name: 'UserPromptSubmit',
        prompt: '帮我梳理这个需求',
      }),
      encoding: 'utf8',
    },
  );
  const codexParsed = JSON.parse(codexStdout);
  assert.equal(codexParsed.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(codexParsed.hookSpecificOutput.additionalContext, /requirement-clarification/);

  // 3. Antigravity PreInvocation wire format + transcript deduplication across tool steps.
  const agyFirst = runClarificationHook({
    stdinText: JSON.stringify({
      workspacePaths: [repoDir],
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 1,
      lastUserInput: '新做一个批量归档功能',
    }),
    filename: statePath,
  });
  assert.equal(agyFirst.decision.action, 'inject');
  const injectedText = agyFirst.output.injectSteps[0].systemMessage.systemMessage;
  assert.match(injectedText, /A 阶段 grilling 会话指引/);

  // Persist injected step into transcript; subsequent tool-loop PreInvocation skips duplicate injection.
  writeFileSync(transcriptPath, JSON.stringify({ step: agyFirst.output }) + '\n');
  const agySecond = runClarificationHook({
    stdinText: JSON.stringify({
      workspacePaths: [repoDir],
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 2,
      lastUserInput: '新做一个批量归档功能',
    }),
    filename: statePath,
  });
  assert.equal(agySecond.decision.action, 'skip');
  assert.equal(agySecond.decision.reason, 'already-injected');
  assert.deepEqual(agySecond.output, {});

  // Hot-disabling emits a one-shot deactivation notice, then stays silent afterwards.
  await setFlowPluginEnabled('requirement-clarification', false, { filename: statePath, repository });
  const deactivated = runClarificationHook({
    stdinText: JSON.stringify({
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 3,
    }),
    filename: statePath,
  });
  assert.equal(deactivated.decision.action, 'deactivate');
  const inactiveText = deactivated.output.injectSteps[0].systemMessage.systemMessage;
  assert.match(inactiveText, /xieshu:requirement-clarification:inactive/);

  writeFileSync(transcriptPath, readFileSync(transcriptPath, 'utf8') + JSON.stringify({ step: deactivated.output }) + '\n');
  const afterDeactivated = runClarificationHook({
    stdinText: JSON.stringify({
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 4,
    }),
    filename: statePath,
  });
  assert.equal(afterDeactivated.decision.action, 'skip');
  assert.deepEqual(afterDeactivated.output, {});
});

test('hook excludes delivery worker branches, active writer-claim worktrees, smoke/investigation trees, and dispatched workers while allowing topic clarification trees', async t => {
  const { temp, repoDir, statePath, repository } = setupRepoFixture(t);
  const head = git(repoDir, 'rev-parse', 'HEAD');

  const deliveryTree = path.join(temp, 'delivery-tree');
  git(repoDir, 'worktree', 'add', '-b', 'xieshu/issue-78-worker', deliveryTree, head);

  const smokeTree = path.join(temp, 'smoke-tree');
  git(repoDir, 'worktree', 'add', '--detach', smokeTree, head);

  const writerClaimTree = path.join(temp, 'custom-writer-tree');
  git(repoDir, 'worktree', 'add', '-b', 'feat/slice-a', writerClaimTree, head);
  const writerGitDir = git(writerClaimTree, 'rev-parse', '--path-format=absolute', '--absolute-git-dir');
  const claims = await openWriterClaims(repoDir);
  try {
    const acquired = claims.acquire({
      repository,
      workspaceIdentity: 'wt2:local:writer-1',
      gitDir: writerGitDir,
      workflowId: 'issue-88',
      sliceId: 'slice-a',
      operationId: 'op-88',
      scopeDigest: 'a'.repeat(64),
    });
    assert.equal(acquired.status, 'acquired');
  } finally {
    claims.close();
  }

  const targetInvestigationTree = path.join(temp, 'b-target-tree');
  git(repoDir, 'worktree', 'add', '-b', 'review/b-readonly', targetInvestigationTree, head);

  const clarificationTree = path.join(temp, 'topic-tree');
  git(repoDir, 'worktree', 'add', '-b', 'xieshu/clarification/timeout-retry', clarificationTree, head);

  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
    store.putClarificationTopic({
      repository,
      topic: 'timeout-retry',
      tree: { path: clarificationTree },
      draft: { title: '超时重试澄清' },
      closure: null,
    });
    store.putInvestigationDecision({
      decisionId: 'dec-b-01',
      binding: {
        repository,
        topic: 'timeout-retry',
        targetTree: { path: targetInvestigationTree },
      },
      delivery: { sessionId: 'b-worker-session-01' },
    });
  } finally {
    store.close();
  }
  await setFlowPluginEnabled('requirement-clarification', true, { filename: statePath, repository });

  const checkDir = (cwd, extra = {}) => runClarificationHook({
    stdinText: JSON.stringify({
      cwd,
      hook_event_name: 'UserPromptSubmit',
      prompt: extra.prompt ?? '继续处理当前任务',
      ...(extra.sessionId ? { session_id: extra.sessionId } : {}),
    }),
    agent: 'claude',
    env: { ...process.env, ...extra.env },
    filename: statePath,
  });

  // Excluded worker contexts:
  assert.equal(checkDir(deliveryTree).decision.reason, 'delivery-worker-branch');
  assert.equal(checkDir(smokeTree).decision.reason, 'detached-worktree');
  assert.equal(checkDir(writerClaimTree).decision.reason, 'delivery-writer-worktree');
  assert.equal(checkDir(targetInvestigationTree).decision.reason, 'investigation-worker-worktree');
  assert.equal(checkDir(repoDir, { sessionId: 'b-worker-session-01' }).decision.reason, 'investigation-worker-worktree');
  assert.equal(checkDir(repoDir, { env: { ORCA_DISPATCH_ID: 'ctx_123' } }).decision.reason, 'dispatched-worker-env');
  assert.equal(checkDir(repoDir, { prompt: 'Orca preamble\n=== TASK ===\nRead code' }).decision.reason, 'dispatched-worker-prompt');
  assert.equal(checkDir(repoDir, { prompt: '──── From: WORKER (worker_done) ────\nDone' }).decision.reason, 'inter-agent-mail');

  // Allowed A-stage topic clarification worktree:
  const allowedTopicTree = checkDir(clarificationTree, { prompt: '这条确定：默认只重试幂等请求' });
  assert.equal(allowedTopicTree.decision.action, 'inject');
  assert.match(allowedTopicTree.output.hookSpecificOutput.additionalContext, /当前工作树已绑定未结项主题 `timeout-retry`/);
});

test('manageClarificationHooks and project CLI install, inspect, and cleanly uninstall hooks across all three agents while preserving existing entries', async t => {
  const { repoDir, statePath } = setupRepoFixture(t);

  mkdirSync(path.join(repoDir, '.claude'), { recursive: true });
  writeFileSync(path.join(repoDir, '.claude', 'settings.json'), JSON.stringify({
    permissions: { allow: ['Bash'] },
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'existing-claude-hook' }] }],
    },
  }, null, 2));
  mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  writeFileSync(path.join(repoDir, '.agents', 'hooks.json'), JSON.stringify({
    'custom-linter': {
      PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'existing-agy-hook' }] }],
    },
  }, null, 2));

  const cli = (...args) => JSON.parse(execFileSync(
    process.execPath,
    [projectCli, 'clarification-hooks', ...args],
    { cwd: root, env: { ...process.env, XIESHU_PROJECT_STATE: statePath }, encoding: 'utf8' },
  ));

  assert.equal(cli('status', repoDir).installed, false);

  const installed = cli('install', repoDir);
  assert.equal(installed.installed, true);
  assert.equal(installed.mode, 'bound-control-root');
  assert.equal(installed.agents.claude.installed, true);
  assert.equal(installed.agents.codex.installed, true);
  assert.equal(installed.agents.antigravity.installed, true);

  // Idempotent second install does not duplicate entries and keeps existing hooks intact.
  const reinstalled = manageClarificationHooks('install', repoDir, { controlRoot: root, statePath });
  assert.equal(reinstalled.installed, true);
  const claudeSettings = JSON.parse(readFileSync(path.join(repoDir, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(claudeSettings.permissions, { allow: ['Bash'] });
  assert.equal(claudeSettings.hooks.UserPromptSubmit.length, 2);

  const uninstalled = cli('uninstall', repoDir);
  assert.equal(uninstalled.installed, false);
  const claudeAfter = JSON.parse(readFileSync(path.join(repoDir, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeAfter.hooks.UserPromptSubmit.length, 1);
  assert.equal(claudeAfter.hooks.UserPromptSubmit[0].hooks[0].command, 'existing-claude-hook');
  assert.equal(existsSync(path.join(repoDir, '.codex', 'hooks.json')), false);
  const agyAfter = JSON.parse(readFileSync(path.join(repoDir, '.agents', 'hooks.json'), 'utf8'));
  assert.equal(agyAfter['xieshu-clarification'], undefined);
  assert.ok(agyAfter['custom-linter']);
});
