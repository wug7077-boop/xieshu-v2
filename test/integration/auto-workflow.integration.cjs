'use strict';

// Copy this file to the product's test/integration/ directory. It deliberately
// points Worker directly at ../../src/engine/auto-workflow.ts.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Client, Connection } = require('@temporalio/client');
const { NativeConnection, Worker } = require('@temporalio/worker');

const workflowPath = path.resolve(__dirname, '../../src/engine/auto-workflow.ts');
const baseSha = '0'.repeat(40);
const sha = { green: 'a'.repeat(40), fail: 'b'.repeat(40), repaired: 'c'.repeat(40), duplicate: 'd'.repeat(40), ambiguous: 'e'.repeat(40) };
const scenarios = new Map();
let server;
let serverError;
let connection;
let client;
let scratch;
let temporalAddress;

function pickPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}
async function waitForServer(port) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`Temporal CLI exited (${server.exitCode})${serverError ? `: ${serverError.message}` : ''}`);
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(); });
        socket.once('error', reject);
      });
      return;
    } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  throw new Error('Timed out waiting for local Temporal CLI');
}
function scenario(id) {
  if (!scenarios.has(id)) scenarios.set(id, { candidates: 0, feedback: [], published: [], inspections: 0 });
  return scenarios.get(id);
}
const activities = {
  async readCandidate(input, previousSha) {
    const s = scenario(input.workflowId);
    s.candidates++;
    if (input.workflowId === 'publish-repair' && previousSha === sha.fail) return { sha: sha.repaired, reportId: 'repair-report' };
    if (input.workflowId === 'publish-duplicate') return { sha: sha.duplicate, reportId: `same-failed-head-${s.candidates}` };
    const candidateSha = input.workflowId === 'publish-green' ? sha.green : input.workflowId === 'publish-repair' ? sha.fail : sha.ambiguous;
    return { sha: candidateSha, reportId: `${input.workflowId}-report-${s.candidates}` };
  },
  async inspectCandidate(input, pr, candidateSha) {
    const s = scenario(input.workflowId);
    s.inspections++;
    const status = input.workflowId === 'publish-repair' && candidateSha === sha.fail || input.workflowId === 'publish-duplicate' || input.workflowId === 'publish-ambiguous' ? 'failed' : 'passed';
    return { status, head: candidateSha, checkUrl: `https://ci.example.invalid/${input.workflowId}/${candidateSha}`, summary: 'local mock verdict' };
  },
  async publishCandidate(input, candidateSha) {
    scenario(input.workflowId).published.push(candidateSha);
    return { pr: 42, head: candidateSha };
  },
  async sendFeedback(input, feedback) {
    scenario(input.workflowId).feedback.push({ ...feedback });
    if (input.workflowId === 'publish-ambiguous') throw new Error('mock write committed but acknowledgement was lost');
    return { messageId: `mock-${scenario(input.workflowId).feedback.length}` };
  },
  async mergeCandidate(args, pr, candidateSha) {
    return { mergeSha: '9'.repeat(40) };
  },
};

async function startWorker(id) {
  const taskQueue = `xieshu-v2-${id}`;
  const native = await NativeConnection.connect({ address: temporalAddress });
  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath: workflowPath, activities });
  const runPromise = worker.run();
  return {
    async stop() {
      worker.shutdown();
      await runPromise;
      await native.close();
    },
  };
}
function input(id) {
  return { workflowId: id, repository: 'local/mock', branch: 'topic', baseBranch: 'main', workspaceIdentity: 'local-test', sessionId: id, baseSha, maxRepairs: 1 };
}
async function startWorkflow(id) {
  return client.workflow.start('autoSinglePr', { workflowId: id, taskQueue: `xieshu-v2-${id}`, args: [input(id)] });
}
async function waitFor(handle, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await handle.query('state');
    if (predicate(state)) return state;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Workflow state timeout: ${JSON.stringify(await handle.query('state'))}`);
}
async function approve(handle, id, candidateSha) {
  const [updateResult, result] = await Promise.all([
    handle.executeUpdate('approve', { args: [{ repository: 'local/mock', pr: 42, sha: candidateSha, decisionId: `${id}-approval` }] }),
    handle.result(),
  ]);
  assert.equal(updateResult.mergeSha, '9'.repeat(40));
  assert.equal(result.phase, 'merged');
}
async function run(name, fn) {
  await fn();
  console.log(`ok - ${name}`);
}

(async () => {
  if (!require('node:fs').existsSync(workflowPath)) throw new Error(`Workflow source not found: ${workflowPath}`);
  const temporalCli = process.env.TEMPORAL_CLI || 'temporal';
  const port = await pickPort();
  temporalAddress = `127.0.0.1:${port}`;
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-single-pr-temporal-'));
  server = spawn(temporalCli, ['server', 'start-dev', '--headless', '--port', String(port), '--db-filename', path.join(scratch, 'temporal.sqlite')], { stdio: 'ignore' });
  server.once('error', error => { serverError = error; });
  await waitForServer(port);
  connection = await Connection.connect({ address: temporalAddress });
  client = new Client({ connection });

  await run('initial green candidate and approval merge', async () => {
    const worker = await startWorker('publish-green');
    try {
      const handle = await startWorkflow('publish-green');
      const state = await waitFor(handle, s => s.phase === 'awaiting-approval');
      assert.equal(state.sha, sha.green);
      await approve(handle, 'publish-green', sha.green);
    } finally { await worker.stop(); }
  });

  await run('failed candidate receives one feedback and repaired candidate passes', async () => {
    const worker = await startWorker('publish-repair');
    try {
      const handle = await startWorkflow('publish-repair');
      const state = await waitFor(handle, s => s.phase === 'awaiting-approval');
      assert.equal(state.sha, sha.repaired);
      assert.equal(state.attempt, 2);
      assert.equal(scenario('publish-repair').feedback.length, 1);
      assert.equal(scenario('publish-repair').feedback[0].key, `publish-repair:${sha.fail}:https://ci.example.invalid/publish-repair/${sha.fail}`);
      await approve(handle, 'publish-repair', sha.repaired);
    } finally { await worker.stop(); }
  });

  await run('same failed SHA does not send duplicate feedback', async () => {
    const worker = await startWorker('publish-duplicate');
    try {
      const handle = await startWorkflow('publish-duplicate');
      await waitFor(handle, s => s.phase === 'awaiting-repair-candidate');
      await new Promise(resolve => setTimeout(resolve, 5200));
      assert.equal((await handle.query('state')).phase, 'awaiting-repair-candidate');
      assert.equal(scenario('publish-duplicate').feedback.length, 1);
      await handle.terminate('bounded integration cleanup');
    } finally { await worker.stop(); }
  });

  await run('ambiguous feedback write is not repeated and requires reconciliation', async () => {
    const worker = await startWorker('publish-ambiguous');
    try {
      const handle = await startWorkflow('publish-ambiguous');
      const state = await waitFor(handle, s => s.phase === 'reconciliation-required');
      assert.equal(scenario('publish-ambiguous').feedback.length, 1);
      assert.equal(state.phase, 'reconciliation-required');
    } finally { await worker.stop(); }
  });
  console.log('PASS local Temporal integration (mock activities only)');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try { await connection?.close(); } catch {}
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await Promise.race([once(server, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))]);
  }
  if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});
