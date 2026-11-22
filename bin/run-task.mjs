#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { runBoundTask, pilotFile } from '../src/control/run-bound-task.mjs';
import { runIssueTask } from '../src/control/run-issue-task.mjs';

const args = process.argv.slice(2);
if (!process.env.TEMPORAL_ADDRESS) throw new Error('需要指定 TEMPORAL_ADDRESS');
function issueNumber(value) {
  if (!/^[1-9]\d*$/.test(value ?? '') || !Number.isSafeInteger(Number(value))) {
    throw new Error('工单号必须是正整数');
  }
  return Number(value);
}
if (args[0] === '--issue') {
  if (args.length > 3) throw new Error('用法：npm run task -- --issue <编号> [项目清单]');
  await runIssueTask(issueNumber(args[1]), args[2] ?? pilotFile);
} else {
  const [id, receiptPath, profilePath, issueText] = args;
  if (!/^[a-zA-Z0-9][\w.-]{0,99}$/.test(id ?? '') || !receiptPath || args.length > 4) {
    throw new Error('用法：npm run task -- <任务 ID> <Orca 回执> [项目清单] [工单号]');
  }
  const issue = issueText === undefined ? undefined : issueNumber(issueText);
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  await runBoundTask({id, receipt, profilePath, issue});
}
