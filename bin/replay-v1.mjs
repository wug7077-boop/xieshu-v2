#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shadowDeliveryStep } from '../src/domain/shadow.mjs';

const ROUND_ID = /^r[0-9]{3}$/;
const DISPOSITIONS = new Set(['external-wait', 'reject', 'allow', 'observe']);
const CLASSIFICATIONS = new Set(['matched', 'changed', 'unobservable', 'out-of-scope']);
const MODELLED_ACTIONS = new Set(['assign-topic-lead', 'accept-topic-lead', 'plan-confirm', 'park']);

function option(argv, name) {
  const index = argv.indexOf(name);
  return index < 0 ? null : (argv[index + 1] ?? null);
}

export function parseTrace(text, round) {
  const records = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    let value;
    try { value = JSON.parse(raw); }
    catch (error) { throw new Error(`${round}.jsonl line ${index + 1}: invalid JSON (${error.message})`); }
    records.push({ ...value, _line: index + 1 });
  }
  if (records.length === 0 || records[0].kind !== 'meta') throw new Error(`${round}.jsonl must start with a meta record`);
  return records;
}

function classifyActual(step, output) {
  const argv = Array.isArray(step.argv) ? step.argv : [];
  const applied = argv.includes('--apply');
  const parked = argv.includes('--park');
  const stderr = String(step.result?.stderr ?? '');
  const mismatch = output?.view?.applyMismatch;
  if (applied && mismatch?.canApply === false) return { disposition: 'reject', reason: 'stdout.applyMismatch.canApply=false' };
  if (applied && output?.preView?.actionDigest && option(argv, '--apply') !== output.preView.actionDigest) return { disposition: 'reject', reason: `apply 摘要与办理前快照 actionDigest 不符${output.issue ? `；${output.issue}` : ''}` };
  if (applied && /前序决定已变化|当前操作或候选已变化/.test(stderr)) return { disposition: 'reject', reason: `stderr 明确报告 apply 被拒绝：${stderr}${output.issue ? `；${output.issue}` : ''}` };
  if (!output?.view) return { disposition: null, reason: output?.issue ?? '没有可解析且对齐的 stdout 观察结果' };
  if (parked && ['waiting', 'terminal-wait'].includes(output.view.status) && output.view.next) return { disposition: 'external-wait' };
  if (applied && step.result?.exitCode === 0 && output.view.execution?.status === 'recorded' && output.view.execution.action === output.attemptedAction) return { disposition: 'allow' };
  if (!applied && !parked && step.command === 'delivery-workflow' && isCompleteView(output.view) && step.result?.exitCode === 0) return { disposition: 'observe' };
  return { disposition: null, reason: 'stdout 存在，但轨迹未提供足够的结构化结果来判定实际处置' };
}

function isCompleteView(view) {
  return Boolean(view && typeof view === 'object' && view.next && typeof view.next === 'object' &&
    typeof view.next.action === 'string' && typeof view.actionDigest === 'string' && view.actionDigest.length > 0);
}

function validateShadowResult(result, line) {
  if (!result || !DISPOSITIONS.has(result.disposition) || (result.action !== null && typeof result.action !== 'string') || typeof result.reason !== 'string') {
    throw new Error(`shadowDeliveryStep returned an invalid result for line ${line}`);
  }
  return result;
}

