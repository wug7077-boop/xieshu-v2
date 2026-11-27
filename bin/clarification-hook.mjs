#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { mergeHookOutput } from '../src/domain/communication.mjs';
import { parseHookPayload } from '../src/domain/clarification-hook.mjs';
import { runClarificationHook } from '../src/control/clarification-hook.mjs';
import { runCommunicationHook } from '../src/control/communication-hook.mjs';

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

try {
  const { values } = parseArgs({
    allowPositionals: true,
    strict: false,
    options: {
      agent: { type: 'string' },
      scope: { type: 'string' },
    },
  });
  const stdinText = await readStdin();
  const agent = typeof values.agent === 'string' ? values.agent : undefined;
  const { output } = runClarificationHook({
    stdinText,
    agent,
    scope: values.scope,
  });
  // 同一入口兼作任务主会话的沟通适配器：读回已保存的答复并确认已读。
  const parsed = parseHookPayload({ stdinText, agentFlag: agent, env: process.env });
  const communication = await runCommunicationHook({ sessionId: parsed.sessionId, agent: parsed.agent, eventName: parsed.eventName });
  process.stdout.write(JSON.stringify(mergeHookOutput(output, communication.output)) + '\n');
} catch {
  process.stdout.write('{}\n');
}
