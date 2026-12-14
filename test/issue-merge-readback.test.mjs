import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Connection, WorkflowClient } from '@temporalio/client';
import { readIssueMerge } from '../src/control/issue-merge-readback.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const SHA = 'a'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const PROFILE_DIGEST = 'c'.repeat(64);
const RUN_ID = '11111111-1111-4111-8111-111111111111';

function startHistory(workflowType, binding) {
  return {
    history: {
      events: [{
        workflowExecutionStartedEventAttributes: {
          workflowType: { name: workflowType },
          input: { payloads: [{ data: Buffer.from(JSON.stringify(binding)) }] },
        },
      }],
    },
  };
}

test('readIssueMerge resolves mixed-case repository names and deliveryCoreV2 runs', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-merge-readback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openProjectStore(path.join(dir, 'registry.sqlite'));
  t.after(() => store.close());

  const repoMixed = 'Acme/Demo';
  const repoLower = 'acme/demo';
  const issue = 42;
  const threadId = issueTaskId(repoMixed, issue);
  const workflowId = threadId + '-intake';
  const taskQueue = 'xieshu-v2-' + workflowId;

  store.put({ profile: { repository: repoMixed, baseBranch: 'main' }, state: 'active' });
  store.putOperation(repoMixed, {
    id: workflowId,
    repository: repoMixed,
    workflowId,
    type: 'issueTaskIntake',
    engineVersion: 'v2',
    runId: RUN_ID,
    profileDigest: PROFILE_DIGEST,
    address: '127.0.0.1:7233',
  });

  let described = { status: { name: 'COMPLETED' }, type: 'deliveryCoreV2', taskQueue, runId: RUN_ID };
  let startPayload = startHistory('deliveryCoreV2', {
    engineVersion: 'v2',
    repository: repoMixed,
    issue,
    workflowId: threadId,
    profileDigest: PROFILE_DIGEST,
  });
  let resultPayload = { engineVersion: 'v2', phase: 'merged', pr: 77, sha: SHA, mergeSha: MERGE_SHA };

  t.mock.method(Connection, 'connect', async () => ({
    close: async () => {},
    withDeadline: (_deadline, fn) => fn(),
    workflowService: {
      getWorkflowExecutionHistory: async () => startPayload,
    },
  }));
  t.mock.method(WorkflowClient.prototype, 'getHandle', () => ({
    describe: async () => described,
    result: async () => resultPayload,
  }));

  // 1. V2 + mixed-case repository resolves verified merge.
  const merged = await readIssueMerge(store, { repository: repoLower, issue, threadId });
  assert.deepEqual(merged, { pr: 77, sha: SHA, mergeSha: MERGE_SHA });

  // 2. V2 operation rejects V1 workflow type or missing engineVersion='v2' in start binding.
  described = { ...described, type: 'issueTaskIntake' };
  assert.equal(await readIssueMerge(store, { repository: repoLower, issue, threadId }), null);

  described = { ...described, type: 'deliveryCoreV2' };
  startPayload = startHistory('deliveryCoreV2', {
    repository: repoMixed,
    issue,
    workflowId: threadId,
    profileDigest: PROFILE_DIGEST,
  });
  assert.equal(await readIssueMerge(store, { repository: repoLower, issue, threadId }), null);

  // 3. Legacy V1 operation (without engineVersion='v2') still reads issueTaskIntake.
  store.putOperation(repoMixed, {
    id: workflowId,
    repository: repoMixed,
    workflowId,
    type: 'issueTaskIntake',
    runId: RUN_ID,
    profileDigest: PROFILE_DIGEST,
    address: '127.0.0.1:7233',
  });
  described = { ...described, type: 'issueTaskIntake' };
  startPayload = startHistory('issueTaskIntake', {
    repository: repoMixed,
    issue,
    workflowId: threadId,
    profileDigest: PROFILE_DIGEST,
  });
  assert.deepEqual(await readIssueMerge(store, { repository: repoLower, issue, threadId }), {
    pr: 77,
    sha: SHA,
    mergeSha: MERGE_SHA,
  });
});

test('readIssueMerge attempts Temporal connection for mixed-case repository without short-circuiting', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-merge-connect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openProjectStore(path.join(dir, 'registry.sqlite'));
  t.after(() => store.close());

  let attempts = 0;
  const server = createServer((socket) => { attempts++; socket.destroy(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `127.0.0.1:${server.address().port}`;

  const threadId = issueTaskId('Acme/Demo', 9);
  const workflowId = threadId + '-intake';
  store.put({ profile: { repository: 'Acme/Demo', baseBranch: 'main' }, state: 'active' });
  store.putOperation('Acme/Demo', {
    id: workflowId,
    repository: 'Acme/Demo',
    workflowId,
    type: 'issueTaskIntake',
    engineVersion: 'v2',
    runId: RUN_ID,
    profileDigest: PROFILE_DIGEST,
    address,
  });

  const result = await readIssueMerge(store, { repository: 'acme/demo', issue: 9, threadId });
  assert.equal(result, null);
  assert.ok(attempts >= 1, 'mixed-case repository must reach Temporal instead of short-circuiting');
});
