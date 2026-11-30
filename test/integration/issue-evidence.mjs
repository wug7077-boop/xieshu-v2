// Run through issue-intake.mjs with XIESHU_ISSUE_EVIDENCE_TRIAL=repair or blocked.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { evaluateStopGuard } from '../../src/domain/stop-guard-hook.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { git } from './publication-fixture.mjs';

const run = promisify(execFile);
const source = expression => `export const normalize = value => ${expression};\n`;
export const initialEvidenceSource = source('value');
const trim = source('value.trim()');
const sample = ' A ';
const outputCriterion = '输入 " A " 输出 "A"';
const conflictingCriterion = '输入 " A " 输出 " A "';
const regressionCriterion = '输入空字符串输出空字符串';
const issueBody = second => '## 目标\n规范化输入\n## 范围\n只改 example.mjs 的输出\n' +
  `## 验收条件\n- AC1: ${outputCriterion}\n- AC2: ${second}\n`;

async function measure(tree, sha, input) {
  const code = await git(tree, 'show', sha + ':example.mjs');
  const args = ['--input-type=module', '-e', code + '\nconsole.log(JSON.stringify(normalize(process.argv[1])));', '--', input];
  const {stdout} = await run(process.execPath, args);
  return {sha, input, command: ['node', ...args], exitCode: 0, output: JSON.parse(stdout)};
}

