import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { manageClarificationHooks, planClarificationHooks, runClarificationHook } from '../src/control/clarification-hook.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { createOversizedClarificationScanner } from '../src/domain/clarification-hook.mjs';
import { withExclusiveLock } from './fixtures/hook-db-lock.mjs';
import { structuredSessionFixture, workingChat } from './fixtures/structured-session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hookCli = path.join(root, 'bin/clarification-hook.mjs');
const projectCli = path.join(root, 'bin/project.mjs');
// 会话 Hook 只为显式启动的主题注入：这里用固定的 Orca 原生会话 ID 关联。
const NATIVE = '44444444-4444-4444-8444-444444444444';
const orcaEnv = extra => ({...process.env, ORCA_AGENT_SESSION_ID: NATIVE, ...extra});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function setupRepoFixture(t, repository = 'acme/demo') {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'xieshu-clarification-hook-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const repoDir = path.join(temp, 'repo');
  mkdirSync(repoDir);
  git(repoDir, 'init', '-b', 'main');
  // 只读断言会快照整个 .git；避免夹具提交后后台维护进程异步改动它。
  git(repoDir, 'config', 'maintenance.auto', 'false');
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

  const missingDb = await runClarificationHook({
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

  const disabled = await runClarificationHook({
    stdinText: JSON.stringify({ cwd: repoDir, hook_event_name: 'UserPromptSubmit', prompt: '加一个导出功能' }),
    agent: 'codex',
    filename: statePath,
  });
  assert.equal(disabled.decision.action, 'skip');
  assert.equal(disabled.decision.reason, 'plugin-disabled');
  assert.deepEqual(disabled.output, {});
});

test('oversized Claude boundaries require a valid complete JSON record', () => {
  const scan = createOversizedClarificationScanner('claude');
  const prefix = '{"type":"system","subtype":"compact_boundary","compactMetadata":{"history":"'
    + 'x'.repeat(1024 * 1024) + '","items":';
  function classify(suffix) {
    const record = prefix + suffix;
    return scan(function* () {
      for (let i = 0; i < record.length; i += 64 * 1024) yield record.slice(i, i + 64 * 1024);
    });
  }
  assert.equal(classify('[true,false,null,{"n":-0.2e+3}]}}'), 'boundary');
  assert.equal(classify('['.repeat(4095) + ']'.repeat(4095) + '}}'), 'boundary');
  assert.equal(classify('['.repeat(4096) + ']'.repeat(4096) + '}}'), null);
  for (const invalid of ['[],}}', '[1,]}}', '[1}}}', '[01]}}', '1e}}', 'tru}}',
    '{"a" 1}}}', '"\\x"}}', '"a\tb"}}', '[]}', '[]}} extra']) {
    assert.equal(classify(invalid), null, invalid);
  }
});

test('unsupported Antigravity events skip the transcript with the plugin disabled or a current topic', async t => {
  const { repoDir, statePath, transcriptPath, repository } = setupRepoFixture(t);
  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
    store.putClarificationTopic({ repository, topic: 'current', sessionId: NATIVE, draft: { title: '当前主题' } });
  } finally {
    store.close();
  }
  writeFileSync(transcriptPath, '{}\n');
  const open = t.mock.method(fs, 'openSync');
  syncBuiltinESMExports();
  t.after(() => {
    open.mock.restore();
    syncBuiltinESMExports();
  });
  for (const enabled of [false, true]) {
    await setFlowPluginEnabled('requirement-clarification', enabled, { filename: statePath, repository });
    const { decision, output } = await runClarificationHook({
      stdinText: JSON.stringify({ cwd: repoDir, hookEventName: 'PostInvocation', transcript_path: transcriptPath }),
      agent: 'antigravity', env: { ORCA_AGENT_SESSION_ID: NATIVE }, filename: statePath,
    });
    assert.deepEqual(decision, { action: 'skip', reason: 'unsupported-event', output: {} });
    assert.deepEqual(output, {});
    assert.equal(open.mock.calls.filter(call => call.arguments[0] === transcriptPath).length, 0);
  }
});

test('hook injects grilling context across Claude, Codex, and Antigravity, deduplicates via transcript, and emits one-shot deactivation', async t => {
  const { repoDir, statePath, transcriptPath, repository } = setupRepoFixture(t);
  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
    store.putClarificationTopic({
      repository,
      topic: 'export-report',
      sessionId: NATIVE,
      draft: { title: '导出试验报告' },
      needsClarification: true,
      closure: null,
    });
  } finally {
    store.close();
  }
  await setFlowPluginEnabled('requirement-clarification', true, { filename: statePath, repository });

  // 1. Claude UserPromptSubmit wire format.
  const claudeRes = await runClarificationHook({
    stdinText: JSON.stringify({
      cwd: repoDir,
      hook_event_name: 'UserPromptSubmit',
      transcript_path: transcriptPath,
      prompt: '我想支持导出试验报告',
    }),
    agent: 'claude',
    env: orcaEnv(),
    filename: statePath,
  });
  assert.equal(claudeRes.decision.action, 'inject');
  assert.equal(claudeRes.output.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /A 阶段 grilling 会话指引/);
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /协枢主 Agent · 需求澄清 · 主题 export-report/);
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /本会话已显式启动未结项主题 `export-report`/);
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /export-report/);
  assert.match(claudeRes.output.hookSpecificOutput.additionalContext, /clarification open acme\/demo/);

  // 没有当前主题的会话保持静默：普通聊天不另开主题。
  const idle = await runClarificationHook({
    stdinText: JSON.stringify({ cwd: repoDir, hook_event_name: 'UserPromptSubmit', prompt: '加一个导出功能' }),
    agent: 'claude',
    env: orcaEnv({ ORCA_AGENT_SESSION_ID: '55555555-5555-4555-8555-555555555555' }),
    filename: statePath,
  });
  assert.equal(idle.decision.action, 'skip');
  assert.equal(idle.decision.reason, 'not-started');
  assert.deepEqual(idle.output, {});

  // 2. Codex CLI subprocess wire format.
  const codexStdout = execFileSync(
    process.execPath,
    [hookCli, '--agent', 'codex'],
    {
      cwd: root,
      env: orcaEnv({ XIESHU_PROJECT_STATE: statePath }),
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
  const agyFirst = await runClarificationHook({
    stdinText: JSON.stringify({
      workspacePaths: [repoDir],
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 1,
      lastUserInput: '新做一个批量归档功能',
    }),
    env: orcaEnv(),
    filename: statePath,
  });
  assert.equal(agyFirst.decision.action, 'inject');
  const injectedText = agyFirst.output.injectSteps[0].systemMessage.systemMessage;
  assert.match(injectedText, /A 阶段 grilling 会话指引/);

  // Persist injected step into transcript; subsequent tool-loop PreInvocation skips duplicate injection.
  writeFileSync(transcriptPath, JSON.stringify({ step: agyFirst.output }) + '\n');
  const agySecond = await runClarificationHook({
    stdinText: JSON.stringify({
      workspacePaths: [repoDir],
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 2,
      lastUserInput: '新做一个批量归档功能',
    }),
    env: orcaEnv(),
    filename: statePath,
  });
  assert.equal(agySecond.decision.action, 'skip');
  assert.equal(agySecond.decision.reason, 'already-injected');
  assert.deepEqual(agySecond.output, {});

  await setFlowPluginEnabled('workbench-control', false, {filename: statePath});
  const chatMode = await runClarificationHook({
    stdinText: JSON.stringify({cwd: repoDir, hookEventName: 'PreInvocation', transcriptPath, invocationNum: 3}),
    env: orcaEnv(),
    filename: statePath,
  });
  assert.equal(chatMode.decision.action, 'inject');
  assert.match(chatMode.output.injectSteps[0].systemMessage.systemMessage, /当前会话.*clarification approve/);

  // Hot-disabling emits a one-shot deactivation notice, then stays silent afterwards.
  await setFlowPluginEnabled('requirement-clarification', false, { filename: statePath, repository });
  const deactivated = await runClarificationHook({
    stdinText: JSON.stringify({
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 3,
    }),
    env: orcaEnv(),
    filename: statePath,
  });
  assert.equal(deactivated.decision.action, 'deactivate');
  const inactiveText = deactivated.output.injectSteps[0].systemMessage.systemMessage;
  assert.match(inactiveText, /xieshu:requirement-clarification:inactive/);

  writeFileSync(transcriptPath, readFileSync(transcriptPath, 'utf8') + JSON.stringify({ step: deactivated.output }) + '\n');
  const afterDeactivated = await runClarificationHook({
    stdinText: JSON.stringify({
      cwd: repoDir,
      hookEventName: 'PreInvocation',
      transcriptPath,
      invocationNum: 4,
    }),
    env: orcaEnv(),
    filename: statePath,
  });
  assert.equal(afterDeactivated.decision.action, 'skip');
  assert.deepEqual(afterDeactivated.output, {});
});

