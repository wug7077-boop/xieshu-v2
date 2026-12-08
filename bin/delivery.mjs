#!/usr/bin/env node
import { Client, Connection } from '@temporalio/client';

const address = process.env.TEMPORAL_ADDRESS;
const retiredCommands = new Set([
  'worker', 'start', 'stop-base-sync', 'reconcile-feedback', 'reconcile-publication', 'reconcile-merge', 'event',
]);

function usage() {
  throw new Error('用法：npm run delivery -- get <workflowId> | approve <workflowId> <JSON> | accept-review-risk <workflowId> <JSON>');
}

function parseJson(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(`${label} must be valid JSON`); }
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
  if (command === 'approve' && args.length === 2) {
    const [workflowId, json] = args;
    const approval = parseJson(json, 'Approval');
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