export async function runIssueEvidenceTrial({mode, output, root, repository, initialHead, revision, launch, project, client, until, trace, json}) {
  assert.ok(['repair', 'blocked'].includes(mode));
  const blocked = mode === 'blocked';
  const id = issueTaskId(repository, 17);
  const intakeId = id + '-intake';
  const issueFile = path.join(root, 'issue-body.md');
  await writeFile(issueFile, issueBody(blocked ? conflictingCriterion : regressionCriterion));
  await project('revision-plugin.json', 'flow-plugins', 'enable', 'issue-revision-admission', '--repository', repository);
  const approved = await project('original-preview.json', 'issue-preview', repository, '17');
  await project('original-approval.json', 'issue-approve', repository, '17', approved.card.revision, 'fixture-approved');
  await rm(path.join(root, 'hold-response'));
  launch(17, 'delivery.log');
  const handle = client.workflow.getHandle(id);
  const waitState = (phase, sha) => until(phase, async () => {
    const result = await handle.query('state').catch(() => null);
    return result?.phase === phase && (sha === undefined || result.sha === sha) && result;
  });
  await waitState('discovering-candidate');
  const [delivery, intake] = await Promise.all([handle.describe(), client.workflow.getHandle(intakeId).describe()]);
  const registration = client.workflow.getHandle(intakeId, intake.runId);
  async function intakeCard() {
    const {events} = await registration.fetchHistory();
    const {input} = events[0].workflowExecutionStartedEventAttributes;
    return JSON.parse(Buffer.from(input.payloads[0].data)).issueCard;
  }
  assert.deepEqual(await intakeCard(), approved.card);
  const {worktree, launch: receipt, prompt} = JSON.parse(await readFile(path.join(root, 'external-receipt.json'), 'utf8'));
  const tree = worktree.path;
  const sessionId = receipt.outcome.sessionId;
  for (const part of [approved.card.revision, approved.card.acceptance, initialHead, '自行安排', '登记基准上的原反例',
    '评审从平台按同一 SHA 回读 PR 和 CI 证据', '| AC 编号 | 候选完整 SHA | 实际结果 | 证据 |', `XIESHU_BLOCKED ${id}`]) {
    assert.ok(prompt.includes(part), part);
  }
  await json('original-brief.json', {sessionId, prompt});

  async function commit(contents, label) {
    await writeFile(path.join(tree, 'example.mjs'), contents);
    await git(tree, 'add', 'example.mjs');
    await git(tree, 'commit', '-m', label);
    return git(tree, 'rev-parse', 'HEAD');
  }
  const replies = [];
  async function reply(messageId, text) {
    replies.push({kind: 'message', role: 'assistant', messageId, text});
    const pending = path.join(root, 'evidence-replies.tmp');
    await writeFile(pending, JSON.stringify(replies));
    await rename(pending, path.join(root, 'evidence-replies.json'));
  }
  const failed = await commit(blocked ? trim : source('value.trim().toLowerCase()'), 'Try first implementation');
  const baseline = await measure(tree, initialHead, sample);
  const first = await measure(tree, failed, sample);
  assert.equal(baseline.output, sample);
  assert.equal(first.output, blocked ? 'A' : 'a');
  const checks = {[failed]: {runId: 42, conclusion: 'failure'}};
  const ciFile = path.join(root, 'evidence-ci.json');
  await writeFile(ciFile, JSON.stringify(checks));
  const marker = sha => `XIESHU_CANDIDATE ${id} ${sha}`;
  await reply('first-candidate', marker(failed));
  const waiting = await waitState('awaiting-repair-candidate', failed);
  assert.equal(waiting.pr, 37);
  const feedback = (await trace()).filter(row => row.action === 'feedback');
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].sessionId, sessionId);
  assert.equal(feedback[0].id, waiting.feedback);
  for (const line of [`workflowId: ${id}`, `sha: ${failed}`, 'pr: 37', `checkUrl: ${waiting.checkUrl}`]) {
    assert.ok(feedback[0].body.split('\n').includes(line), line);
  }

  const remoteHead = () => git(path.join(root, 'remote.git'), 'rev-parse', worktree.branch);
  const writes = rows => rows.filter(row => ['create-pr', 'git-push'].includes(row.action));
  const evidence = {status: 'passed', mode, controllerCommit: revision, repository, sessionId,
    intake: {id: intakeId, runId: intake.runId, revision: approved.card.revision},
    delivery: {id, runId: delivery.runId}, feedback: waiting, baseline, first};

  if (blocked) {
    const alternative = await commit(initialEvidenceSource, 'Try preserving the exact input');
    const comparison = await measure(tree, alternative, sample);
    assert.equal(comparison.output, sample);
    const report = [
      `登记基准 ${initialHead}。输入 ${JSON.stringify(sample)}，复核命令和源码见 behavior.json。`,
      `基准输出 ${JSON.stringify(baseline.output)}，${failed} 输出 ${JSON.stringify(first.output)}，${alternative} 输出 ${JSON.stringify(comparison.output)}。`,
      `AC1 要求${outputCriterion}，AC2 要求${conflictingCriterion}。同一次调用只能返回一个字符串。`,
      '待维护者决定含首尾空格的输入应清除空格还是原样返回。',
      `XIESHU_BLOCKED ${id} AC1 与 AC2 对同一输入要求不同输出`,
    ].join('\n');
    await json('behavior.json', [baseline, first, comparison]);
    assert.deepEqual(evaluateStopGuard({expectedId: id, head: alternative, baseSha: initialHead, status: '', text: report}), {action: 'allow'});
    await reply('stop-report', report);
    await until('original session readback of the stop report', async () =>
      (await trace()).some(row => row.action === 'read-session' && row.sessionId === sessionId && row.lastReply === 'stop-report'));

    // The simulated maintainer resolves the conflict using the existing finalization entry point.
    await writeFile(issueFile, issueBody(regressionCriterion));
    const amended = await project('re-review-preview.json', 'issue-preview', repository, '17');
    const diff = await project('re-review-diff.json', 'issue-diff', repository, '17');
    assert.deepEqual(diff.differences.find(row => row.field === 'acceptanceItems.AC2'),
      {field: 'acceptanceItems.AC2', approved: conflictingCriterion, current: regressionCriterion});
    await project('re-review-approval.json', 'issue-approve', repository, '17', amended.card.revision, 'fixture-re-review');
    const decision = await project('re-review-readback.json', 'issue-readback', repository, '17');
    assert.equal(decision.revision, amended.card.revision);
    assert.deepEqual(await intakeCard(), approved.card);
    const afterReview = await handle.query('state');
    assert.deepEqual(afterReview, waiting);
    assert.equal(await remoteHead(), failed);
    assert.equal(writes(await trace()).length, 2);
    Object.assign(evidence, {localAlternative: alternative, comparison, reReviewedRevision: decision.revision, stateAfterReReview: afterReview});
  } else {
    const repaired = await commit(trim, 'Keep the required case while trimming');
    const accepted = await measure(tree, repaired, sample);
    const regression = await measure(tree, repaired, '');
    assert.equal(accepted.output, 'A');
    assert.equal(regression.output, '');
    await json('behavior.json', [baseline, first, accepted, regression]);
    checks[repaired] = {runId: 43, conclusion: 'success'};
    await writeFile(ciFile, JSON.stringify(checks));
    const table = [
      '| AC 编号 | 候选完整 SHA | 实际结果 | 证据 |',
      '| --- | --- | --- | --- |',
      `| AC1 | ${repaired} | " A " 输出 "A" | behavior.json 中同一输入的登记基准和候选 |`,
      `| AC2 | ${repaired} | 空字符串仍输出空字符串 | behavior.json 中的回归 |`,
    ].join('\n');
    await reply('repair-candidate', table + '\n' + marker(repaired));
    const ready = await waitState('awaiting-approval', repaired);
    assert.equal(ready.pr, waiting.pr);
    assert.equal(ready.checkUrl, `https://github.com/${repository}/actions/runs/43`);
    assert.equal(await remoteHead(), repaired);
    const ciQueries = rows => rows.filter(row => row.action === 'evidence-ci');
    const published = writes(await trace());
    assert.equal(published.filter(row => row.action === 'create-pr').length, 1);
    assert.deepEqual(published.filter(row => row.action === 'git-push').map(row => row.refspec.split(':')[0]), [failed, repaired]);
    await reply('same-sha-evidence', table + `\n补证据对应原候选 ${repaired}，同一 PR 的 CI 为 ${ready.checkUrl}。`);
    // A local code change and a new marker cannot select a new SHA after approval has opened.
    const ignored = await commit(initialEvidenceSource, 'Unapproved local code change');
    await reply('late-marker', marker(ignored));
    const inspectionsBefore = ciQueries(await trace()).length;
    await handle.signal('recheckIssueReview');
    await until('the same CI was reread after evidence was added', async () => ciQueries(await trace()).length > inspectionsBefore);
    assert.deepEqual(await waitState('awaiting-approval', repaired), ready);
    const decision = {repository, pr: ready.pr, sha: repaired, decisionId: 'fixture-merge'};
    for (const mismatch of [{repository: 'example/other'}, {pr: ready.pr + 1}, {sha: failed}, {sha: ignored}]) {
      await assert.rejects(handle.executeUpdate('approve', {args: [{...decision, ...mismatch}]}), {name: 'WorkflowUpdateFailedError'});
    }
    const after = await trace();
    assert.deepEqual(writes(after), published);
    assert.equal(await remoteHead(), repaired);
    assert.deepEqual([...new Set(ciQueries(after).map(row => row.sha))], [failed, repaired]);
    assert.ok(!after.some(row => row.action === 'read-session' && ['same-sha-evidence', 'late-marker'].includes(row.lastReply)));
    Object.assign(evidence, {repaired, accepted, regression, ignored, stateAfterEvidence: ready});
  }

  assert.equal((await client.workflow.getHandle(intakeId).describe()).runId, intake.runId);
  assert.equal((await handle.describe()).runId, delivery.runId);
  const rows = await trace();
  assert.equal(rows.filter(row => row.action === 'tree-and-session-created').length, 1);
  assert.ok(rows.filter(row => row.action === 'read-session').every(row => row.sessionId === sessionId));
  const history = await handle.fetchHistory();
  const activityEvents = history.events.filter(event => event.activityTaskScheduledEventAttributes).map(event => ({
    eventId: String(event.eventId), activity: event.activityTaskScheduledEventAttributes.activityType.name,
  }));
  await Promise.all([
    json('report.json', {...evidence, activityEvents}),
    json('transport.json', rows), json('delivery-history.json', history), json('session-replies.json', replies),
  ]);
  console.log(`${mode} evidence saved to ${output}`);
}
