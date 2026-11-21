import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture } from './publication-fixture.mjs';

// A first publication whose creation POST was applied by GitHub before the
// reply was lost. The listing readback is scripted per reconciliation read.
export async function createCreateFixture({
  workflowId = 'create-pr-receipt-lost', pr = 42, readbacks = ['empty', 'unique'], approvalRecord = 'valid',
} = {}) {
  const mergeSha = '9'.repeat(40);
  let ledgerPath, gitCallsPath, approval;
  const fixture = await createPublicationFixture({
    workflowId, pr, remoteAtStart: false,
    async configureTransport({ root, bin, env, input, candidateSha }) {
      approval = { repository: input.repository, pr, sha: candidateSha, decisionId: workflowId + '-approval' };
      env.PILOT_APPROVAL_FILE = path.join(root, 'approval.json');
      ledgerPath = path.join(root, 'create-calls.jsonl');
      gitCallsPath = path.join(root, 'git.log');
      env.CREATE_LEDGER = ledgerPath;
      await Promise.all([
        writeFile(path.join(bin, 'gh'), await readFile(new URL('./create-gh.cjs', import.meta.url)), { mode: 0o755 }),
        approvalRecord === 'missing' ? undefined : writeFile(env.PILOT_APPROVAL_FILE, JSON.stringify({
          action: 'merge', workflowId, ...approval, decisionId: approvalRecord === 'mismatch' ? 'other-decision' : approval.decisionId, source: 'local fixture',
        })),
        writeFile(env.GH_FIXTURE, JSON.stringify({ approval, mergeSha, readbacks })),
        writeFile(ledgerPath, ''),
      ]);
    },
  });
  return {
    ...fixture, approval, mergeSha,
    async calls() {
      const ledger = (await readFile(ledgerPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
      const pushes = (await readFile(gitCallsPath, 'utf8')).split('\n').filter(Boolean).length;
      return { ledger, pushes };
    },
  };
}
