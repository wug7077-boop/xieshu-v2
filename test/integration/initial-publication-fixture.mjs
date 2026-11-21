import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture } from './publication-fixture.mjs';

export async function createInitialPublicationFixture({ workflowId = 'create-pr-receipt-lost', pr = 51 } = {}) {
  let fixturePath, approvalPath;
  const fixture = await createPublicationFixture({
    workflowId,
    pr,
    remoteAtPrevious: false,
    async configureTransport({ root, bin, env, candidateSha }) {
      fixturePath = env.GH_FIXTURE;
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
        initialCreate: { sha: candidateSha, created: false, readNumber: 0, readbacks: ['empty', 'found'], requests: [] },
      }));
      await Promise.all([
        writeFile(path.join(bin, 'gh'), await readFile(new URL('./initial-publication-gh.cjs', import.meta.url)), { mode: 0o755 }),
        writeFile(env.MERGE_LEDGER, ''),
      ]);
    },
  });

  return {
    ...fixture,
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