test('long transcripts deduplicate only real injections and restore context after client compaction', async t => {
  const { repoDir, statePath, transcriptPath, repository } = setupRepoFixture(t);
  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
    store.putClarificationTopic({
      repository,
      topic: 'long-session',
      sessionId: NATIVE,
      draft: { title: '长会话去重' },
      needsClarification: true,
      closure: null,
    });
  } finally {
    store.close();
  }
  await setFlowPluginEnabled('requirement-clarification', true, { filename: statePath, repository });

  const cases = [
    {
      agent: 'claude',
      input: { cwd: repoDir, hook_event_name: 'UserPromptSubmit', transcript_path: transcriptPath, prompt: '继续' },
      injection: text => ({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [text] } }),
      echo: text => ({ type: 'user', message: { content: [{ type: 'tool_result', content: text }] } }),
      boundary: { type: 'system', subtype: 'compact_boundary' },
    },
    {
      agent: 'codex',
      input: { cwd: repoDir, hook_event_name: 'UserPromptSubmit', transcript_path: transcriptPath, prompt: '继续' },
      injection: text => ({ type: 'response_item', payload: {
        type: 'message', role: 'developer', content: [{ type: 'input_text', text }],
      } }),
      echo: text => ({ type: 'response_item', payload: { type: 'function_call_output', output: text } }),
      boundary: { type: 'compacted' },
    },
    {
      agent: 'antigravity',
      input: { cwd: repoDir, hookEventName: 'PreInvocation', transcriptPath, invocationNum: 1, lastUserInput: '继续' },
      injection: text => ({
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM_SDK',
        content: `The following system message was injected by a PreInvocation hook:\n${text}`,
      }),
      echo: text => ({ type: 'SYSTEM_MESSAGE', source: 'MODEL', content: text }),
      boundary: { type: 'CHECKPOINT', source: 'SYSTEM' },
    },
  ];

  const state = { filename: statePath, repository };
  const jsonLine = record => JSON.stringify(record) + '\n';
  for (const { agent, input, injection, echo, boundary } of cases) {
    await t.test(agent, async t => {
      writeFileSync(transcriptPath, '');
      await setFlowPluginEnabled('requirement-clarification', true, state);
      const run = (payload = input) => runClarificationHook({
        stdinText: JSON.stringify(payload), agent, env: orcaEnv(), filename: statePath,
      });
      const context = ({ output }) => agent === 'antigravity'
        ? output.injectSteps[0].systemMessage.systemMessage : output.hookSpecificOutput.additionalContext;
      const initial = await run();
      assert.equal(initial.decision.action, 'inject');
      const text = context(initial);
      const runSmallHeap = () => execFileSync(process.execPath, ['--max-old-space-size=32', '--input-type=module', '-e', `
        import { runClarificationHook } from './src/control/clarification-hook.mjs';
        import { readFileSync } from 'node:fs';
        const parse = JSON.parse;
        let oversizedParses = 0;
        JSON.parse = (text, ...args) => {
          if (text.length > 1024 * 1024) oversizedParses++;
          return parse(text, ...args);
        };
        const { decision } = await runClarificationHook({ stdinText: readFileSync(0, 'utf8'), agent: process.argv[1] });
        console.log(JSON.stringify({ reason: decision.reason, oversizedParses }));
      `, agent], {
        cwd: root, env: orcaEnv({ XIESHU_PROJECT_STATE: statePath }), input: JSON.stringify(input), encoding: 'utf8',
      });
      if (agent === 'codex') {
        const withMetadata = (kinds, metadata) => {
          const record = injection(text);
          record.payload.internal_chat_message_metadata_passthrough = {
            content_item_kinds: kinds, content_item_metadata: metadata,
          };
          return record;
        };
        for (const [kinds, metadata, expected] of [
          [['generic.developer_instructions'], undefined, 'inject'],
          [['hooks.additional_context'], [{ provenance: { hook: false } }], 'inject'],
          [undefined, [{ provenance: { hook: false } }], 'inject'],
          [['hooks.additional_context'], [{ provenance: { type: 'harness', hook: true } }], 'skip'],
        ]) {
          writeFileSync(transcriptPath, jsonLine(withMetadata(kinds, metadata)));
          assert.equal((await run()).decision.action, expected);
        }
      }
      if (agent === 'antigravity') {
        const quote = injection(text);
        quote.content = 'Announcement quoted below:\n' + quote.content;
        writeFileSync(transcriptPath, jsonLine(quote));
        assert.equal((await run()).decision.action, 'inject');
      }
      const echoes = [
        { type: 'assistant', message: { content: [{ type: 'text', text }] } },
        { type: 'api-request-blob', content: text },
        echo(text),
      ].map(jsonLine).join('');
      writeFileSync(transcriptPath, echoes);
      assert.equal((await run()).decision.action, 'inject', 'quoted context cannot suppress injection');

      // One genuine record spans a read boundary. The ordinary turns after it
      // exceed the old tail window even when their UTF-8 text is compact.
      writeFileSync(transcriptPath, jsonLine(injection(text + '界'.repeat(24_000))));
      const block = jsonLine({ type: 'user', message: '继续'.repeat(170) }).repeat(128);
      const blocks = agent === 'codex' ? 80 : 8;
      for (let i = 0; i < blocks; i++) appendFileSync(transcriptPath, block);
      const bytes = statSync(transcriptPath).size;
      assert.ok(bytes > (agent === 'codex' ? 10 : 1) * 1024 * 1024);
      const started = performance.now();
      assert.equal((await run()).decision.reason, 'already-injected');
      const elapsed = performance.now() - started;
      t.diagnostic(`${bytes} bytes, dedupe ${Math.round(elapsed)} ms`);
      assert.ok(elapsed < 10_000);

      if (agent === 'codex') {
        const stdout = execFileSync(process.execPath, ['--max-old-space-size=32', hookCli, '--agent', agent], {
          env: orcaEnv({ XIESHU_PROJECT_STATE: statePath }), input: JSON.stringify(input), encoding: 'utf8',
        });
        assert.deepEqual(JSON.parse(stdout), {});

        // A single tool record larger than the child's heap follows the real marker.
        appendFileSync(transcriptPath, '{"type":"api-request-blob","content":"');
        const megabyte = Buffer.alloc(1024 * 1024, 'x');
        for (let i = 0; i < 33; i++) appendFileSync(transcriptPath, megabyte);
        appendFileSync(transcriptPath, '"}\n');
        assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'already-injected', oversizedParses: 0 });
        const payload = { replacement_history: [{ type: 'compacted', text: '界'.repeat(410_000) }] };
        const quoted = { payload, output: 'quoted "type":"compacted"', nested: { type: 'compacted' } };
        appendFileSync(transcriptPath, jsonLine(quoted));
        assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'already-injected', oversizedParses: 0 });
        for (const compacted of [{ type: 'compacted', payload }, { payload, type: 'compacted' }]) {
          writeFileSync(transcriptPath, jsonLine(injection(text)) + jsonLine(compacted));
          assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'plugin-enabled', oversizedParses: 0 });
        }
      }
      if (agent === 'claude') {
        const compacted = { type: 'system', content: 'x'.repeat(5400),
          subtype: 'compact_boundary', compactMetadata: { history: 'x'.repeat(1_200_000) } };
        writeFileSync(transcriptPath, jsonLine(injection(text)) + jsonLine(compacted));
        assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'plugin-enabled', oversizedParses: 0 });
      }
      if (agent === 'codex') {
        const merged = injection('x'.repeat(1_200_000));
        merged.payload.content.push({ text, type: 'input_text' });
        const meta = merged.payload.internal_chat_message_metadata_passthrough = {
          content_item_kinds: ['hooks.additional_context', 'hooks.additional_context'],
          content_item_metadata: [{ provenance: { hook: true } }, { provenance: { hook: true } }],
        };
        writeFileSync(transcriptPath, jsonLine(merged));
        assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'already-injected', oversizedParses: 0 });
        await setFlowPluginEnabled('requirement-clarification', false, state);
        assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'plugin-disabled-after-active', oversizedParses: 0 });
        await setFlowPluginEnabled('requirement-clarification', true, state);
        meta.content_item_kinds[1] = 'generic.developer_instructions';
        writeFileSync(transcriptPath, jsonLine(merged));
        assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'plugin-enabled', oversizedParses: 0 });
      }
      if (agent !== 'codex') {
        const largeContext = injection(text);
        if (agent === 'claude') largeContext.attachment.content = ['其他'.repeat(210_000), { text }];
        else largeContext.content += '界'.repeat(410_000);
        writeFileSync(transcriptPath, jsonLine(largeContext));
        assert.deepEqual(JSON.parse(runSmallHeap()), { reason: 'already-injected', oversizedParses: 0 });

        // Discriminators may occur on opposite sides of a large payload.
        const largeBoundary = { type: boundary.type, payload: 'x'.repeat(1_200_000), ...boundary };
        writeFileSync(transcriptPath, jsonLine(injection(text)) + jsonLine(largeBoundary));
        assert.equal((await run()).decision.action, 'inject');
      }
      assert.equal((await run({ ...input, hook_event_name: 'SessionStart', hookEventName: 'SessionStart' })).decision.action, 'inject');
      appendFileSync(transcriptPath, jsonLine(boundary) + echoes);
      const restored = await run();
      assert.equal(restored.decision.action, 'inject');
      assert.equal(restored.decision.signature, initial.decision.signature);
      appendFileSync(transcriptPath, jsonLine(injection(context(restored))));
      assert.equal((await run()).decision.reason, 'already-injected');

      await setFlowPluginEnabled('requirement-clarification', false, state);
      appendFileSync(transcriptPath, jsonLine(boundary));
      const disabled = await run();
      assert.equal(disabled.decision.action, 'deactivate');
      appendFileSync(transcriptPath, jsonLine(injection(context(disabled))) + jsonLine(boundary));
      assert.equal((await run()).decision.reason, 'plugin-disabled');
    });
  }
});

