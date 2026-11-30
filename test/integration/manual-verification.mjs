import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {NativeConnection, Worker} from '@temporalio/worker';

export async function exerciseManualVerification(client, address) {
  const head = 'b'.repeat(40);
  const first = 'a'.repeat(40);
  const input = {repository: 'example/repo', workflowId: 'manual-required-verification',
    branch: 'topic', baseBranch: 'main', workspaceIdentity: 'local-fixture'};
  const baseline = {repository: input.repository, pr: 19, runId: 73, attempt: 1, headSha: head, baseSha: first,
    testedSha: 'c'.repeat(40), headBranch: input.branch, baseBranch: input.baseBranch, workflow: 'ci.yml', workflowId: 91, jobName: 'test'};
  const approval = {repository: input.repository, pr: 19, sha: head, decisionId: 'manual-decision'};
  const sequence = [];
  const connection = await NativeConnection.connect({address});
  try {
    const worker = await Worker.create({connection, taskQueue: 'xieshu-v2-pilot',
      workflowsPath: fileURLToPath(new URL('../../src/engine/workflow.ts', import.meta.url)), activities: {
        publishCandidate: (task, sha) => ({pr: 19, head: sha}),
        inspectCandidate: (_task, _pr, sha) => sha === first ? {status: 'failed', head: first} :
          {status: 'passed', head, verification: baseline},
        requestVerificationRerun(task, decision, pr, sha, verification) {
          assert.equal(task.verifyForMerge, true);
          assert.deepEqual([decision, pr, sha, verification], [approval, 19, head, baseline]);
          sequence.push('request');
          return {status: 'requested', runId: 73, previousAttempt: 1, expectedAttempt: 2};
        },
        inspectVerificationRerun() {
          sequence.push('inspect');
          return {status: 'passed', head, verification: {...baseline, attempt: 2}};
        },
        mergeCandidate(task) {
          assert.deepEqual(task.verification, baseline);
          sequence.push('merge');
          return {mergeSha: 'd'.repeat(40)};
        },
      }});
    await worker.runUntil(async () => {
      // Start through the public CLI and verify that its caller cannot switch off the card.
      await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../bin/delivery.mjs', import.meta.url)),
        'start', input.workflowId, JSON.stringify({...input, verifyForMerge: false})], {env: {...process.env, TEMPORAL_ADDRESS: address}});
      const handle = client.workflow.getHandle(input.workflowId);
      await handle.signal('candidate', {id: 'H1', sha: first});
      await handle.signal('candidate', {id: 'H2', sha: head});
      for (const end = Date.now() + 30_000; (await handle.query('state')).phase !== 'awaiting-approval';) {
        if (Date.now() >= end) throw new Error('试点未进入待批准');
        await delay(100);
      }
      assert.deepEqual(sequence, []);
      await handle.executeUpdate('approve', {args: [approval]});
      assert.equal((await handle.result()).phase, 'merged');
      assert.deepEqual(sequence, ['request', 'inspect', 'merge']);
    });
  } finally {
    await connection.close();
  }
}
