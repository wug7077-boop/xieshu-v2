import { marked } from 'marked';
import { communicationError, onlyFields, validateDecisionKey, validateOperationKey } from '../../../../src/domain/communication.mjs';
import { normalizeReviewOptions } from '../../../../src/domain/issue-review.mjs';
import { parsePathAllowlist } from '../../../../src/domain/project.mjs';

export const candidateCountOptions = Object.freeze(['单候选（默认）', '双候选']);
export const candidateCountRange = '每轮支持单候选（默认）或双候选，请明确选择 1 或 2。';
const delegationActions = ['withdraw'];
const kinds = ['investigate', 'test', 'candidate', 'review'];

export function normalizeIssueDelegation(input) {
  if (input?.action !== undefined) {
    const {action, delegationId} = onlyFields(input, ['action', 'delegationId'], '委托处置');
    if (!delegationActions.includes(action)) {
      throw communicationError(400, 'invalid-delegation-action', '委托处置只支持撤回审查委托');
    }
    return {action, delegationId: validateOperationKey(delegationId)};
  }
  if (input?.kind === 'candidate-selection') {
    const {kind, key, round, sha, source} = onlyFields(input, ['kind', 'key', 'round', 'sha', 'source'], '拟交付版本');
    if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || !['A', 'B', 'C'].includes(source)) {
      throw communicationError(400, 'invalid-candidate-selection', '拟交付版本须给出完整 SHA 和来源 A、B 或整合版本 C');
    }
    return {kind, key: validateOperationKey(key), round: validateDecisionKey(round), sha, source};
  }
  onlyFields(input, ['key', 'kind', 'objective', 'paths', 'sha', 'round', 'decision', 'review'], '工单委托');
  const key = validateOperationKey(input.key);
  const {kind, sha} = input;
  const objective = typeof input.objective === 'string' && input.objective.trim();
  if (!kinds.includes(kind) || !objective || objective.length > 6000 ||
      /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(objective) || objective.split('\n').includes('=== TASK ===')) {
    throw communicationError(400, 'invalid-delegation', '委托须给出调查、测试、候选或审查种类及明确目标');
  }
  let paths;
  if (input.paths !== undefined) {
    try { paths = parsePathAllowlist(input.paths); }
    catch (error) { throw communicationError(400, 'invalid-delegation-paths', error.message); }
    if (!paths.length) throw communicationError(400, 'invalid-delegation-paths', 'paths 须为非空精确相对路径清单');
  }
  if ((sha !== undefined && (kind === 'candidate' || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha))) ||
      (kind === 'review' && sha === undefined)) {
    throw communicationError(400, 'invalid-delegation-sha', '审查须指定完整 SHA，候选沿用原工单基线');
  }

  const request = {key, kind, objective, ...(paths && {paths}), ...(sha && {sha})};
  if (input.review !== undefined) {
    if (kind !== 'review') throw communicationError(400, 'invalid-review-options', '审查选项只用于审查委托');
    request.review = normalizeReviewOptions(input.review);
  }
  if (kind !== 'candidate') {
    if (input.round !== undefined || input.decision !== undefined) {
      throw communicationError(400, 'invalid-candidate-fields', '轮次和候选数量只用于制作独立候选');
    }
    return request;
  }
  request.round = validateDecisionKey(input.round);
  if (input.decision !== undefined) {
    onlyFields(input.decision, ['count', 'sequence', 'quote'], '数量决定');
    const {count, sequence, quote} = input.decision;
    if (count !== 1 && count !== 2) throw communicationError(422, 'unsupported-candidate-count', candidateCountRange);
    if (!Number.isSafeInteger(sequence) || sequence <= 0 ||
        (quote !== undefined && (typeof quote !== 'string' || quote.length > 80 || quote !== quote.trim() || !quote))) {
      throw communicationError(400, 'invalid-candidate-reference', '数量决定须引用原用户事件序号，可附原消息里的明确选择');
    }
    request.decision = {count, sequence, ...(quote && {quote})};
  }
  return request;
}

