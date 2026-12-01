#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Connection, WorkflowIdReusePolicy } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';

const here = path.dirname(fileURLToPath(import.meta.url));
const queue = 'xieshu-v2-pilot';
const address = process.env.TEMPORAL_ADDRESS;
const reconciliationUpdates = new Map([
  ['reconcile-feedback', 'reconcileFeedback'],
  ['reconcile-publication', 'reconcilePublication'],
  ['reconcile-merge', 'reconcileMerge'],
]);

function usage() {
  throw new Error('Usage: node cli.mjs worker | start <workflowId> <JSON> | get <workflowId> | event <workflowId> candidate|ci <JSON> | approve <workflowId> <JSON> | stop-base-sync <workflowId> [reason] | reconcile-feedback|reconcile-publication|reconcile-merge <workflowId> <full-candidate-sha>');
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

async function runWorker() {
  const connection = await NativeConnection.connect({ address: requireAddress() });
  const activities = await import(pathToFileURL(path.join(here, '../src/github/activities.mjs')).href);
  const worker = await Worker.create({
    connection,
    taskQueue: queue,
    workflowsPath: path.join(here, '../src/engine/workflow.ts'),
    activities,
  });
  const stop = () => worker.shutdown();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await worker.run(); }
  finally { await connection.close(); }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === 'worker' && args.length === 0) return runWorker();
  if (command === 'start' && args.length === 2) {
    const [workflowId, json] = args;
    if (!workflowId.trim()) usage();
    const input = parseJson(json, 'Start input');
    if (!input || typeof input !== 'object' || input.workflowId !== workflowId) {
      throw new Error('Start JSON workflowId must exactly match the CLI workflowId');
    }
    return withClient(async (client) => {
      const handle = await client.workflow.start('singlePrWorkflow', {
        workflowId,
        taskQueue: queue,
        args: [{...input, verifyForMerge: true}],
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      });
      return { workflowId: handle.workflowId, firstExecutionRunId: handle.firstExecutionRunId, started: true };
    });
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
  if (command === 'event' && args.length === 3) {
    const [workflowId, kind, json] = args;
    if (kind !== 'candidate' && kind !== 'ci') usage();
    const payload = parseJson(json, `${kind} event`);
    return withClient(async (client) => {
      const handle = client.workflow.getHandle(workflowId);
      await handle.signal(kind, payload);
      return { workflowId, acceptedByTemporal: true, signal: kind };
    });
  }
  if (reconciliationUpdates.has(command) && args.length === 2) {
    const [workflowId, sha] = args;
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      throw new Error('核对需要对应候选的完整 SHA');
    }
    return withClient(async (client) => {
      const current = client.workflow.getHandle(workflowId);
      const run = await current.describe();
      if (run.status.name !== 'RUNNING') throw new Error('此 Workflow 已关闭，无法提交核对');
      const handle = client.workflow.getHandle(workflowId, run.runId);
      return { workflowId, result: await handle.executeUpdate(reconciliationUpdates.get(command), { args: [sha] }) };
    });
  }
  if (command === 'stop-base-sync' && (args.length === 1 || args.length === 2)) {
    const [workflowId, reason] = args;
    return withClient(async (client) => {
      const current = client.workflow.getHandle(workflowId);
      const run = await current.describe();
      if (run.status.name !== 'RUNNING') throw new Error('此 Workflow 已关闭，无法停止主线同步等待');
      const handle = client.workflow.getHandle(workflowId, run.runId);
      return { workflowId, result: await handle.executeUpdate('stopBaseSync', { args: [reason ? { reason } : {}] }) };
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
  usage();
}

main(process.argv.slice(2)).then((result) => {
  if (result !== undefined) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}).catch((error) => {
  const message = error?.cause?.type === 'InvalidApproval' ? 'Approval does not exactly match the current candidate'
    : error instanceof Error ? error.message : 'Command failed';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