test('原生终端会话沿 Orca 核对当前会话后恢复显式启动的主题，其他终端面板保持静默', async t => {
  const { temp, repoDir, statePath, repository } = setupRepoFixture(t);
  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
    store.putClarificationTopic({
      repository,
      topic: 'export-report',
      sessionId: NATIVE,
      draft: { title: '导出试验报告' },
      closure: null,
    });
  } finally {
    store.close();
  }
  await setFlowPluginEnabled('requirement-clarification', true, { filename: statePath, repository });

  // 原生终端的载荷只带终端句柄：Orca 替身按句柄给出工作树，再列出该工作树的终端面板会话。
  const orca = path.join(temp, 'orca');
  writeFileSync(orca, [
    '#!/bin/sh',
    `[ "$1 $2" = 'terminal show' ] && printf '%s\\n' '{"ok":true,"result":{"terminal":{"worktreeId":"repo::tree","tabId":"tab-1","leafId":"leaf-1"}}}' && exit 0`,
    `[ "$1 $2" = 'agent list' ] && printf '%s\\n' '{"ok":true,"result":{"agents":[{"kind":"terminal","worktreeId":"repo::tree","paneKey":"tab-1:leaf-1","orcaSessionId":"${NATIVE.toUpperCase()}"}],"truncated":false}}' && exit 0`,
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  const { ORCA_AGENT_SESSION_ID, ...inherited } = process.env;
  const native = extra => ({ ...inherited, ORCA_CLI_COMMAND: orca, XIESHU_PROJECT_STATE: statePath,
    ORCA_TERMINAL_HANDLE: 'term_abc', ORCA_WORKTREE_ID: 'repo::tree', ...extra });
  const run = extra => JSON.parse(execFileSync(process.execPath, [hookCli, '--agent', 'codex'], {
    cwd: root,
    env: native(extra),
    encoding: 'utf8',
    input: JSON.stringify({ cwd: repoDir, hook_event_name: 'UserPromptSubmit', prompt: '继续梳理导出需求' }),
  }));

  assert.match(run().hookSpecificOutput.additionalContext, /本会话已显式启动未结项主题 `export-report`/);
  // 另一个工作树的终端不是启动主题的会话：保持静默。
  assert.deepEqual(run({ ORCA_WORKTREE_ID: 'repo::other' }), {});
});

async function claimWriterTree(repoDir, tree, repository) {
  const gitDir = git(tree, 'rev-parse', '--path-format=absolute', '--absolute-git-dir');
  const claims = await openWriterClaims(repoDir);
  try {
    const acquired = claims.acquire({
      repository,
      workspaceIdentity: 'wt2:local:writer-1',
      gitDir,
      workflowId: 'issue-88',
      sliceId: 'slice-a',
      operationId: 'op-88',
      scopeDigest: 'a'.repeat(64),
    });
    assert.equal(acquired.status, 'acquired');
  } finally {
    claims.close();
  }
}

for (const source of ['claims', 'registry']) {
  test(`clarification skips a claimed feature tree when ${source} is locked or corrupt`, async t => {
    const { temp, repoDir, statePath, repository } = setupRepoFixture(t);
    const tree = path.join(temp, 'feature-tree');
    git(repoDir, 'worktree', 'add', '-b', 'feature/export', tree);
    const store = openProjectStore(statePath);
    try {
      store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
      store.putClarificationTopic({ repository, topic: 'export', sessionId: NATIVE });
    } finally {
      store.close();
    }
    await setFlowPluginEnabled('requirement-clarification', true, { filename: statePath, repository });
    const stdinText = JSON.stringify({ cwd: tree, hook_event_name: 'UserPromptSubmit', prompt: '继续梳理导出需求' });
    const run = readTimeoutMs => runClarificationHook({
      filename: statePath, readTimeoutMs, agent: 'claude', env: { ORCA_AGENT_SESSION_ID: NATIVE },
      stdinText,
    });
    assert.equal((await run()).decision.action, 'inject');
    await claimWriterTree(repoDir, tree, repository);

    const filename = source === 'registry' ? statePath : path.join(repoDir, '.git/xieshu-v2/writer-claims.sqlite');
    await withExclusiveLock(filename, 350, async () => {
      assert.equal((await run()).decision.reason, 'delivery-writer-worktree');
    }, {mock: t.mock});
    const assertSkipped = async () => {
      const result = await run(20);
      assert.equal(result.decision.action, 'skip');
      assert.equal(result.decision.reason, `${source}-unreadable`);
      assert.deepEqual(result.output, {});
    };
    const holder = new DatabaseSync(filename);
    try {
      holder.exec('BEGIN EXCLUSIVE');
      if (source === 'claims') {
        const result = await run();
        assert.equal(result.decision.reason, 'claims-unreadable');
        assert.deepEqual(result.output, {});
      }
      await assertSkipped();
    } finally {
      holder.close();
    }
    writeFileSync(filename, 'invalid SQLite file');
    await assertSkipped();
    const cli = spawnSync(process.execPath, [hookCli, '--agent', 'claude'], {
      env: orcaEnv({ XIESHU_PROJECT_STATE: statePath }), input: stdinText, encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), {});
    assert.match(cli.stderr, new RegExp(`^clarification-hook: ${source}-unreadable$`, 'm'));
  });
}

test('hook excludes delivery worker branches, active writer-claim worktrees, smoke/investigation trees, and dispatched workers while allowing topic clarification trees', async t => {
  const { temp, repoDir, statePath, transcriptPath, repository } = setupRepoFixture(t);
  const head = git(repoDir, 'rev-parse', 'HEAD');

  const deliveryTree = path.join(temp, 'delivery-tree');
  git(repoDir, 'worktree', 'add', '-b', 'xieshu/issue-78-worker', deliveryTree, head);

  const smokeTree = path.join(temp, 'smoke-tree');
  git(repoDir, 'worktree', 'add', '--detach', smokeTree, head);

  const writerClaimTree = path.join(temp, 'custom-writer-tree');
  git(repoDir, 'worktree', 'add', '-b', 'feat/slice-a', writerClaimTree, head);
  await claimWriterTree(repoDir, writerClaimTree, repository);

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
      sessionId: NATIVE,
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

  const checkDir = async (cwd, extra = {}) => await runClarificationHook({
    stdinText: JSON.stringify({
      cwd,
      transcript_path: transcriptPath,
      hook_event_name: 'UserPromptSubmit',
      prompt: extra.prompt ?? '继续处理当前任务',
      ...(extra.sessionId ? { session_id: extra.sessionId } : {}),
    }),
    agent: 'claude',
    env: { ...process.env, ...extra.env },
    filename: statePath,
  });

  // Excluded worker contexts:
  assert.equal((await checkDir(deliveryTree)).decision.reason, 'delivery-worker-branch');
  assert.equal((await checkDir(smokeTree)).decision.reason, 'detached-worktree');
  assert.equal((await checkDir(writerClaimTree)).decision.reason, 'delivery-writer-worktree');
  assert.equal((await checkDir(targetInvestigationTree)).decision.reason, 'investigation-worker-worktree');
  assert.equal((await checkDir(repoDir, { sessionId: 'b-worker-session-01' })).decision.reason, 'investigation-worker-worktree');
  assert.equal((await checkDir(repoDir, { env: { ORCA_DISPATCH_ID: 'ctx_123' } })).decision.reason, 'dispatched-worker-env');
  assert.equal((await checkDir(repoDir, { prompt: 'Orca preamble\n=== TASK ===\nRead code' })).decision.reason, 'dispatched-worker-prompt');
  assert.equal((await checkDir(repoDir, { prompt: '──── From: WORKER (worker_done) ────\nDone' })).decision.reason, 'inter-agent-mail');

  // Allowed A-stage topic clarification worktree:
  const allowedTopicTree = await checkDir(clarificationTree, { prompt: '这条确定：默认只重试幂等请求' });
  assert.equal(allowedTopicTree.decision.action, 'inject');
  assert.match(allowedTopicTree.output.hookSpecificOutput.additionalContext, /当前工作树已绑定未结项主题 `timeout-retry`/);

  await setFlowPluginEnabled('requirement-clarification', false, { filename: statePath, repository });
  writeFileSync(transcriptPath, '{}\n');
  const open = t.mock.method(fs, 'openSync');
  syncBuiltinESMExports();
  t.after(() => {
    open.mock.restore();
    syncBuiltinESMExports();
  });
  const transcriptOpens = () => open.mock.calls.filter(call => call.arguments[0] === transcriptPath).length;
  for (const [cwd, extra, reason] of [
    [repoDir, { env: { ORCA_DISPATCH_ID: 'ctx_123' } }, 'dispatched-worker-env'],
    [deliveryTree, {}, 'delivery-worker-branch'],
    [writerClaimTree, {}, 'delivery-writer-worktree'],
  ]) {
    const { decision } = await checkDir(cwd, extra);
    assert.equal(decision.action, 'skip');
    assert.equal(decision.reason, reason);
    assert.equal(transcriptOpens(), 0);
  }
  assert.equal((await checkDir(clarificationTree)).decision.reason, 'plugin-disabled');
  assert.equal(transcriptOpens(), 1);
});

test('#180 AC3/AC4 Hook 按主题状态提醒未落盘、未提交资料与收口：状态变化更新指纹，同状态去重，全程只读', async t => {
  // 分别在不忽略与忽略 .scratch 的仓库各走一遍：后者靠被忽略项识别落盘而未提交的资料。
  for (const ignored of [false, true]) {
    const { temp, repoDir, statePath, transcriptPath, repository } = setupRepoFixture(t);
    const topic = 'export-report';
    if (ignored) {
      writeFileSync(path.join(repoDir, '.gitignore'), '.scratch/\n');
      git(repoDir, 'add', '.gitignore');
      git(repoDir, 'commit', '-m', 'ignore scratch');
    }
    const tree = path.join(temp, 'topic-tree');
    git(repoDir, 'worktree', 'add', '-b', `xieshu/clarification/${topic}`, tree, 'HEAD');
    const record = {repository, topic, sessionId: NATIVE, tree: {path: tree}, closure: null};
    const put = patch => {
      const store = openProjectStore(statePath);
      try {
        store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
        store.putClarificationTopic({...record, ...patch});
      } finally { store.close(); }
    };
    put({});
    await setFlowPluginEnabled('requirement-clarification', true, {filename: statePath, repository});
    // 只读证据：每次 Hook 前后比对登记库内容与两棵树的全部文件（路径、大小、修改时间）。
    const files = directory => !existsSync(directory) ? [] : readdirSync(directory, {recursive: true, withFileTypes: true})
      .filter(entry => entry.isFile())
      .map(entry => path.join(entry.parentPath, entry.name)).sort().map(file => [file, statSync(file).size, statSync(file).mtimeMs]);
    const snapshot = () => JSON.stringify([readFileSync(statePath).toString('base64'), files(repoDir), files(tree)]);
    const signature = text => /\[xieshu:requirement-clarification:active repo=\S+ sig=([a-f0-9]{12})\]/.exec(text)[1];
    // 沿 Claude UserPromptSubmit 的线格式经 Hook 入口运行。
    const ask = () => {
      const before = snapshot();
      const output = JSON.parse(execFileSync(process.execPath, [hookCli, '--agent', 'claude'], {
        cwd: root,
        env: orcaEnv({XIESHU_PROJECT_STATE: statePath}),
        encoding: 'utf8',
        input: JSON.stringify({cwd: repoDir, hook_event_name: 'UserPromptSubmit', transcript_path: transcriptPath,
          prompt: '继续梳理导出需求'}),
      }));
      assert.equal(snapshot(), before, 'Hook 改动了登记库或工作树');
      return output.hookSpecificOutput?.additionalContext ?? '';
    };
    // 注入结果记入会话轨迹后，同一状态不再重复注入。
    const settle = text => {
      const attachment = { type: 'hook_additional_context', content: [text] };
      writeFileSync(transcriptPath, JSON.stringify({ type: 'attachment', attachment }) + '\n');
      assert.deepEqual(ask(), '');
    };

    // 已启动、未保存：提醒落盘。
    const unsaved = ask();
    assert.match(unsaved, /主题尚未落盘/u);
    assert.doesNotMatch(unsaved, /有未提交的资料/u);
    settle(unsaved);
    // 空主题目录与空子目录不代表有资料，忽略与否均不应触发脏提醒。
    mkdirSync(path.join(tree, '.scratch', topic), {recursive: true});
    assert.equal(ask(), '');
    mkdirSync(path.join(tree, '.scratch', topic, 'research'), {recursive: true});
    assert.equal(ask(), '');
    // 草稿已写盘但未提交（旧版保存或提交失败后的样子）：提醒提交，不再提醒落盘。
    const material = '.scratch/' + topic + '/';
    mkdirSync(path.join(tree, material), {recursive: true});
    writeFileSync(path.join(tree, material, 'spec.md'), '# 导出试验报告\n');
    put({version: 'a'.repeat(64), draft: {title: '导出试验报告'}});
    const leftover = ask();
    assert.doesNotMatch(leftover, /主题尚未落盘/u);
    assert.match(leftover, /有未提交的资料/u);
    assert.notEqual(signature(leftover), signature(unsaved));
    settle(leftover);
    // 提交后指纹更新，提醒消除，改给收口指引。
    const commit = name => {
      git(tree, 'add', '--force', '--', material + name);
      git(tree, 'commit', '-m', name);
    };
    commit('spec.md');
    mkdirSync(path.join(tree, material, 'research'), {recursive: true});
    const clean = ask();
    assert.doesNotMatch(clean, /有未提交的资料/u);
    assert.match(clean, /收口时按资料类型归档/u);
    assert.notEqual(signature(clean), signature(leftover));
    settle(clean);
    // 手工补充的配套资料未提交：再次提醒；提交后消除。
    writeFileSync(path.join(tree, material, 'design.md'), '设计说明\n');
    const dirty = ask();
    assert.match(dirty, /有未提交的资料/u);
    assert.notEqual(signature(dirty), signature(clean));
    settle(dirty);
    git(tree, 'add', '--force', '--', material + 'design.md');
    assert.equal(ask(), '');
    commit('design.md');
    const settled = ask();
    assert.doesNotMatch(settled, /有未提交的资料/u);
    assert.notEqual(signature(settled), signature(dirty));
    settle(settled);
    writeFileSync(path.join(tree, material, 'spec.md'), '# 修改过的草稿\n');
    assert.match(ask(), /有未提交的资料/u);
    // 主题树读不到时按没有未提交资料处理。
    rmSync(tree, {recursive: true, force: true});
    assert.doesNotMatch(ask(), /有未提交的资料/u);
  }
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

test('user clarification hooks resolve the same checkout separately for Antigravity and Claude', async t => {
  const {temp, repoDir, statePath, repository} = setupRepoFixture(t);
  const claude = '55555555-5555-4555-8555-555555555555';
  const homeDir = path.join(temp, 'home');
  const configDir = path.join(homeDir, '.gemini', 'config');
  mkdirSync(configDir, {recursive: true});
  const {env, setAgents, lookups} = structuredSessionFixture(homeDir);
  const otherRepo = path.join(temp, 'other-repo');
  git(temp, 'init', '-q', otherRepo);
  const agy = workingChat(repoDir, 'antigravity', NATIVE);
  setAgents([agy, workingChat(repoDir, 'claude', claude), {...agy, worktreeId: 'folder:fixture'}]);
  const store = openProjectStore(statePath);
  try {
    store.put({profile: {repository, baseBranch: 'main'}, state: 'active'});
    store.putClarificationTopic({repository, topic: 'agy-topic', sessionId: NATIVE});
    store.putClarificationTopic({repository, topic: 'claude-topic', sessionId: claude});
  } finally { store.close(); }
  await setFlowPluginEnabled('requirement-clarification', true, {filename: statePath, repository});
  const {agents} = manageClarificationHooks('install', undefined, {user: true, homeDir, statePath, env});
  const config = agent => JSON.parse(readFileSync(agents[agent].configPath, 'utf8'));
  assert.equal(path.dirname(agents.antigravity.configPath), configDir);
  const agyCommand = config('antigravity')['xieshu-clarification'].PreInvocation[0].command;
  const claudeCommand = config('claude').hooks.UserPromptSubmit[0].hooks[0].command;
  const invoke = (command, payload) => {
    const stdinPath = path.join(temp, 'hook-stdin.json');
    writeFileSync(stdinPath, JSON.stringify(payload));
    const fd = fs.openSync(stdinPath, 'r');
    try {
      return JSON.parse(execFileSync('sh', ['-c', command], {
        cwd: configDir, env, encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'],
      }));
    } finally { fs.closeSync(fd); }
  };
  const agyPayload = {hookEventName: 'PreInvocation', cwd: homeDir, workspacePaths: [homeDir, repoDir]};
  mkdirSync(path.join(repoDir, 'bin'));
  symlinkSync(hookCli, path.join(repoDir, 'bin', 'clarification-hook.mjs'));
  mkdirSync(path.join(repoDir, '.agents'));
  writeFileSync(path.join(repoDir, '.agents', 'hooks.json'), readFileSync(path.join(root, '.agents', 'hooks.json')));
  const repoCommand = JSON.parse(readFileSync(path.join(repoDir, '.agents', 'hooks.json'), 'utf8'))
    ['xieshu-clarification'].PreInvocation[0].command;
  assert.deepEqual(invoke(repoCommand, agyPayload), {});
  assert.deepEqual(invoke(agyCommand, {...agyPayload, workspacePaths: [repoDir, otherRepo]}), {});
  assert.match(JSON.stringify(invoke(agyCommand, agyPayload)), /agy-topic/);
  const claudeOutput = invoke(claudeCommand, {hook_event_name: 'UserPromptSubmit', cwd: repoDir});
  assert.match(JSON.stringify(claudeOutput), /claude-topic/);
  assert.doesNotMatch(JSON.stringify(claudeOutput), /agy-topic/);
  setAgents([agy, {...agy, orcaSessionId: claude}, workingChat(repoDir, 'claude', claude)]);
  assert.deepEqual(invoke(agyCommand, agyPayload), {});
  assert.deepEqual(lookups(), [fs.realpathSync(repoDir), fs.realpathSync(repoDir), fs.realpathSync(repoDir)]);
});

test('three user hook commands cover external repositories and yield only to runnable repository hooks', async t => {
  const { temp, repoDir, statePath, repository } = setupRepoFixture(t);
  const store = openProjectStore(statePath);
  store.put({ profile: { repository, baseBranch: 'main' }, state: 'active' });
  store.putClarificationTopic({ repository, topic: 'recovery-flow', sessionId: NATIVE, closure: null });
  store.close();
  await setFlowPluginEnabled('requirement-clarification', true, { filename: statePath, repository });
  const homeDir = path.join(temp, 'home');
  const cwd = path.join(repoDir, 'deep', 'child', 'dir');
  mkdirSync(homeDir);
  mkdirSync(cwd, { recursive: true });
  const env = { HOME: homeDir, CODEX_HOME: path.join(homeDir, '.codex'), CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude') };
  const user = { user: true, homeDir, statePath, env };
  const before = planClarificationHooks('install', undefined, user);
  assert.ok(Object.values(before.agents).every(row => row.status === 'missing' && row.change === 'install'));
  assert.ok(Object.values(before.agents).every(row => !existsSync(row.configPath)));
  const installed = manageClarificationHooks('install', undefined, user);
  assert.ok(Object.values(installed.agents).every(row => row.status === 'pass' && row.change === 'install'));
  const managedCommand = (agent, file, event) => {
    const config = JSON.parse(readFileSync(file, 'utf8'));
    return agent === 'antigravity'
      ? config['xieshu-clarification'][event][0].command
      : config.hooks[event][0].hooks[0].command;
  };
  const run = (command, event) => {
    const input = event === 'PreInvocation' ? { workspacePaths: [cwd], hookEventName: event } : { cwd, hook_event_name: event };
    return JSON.parse(execFileSync('sh', ['-c', command], {
      cwd, input: JSON.stringify(input), encoding: 'utf8', env: orcaEnv({ ...env, XIESHU_PROJECT_STATE: statePath }),
    }));
  };
  const injection = (output, agent) => agent === 'antigravity'
    ? output.injectSteps[0].systemMessage.systemMessage : output.hookSpecificOutput.additionalContext;
  const userCommands = Object.fromEntries(Object.entries(installed.agents).map(([agent, { configPath, event }]) => [
    agent, managedCommand(agent, configPath, event),
  ]));
  for (const [agent, { event }] of Object.entries(installed.agents)) {
    assert.ok(userCommands[agent].includes(path.join(homeDir, '.local/bin/xieshu-hook')));
    assert.ok(userCommands[agent].includes(` clarification --agent ${agent} --scope user`));
    const context = injection(run(userCommands[agent], event), agent);
    assert.ok(context.includes(path.join(root, 'docs/how-to/requirement-clarification.md')));
    assert.ok(context.includes(`npm --prefix '${path.resolve(root)}' run --silent project --`));
  }

  mkdirSync(path.join(repoDir, 'bin'));
  const script = path.join(repoDir, 'bin/clarification-hook.mjs');
  symlinkSync(hookCli, script);
  // Use the tracked repository settings to exercise the portable entry and its precedence.
  for (const [agent, relative] of Object.entries({
    claude: '.claude/settings.json', codex: '.codex/hooks.json', antigravity: '.agents/hooks.json',
  })) {
    const configPath = path.join(repoDir, relative);
    const local = readFileSync(path.join(root, relative), 'utf8');
    const config = JSON.parse(local);
    mkdirSync(path.dirname(configPath));
    writeFileSync(configPath, local);
    const { event } = installed.agents[agent];
    const localCommand = managedCommand(agent, configPath, event);
    assert.match(injection(run(localCommand, event), agent), /requirement-clarification/);
    if (agent === 'codex') {
      const toml = path.join(env.CODEX_HOME, 'config.toml');
      const project = `[projects.${JSON.stringify(repoDir)}]\ntrust_level = "trusted"\n`;
      const disabled = `[hooks.state.${JSON.stringify(configPath + ':user_prompt_submit:0:0')}]\nenabled = false\n`;
      for (const [reason, state] of [['仓级 Hook 尚未授权', project], ['仓级 Hook 已禁用', project + disabled]]) {
        writeFileSync(toml, state);
        const context = run(userCommands[agent], event).hookSpecificOutput?.additionalContext ?? '';
        assert.match(context, /requirement-clarification/, reason + '时由用户级注入主题');
        assert.equal(readFileSync(toml, 'utf8'), state);
      }
    } else {
      assert.deepEqual(run(userCommands[agent], event), {});
    }

    const handler = agent === 'antigravity'
      ? config['xieshu-clarification'][event][0] : config.hooks[event][0].hooks[0];
    handler.enabled = false;
    writeFileSync(configPath, JSON.stringify(config));
    assert.match(injection(run(userCommands[agent], event), agent), /requirement-clarification/);
    delete handler.enabled;
    handler.command = ': xieshu-clarification-hook; missing hook entry';
    writeFileSync(configPath, JSON.stringify(config));
    assert.match(injection(run(userCommands[agent], event), agent), /requirement-clarification/);

    writeFileSync(configPath, local);
    rmSync(script);
    assert.match(injection(run(userCommands[agent], event), agent), /requirement-clarification/);
    symlinkSync(hookCli, script);
    writeFileSync(configPath, '{broken JSON');
    assert.match(injection(run(userCommands[agent], event), agent), /requirement-clarification/);
  }
  const registry = openProjectStore(statePath);
  registry.put({ profile: { repository, baseBranch: 'main' }, state: 'removed' });
  registry.close();
  const contents = readFileSync(statePath);
  for (const [agent, { event }] of Object.entries(installed.agents)) {
    assert.deepEqual(run(userCommands[agent], event), {});
  }
  assert.deepEqual(readFileSync(statePath), contents);
});

test('the user Codex launcher yields only to a trusted clarification command using its registry', async t => {
  const {temp, repoDir, repository} = setupRepoFixture(t);
  const registry = path.join(repoDir, '.git/xieshu-v2/projects/registry.sqlite');
  const store = openProjectStore(registry);
  store.put({profile: {repository, baseBranch: 'main'}, state: 'active'});
  store.putClarificationTopic({repository, topic: 'registry-routing', sessionId: NATIVE, closure: null});
  store.close();
  await setFlowPluginEnabled('requirement-clarification', true, {filename: registry, repository});
  const other = path.join(temp, 'other.sqlite');
  openProjectStore(other).close();

  const homeDir = path.join(temp, 'home');
  const env = orcaEnv({HOME: homeDir, CODEX_HOME: path.join(homeDir, '.codex')});
  delete env.XIESHU_PROJECT_STATE;
  mkdirSync(homeDir);
  const entry = 'bin/clarification-hook.mjs';
  const installScript = directory => {
    mkdirSync(path.join(directory, 'bin'));
    fs.copyFileSync(hookCli, path.join(directory, entry));
    fs.cpSync(path.join(root, 'src'), path.join(directory, 'src'), {recursive: true});
    for (const name of ['packages', 'node_modules']) symlinkSync(path.join(root, name), path.join(directory, name));
  };
  installScript(repoDir);
  const installed = manageClarificationHooks('install', repoDir, {agents: ['codex'], env}).agents.codex;
  const user = manageClarificationHooks('install', undefined, {user: true, homeDir, statePath: registry, agents: ['codex'], env}).agents.codex;
  const userHandler = JSON.parse(readFileSync(user.configPath)).hooks.UserPromptSubmit[0].hooks[0];
  const userCommand = userHandler.command;
  const config = JSON.parse(readFileSync(installed.configPath));
  const handler = config.hooks.UserPromptSubmit[0].hooks[0];
  const current = handler.command;
  const legacy = ': xieshu-clarification-hook; ' +
    `if [ -f ./${entry} ]; then node ./${entry} --agent codex; elif [ -f ../${entry} ]; then node ../${entry} --agent codex; else printf '{}\\n'; fi`;
  const workspace = `[projects.${JSON.stringify(repoDir)}]\ntrust_level="trusted"\n`;
  const approval = (file, {command, timeout}) => {
    const slot = `[hooks.state.${JSON.stringify(file + ':user_prompt_submit:0:0')}]\n`;
    const hash = createHash('sha256').update(JSON.stringify({
      event_name: 'user_prompt_submit', hooks: [{async: false, command, timeout, type: 'command'}],
    })).digest('hex');
    return slot + `trusted_hash="sha256:${hash}"\n`;
  };
  const declare = (command, {jsonEnabled, tomlEnabled = true} = {}) => {
    handler.command = command;
    if (jsonEnabled === undefined) delete handler.enabled;
    else handler.enabled = jsonEnabled;
    writeFileSync(installed.configPath, JSON.stringify(config));
    writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), workspace + approval(user.configPath, userHandler) +
      approval(installed.configPath, handler) + `enabled=${tomlEnabled}\n`);
  };
  const invoke = (command, registryOverride, cwd, payloadCwd) => {
    const payload = path.join(temp, 'user-prompt.json');
    writeFileSync(payload, JSON.stringify({cwd: payloadCwd, hook_event_name: 'UserPromptSubmit', prompt: '梳理需求'}));
    // A launcher may exit without reading the prompt when the repository script is absent.
    const input = fs.openSync(payload, 'r');
    try {
      return JSON.parse(execFileSync('sh', ['-c', command], {cwd,
        env: {...env, ...(registryOverride && {XIESHU_PROJECT_STATE: registryOverride})},
        stdio: [input, 'pipe', 'pipe'], encoding: 'utf8'}));
    } finally { fs.closeSync(input); }
  };
  const run = (registryOverride, cwd = repoDir) => invoke(userCommand, registryOverride, cwd, cwd);
  const hasTopic = output => assert.match(output.hookSpecificOutput?.additionalContext ?? '', /registry-routing/);

  await t.test('the repository command inherits the client registry before the launcher binds the user registry', () => {
    declare(current);
    assert.deepEqual(run(), {});
    assert.deepEqual(run(registry), {});
    hasTopic(run(other));
  });
  await t.test('the installed pair resolves the portable entry from the shell and the topic from the payload', async t => {
    const shellRepo = path.join(temp, 'shell-repo');
    git(temp, 'init', '--quiet', shellRepo);
    const checkPair = (name, command, cwd, inherited, repositoryHandles) => t.test(name, () => {
      declare(command);
      const local = invoke(command, inherited, cwd, repoDir);
      const user = invoke(userCommand, inherited, cwd, repoDir);
      hasTopic(repositoryHandles ? local : user);
      assert.deepEqual(repositoryHandles ? user : local, {});
    });
    await checkPair('same checkout and default registry', current, repoDir, undefined, true);
    await checkPair('shell outside Git', current, temp, registry, false);
    await checkPair('another checkout without the script', current, shellRepo, registry, false);
    installScript(shellRepo);
    const shellRegistry = path.join(shellRepo, '.git/xieshu-v2/projects/registry.sqlite');
    openProjectStore(shellRegistry).close();
    await checkPair('another checkout with a different default registry', current, shellRepo, undefined, false);
    await checkPair('another checkout inherits the same registry', current, shellRepo, registry, true);
    await checkPair('legacy relative script uses a different registry', legacy, shellRepo, undefined, false);
    await checkPair('legacy relative script inherits the same registry', legacy, shellRepo, registry, true);
    // The older command also checks relative paths without asking Git for a root.
    mkdirSync(path.join(temp, 'bin'));
    symlinkSync(path.join(repoDir, entry), path.join(temp, entry));
    await checkPair('legacy relative script present outside Git', legacy, temp, registry, true);
  });
  await t.test('a legacy relative command yields only where its script and registry match', () => {
    declare(legacy);
    assert.deepEqual(run(), {});
    hasTopic(run(other));
    const deep = path.join(repoDir, 'deep/child');
    mkdirSync(deep, {recursive: true});
    hasTopic(run(undefined, deep));
  });
  await t.test('Codex runs an approved command with a JSON disabled marker until its TOML position is disabled', () => {
    declare(current, {jsonEnabled: false});
    assert.deepEqual(run(), {});
    declare(current, {jsonEnabled: false, tomlEnabled: false});
    hasTopic(run());
  });
  await t.test('an older bound launcher retains coverage until the repository registry can be verified', () => {
    const launcher = path.join(homeDir, '.local/bin/xieshu-hook');
    const previous = readFileSync(launcher, 'utf8').replace(/^export XIESHU_HOOK_PARENT_PROJECT_STATE=.*\n/m, '');
    writeFileSync(launcher, previous);
    declare(current);
    hasTopic(run(other));
    rmSync(installed.configPath);
    const bound = manageClarificationHooks('install', repoDir, {controlRoot: root, statePath: registry, agents: ['codex'], env});
    const binding = JSON.parse(readFileSync(bound.agents.codex.configPath)).hooks.UserPromptSubmit[0].hooks[0].command;
    assert.match(binding, /XIESHU_PROJECT_STATE=/);
    declare(binding);
    assert.deepEqual(run(other), {});
    hasTopic(invoke(binding, other, temp, repoDir));
    assert.deepEqual(invoke(userCommand, other, temp, repoDir), {});
  });
});

test('hook plans isolate malformed configs and symlinks and do not rewrite healthy custom settings', t => {
  const { temp } = setupRepoFixture(t);
  const homeDir = path.join(temp, 'home');
  const claude = path.join(homeDir, '.claude/settings.json');
  const codex = path.join(homeDir, '.codex/hooks.json');
  const elsewhere = path.join(temp, 'other.json');
  mkdirSync(path.dirname(claude), { recursive: true });
  mkdirSync(path.dirname(codex), { recursive: true });
  writeFileSync(claude, '{broken config');
  writeFileSync(elsewhere, '{}');
  symlinkSync(elsewhere, codex);
  const options = { user: true, homeDir };
  const installed = manageClarificationHooks('install', undefined, options);
  assert.equal(installed.agents.claude.status, 'conflict');
  assert.equal(installed.agents.codex.status, 'conflict');
  assert.equal(installed.agents.antigravity.status, 'pass');
  assert.equal(readFileSync(claude, 'utf8'), '{broken config');
  assert.equal(readFileSync(elsewhere, 'utf8'), '{}');
  const second = manageClarificationHooks('install', undefined, options);
  assert.ok(Object.values(second.agents).every(row => row.change === 'none'));
});

test('the user-scoped CLI follows the configured Claude and Codex directories while preserving custom handlers', t => {
  const { temp, statePath } = setupRepoFixture(t);
  const home = path.join(temp, 'home');
  const claude = path.join(temp, 'claude-profile');
  const codex = path.join(temp, 'codex-profile');
  mkdirSync(home);
  mkdirSync(claude);
  mkdirSync(codex);
  const custom = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'orca hook prompt' }] }] } };
  const codexFile = path.join(codex, 'hooks.json');
  writeFileSync(codexFile, JSON.stringify(custom));
  const cli = action => JSON.parse(execFileSync(process.execPath, [projectCli, 'clarification-hooks', action, '--user'], {
    cwd: root, encoding: 'utf8',
    env: {
      ...process.env, HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, XIESHU_PROJECT_STATE: statePath,
    },
  }));
  const installed = cli('install');
  assert.equal(installed.agents.claude.configPath, path.join(claude, 'settings.json'));
  assert.equal(installed.agents.codex.configPath, codexFile);
  assert.equal(installed.scope, 'user');
  assert.equal(installed.installed, true);
  assert.equal(existsSync(path.join(home, '.codex')), false);
  const contents = readFileSync(codexFile, 'utf8');
  assert.ok(Object.values(cli('install').agents).every(row => row.change === 'none'));
  assert.equal(readFileSync(codexFile, 'utf8'), contents);
  assert.equal(cli('uninstall').installed, false);
  assert.deepEqual(JSON.parse(readFileSync(codexFile, 'utf8')), custom);
});

