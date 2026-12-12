#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

// 受管状态读取错误由运行时生成 deny。参数或标准输入无法读取时按 Agent 协议静默放行。
let agent;
try {
  const { values } = parseArgs({ options: { agent: { type: 'string' }, scope: { type: 'string' } } });
  agent = values.agent;
  const { pretoolHookOutput } = await import('../src/control/pretool-guard-runtime.mjs');
  process.stdout.write(pretoolHookOutput(agent, readFileSync(0, 'utf8')));
} catch {
  if (!agent) {
    const index = process.argv.indexOf('--agent');
    if (index >= 0) agent = process.argv[index + 1];
    else {
      const flag = process.argv.find(arg => arg.startsWith('--agent='));
      if (flag) agent = flag.slice('--agent='.length);
    }
  }
  process.stdout.write(agent === 'antigravity' ? '{"decision":"allow"}\n' : '{}\n');
}