async function readOutput(lab, round, step) {
  const seq = step.seq;
  const expectedName = `${round}-s${seq}.json`;
  const recordedName = step.result?.output;
  if (!Number.isSafeInteger(seq) || seq < 1) return { issue: 'step.seq 缺失或无效' };
  if (recordedName !== expectedName) return { issue: `result.output 与 round/seq 不对齐（期望 ${expectedName}，记录为 ${String(recordedName)}）` };
  let envelope;
  try { envelope = JSON.parse(await readFile(path.join(lab, '.xieshu/flow-rehearsal/outputs', expectedName), 'utf8')); }
  catch (error) {
    return { issue: error.code === 'ENOENT' ? `缺少 stdout 文件 ${expectedName}` : `无法读取 stdout 文件 ${expectedName}: ${error.message}` };
  }
  if (envelope.round !== round || envelope.seq !== seq) return { issue: `stdout envelope 不对齐（round=${String(envelope.round)}, seq=${String(envelope.seq)}）` };
  if (typeof envelope.stdout !== 'string' || !envelope.stdout.trim()) return { issue: 'stdout 缺失或为空' };
  let view;
  try { view = JSON.parse(envelope.stdout); }
  catch { return { issue: 'stdout 不是有效 JSON' }; }
  if (!view || typeof view !== 'object' || Array.isArray(view)) return { issue: 'stdout JSON 不是对象' };
  return { view, envelope };
}

export async function replayRound({ lab, round, shadowStep = shadowDeliveryStep }) {
  if (!ROUND_ID.test(round)) throw new Error(`invalid round id: ${String(round)} (expected rNNN)`);
  const tracePath = path.join(lab, '.xieshu/flow-rehearsal/rounds', `${round}.jsonl`);
  const records = parseTrace(await readFile(tracePath, 'utf8'), round);
  const rows = [];
  let latestWorkflowView = null;
  let lastParkedDigest = null;
  const seen = new Set();

  for (const record of records) {
    if (record.kind !== 'step') {
      rows.push({ line: record._line, seq: record.seq ?? null, command: record.kind ?? record.type ?? 'meta', classification: 'out-of-scope', reason: `轨迹记录类型 ${String(record.kind ?? record.type ?? 'unknown')} 不属于命令步骤` });
      continue;
    }
    const step = record;
    const line = { line: step._line, seq: step.seq ?? null, command: step.command ?? '(missing command)' };
    if (!Number.isSafeInteger(step.seq) || step.seq < 1 || seen.has(step.seq)) {
      rows.push({ ...line, classification: 'unobservable', reason: 'step 序号缺失、无效或重复' });
      continue;
    }
    seen.add(step.seq);
    if (step.command !== 'delivery-workflow') {
      const output = await readOutput(lab, round, step);
      const reason = step.command === 'delivery-decision' ? 'decision record 尚未建模，保持轨迹记录为范围外' : '该命令的准备/办理语义尚未建模';
      rows.push({ ...line, actor: step.actor ?? null, classification: 'out-of-scope', reason: output.issue ? `${reason}；结果观察：${output.issue}` : reason });
      continue;
    }
    const observed = await readOutput(lab, round, step);
    const argv = Array.isArray(step.argv) ? step.argv : [];
    const applyIndex = argv.indexOf('--apply');
    const applyAttempt = applyIndex >= 0;
    const parkAttempt = argv.includes('--park');
    const preView = latestWorkflowView;
    const isRead = !applyAttempt && !parkAttempt;
    if ((isRead && !isCompleteView(observed.view)) || ((applyAttempt || parkAttempt) && !isCompleteView(preView))) {
      rows.push({ ...line, actor: step.actor ?? null, attemptedAction: applyAttempt ? (preView?.next?.action ?? null) : parkAttempt ? 'park' : null, classification: 'unobservable', reason: observed.issue ?? (isRead ? '本次 stdout 未提供带 next/actionDigest 的完整 workflow view' : '动作执行前没有带 next/actionDigest 的完整 workflow view') });
      continue;
    }
    const ruleView = isRead && isCompleteView(observed.view) ? observed.view : preView;
    const attemptedAction = applyAttempt ? (preView?.next?.action ?? null) : parkAttempt ? 'park' : null;
    const scopeAction = attemptedAction ?? ruleView?.next?.action ?? null;
    if (!MODELLED_ACTIONS.has(scopeAction)) {
      rows.push({ ...line, actor: step.actor ?? null, attemptedAction, classification: 'out-of-scope', reason: `workflow 动作 ${String(scopeAction ?? '(unknown)')} 尚未建模${observed.issue ? `；结果观察：${observed.issue}` : ''}` });
      if (isCompleteView(observed.view)) latestWorkflowView = observed.view;
      continue;
    }
    const input = {
      view: ruleView,
      command: step.command ?? null,
      actor: step.actor ?? null,
      attemptedAction,
      expectedDigest: preView?.actionDigest ?? null,
      appliedDigest: applyIndex >= 0 ? (argv[applyIndex + 1] ?? null) : null,
      decision: option(argv, '--decision'),
    };
    const shadow = validateShadowResult(await shadowStep(input), step._line);
    const actual = classifyActual(step, { ...observed, preView, attemptedAction });
    let classification, reason;
    const viewIsSnapshot = isCompleteView(observed.view);
    if (!actual.disposition) {
      classification = 'unobservable';
      reason = actual.reason ?? observed.issue ?? '没有完整且对齐的 workflow 观察结果';
    } else if (parkAttempt && lastParkedDigest && lastParkedDigest === (preView?.actionDigest ?? null)) {
      classification = 'changed';
      reason = `重复 park：v2 仅保留外部事件等待；轨迹再次请求等候（${actual.reason ?? actual.disposition}）`;
    } else if (shadow.disposition === actual.disposition) {
      classification = 'matched';
      reason = `影子处置与记录结果一致：${actual.disposition}${actual.reason ? `（${actual.reason}）` : ''}`;
    } else {
      classification = 'changed';
      reason = `处置变化：影子为 ${shadow.disposition}，轨迹观察为 ${actual.disposition}；轨迹证据：${actual.reason ?? '结构化结果'}；影子说明：${shadow.reason}`;
    }
    if (parkAttempt && actual.disposition === 'external-wait') lastParkedDigest = preView?.actionDigest ?? lastParkedDigest;
    if (viewIsSnapshot) latestWorkflowView = observed.view;
    if (!CLASSIFICATIONS.has(classification)) throw new Error(`invalid classification ${classification}`);
    rows.push({ ...line, actor: step.actor ?? null, attemptedAction, classification, reason, shadow, actual: actual.disposition, viewAvailable: viewIsSnapshot });
  }
  return { round, projectId: records[0].projectId ?? null, rows };
}

