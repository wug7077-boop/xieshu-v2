#!/usr/bin/env node
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client, Connection } from '@temporalio/client';
import { issueTaskLocation } from '../src/control/issue-task-entry.mjs';
import { openProjectStore, projectStorePath } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const address = process.env.TEMPORAL_ADDRESS;
const retiredCommands = new Set([
  'worker', 'start', 'stop-base-sync', 'reconcile-feedback', 'reconcile-publication', 'reconcile-merge', 'event',
]);

function usage() {
  throw new Error('用法：npm run delivery -- get <workflowId> | approve <workflowId> <JSON> [--approval-file <路径>] | accept-review-risk <workflowId> <JSON>');
}

function parseJson(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(`${label} must be valid JSON`); }
}

const issueIntake = /^issue-([1-9]\d*)-[a-f0-9]{24}-intake$/;

async function registeredApprovalFile(workflowId, repository) {
  const issue = Number(issueIntake.exec(workflowId)?.[1]);
  if (!Number.isSafeInteger(issue) || typeof repository !== 'string' ||
      workflowId !== issueTaskId(repository, issue) + '-intake') return null;

  const registry = await projectStorePath({required: false});
  if (!registry || !statSync(registry, {throwIfNoEntry: false})) return null;
  const store = openProjectStore(registry, {readOnly: true});
  try { return issueTaskLocation(store, repository, issue).approvalFile; }
  finally { store.close(); }
}

async function validateApprovalFile(file, workflowId, approval) {
  const filename = path.resolve(file);
  const taskId = issueIntake.test(workflowId) ? workflowId.slice(0, -'-intake'.length) : workflowId;
  const {repository, pr, sha, decisionId, source} = approval ?? {};
  const expected = {action: 'merge', workflowId: taskId, repository, pr, sha, decisionId, source};
  const hint = JSON.stringify({action: 'merge', workflowId: taskId, repository: '<owner/repo>', pr: 123,
    sha: '<完整 40 位 SHA>', decisionId: '<原始决定 ID>', source: '<原始决定来源>'});
  const fail = reason => new Error(`批准文件${reason}：${filename}\n所需 JSON：${hint}\n` +
    '请确认原件与本次 approve 提交一致，决定 JSON 须包含相同的 repository、pr、sha、decisionId、source。');
  let record;
  try { record = JSON.parse(await readFile(filename, 'utf8')); }
  catch { throw fail('缺失、不可读或 JSON 无效'); }

  const text = value => typeof value === 'string' && value.trim().length > 0;
  if (!text(repository) || !Number.isSafeInteger(pr) || pr <= 0 || !text(sha) || !/^[a-f0-9]{40}$/.test(sha) ||
      !text(decisionId) || !text(source) || !Object.entries(expected).every(([key, value]) => record?.[key] === value)) {
    throw fail('与本次批准不匹配');
  }
}

function requireAddress() {
  if (!address) throw new Error('Set TEMPORAL_ADDRESS before running the CLI');
  return address;
}

async function withClient(run) {
  const connection = await Connection.connect({ address: requireAddress() });
  try {
    const client = new Client({ connection });
    return await run(client);
  } finally {
    await connection.close();
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (retiredCommands.has(command)) {
    throw new Error(`V1 交付子命令 ${command} 已退场。原 singlePrWorkflow 和 autoSinglePr 的手动信号与核对 Update 已退场，deliveryCoreV2 自动发现候选、观察 CI 并沿原键对账。当前仅支持 get 与 approve 及 accept-review-risk，可用 npm run task -- --issue <工单号> 开工。`);
  }
  if (command === 'get' && args.length === 1) {
    const [workflowId] = args;
    return withClient(async (client) => {
      const handle = client.workflow.getHandle(workflowId);
      const description = await handle.describe();
      const query = description.type === 'slicePrDelivery' ? 'slicePrStatus' : 'state';
      const state = description.status.name === 'COMPLETED' ? await handle.result() : await handle.query(query);
      return { workflowId, state };
    });
  }
  if (command === 'approve') {
    const [workflowId, json, flag, explicitFile] = args;
    if (args.length !== 2 && !(args.length === 4 && flag === '--approval-file' && explicitFile)) usage();
    const approval = parseJson(json, 'Approval');
    const file = explicitFile || process.env.PILOT_APPROVAL_FILE ||
      await registeredApprovalFile(workflowId, approval?.repository);
    if (file) await validateApprovalFile(file, workflowId, approval);
    return withClient(async (client) => {
      const handle = client.workflow.getHandle(workflowId);
      return { workflowId, result: await handle.executeUpdate('approve', { args: [approval] }) };
    });
  }
  if (command === 'accept-review-risk' && args.length === 2) {
    const [workflowId, json] = args;
    const decision = parseJson(json, 'ReviewRiskAcceptance');
    return withClient(async (client) => {
      const handle = client.workflow.getHandle(workflowId);
      return { workflowId, result: await handle.executeUpdate('acceptReviewRisk', { args: [decision] }) };
    });
  }
  usage();
}

main(process.argv.slice(2)).then((result) => {
  if (result !== undefined) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}).catch((error) => {
  const failureType = error?.cause?.type ?? error?.type;
  const message = failureType === 'InvalidApproval'
    ? 'Approval does not exactly match the current candidate'
    : failureType === 'InvalidReviewRiskAcceptance'
      ? `Review risk acceptance rejected: ${error?.cause?.message ?? error?.message ?? 'decision does not match the circuit-broken candidate'}`
      : error instanceof Error ? error.message : 'Command failed';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
