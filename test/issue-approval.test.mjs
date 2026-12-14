import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { approveIssue, assertApprovedIssueCard, diagnoseIssueApproval, readIssueApproval } from '../src/control/issue-approval.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { previewIssue } from '../src/control/issue-admission.mjs';
import { setSetting } from './fixtures/config-settings.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repo = 'example/target';
const issue = 17;
const anyIssue = async (repository, endpoint) => ({number: Number(endpoint.split('/')[1]), state: 'open', title: 'Fixed plan',
  html_url: `https://github.com/${repository}/issues/${Number(endpoint.split('/')[1])}`,
  body: '## 目标\nExport\n## 范围\nExporter\n## 验收条件\n- AC1: export keeps title'});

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

test('only the bound session confirms the receipt, both entries remain available', async t => {
  const filename = await fixture(t);
  const session = '11111111-1111-4111-8111-111111111111';
  const outsider = '22222222-2222-4222-8222-222222222222';
  const threadId = issueTaskId(repo, issue);
  let clock = 0;
  const now = () => `2026-11-28T00:00:${String(++clock).padStart(2, '0')}.000Z`;
  const inStore = (work, options) => {
    const store = openProjectStore(filename, options);
    try { return work(store); } finally { store.close(); }
  };
  inStore(store => {
    store.put({profile: {repository: repo}, state: 'active'});
    store.putCommunicationThread({threadId, repository: repo, issue, task: null, sessionId: session, boundAt: now(), readSequence: 0});
  });
  const entry = () => inStore(store => communicationService(store).view(threadId).entry, {readOnly: true});
  const finalization = () => inStore(store => store.communicationThread(threadId).finalization, {readOnly: true});
  const workbench = `http://127.0.0.1:4328/xieshu/communication/?repository=example%2Ftarget&thread=${threadId}`;
  const current = issueRequest();
  const {card} = await previewIssue(repo, issue, {request: current});

  // 定稿失败和版本漂移没有回执：事项继续由原会话受理。
  await assert.rejects(approveIssue(repo, issue, card.revision, 'failed', {filename, session, now,
    request: async () => { throw new Error('remote unavailable'); }}), /remote unavailable/);
  await assert.rejects(approveIssue(repo, issue, '0'.repeat(64), 'drifted', {filename, request: current, session, now}), /工单版本已变化/);
  assert.deepEqual([await readIssueApproval(repo, issue, {filename, session}), finalization(), await entry()], [null, undefined, 'parallel']);
  // 维护者命令行、别的会话和其他事项的回执都不带原会话的确认。
  const cli = await approveIssue(repo, issue, card.revision, 'from-cli', {filename, request: current, now});
  const other = await approveIssue(repo, issue, card.revision, 'other-session', {filename, request: current, session: outsider, now});
  const foreign = await approveIssue(repo, issue + 1, card.revision, 'another-issue', {filename, request: anyIssue, session, now});
  for (const receipt of [cli, other, foreign]) assert.equal('conversation' in receipt, false);
  assert.deepEqual([finalization(), await entry()], [undefined, 'parallel']);
  assert.equal('conversation' in await readIssueApproval(repo, issue, {filename}), false);
  assert.deepEqual((await readIssueApproval(repo, issue, {filename, session})).conversation, {threadId, entry: 'parallel', workbench});

  // 原会话确认本事项当前生效、与审阅版本一致的回执：返回直达链接；同键重试取回同一回执和首次确认的时间。
  const confirmed = await approveIssue(repo, issue, card.revision, 'confirmed', {filename, request: current, session, now});
  assert.deepEqual(confirmed.conversation, {threadId, entry: 'parallel', workbench});
  const first = finalization();
  assert.deepEqual([first.decisionId, first.revision, typeof first.at, await entry()], ['confirmed', card.revision, 'string', 'parallel']);
  assert.deepEqual(await approveIssue(repo, issue, card.revision, 'confirmed', {filename, session, now,
    request: async () => { throw new Error('retry must not reread GitHub'); }}), confirmed);
  assert.equal(finalization().at, first.at);
  assert.deepEqual((await readIssueApproval(repo, issue, {filename, session})).conversation, confirmed.conversation);

  // 两种旧偏好均不影响定稿确认或直达链接。
  const changed = issueRequest({acceptance: 'AC1: export keeps metadata'});
  const next = (await previewIssue(repo, issue, {request: changed})).card;
  await setSetting('interaction.operatorChannel', 'main-agent', {filename});
  const quiet = await approveIssue(repo, issue, next.revision, 'quiet', {filename, request: changed, session, now});
  assert.deepEqual(quiet.conversation, {threadId, entry: 'parallel', workbench});
  assert.deepEqual([await entry(), finalization().decisionId], ['parallel', 'quiet']);
  await setSetting('interaction.operatorChannel', 'workbench', {filename});
  assert.deepEqual([await entry(), (await readIssueApproval(repo, issue, {filename, session})).conversation], ['parallel', confirmed.conversation]);
  // 已被新决定取代的旧决定：重试只取回原回执并如实报告事项当前的入口，不改最近确认的记录。
  const lastConfirmation = finalization();
  await approveIssue(repo, issue, next.revision, 'maintainer', {filename, request: changed, now});
  const superseded = await approveIssue(repo, issue, next.revision, 'quiet', {filename, session, now});
  assert.deepEqual([superseded.decisionId, superseded.conversation, finalization()],
    ['quiet', {threadId, entry: 'parallel', workbench}, lastConfirmation]);
  const supplemented = await approveIssue(repo, issue, next.revision, 'maintainer', {filename, session, now,
    request: async () => { throw new Error('retry must not reread GitHub'); }});
  assert.equal(supplemented.conversation.entry, 'parallel');
  assert.equal(finalization().decisionId, 'maintainer');
});

