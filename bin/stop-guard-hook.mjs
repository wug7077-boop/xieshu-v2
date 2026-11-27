#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { formatStopOutput } from '../src/domain/stop-guard-hook.mjs';

const agent = process.argv[2] === '--agent' ? process.argv[3] : undefined;
let decision;
try {
  const { runStopGuardHook } = await import('../src/control/stop-guard-hook.mjs');
  decision = await runStopGuardHook({ stdinText: readFileSync(0, 'utf8'), agent });
} catch {
  // An unavailable hook or state must not prevent the client from finishing.
}
console.log(JSON.stringify(formatStopOutput(agent, decision)));
