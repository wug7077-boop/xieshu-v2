import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setAgentProfile } from '../src/control/agent-profiles.mjs';
import { issueReviewMaxRounds } from '../src/control/config-read.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import {
  DEFAULT_MAX_REVIEW_ROUNDS, MIN_MAX_REVIEW_ROUNDS, MAX_MAX_REVIEW_ROUNDS, isValidMaxReviewRounds, normalizeMaxReviewRounds,
} from '../src/domain/issue-review.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const projectCli = path.join(root, 'bin/project.mjs');

test('review rounds validate and resolve across project and container layers; config unset restores default', async t => {
  assert.equal(DEFAULT_MAX_REVIEW_ROUNDS, 3);
  assert.equal(MIN_MAX_REVIEW_ROUNDS, 1);
  assert.equal(MAX_MAX_REVIEW_ROUNDS, 20);
  for (const valid of [1, 3, 20]) {
    assert.equal(isValidMaxReviewRounds(valid), true);
    assert.equal(normalizeMaxReviewRounds(valid), valid);
  }
  for (const invalid of [0, -1, 21, 1.5, '3', NaN, Infinity, null, undefined]) {
    assert.equal(isValidMaxReviewRounds(invalid), false);
    assert.throws(() => normalizeMaxReviewRounds(invalid), { status: 422, code: 'invalid-review-rounds' });
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-review-rounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const repository = 'acme/breaker';
  const profile = {
    repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['src/app.mjs'],
  };
  const store = openProjectStore(statePath);
  store.put({ profile, state: 'active', onboardPlan: 'plan-1', workflowBlob: 'a'.repeat(40), repositoryId: 101 });
  assert.deepEqual(issueReviewMaxRounds(store, repository), { maxReviewRounds: 3, source: 'default' });
  store.close();

  const env = { ...process.env, XIESHU_PROJECT_STATE: statePath };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [projectCli, ...args], { cwd: root, env })).stdout);
  const settings = ['--repository', repository];
  const set = (rounds, key) => cli('config', 'set', ...settings, '--expected-revision', '0',
    '--operation-key', key, 'review.maxReviewRounds=' + rounds);
  await assert.rejects(set(21, 'invalid-rounds'), /review.maxReviewRounds 须为 1 至 20 的安全整数/);
  const configured = await set(7, 'explicit-rounds');
  assert.equal(configured.effective.review.maxReviewRounds, 7);
  await setAgentProfile({ repository, role: 'review', agent: 'codex', model: 'codex-pro' }, { filename: statePath });
  assert.equal((await cli('config', 'show', ...settings)).effective.review.maxReviewRounds, 7);

  const reset = await cli('config', 'unset', ...settings, '--expected-revision', '1',
    '--operation-key', 'default-rounds', 'review.maxReviewRounds');
  assert.equal(reset.effective.review.maxReviewRounds, 3);

  const currentDb = openProjectStore(statePath);
  try {
    const { projectId } = currentDb.projectIdentity(repository);
    currentDb.putProjectConfig(projectId, { set: { 'review.maxReviewRounds': 8 } }, { expectedRevision: 2 });
    assert.equal(issueReviewMaxRounds(currentDb, repository).maxReviewRounds, 8);
    currentDb.putContainerConfigOverride(projectId, 'single-pr-default', { set: { 'review.maxReviewRounds': 9 } },
      { expectedRevision: 0 });
    assert.equal(issueReviewMaxRounds(currentDb, repository, 'single-pr-default').maxReviewRounds, 9);
  } finally {
    currentDb.close();
  }
});