const countPhrase = /(?:单候选(?:（默认）)?|双候选|(?:[1-9]\d*|[零一二两三四五六七八九十百千]+)\s*(?:个|份)?\s*(?:独立)?候选)/u;
const topic = '(?:(?:这一轮|这轮|本轮|本次|我(?:们)?|已|已经|现在|就|明确)\\s*)*';
const select = '(?:决定(?:改做|改为|采用|选择|做)?|改(?:为|做|成|选|用)|只(?:做|选|要|派)|请(?:做|选|给|用|派|采用)|请求|选择|选|采用|做|用|要|派)';
const quantity = '(' + countPhrase.source + ')';
const affirmative = new RegExp('^' + topic + select + '\\s*' + quantity + '(?:\\s*(?:开工|实施|执行|吧))?$', 'u');
const launch = new RegExp('^(?:按依赖串行\\s*)?(?:以|用)\\s*(?:(?:Codex|Claude|Antigravity)\\s*)?' +
  quantity + '\\s*(?:开工|实施|执行)$', 'iu');
const negative = new RegExp('^' + topic + '(?:不要|不选|不做|不采用|不考虑|不用|取消|放弃)\\s*' + quantity + '$', 'u');
const hypotheticalOrExample = /^(?:若|如若|假使|备选项|选项)|如果|假如|要是|假设|倘若|除非|只要|是否|例如|比如|举例|(?:是|作为|举个|列个)(?:一个)?(?:示例|例子)|可选方案|选项(?:是|有|包括|如下|[:：])|供选择/u;
const historical = /^(?:(?:我|你|他|她)们?\s*)?(?:在)?(?:上(?:一)?[轮次]|此前|之前|过去|以前|当时|先前|原先|曾经)/u;
const reportedChoice = /(?:说|提到|提过|提出|讨论|选择?|决定|计划|约定|建议|考虑|想|打算|结论)(?:过|的是|如下)?[:：]?$/u;

function explicitCandidateCount(phrase) {
  if (candidateCountOptions.includes(phrase)) return candidateCountOptions.indexOf(phrase) + 1;
  if (phrase === '单候选') return 1;
  const amount = /^([1-9]\d*|[零一二两三四五六七八九十百千]+)\s*(?:个|份)?\s*(?:独立)?候选$/u.exec(phrase)?.[1];
  if (amount === undefined || amount === '零') return null;
  if (amount === '一') return 1;
  if (amount === '二' || amount === '两') return 2;
  return Number(amount) || 3;
}

// A reference must point to a positive choice in the user's own reply, outside Markdown quotes.
export function candidateCountFromMessage(text, quote) {
  const current = marked.lexer(text).filter(token => !['blockquote', 'code', 'html'].includes(token.type))
    .map(token => token.raw).join('\n');
  if (/[?？]/u.test(current)) return null;
  const clauses = current.split(/[，,、。！!；;\r\n]+/u).map(clause => clause.trim()).filter(Boolean);
  const selected = [];
  for (const clause of clauses) {
    if (hypotheticalOrExample.test(clause)) return null;
    if (historical.test(clause)) {
      // A reporting lead-in can also put the following clause in the past.
      if (!countPhrase.test(clause) && reportedChoice.test(clause)) return null;
      continue;
    }
    if (!countPhrase.test(clause) || negative.test(clause)) continue;
    const phrase = affirmative.exec(clause)?.[1] ?? launch.exec(clause)?.[1] ?? (clauses.length === 1 ? clause : null);
    const count = explicitCandidateCount(phrase);
    if (!count) return null;
    selected.push({phrase, count});
  }
  if (!selected.length || selected.some(item => item.count !== selected[0].count)) return null;
  const {count} = selected[0];
  if (count > 2 || !quote) return count;
  return selected.some(item => item.phrase === quote) ? count : null;
}
