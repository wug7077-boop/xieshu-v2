#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

// Hook 入口永不阻断客户端：不可判定或入口异常一律输出 {}。
try {
  const { values } = parseArgs({ options: { agent: { type: 'string' }, scope: { type: 'string' } } });
  const { pretoolHookOutput } = await import('../src/control/pretool-guard-hook.mjs');
  process.stdout.write(pretoolHookOutput(values.agent, readFileSync(0, 'utf8'), {
    scope: values.scope ?? 'user',
  }));
} catch {
  process.stdout.write('{}');
}
