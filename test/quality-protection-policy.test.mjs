import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProtection } from '../scripts/quality/protection-policy.mjs';

function trial() {
  const pin = {schemaVersion: 1, repository: 'acme/widget', baselineSha: 'a'.repeat(40), baselineDigest: 'a'.repeat(64)};
  const policy = {...pin, mode: 'enforce', protectedIds: ['preserve'], watch: ['fixture.json'], reviewers: ['owner','peer']};
  const head = 'b'.repeat(40);
  const report = {...pin, headSha: head, runId: 'run-01', mode: 'baseline-shadow', verdict: 'observed', wholeFiles: true,
    expected: ['preserve'], selected: ['preserve'], discovered: ['preserve'], executed: ['preserve'], passed: ['preserve'],
    findings: [], watched: [{file: 'fixture.json', baselineDigest: 'b'.repeat(64), candidateDigest: 'b'.repeat(64)}]};
  return {policy, report, head, author: 'owner'};
}

test('同一缺口按仓旁路记录、演练阻断、恢复后通过，旧回执和缺少监测文件不能代替新证据', () => {
  const input = trial();
  assert.equal(evaluateProtection(input).status, 'observed');
  for (const key of ['discovered', 'selected', 'executed', 'passed']) {
    const missing = structuredClone(input);
    missing.report[key] = [];
    assert.equal(evaluateProtection(missing).wouldBlock, true);
    missing.policy.mode = 'observe';
    assert.equal(evaluateProtection(missing).wouldBlock, false);
    assert.equal(evaluateProtection(missing).status, 'gap');
  }
  for (const mismatch of [{repository:'other/project'}, {baselineDigest:'f'.repeat(64)}, {watched:[]},
    {wholeFiles:false}, {headSha: 'c'.repeat(40)}, {verdict: 'unavailable'}]) {
    assert.equal(evaluateProtection({...input, report: {...input.report, ...mismatch}}).status, 'unavailable');
  }
});

test('变更夹具须独立复核，作者自批、换提交、换规则、换轮次或缺证据均不能复用决定', () => {
  const input = trial();
  input.report.watched[0].candidateDigest = 'c'.repeat(64);
  const result = evaluateProtection(input);
  assert.equal(result.status, 'review');
  input.review = {evidenceDigest: result.evidenceDigest, repository: result.repository, headSha: result.head,
    runId: result.runId, decision: 'approve', reviewer: 'peer', reason: '核对新旧输入等价'};
  assert.equal(evaluateProtection(input).status, 'reviewed');
  for (const change of [
    row => row.review.reviewer = 'Owner', row => row.review.reviewer = 'unknown',
    row => row.head = row.report.headSha = 'd'.repeat(40),
    row => row.policy.reviewers.push('member'), row => row.report.runId = 'run-02',
    row => row.report.watched[0].candidateDigest = null, row => row.report.verdict = 'gap',
  ]) {
    const next = structuredClone(input);
    change(next);
    assert.equal(evaluateProtection(next).wouldBlock, true);
  }
});

test('独立策略按受保护 ID 放量，其他文件里的跳过仍保留在全仓回执', () => {
  const {report, policy, ...input} = trial();
  report.expected.push('later');
  report.retestIds = ['later'];
  report.findings.push({code:'result-skip', id:'later'});
  report.verdict = 'gap';
  assert.equal(evaluateProtection({report, policy, ...input}).wouldBlock, false);
  policy.protectedIds.push('later');
  assert.equal(evaluateProtection({report, policy, ...input}).wouldBlock, true);
});

function equivalentReview(input, expiresAt) {
  const {repository, head, runId, evidenceDigest} = evaluateProtection(input);
  return {repository, headSha:head, runId, evidenceDigest, reviewer:'peer', decision:'approve',
    reason:'辅助数据目录迁移，输入内容和断言保持不变', ...(expiresAt === undefined ? {} : {expiresAt})};
}

test('要求限时复核时，同一复核在到期前有效，抵达截止时刻后重放也不能继续通过', t => {
  const expiresAt = '2027-01-01T00:00:00.000Z';
  t.mock.timers.enable({apis:['Date'], now:Date.parse(expiresAt) - 1});
  const input = trial();
  input.policy.requireExpiry = true;
  input.report.watched[0].candidateDigest = 'c'.repeat(64);
  assert.equal(evaluateProtection(input).status, 'review');
  input.review = equivalentReview(input, expiresAt);
  assert.equal(evaluateProtection(input).status, 'reviewed');
  assert.equal(evaluateProtection(input).wouldBlock, false);
  t.mock.timers.tick(1);
  assert.equal(evaluateProtection(input).status, 'review-expired');
  t.mock.timers.tick(1000);
  assert.equal(evaluateProtection(input).wouldBlock, true);
  input.policy.mode = 'observe';
  input.review = equivalentReview(input, expiresAt);
  assert.equal(evaluateProtection(input).status, 'review-expired');
  assert.equal(evaluateProtection(input).wouldBlock, false);
});

