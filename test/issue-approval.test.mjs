import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { approveIssue, assertApprovedIssueCard, diagnoseIssueApproval, readIssueApproval } from '../src/control/issue-approval.mjs';
import { previewIssue } from '../src/control/issue-admission.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repo = 'example/target';
const issue = 17;

function issueRequest({title = 'Fixed plan', acceptance = 'AC1: export keeps title'} = {}) {
  return async (repository, endpoint) => {
    assert.equal(repository, repo);
    assert.equal(endpoint, `issues/${issue}`);
    return {number: issue, state: 'open', title,
      html_url: `https://github.com/${repository}/issues/${issue}`,
      body: `## 目标\nExport\n## 范围\nExporter\n## 验收条件\n- ${acceptance}`};
  };
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-approval-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  return path.join(directory, 'project-state.sqlite');
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
}

test('approval decisions are pinned, isolated, idempotent, and diagnosable (AC2)', async t => {
  const filename = await fixture(t);
  const request = issueRequest();
  const {card} = await previewIssue(repo, issue, {request});
  const first = await approveIssue(repo, issue, card.revision, 'decision-v1', {filename, request});
  assert.deepEqual(await approveIssue(repo, issue, card.revision, 'decision-v1', {filename,
    request: async () => { throw new Error('same decision retry must not reread GitHub'); }}), first);
  assert.deepEqual(await readIssueApproval(repo, issue, {filename}), first);

  await assert.rejects(approveIssue(repo, issue, '0'.repeat(64), 'wrong-version', {filename, request}),
    /工单版本已变化/);
  await assert.rejects(approveIssue('other/repo', issue, card.revision, 'decision-v1', {filename,
    request: async () => { throw new Error('same ID in another repository must be rejected before reading'); }}), /决定 ID 已用于不同的仓库、工单或版本/);

  const changedRequest = issueRequest({acceptance: 'AC1: export keeps metadata'});
  const changed = await previewIssue(repo, issue, {request: changedRequest});
  const latest = await approveIssue(repo, issue, changed.card.revision, 'decision-v2', {filename, request: changedRequest});
  assert.equal((await readIssueApproval(repo, issue, {filename})).decisionId, latest.decisionId);
  // An identical historical decision is returned without rereading Issue or moving the latest pointer back.
  assert.deepEqual(await approveIssue(repo, issue, card.revision, 'decision-v1', {filename,
    request: async () => { throw new Error('historical retry must not reread GitHub'); }}), first);
  assert.equal((await readIssueApproval(repo, issue, {filename})).decisionId, 'decision-v2');

  const report = await diagnoseIssueApproval(repo, issue, {filename, request: changedRequest});
  assert.equal(report.status, 'matches');
  const staleReport = await diagnoseIssueApproval(repo, issue, {filename, request});
  assert.equal(staleReport.status, 'changed');
  assert.ok(staleReport.differences.some(row => row.field === 'acceptanceItems.AC1' &&
    row.approved === 'export keeps metadata' && row.current === 'export keeps title'));

  // Approval identity is isolated by repository and issue even when task-card contents match.
  const otherRepoRequest = async (_repository, endpoint) => {
    assert.equal(endpoint, `issues/${issue}`);
    const result = await request(repo, endpoint);
    return {...result, html_url: `https://github.com/other/repo/issues/${issue}`};
  };
  await assert.rejects(approveIssue('other/repo', issue, card.revision, 'decision-v2', {filename, request: otherRepoRequest}),
    /决定 ID 已用于不同的仓库/);
});

test('same decision id concurrent retries ignore differing decision timestamps', async t => {
  const filename = await fixture(t);
  const {card} = await previewIssue(repo, issue, {request: issueRequest()});
  const entered = [deferred(), deferred()];
  const release = deferred();
  let call = 0;
  const request = async (repository, endpoint) => {
    assert.equal(endpoint, `issues/${issue}`);
    const index = call++;
    entered[index].resolve();
    await release.promise;
    return {number: issue, state: 'open', title: 'Fixed plan', html_url: `https://github.com/${repository}/issues/${issue}`,
      body: '## 目标\nExport\n## 范围\nExporter\n## 验收条件\n- AC1: export keeps title'};
  };
  let timestamp = 0;
  const first = approveIssue(repo, issue, card.revision, 'same-id', {filename, request, now: () => `t${++timestamp}`});
  const second = approveIssue('Example/Target', issue, card.revision, 'same-id', {filename, request, now: () => `t${++timestamp}`});
  await Promise.all(entered.map(row => row.promise));
  release.resolve();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].repository, 'example/target');
  assert.equal((await readIssueApproval(repo, issue, {filename})).decisionId, 'same-id');
});