test('Clarification switches both settings while keeping its session topic after legacy table removal', async t => {
  const {repoDir, statePath, repository} = setupRepoFixture(t);
  const hook = () => runClarificationHook({
    stdinText: JSON.stringify({cwd: repoDir, hook_event_name: 'UserPromptSubmit', prompt: '继续讨论'}),
    agent: 'claude', env: orcaEnv(), filename: statePath,
  });
  const store = openProjectStore(statePath);
  try {
    const {projectId} = store.save({profile: {repository}, state: 'active'});
    const migration = phase => store.putConfigMigration({migrationKey: 'container-config-v1', phase});
    store.putClarificationTopic({repository, topic: 'current', sessionId: NATIVE, closure: null});
    store.putProjectConfig(projectId, {set: {'clarification.enabled': true}}, {expectedRevision: 0});
    store.putGlobalConfig({set: {'interaction.operatorChannel': 'main-agent'}}, {expectedRevision: 0});
    migration('shadow');
    assert.equal((await hook()).decision.reason, 'plugin-disabled');
    migration('cutover-frozen');
    const agent = await hook();
    assert.equal(agent.decision.action, 'inject');
    assert.match(agent.output.hookSpecificOutput.additionalContext, /主题 current/);
    assert.match(agent.output.hookSpecificOutput.additionalContext, /工作台管控已关闭/);
    migration('retired');
    const db = new DatabaseSync(statePath);
    try { db.exec('DROP TABLE flow_plugins'); } finally { db.close(); }
    assert.equal((await hook()).decision.action, 'inject');
    store.putGlobalConfig({unset: ['interaction.operatorChannel']}, {expectedRevision: 1});
    assert.doesNotMatch((await hook()).output.hookSpecificOutput.additionalContext, /工作台管控已关闭/);
  } finally { store.close(); }
});