test('策略升级重新绑定复核，拒绝错仓、缺失期限、错误格式和非法策略，旧策略仍核对显式期限', t => {
  t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-11-01T12:00:00.000Z')});
  const input = trial();
  input.report.watched[0].candidateDigest = 'c'.repeat(64);
  input.review = equivalentReview(input);
  assert.equal(evaluateProtection(input).status, 'reviewed');
  const valid = '2027-05-01T00:00:00.000Z';
  input.review.expiresAt = '2026-10-31T00:00:00.000Z';
  assert.equal(evaluateProtection(input).status, 'review-expired');
  input.review.expiresAt = 'tomorrow';
  assert.equal(evaluateProtection(input).status, 'review-invalid');
  input.review.expiresAt = valid;
  input.policy.requireExpiry = true;
  assert.equal(evaluateProtection(input).status, 'review-invalid');
  for (const expiresAt of [undefined, null, 1, '2027-02-29T00:00:00.000Z', '2027-05-01', '2027-05-01T00:00:00']) {
    input.review = equivalentReview(input, expiresAt);
    assert.equal(evaluateProtection(input).status, 'review-invalid');
    assert.equal(evaluateProtection(input).wouldBlock, true);
  }
  input.review = equivalentReview(input, valid);
  input.review.repository = 'other/widget';
  assert.equal(evaluateProtection(input).status, 'review-invalid');
  input.policy.requireExpiry = 'false';
  assert.throws(() => evaluateProtection(input), /独立策略/);
});

test('校验期限前先查运行证据，限时等价复核不能替代受保护用例的执行、通过和整文件成功', t => {
  t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-11-01T12:00:00.000Z')});
  for (const change of [
    row => row.executed = [],
    row => row.passed = [],
    row => row.verdict = 'gap',
    row => row.findings.push({code:'result-fail', id:'preserve'}),
    row => row.findings.push({code:'file-failed', file:'test/preserve.js'}),
  ]) {
    const input = trial();
    input.policy.requireExpiry = true;
    input.report.watched[0].candidateDigest = 'c'.repeat(64);
    input.report.retestIds = ['preserve'];
    change(input.report);
    input.review = equivalentReview(input, '2027-01-01T00:00:00.000Z');
    assert.equal(evaluateProtection(input).status, 'gap');
    assert.equal(evaluateProtection(input).wouldBlock, true);
    input.policy.mode = 'observe';
    assert.equal(evaluateProtection(input).status, 'gap');
    assert.equal(evaluateProtection(input).wouldBlock, false);
  }
});

test('两仓使用同一用例和运行号时，独立启用、撤回及恢复均不改变另一仓的保护', () => {
  const first = trial(), second = trial();
  // Keep even the submitted hashes identical so the repository must distinguish the receipts.
  second.policy.repository = second.report.repository = 'acme/other';
  for (const input of [first, second]) {
    input.policy.mode = 'observe';
    Object.assign(input.report, {verdict:'gap', executed:[], passed:[],
      findings:[{code:'not-selected', id:'preserve'}], selected:[]});
  }
  const decisions = () => [first,second].map(input => {
    const {status,wouldBlock} = evaluateProtection(input);
    return [status,wouldBlock];
  });
  assert.deepEqual(decisions(), [['gap',false],['gap',false]]);
  first.policy.mode = 'enforce';
  assert.deepEqual(decisions(), [['gap',true],['gap',false]]);
  second.policy.mode = 'enforce';
  const secondEnforced = evaluateProtection(second);
  assert.deepEqual(decisions(), [['gap',true],['gap',true]]);
  assert.notEqual(evaluateProtection(first).evidenceDigest, secondEnforced.evidenceDigest);
  assert.equal(evaluateProtection({...second, report:first.report}).status, 'unavailable');

  first.policy.mode = 'observe';
  assert.deepEqual(decisions(), [['gap',false],['gap',true]]);
  assert.deepEqual(evaluateProtection(second), secondEnforced);
  first.report = trial().report;
  first.report.runId = 'run-02';
  first.policy.mode = 'enforce';
  assert.deepEqual(decisions(), [['observed',false],['gap',true]]);
  assert.deepEqual(evaluateProtection(second), secondEnforced);
});
