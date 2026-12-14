#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { formatStopOutput } from '../src/domain/stop-guard-hook.mjs';

let agent;
let decision;
try {
  const { values } = parseArgs({ options: { agent: { type: 'string' }, scope: { type: 'string' } } });
  agent = values.agent;
  const scope = values.scope ?? 'directory';
  if (scope === 'user' || scope === 'directory') {
    const { runStopGuardHook } = await import('../src/control/stop-guard-runtime.mjs');
    decision = await runStopGuardHook({ stdinText: readFileSync(0, 'utf8'), agent, scope });
  }
} catch {
  // An unavailable hook or state must not prevent the client from finishing.
  if (!agent) {
    const index = process.argv.indexOf('--agent');
    if (index >= 0) agent = process.argv[index + 1];
    else {
      const flag = process.argv.find(arg => arg.startsWith('--agent='));
      if (flag) agent = flag.slice('--agent='.length);
    }
  }
}
console.log(JSON.stringify(formatStopOutput(agent, decision)));
