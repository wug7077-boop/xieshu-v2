#!/usr/bin/env node
import { runCommunicationHook } from '../src/control/communication-hook.mjs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
  const payload = JSON.parse(Buffer.concat(chunks));
  const agent = process.argv[process.argv.indexOf('--agent') + 1];
  const { output } = await runCommunicationHook({agent,eventName:payload.hook_event_name,payload});
  console.log(JSON.stringify(output));
} catch { console.log('{}'); }
