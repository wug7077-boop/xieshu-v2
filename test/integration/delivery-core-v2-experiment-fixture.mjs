import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { allowsChangedPaths } from '../../src/domain/project.mjs';
import { createPublicationFixture, git, gitResult } from './publication-fixture.mjs';

const faultByScenario = {
  'publish-repair-readback': 'repair-reply',
  'merge-receipt-lost': 'merge-reply',
  'create-pr-receipt-lost': 'create-reply',
  'initial-push-receipt-lost': 'push-reply',
  'known-pr-readback-unavailable': 'pr-details',
  'approved-ci-pending': 'rerun-pending',
};

export async function createDeliveryCoreFixture(scenario) {
  const repair = ['publish-repair', 'publish-repair-readback'].includes(scenario);
  const blocked = scenario === 'publish-ambiguous';
  const fault = faultByScenario[scenario];
  let ledger, gitLedger, hold, approvalFile;
  const fixture = await createPublicationFixture({
    workflowId: scenario, pr: 41, remoteAtPrevious: false,
    ...(blocked && {candidatePath: 'outside-allowlist.mjs'}),
    async configureTransport({root, bin, env, input, candidateSha, pr}) {
      hold = path.join(root, 'hold-readback');
      ledger = path.join(root, 'github.jsonl');
      gitLedger = path.join(root, 'git.jsonl');
      approvalFile = path.join(root, 'approval.json');
      const pullsPath = path.join(root, 'pulls');
      await mkdir(pullsPath);
      await Promise.all([
        writeFile(path.join(bin, 'gh'), await readFile(new URL('./slice-pr-delivery-gh.cjs', import.meta.url))),
        writeFile(ledger, ''), writeFile(gitLedger, ''),
        fault && writeFile(hold, ''),
        writeFile(path.join(root, 'github.json'), JSON.stringify({
          repository: input.repository, remote: env.FIXTURE_BARE_REPO, ledger, pullsPath,
          numbers: {[input.branch]: pr}, workflow: 'pilot.yml', job: 'candidate-test', fault, hold,
          ...(repair && {failedSha: env.PREVIOUS_SHA, repairBranch: input.branch}),
        })),
      ]);
      Object.assign(env, {
        INITIAL_TRANSPORT_LOG: gitLedger, SLICE_PR_CONFIG: path.join(root, 'github.json'),
        SLICE_PR_REAL_GIT: env.REAL_GIT, PILOT_APPROVAL_FILE: approvalFile,
        ...(['repair-reply', 'push-reply'].includes(fault) && {LOSE_PUSH_REPLY_SHA: candidateSha}),
        ...(fault === 'push-reply' && {HOLD_PUSH_READBACK: hold}),
      });
    },
  });
  const input = {...fixture.input, verifyForMerge: true};
  async function scope({target}) {
    const {stdout} = await gitResult(fixture.repo, 'diff', '--name-only', '--no-renames', '-z',
      target.baseSha, target.sha, '--');
    const paths = stdout.split('\0').slice(0, -1);
    return allowsChangedPaths({repository: input.repository, baseBranch: input.baseBranch,
      workflow: 'pilot.yml', job: 'candidate-test', allowedPaths: ['sum.mjs']}, paths);
  }
  async function select(sha) {
    await git(fixture.repo, 'reset', '--hard', sha);
  }
  const readLedger = async file => (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return {...fixture, input, repair, blocked, fault, scope, select,
    invoke(method, ...args) { return fixture.invoke(method, input, ...args); },
    merge(approval, verification) {
      return fixture.invoke('mergeCandidate', {...input, approval, verification}, approval.pr, approval.sha);
    },
    reconcileMerge(approval) { return fixture.invoke('reconcileMerge', input, approval); },
    saveApproval(approval) {
      return writeFile(approvalFile, JSON.stringify({...approval, workflowId: scenario, action: 'merge', source: 'local fixture'}));
    },
    release: () => rm(hold),
    async transport() { return {github: await readLedger(ledger), git: await readLedger(gitLedger)}; },
  };
}