test('approval and original-session finalization roll back together (AC2)', async t => {
  const filename = await fixture(t);
  const session = '11111111-1111-4111-8111-111111111111';
  const threadId = issueTaskId(repo, issue);
  const now = () => '2026-11-28T00:00:00.000Z';
  const inStore = work => {
    const store = openProjectStore(filename);
    try { return work(store); } finally { store.close(); }
  };
  inStore(store => {
    store.put({profile: {repository: repo}, state: 'active'});
    store.putCommunicationThread({threadId, repository: repo, issue, task: null, sessionId: session, boundAt: now(), readSequence: 0});
  });
  const {card} = await previewIssue(repo, issue, {request: issueRequest()});
  const db = new DatabaseSync(filename);
  try {
    db.exec(`CREATE TRIGGER reject_finalization BEFORE INSERT ON communication_threads
      WHEN NEW.thread_id = '${threadId}' BEGIN SELECT RAISE(ABORT, 'injected finalization failure'); END`);
  } finally { db.close(); }

  await assert.rejects(approveIssue(repo, issue, card.revision, 'atomic-failure', {
    filename, session, now, request: issueRequest(),
  }), /injected finalization failure/);
  assert.equal(await readIssueApproval(repo, issue, {filename}), null);
  assert.equal(inStore(store => store.issueApprovalDecision('atomic-failure')), null);
  assert.equal(inStore(store => store.communicationThread(threadId).finalization), undefined);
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

test('workbench source records actorScope and advances explicit thread finalization without session matching', async t => {
  const filename = await fixture(t);
  const boundSession = '11111111-1111-4111-8111-111111111111';
  const hostSession = '22222222-2222-4222-8222-222222222222';
  const targetThreadId = issueTaskId(repo, issue);
  const otherThreadId = issueTaskId(repo, issue + 1);
  let clock = 0;
  const now = () => `2026-12-14T00:00:${String(++clock).padStart(2, '0')}.000Z`;
  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({profile: {repository: repo}, state: 'active'});
  store.putCommunicationThread({
    threadId: targetThreadId, repository: repo, issue, task: null,
    sessionId: boundSession, boundAt: now(), readSequence: 0,
  });
  store.putCommunicationThread({
    threadId: otherThreadId, repository: repo, issue: issue + 1, task: null,
    sessionId: hostSession, boundAt: now(), readSequence: 0,
  });

  const current = issueRequest();
  const {card} = await previewIssue(repo, issue, {request: current});

  await assert.rejects(
    approveIssue(repo, issue, card.revision, 'bad-source', {
      store, request: current, source: {type: 'workbench', actorScope: '  '},
    }),
    error => error.status === 400 && /批准人/.test(error.message),
  );

  const approved = await approveIssue(repo, issue, card.revision, 'wb-dec-1', {
    store,
    request: current,
    now,
    source: {type: 'workbench', actorScope: 'grant-workbench-01'},
    finalizeThread: true,
  });
  assert.deepEqual(approved.source, {type: 'workbench', actorScope: 'grant-workbench-01'});
  assert.equal('conversation' in approved, false);
  const finalized = store.communicationThread(targetThreadId).finalization;
  assert.equal(finalized.decisionId, 'wb-dec-1');
  assert.equal(finalized.revision, card.revision);
  assert.equal(store.communicationThread(otherThreadId).finalization, undefined);

  // Idempotent retry keeps first finalization timestamp and does not reread GitHub.
  const replayed = await approveIssue(repo, issue, card.revision, 'wb-dec-1', {
    store,
    request: async () => { throw new Error('must not reread GitHub'); },
    now,
    source: {type: 'workbench', actorScope: 'grant-workbench-01'},
    finalizeThread: true,
  });
  assert.deepEqual(replayed, approved);
  assert.equal(store.communicationThread(targetThreadId).finalization.at, finalized.at);

  // Unbound issue records only the approval decision without failing.
  const unboundIssue = issue + 99;
  const unboundPreview = await previewIssue(repo, unboundIssue, {request: anyIssue});
  const unboundApproved = await approveIssue(repo, unboundIssue, unboundPreview.card.revision, 'wb-dec-unbound', {
    store,
    request: anyIssue,
    now,
    source: {type: 'workbench', actorScope: 'grant-workbench-01'},
    finalizeThread: true,
  });
  assert.deepEqual(unboundApproved.source, {type: 'workbench', actorScope: 'grant-workbench-01'});
  assert.equal(store.communicationThread(issueTaskId(repo, unboundIssue)), null);

  // If a thread is bound later and GitHub moves to R2, reusing the old workbench decisionId
  // must NOT skip live preview or finalize the thread for stale R1.
  const lateThreadId = issueTaskId(repo, unboundIssue);
  store.putCommunicationThread({
    threadId: lateThreadId, repository: repo, issue: unboundIssue, task: null,
    sessionId: '33333333-3333-4333-8333-333333333333', boundAt: now(), readSequence: 0,
  });
  const driftedRequest = async (repository, endpoint) => {
    const res = await anyIssue(repository, endpoint);
    return {...res, body: res.body + '\n新增范围说明'};
  };
  await assert.rejects(
    approveIssue(repo, unboundIssue, unboundPreview.card.revision, 'wb-dec-unbound', {
      store,
      request: driftedRequest,
      now,
      source: {type: 'workbench', actorScope: 'grant-workbench-01'},
      finalizeThread: true,
    }),
    error => error.status === 409 && error.code === 'revision-mismatch',
  );
  assert.equal(store.communicationThread(lateThreadId).finalization, undefined);

  // Workbench approval must never adopt a CLI decisionId or another actor's decisionId.
  const cliIssue = issue + 100;
  const cliThreadId = issueTaskId(repo, cliIssue);
  store.putCommunicationThread({
    threadId: cliThreadId, repository: repo, issue: cliIssue, task: null,
    sessionId: '44444444-4444-4444-8444-444444444444', boundAt: now(), readSequence: 0,
  });
  const cliPreview = await previewIssue(repo, cliIssue, {request: anyIssue});
  const cliDecision = await approveIssue(repo, cliIssue, cliPreview.card.revision, 'cli-dec-no-session', {
    store, request: anyIssue, now,
  });
  assert.equal(cliDecision.source.type, 'project-cli');
  assert.equal(store.communicationThread(cliThreadId).finalization, undefined);
  await assert.rejects(
    approveIssue(repo, cliIssue, cliPreview.card.revision, 'cli-dec-no-session', {
      store,
      request: driftedRequest,
      now,
      source: {type: 'workbench', actorScope: 'grant-workbench-01'},
      finalizeThread: true,
    }),
    error => error.status === 409 && error.code === 'decision-id-conflict',
  );
  assert.equal(store.communicationThread(cliThreadId).finalization, undefined);
  await assert.rejects(
    approveIssue(repo, issue, card.revision, 'wb-dec-1', {
      store,
      request: current,
      now,
      source: {type: 'workbench', actorScope: 'grant-workbench-02'},
      finalizeThread: true,
    }),
    error => error.status === 409 && error.code === 'decision-id-conflict',
  );
});
