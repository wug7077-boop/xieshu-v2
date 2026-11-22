import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture } from './publication-fixture.mjs';

export async function createMergeFixture({
  workflowId = 'merge-receipt-lost', pr = 42, readbacks = ['unavailable', 'merged'], approvalRecord = 'valid',
  mergeResponse, worktreeUnavailable = false,
} = {}) {
  const mergeSha = '9'.repeat(40);
  let ledgerPath, transportPath, approval;
  const fixture = await createPublicationFixture({
    workflowId, pr, remoteAtCandidate: true,
    async configureTransport({ root, bin, env, input, candidateSha }) {
      approval = { repository: input.repository, pr, sha: candidateSha, decisionId: workflowId + '-approval' };
      env.PILOT_APPROVAL_FILE = path.join(root, 'approval.json');
      ledgerPath = path.join(root, 'merge-calls.jsonl');
      env.MERGE_LEDGER = ledgerPath;
      transportPath = env.GH_FIXTURE;
      await Promise.all([
        writeFile(path.join(bin, 'gh'), await readFile(new URL('./merge-gh.cjs', import.meta.url)), { mode: 0o755 }),
        approvalRecord === 'missing' ? undefined : writeFile(env.PILOT_APPROVAL_FILE, JSON.stringify({
          action: 'merge', workflowId, ...approval, decisionId: approvalRecord === 'mismatch' ? 'other-decision' : approval.decisionId, source: 'local fixture',
        })),
        writeFile(env.GH_FIXTURE, JSON.stringify({ approval, mergeSha, readbacks, mergeResponse })),
        writeFile(ledgerPath, ''),
      ]);
      if (worktreeUnavailable) env.PILOT_WORKTREE = path.join(root, 'worktree-offline');
    },
  });
  return {
    ...fixture, approval, mergeSha,
    async setCheck(status, head = fixture.candidateSha) {
      const config = JSON.parse(await readFile(transportPath, 'utf8'));
      config.check = { status, head };
      await writeFile(transportPath + '.tmp', JSON.stringify(config));
      await rename(transportPath + '.tmp', transportPath);
    },
    async calls() { return (await readFile(ledgerPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)); },
  };
}
