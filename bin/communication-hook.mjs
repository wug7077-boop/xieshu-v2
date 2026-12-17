#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runCommunicationHook } from '../src/control/communication-hook-runtime.mjs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
  const payload = JSON.parse(Buffer.concat(chunks));
  const {values: {agent, scope}} = parseArgs({options: {agent: {type: 'string'}, scope: {type: 'string'}}});
  if (scope && scope !== 'user') throw new Error('invalid scope');
  const { output } = await runCommunicationHook({agent,eventName:agent === 'antigravity' ? payload.hookEventName ?? payload.hook_event_name : payload.hook_event_name,payload});
  console.log(JSON.stringify(output));
} catch { console.log('{}'); }
