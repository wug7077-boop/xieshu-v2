import { readFile, writeFile } from 'node:fs/promises';
import { createPublicationFixture } from './publication-fixture.mjs';

export async function createInitialPublicationFixture({ workflowId = 'create-pr-receipt-lost', pr = 51 } = {}) {
  let fixturePath;
  const fixture = await createPublicationFixture({
    workflowId,
    pr,
    remoteAtPrevious: false,
    async configureTransport({ env, candidateSha }) {
      fixturePath = env.GH_FIXTURE;
      await writeFile(fixturePath, JSON.stringify({
        pr,
        reads: [],
        responses: [],
        initialCreate: { sha: candidateSha, created: false, readNumber: 0, readbacks: ['empty', 'found'], requests: [] },
      }));
    },
  });

  return {
    ...fixture,
    async requests() {
      const state = JSON.parse(await readFile(fixturePath, 'utf8'));
      return state.initialCreate.requests;
    },
  };
}
