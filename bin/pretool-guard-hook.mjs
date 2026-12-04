#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

// 受管状态读取错误由运行时生成 deny。参数或标准输入无法读取时静默跳过。
try {
  const { values } = parseArgs({ options: { agent: { type: 'string' }, scope: { type: 'string' } } });
  const { pretoolHookOutput } = await import('../src/control/pretool-guard-runtime.mjs');
  process.stdout.write(pretoolHookOutput(values.agent, readFileSync(0, 'utf8')));
} catch {
  process.stdout.write('{}');
}
