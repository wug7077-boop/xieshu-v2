import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { formatReport, parseArgs, parseTrace, replayRound } from '../bin/replay-v1.mjs';

async function fixture(t, { badOutputSeq = null, misalignedSeq = null } = {}) {
  const lab = await mkdtemp(path.join(os.tmpdir(), 'delivery-v2-replay-'));
  t.after(() => rm(lab, { recursive: true, force: true }));
  const roundsDir = path.join(lab, '.xieshu/flow-rehearsal/rounds');
  const outputsDir = path.join(lab, '.xieshu/flow-rehearsal/outputs');
  await mkdir(roundsDir, { recursive: true });
  await mkdir(outputsDir, { recursive: true });
  const records = [
    { kind: 'meta', projectId: 'fixture-project' },
    { kind: 'step', seq: 1, command: 'delivery-workflow', actor: 'coordinator', argv: ['--id', 'fixture-project'], input: { digest: 'trace-input-digest' }, result: { state: 'work', action: 'plan-confirm', actionDigest: 'digest-current', exitCode: 0, output: 'r004-s1.json' } },
    { kind: 'annotation', seq: 1, summary: 'rehearsal note' },
    { kind: 'step', seq: 2, command: 'delivery-workflow', actor: 'coordinator', argv: ['--id', 'fixture-project', '--apply', 'digest-current'], input: { digest: 'apply-input-digest' }, result: { state: 'decision', action: 'plan-confirm', actionDigest: 'digest-next', exitCode: 0, output: 'r004-s2.json' } },
    { kind: 'step', seq: 3, command: 'delivery-decision', actor: 'user', argv: ['record', '--decision', 'decline'], input: { digest: 'decision-input-digest' }, result: { state: 'failed', exitCode: 1, output: 'r004-s3.json' } },
    { kind: 'step', seq: 4, command: 'delivery-workflow', actor: 'coordinator', argv: ['--id', 'fixture-project', '--apply', 'digest-current'], input: { digest: 'retry-input-digest' }, result: { state: 'decision', action: 'plan-confirm', actionDigest: 'digest-next', exitCode: 0, output: 'r004-s4.json' } },
  ];
  await writeFile(path.join(roundsDir, 'r004.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const views = [
    { project: 'fixture-project', actionDigest: 'digest-current', next: { action: 'plan-confirm', state: 'decision' } },
    { project: 'fixture-project', actionDigest: 'digest-next', next: { action: 'next-action', state: 'work' }, execution: { status: 'recorded', action: 'plan-confirm', receipt: { id: 'fixture-receipt' } } },
    { project: 'fixture-project', actionDigest: 'ignored' },
    { project: 'fixture-project', actionDigest: 'digest-next', next: { action: 'next-action', state: 'work' }, execution: { status: 'recorded', action: 'plan-confirm', receipt: { id: 'retry-receipt' } } },
  ];
  for (let seq = 1; seq <= 4; seq++) {
    const envelope = { round: misalignedSeq === seq ? 'r007' : 'r004', seq, exitCode: seq === 3 ? 1 : 0, stdout: badOutputSeq === seq || seq === 3 ? 'not-json' : JSON.stringify(views[seq - 1]) };
    await writeFile(path.join(outputsDir, `r004-s${seq}.json`), JSON.stringify(envelope));
  }
  return lab;
}

test('parses meta, steps, and annotations while rejecting malformed JSONL', () => {
  const records = parseTrace('{"kind":"meta"}\n{"kind":"step","seq":1}\n{"kind":"annotation"}', 'r004');
  assert.deepEqual(records.map(record => record.kind), ['meta', 'step', 'annotation']);
  assert.throws(() => parseTrace('{"kind":"meta"}\n{bad}', 'r004'), /line 2: invalid JSON/);
  assert.throws(() => parseTrace('{"kind":"step"}', 'r004'), /must start with a meta record/);
});

test('uses the current complete read snapshot, compares execution evidence, and keeps decision record out of scope', async t => {
  const lab = await fixture(t);
  const calls = [];
  const report = await replayRound({ lab, round: 'r004', shadowStep: async input => {
    calls.push(input);
    return { disposition: input.appliedDigest ? 'allow' : 'observe', action: 'fixture-action', reason: 'fixture reason' };
  } });
  assert.deepEqual(report.rows.map(row => row.classification), ['out-of-scope', 'matched', 'out-of-scope', 'matched', 'out-of-scope', 'out-of-scope']);
  assert.equal(calls[0].view.actionDigest, 'digest-current');
  assert.equal(calls[1].view.actionDigest, 'digest-current');
  assert.equal(calls[1].command, 'delivery-workflow');
  assert.equal(calls[1].actor, 'coordinator');
  assert.equal(calls[1].attemptedAction, 'plan-confirm');
  assert.equal(calls[1].expectedDigest, 'digest-current');
  assert.equal(calls[1].appliedDigest, 'digest-current');
  assert.equal(calls.length, 2, 'decision record and unmodelled action are not evaluated as v2 workflow actions');
  assert.match(report.rows[4].reason, /decision record 尚未建模/);
  assert.match(formatReport([report]), /changed=0/);
  assert.match(formatReport([report]), /unobservable=0/);
});

test('reports changed outcomes, rejects mismatched snapshots as unobservable, and does not cache applyMismatch', async t => {
  const lab = await fixture(t, { misalignedSeq: 2 });
  const report = await replayRound({ lab, round: 'r004', shadowStep: async input => ({
    disposition: input.appliedDigest ? 'reject' : 'observe', action: 'plan-confirm', reason: 'stale digest rejected',
  }) });
  assert.equal(report.rows.find(row => row.seq === 2).classification, 'unobservable');
  assert.match(report.rows.find(row => row.seq === 2).reason, /envelope 不对齐/);
  assert.equal(report.rows.find(row => row.seq === 3).classification, 'out-of-scope');

  const alignedLab = await fixture(t);
  const changed = await replayRound({ lab: alignedLab, round: 'r004', shadowStep: async input => ({
    disposition: input.appliedDigest ? 'reject' : 'observe', action: 'plan-confirm', reason: 'stale digest rejected',
  }) });
  const row = changed.rows.find(item => item.seq === 2);
  assert.equal(row.classification, 'changed');
  assert.match(row.reason, /影子为 reject，轨迹观察为 allow/);
  assert.match(row.reason, /stale digest rejected/);

  const staleLab = await fixture(t);
  const stdoutFile = path.join(staleLab, '.xieshu/flow-rehearsal/outputs/r004-s2.json');
  const envelope = JSON.parse(await readFile(stdoutFile, 'utf8'));
  envelope.stdout = JSON.stringify({ error: 'apply mismatch', applyMismatch: { canApply: false, expectedDigest: 'digest-other' } });
  await writeFile(stdoutFile, JSON.stringify(envelope));
  const traceFile = path.join(staleLab, '.xieshu/flow-rehearsal/rounds/r004.jsonl');
  const records = (await readFile(traceFile, 'utf8')).trim().split('\n').map(JSON.parse);
  records.find(record => record.kind === 'step' && record.seq === 2).result.exitCode = 1;
  await writeFile(traceFile, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const staleInputs = [];
  const staleReport = await replayRound({ lab: staleLab, round: 'r004', shadowStep: async input => { staleInputs.push(input); return { disposition: input.appliedDigest ? 'external-wait' : 'observe', action: 'plan-confirm', reason: 'declined plan waits' }; } });
  const staleRow = staleReport.rows.find(item => item.seq === 2);
  assert.equal(staleRow.actual, 'reject');
  assert.match(staleRow.reason, /canApply=false/);
  assert.equal(staleInputs.find((input, index) => input.appliedDigest && index === 2)?.view.actionDigest, 'digest-current');

  const stderrLab = await fixture(t, { badOutputSeq: 2 });
  const stderrTrace = path.join(stderrLab, '.xieshu/flow-rehearsal/rounds/r004.jsonl');
  const stderrRecords = (await readFile(stderrTrace, 'utf8')).trim().split('\n').map(JSON.parse);
  const failedApply = stderrRecords.find(record => record.kind === 'step' && record.seq === 2);
  failedApply.result.exitCode = 1;
  failedApply.result.stderr = '当前操作或候选已变化';
  await writeFile(stderrTrace, stderrRecords.map(record => JSON.stringify(record)).join('\n') + '\n');
  const stderrReport = await replayRound({ lab: stderrLab, round: 'r004', shadowStep: async () => ({ disposition: 'external-wait', action: 'plan-confirm', reason: 'declined plan waits' }) });
  const stderrRow = stderrReport.rows.find(item => item.seq === 2);
  assert.equal(stderrRow.actual, 'reject');
  assert.match(stderrRow.reason, /stderr 明确报告 apply 被拒绝/);
  assert.match(stderrRow.reason, /stdout 不是有效 JSON/);
});

test('validates round identifiers before constructing paths and supports repeated rounds', () => {
  assert.deepEqual(parseArgs(['--lab', '/tmp/lab', '--round', 'r004', '--round', 'r007']), { lab: '/tmp/lab', rounds: ['r004', 'r007'] });
  assert.throws(() => parseArgs(['--lab', '/tmp/lab', '--round', '../r004']), /rNNN/);
  assert.throws(() => parseArgs(['--lab', '/tmp/lab']), /--round/);
});

test('does not mark a nonempty but incomplete read or apply without an execution receipt as matched', async t => {
  const lab = await fixture(t, { badOutputSeq: 1 });
  const outputFile = path.join(lab, '.xieshu/flow-rehearsal/outputs/r004-s2.json');
  const envelope = JSON.parse(await readFile(outputFile, 'utf8'));
  envelope.stdout = JSON.stringify({ project: 'fixture-project', next: { action: 'plan-confirm' } });
  await writeFile(outputFile, JSON.stringify(envelope));
  const report = await replayRound({ lab, round: 'r004', shadowStep: async () => ({ disposition: 'observe', action: null, reason: 'observation only' }) });
  assert.equal(report.rows.find(row => row.seq === 1).classification, 'unobservable');
  assert.equal(report.rows.find(row => row.seq === 2).classification, 'unobservable');
});
