#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runClarificationHook } from '../src/control/clarification-hook-runtime.mjs';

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
  if (values.scope && values.scope !== 'user') throw new Error('invalid scope');
  const stdinText = await readStdin();
  const { decision, output } = await runClarificationHook({
    stdinText,
    agent: typeof values.agent === 'string' ? values.agent : undefined,
  });
  if (decision.reason === 'claims-unreadable' || decision.reason === 'registry-unreadable') {
    process.stderr.write(`clarification-hook: ${decision.reason}\n`);
  }
  process.stdout.write(JSON.stringify(output ?? {}) + '\n');
} catch {
  process.stdout.write('{}\n');
}
