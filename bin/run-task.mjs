#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { submitIssueTaskToDaemon } from '../src/control/orchestrator/cli.mjs';

const args = process.argv.slice(2);

function issueNumber(value) {
  if (!/^[1-9]\d*$/.test(value ?? '') || !Number.isSafeInteger(Number(value))) {
    throw new Error('工单号必须是正整数');
  }
  return Number(value);
}

if (args[0] === 'writer' && ['start', 'status', 'release'].includes(args[1])) {
  const { runWriter } = await import('../src/control/run-writer.mjs');
  const result = await runWriter(args.slice(1));
  console.log(JSON.stringify(result));
  if (!['confirmed', 'released', 'already-released', 'held', 'free'].includes(result.status)) process.exitCode = 1;
} else if (args[0] === '--issue') {
  const issue = issueNumber(args[1]);
  let repository = process.env.XIESHU_REPOSITORY;
  if (args[2] && !args[2].startsWith('-')) {
    const profile = JSON.parse(await readFile(args[2], 'utf8'));
    repository = profile.repository;
  }
  if (!repository) throw new Error('请指定项目清单文件或运行 xieshu task <工单号>');
  const receipt = await submitIssueTaskToDaemon({ repository, issue, cwd: process.cwd() });
  console.log(JSON.stringify(receipt, null, 2));
} else if (['--slices', '--publish-slices'].includes(args[0])) {
  throw new Error('并行双切片流程已按 ADR-0004 退场，请使用 xieshu run start parent-multi-agent');
} else if (args[0] === '--coordinate') {
  throw new Error('旧协调模式已合并至 parent-multi-agent，请使用 xieshu run start parent-multi-agent');
} else {
  throw new Error('用法：npm run task -- writer <start|status|release> | --issue <工单号> <项目清单>（推荐使用 xieshu task <工单号>）');
}