test('a slow old GitHub observation loses CAS to a newer approval', async t => {
  const filename = await fixture(t);
  const oldCard = (await previewIssue(repo, issue, {request: issueRequest()})).card;
  const started = deferred();
  const resume = deferred();
  const slowRequest = async (_repository, endpoint) => {
    assert.equal(endpoint, `issues/${issue}`);
    started.resolve();
    await resume.promise;
    return {number: issue, state: 'open', title: 'Fixed plan', html_url: `https://github.com/${repo}/issues/${issue}`,
      body: '## 目标\nExport\n## 范围\nExporter\n## 验收条件\n- AC1: export keeps title'};
  };
  const stale = approveIssue(repo, issue, oldCard.revision, 'slow-old', {filename, request: slowRequest});
  await started.promise;
  const newRequest = issueRequest({acceptance: 'AC1: new wording'});
  const newCard = (await previewIssue(repo, issue, {request: newRequest})).card;
  await approveIssue(repo, issue, newCard.revision, 'fast-new', {filename, request: newRequest});
  resume.resolve();
  await assert.rejects(stale, /已有更新的批准决定/);
  assert.equal((await readIssueApproval(repo, issue, {filename})).decisionId, 'fast-new');
});

test('reservation-lock check reports revisions, field-level changes, and recovery commands', async t => {
  const filename = await fixture(t);
  const oldCard = (await previewIssue(repo, issue, {request: issueRequest()})).card;
  await approveIssue(repo, issue, oldCard.revision, 'approved', {filename, request: issueRequest()});
  const newCard = (await previewIssue(repo, issue, {request: issueRequest({acceptance: 'AC1: new wording'})})).card;
  const store = openProjectStore(filename, {readOnly: true});
  try {
    assert.throws(() => assertApprovedIssueCard(store, repo, issue, newCard), error => {
      assert.match(error.message, new RegExp(`预留 revision=${newCard.revision}`));
      assert.match(error.message, new RegExp(`已批准 revision=${oldCard.revision}`));
      assert.match(error.message, /acceptanceItems\.AC1: "export keeps title" -> "new wording"/);
      assert.match(error.message, /issue-preview example\/target 17/);
      assert.match(error.message, /issue-approve example\/target 17/);
      return true;
    });
  } finally { store.close(); }

  const empty = openProjectStore(filename, {readOnly: true});
  try {
    assert.throws(() => assertApprovedIssueCard(empty, 'example/other', issue, newCard), error =>
      /预留 revision=.*已批准 revision=\(缺少批准\)[\s\S]*issue-preview example\/other 17[\s\S]*issue-approve example\/other 17/.test(error.message));
  } finally { empty.close(); }
});

test('project CLI advertises preview, approval, readback, and diff commands', () => {
  const result = spawnSync(process.execPath, ['bin/project.mjs', '--help'], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  for (const command of ['issue-preview', 'issue-approve', 'issue-readback', 'issue-diff']) {
    assert.match(result.stdout, new RegExp(command));
  }
});

test('identical Issue versions in different repositories or at different numbers require separate decisions', async t => {
  const filename = await fixture(t);
  const body = '## 目标\ng\n## 范围\ns\n## 验收条件\nAC1: 失败';
  const request = async (repository, endpoint) => {
    const number = Number(endpoint.split('/')[1]);
    return {number, title: 'Identical', body, state: 'open', html_url: `https://github.com/${repository}/issues/${number}`};
  };
  const options = {filename, request};
  const {card} = await previewIssue(repo, issue, options);
  const targets = [[repo, issue], ['other/repo', issue], [repo, issue + 1]];
  for (const [repository, number] of targets) {
    assert.equal(await readIssueApproval(repository, number, options), null);
    const decision = await approveIssue(repository, number, card.revision, repository + '#' + number, options);
    assert.equal(decision.card.url, `https://github.com/${repository}/issues/${number}`);
  }
  for (const [repository, number] of targets) {
    const result = await readIssueApproval(repository, number, options);
    assert.equal(result.decisionId, repository + '#' + number);
    assert.equal(result.revision, card.revision);
  }
});

test('an unreadable Issue cannot supply a version to the diff or replace an approval', async t => {
  const filename = await fixture(t);
  const {card} = await previewIssue(repo, issue, {request: issueRequest()});
  const approved = await approveIssue(repo, issue, card.revision, 'original', {filename, request: issueRequest()});
  const request = async () => { throw new Error('remote unavailable'); };
  await assert.rejects(diagnoseIssueApproval(repo, issue, {request, filename}), {message: 'remote unavailable'});
  assert.deepEqual(await readIssueApproval(repo, issue, {filename}), approved);
});

test('verified but incomplete Issue exposes its actual revision, while approval stays on the last complete card', async t => {
  const filename = await fixture(t);
  const valid = issueRequest();
  const {card} = await previewIssue(repo, issue, {request: valid});
  const original = await approveIssue(repo, issue, card.revision, 'original', {request: valid, filename});
  const request = async (...args) => {
    const result = await valid(...args);
    return {...result, body: result.body.split('## 验收条件')[0]};
  };
  const report = await diagnoseIssueApproval(repo, issue, {request, filename});
  const {revision} = report.current;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.notEqual(revision, original.revision);
  assert.equal(report.approval.revision, original.revision);
  assert.ok(report.differences.some(row => row.field === 'acceptanceItems.AC1' && row.current === null));
  assert.match(report.current.reason, /缺少.*验收条件/);
  assert.ok(!report.guidance.includes(revision));
  await assert.rejects(approveIssue(repo, issue, revision, 'invalid', {request, filename}), /无法生成定稿卡/);
  assert.deepEqual(await readIssueApproval(repo, issue, {filename}), original);
});
