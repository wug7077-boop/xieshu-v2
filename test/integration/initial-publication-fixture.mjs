import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture } from './publication-fixture.mjs';

export async function createInitialPublicationFixture({ workflowId = 'create-pr-receipt-lost', pr = 51, losePushReply = false, prReadbacks = [] } = {}) {
  let fixturePath, approvalPath, transportPath, holdReadPath;
  const fixture = await createPublicationFixture({
    workflowId,
    pr,
    remoteAtPrevious: false,
    async configureTransport({ root, bin, env, candidateSha }) {
      fixturePath = env.GH_FIXTURE;
      if (prReadbacks.length) env.PILOT_CREATE_PR_REPLY_RECEIVED = '1';
      if (losePushReply) {
        transportPath = env.INITIAL_TRANSPORT_LOG = path.join(root, 'transport.jsonl');
        holdReadPath = env.HOLD_INITIAL_REF_READ = path.join(root, 'hold-ref-read');
        env.LOSE_INITIAL_PUSH_REPLY = '1';
        await writeFile(transportPath, '');
      }
      env.TEST_ACTIVITY_CWD = root;
      approvalPath = path.join(root, 'approval.json');
      const mergeSha = '9'.repeat(40);
      const approval = { repository: env.TEST_REPO, pr, sha: candidateSha, decisionId: workflowId + '-approval' };
      env.PILOT_APPROVAL_FILE = approvalPath;
      env.MERGE_LEDGER = path.join(root, 'merge-calls.jsonl');
      await writeFile(fixturePath, JSON.stringify({
        pr,
        repository: env.TEST_REPO,
        approval,
        mergeSha,
        mergeCalls: [],
        merged: false,
        reads: [],
        responses: [],
        initialCreate: { sha: candidateSha, created: false, readNumber: 0, readbacks: losePushReply ? ['found'] : ['empty', 'found'], directReadNumber: 0, directReadbacks: prReadbacks, trackDirectReads: prReadbacks.length > 0, createdPrConfirmed: false, requests: [] },
      }));
      await Promise.all([
        writeFile(path.join(bin, 'gh'), await readFile(new URL('./initial-publication-gh.cjs', import.meta.url)), { mode: 0o755 }),
        writeFile(env.MERGE_LEDGER, ''),
      ]);
    },
  });

  return {
    ...fixture,
    async holdRemoteRead(hold) {
      if (hold) await writeFile(holdReadPath, '');
      else await rm(holdReadPath);
    },
    async transportLog() {
      return (await readFile(transportPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    async requests() {
      const state = JSON.parse(await readFile(fixturePath, 'utf8'));
      return state.initialCreate.requests;
    },
    async mergeCalls() {
      const state = JSON.parse(await readFile(fixturePath, 'utf8'));
      return state.mergeCalls;
    },
    async approve() {
      const state = JSON.parse(await readFile(fixturePath, 'utf8'));
      await writeFile(approvalPath, JSON.stringify({
        action: 'merge',
        workflowId,
        ...state.approval,
        source: 'local integration fixture',
      }));
      return state.approval;
    },
  };
}