export function formatReport(reports) {
  const lines = [];
  for (const report of reports) {
    const counts = Object.fromEntries([...CLASSIFICATIONS].map(name => [name, report.rows.filter(row => row.classification === name).length]));
    lines.push(`${report.round}${report.projectId ? ` (${report.projectId})` : ''}: ${Object.entries(counts).map(([name, count]) => `${name}=${count}`).join(' ')}`);
    for (const row of report.rows) {
      const reason = row.reason ? ` — ${row.reason}` : '';
      lines.push(`  line ${row.line}${row.seq == null ? '' : ` / s${row.seq}`} ${row.classification} ${row.command}${row.attemptedAction ? ` [${row.attemptedAction}]` : ''}${reason}`);
    }
  }
  return lines.join('\n');
}

export function parseArgs(argv) {
  let lab = null;
  const rounds = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--lab') lab = argv[++i] ?? null;
    else if (argv[i] === '--round') rounds.push(argv[++i] ?? null);
    else if (argv[i] === '--help' || argv[i] === '-h') return { help: true };
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!lab) throw new Error('--lab <path> is required');
  if (!rounds.length || rounds.some(round => !ROUND_ID.test(round ?? ''))) throw new Error('one or more --round rNNN values are required');
  return { lab: path.resolve(lab), rounds };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: node scripts/replay-delivery-v2.mjs --lab <path> --round r004 [--round r007]');
    return 0;
  }
  const reports = [];
  for (const round of args.rounds) reports.push(await replayRound({ lab: args.lab, round }));
  console.log(formatReport(reports));
  return reports.some(report => report.rows.some(row => row.classification === 'changed' || row.classification === 'unobservable')) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 2; });
}
