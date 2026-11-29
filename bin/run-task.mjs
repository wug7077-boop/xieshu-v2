#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { runBoundTask, pilotFile } from '../src/control/run-bound-task.mjs';
import { runIssueTask } from '../src/control/run-issue-task.mjs';

const args = process.argv.slice(2);

function issueNumber(value) {
  if (!/^[1-9]\d*$/.test(value ?? '') || !Number.isSafeInteger(Number(value))) {
    throw new Error('工单号必须是正整数');
  }
  return Number(value);
}
if (args[0] === 'writer' && ['start','status','release'].includes(args[1])) {
  const { runWriter } = await import('../src/control/run-writer.mjs');
  const result = await runWriter(args.slice(1));
  console.log(JSON.stringify(result));
  if (!['confirmed', 'released', 'already-released', 'held', 'free'].includes(result.status)) process.exitCode = 1;
} else if (!process.env.TEMPORAL_ADDRESS) {
  throw new Error('需要指定 TEMPORAL_ADDRESS');
} else if (args[0] === '--publish-slices') {
  const {runSlicePrDelivery} = await import('../src/control/run-slice-pr-delivery.mjs');
  await runSlicePrDelivery(args.slice(1));
} else if (args[0] === '--slices') {
  const {runSlices} = await import('../src/control/run-slices.mjs');
  await runSlices(args.slice(1));
} else if (args[0] === '--coordinate') {
  if (args.length > 3) throw new Error('用法：npm run task -- --coordinate <编号> [项目清单]');
  await runIssueTask(issueNumber(args[1]), args[2] ?? pilotFile, {coordinationOnly: true});
} else if (args[0] === '--issue') {
  const issue = issueNumber(args[1]);
  if (args[2] === '--slices') {
    const { runSlices } = await import('../src/control/run-slices.mjs');
    await runSlices(args.slice(3), {issue});
  } else {
    const rest = args.slice(2);
    const acceptAt = rest.indexOf('--accept');
    let acceptance;
    if (acceptAt >= 0) {
      acceptance = rest.splice(acceptAt, 2)[1];
      if (acceptance !== 'read-only') throw new Error('只支持 --accept read-only（只读验收）');
    }
    if (rest.length > 1) throw new Error('用法：npm run task -- --issue <编号> [项目清单] [--accept read-only]');
    await runIssueTask(issue, rest[0] ?? pilotFile, acceptance ? { acceptance } : {});
  }
} else {
  const [id, receiptPath, profilePath, issueText] = args;
  if (!/^[a-zA-Z0-9][\w.-]{0,99}$/.test(id ?? '') || !receiptPath || args.length > 4) {
    throw new Error('用法：npm run task -- <任务 ID> <Orca 回执> [项目清单] [工单号]');
  }
  const issue = issueText === undefined ? undefined : issueNumber(issueText);
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  await runBoundTask({id, receipt, profilePath, issue});
}
