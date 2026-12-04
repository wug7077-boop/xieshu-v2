import { communicationError, normalizeSessionId, onlyFields } from './communication.mjs';

export const ISSUE_REVIEW_AGENTS = Object.freeze(['claude', 'codex', 'antigravity']);
export const DEFAULT_ISSUE_REVIEW_AGENT = 'claude';

export function isIssueReviewAgent(value) {
  return ISSUE_REVIEW_AGENTS.includes(value);
}

export const REVIEW_REPORT_SUBJECT = '协枢 Reviewer 结论';
export { REVIEW_WORKSPACE_ROLE } from './issue-task.mjs';
export const REVIEW_CRITERION_LIMIT = 300;
export const REVIEW_TEXT_LIMIT = 1000;
export const REVIEW_LIST_LIMIT = 30;

export function isIssueReviewModelId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    !/[\s\p{C}]/u.test(value) && !value.startsWith('-');
}

function reviewText(value, label, limit = REVIEW_TEXT_LIMIT) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit ||
      /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value)) {
    const actual = typeof value === 'string' ? value.length : null;
    throw communicationError(400, 'invalid-review-text',
      `${label}须为不超过 ${limit} 字符的非空文本${actual === null ? '' : `（当前 ${actual} 字符）`}`,
      {field: label, limit, ...(actual !== null && {actual})});
  }
  return value.trim();
}

export function normalizeReviewOptions(input) {
  const {mode = 'full', required, source} = onlyFields(input, ['mode', 'required', 'source'], '审查选项');
  if (!['full', 'focused'].includes(mode) || (required !== undefined && typeof required !== 'boolean') ||
      (mode === 'focused' && (required !== undefined || source !== undefined))) {
    throw communicationError(400, 'invalid-review-options', '定向审查只指定 mode，完整审查可附来源与是否必审');
  }
  const origin = source === undefined ? undefined : reviewText(source, '拟交付版本来源', 500);
  if (origin?.includes('\n')) throw communicationError(400, 'invalid-review-options', '拟交付版本来源须为单行');
  return {mode, ...(required !== undefined && {required}), ...(origin && {source: origin})};
}

function list(value, label, min, normalize) {
  if (!Array.isArray(value) || value.length < min || value.length > REVIEW_LIST_LIMIT) {
    throw communicationError(400, 'invalid-review-conclusion',
      `${label}须为 ${min} 至 ${REVIEW_LIST_LIMIT} 项的清单`, {field: label, limit: REVIEW_LIST_LIMIT, min});
  }
  return value.map(normalize);
}

function finding(input) {
  const {path, line, side = 'candidate', trigger, impact, evidence, counterevidence} = onlyFields(input,
    ['path', 'line', 'side', 'trigger', 'impact', 'evidence', 'counterevidence'], '审查发现');
  const file = reviewText(path, '改动文件', 1000);
  if (/[\n\\]/u.test(file) || file.split('/').some(part => !part || part === '.' || part === '..') ||
      !Number.isSafeInteger(line) || line < 1 || !['base', 'candidate'].includes(side)) {
    throw communicationError(400, 'invalid-review-location', '审查发现须定位到差异中的文件和正整数行号');
  }
  return {path: file, line, side, trigger: reviewText(trigger, '触发条件'), impact: reviewText(impact, '实际影响'),
    evidence: reviewText(evidence, '复现或调用链证据'), counterevidence: reviewText(counterevidence, '反证核对结果')};
}

export function normalizeReviewConclusion(input, delegation) {
  const {delegationId, sessionId, sha, checks, findings, dismissed = []} = onlyFields(input,
    ['delegationId', 'sessionId', 'sha', 'checks', 'findings', 'dismissed'], 'Reviewer 结论');
  if (!delegation.scope.review || delegationId !== delegation.operationId ||
      normalizeSessionId(sessionId) !== delegation.assignee.sessionId.toLowerCase()) {
    throw communicationError(403, 'review-owner-mismatch', '审查结论的成员或委托与原派发不符');
  }
  if (sha !== delegation.scope.baseSha) {
    throw communicationError(422, 'wrong-review-sha', '审查结论须对应原委托的完整候选 SHA');
  }
  return {delegationId, sessionId: delegation.assignee.sessionId, sha,
    checks: list(checks, '逐项核对', 1, item => {
      const {criterion, result, evidence} = onlyFields(item, ['criterion', 'result', 'evidence'], '验收核对');
      return {criterion: reviewText(criterion, '验收项或审查目标', REVIEW_CRITERION_LIMIT), result: reviewText(result, '实际结果'),
        evidence: reviewText(evidence, '核对证据')};
    }),
    findings: list(findings, '审查发现', 0, finding),
    dismissed: list(dismissed, '已排除的怀疑', 0, item => {
      const {suspicion, evidence} = onlyFields(item, ['suspicion', 'evidence'], '已排除的怀疑');
      return {suspicion: reviewText(suspicion, '怀疑'), evidence: reviewText(evidence, '排除证据')};
    }),
  };
}

export function reviewerBrief(record) {
  const {baseSha: sha, review} = record.scope;
  return [
    `本次${review.mode === 'full' ? '完整审查' : '定向核对'}固定候选 ${sha}。`,
    `用 git --no-replace-objects diff --no-ext-diff --no-textconv ${review.diffBaseSha}...${sha} 读取候选差异，用 git show 在固定提交回读调用者、保护条件和测试。`,
    '已有 PR 时，核对 PR 的实际基准与本次固定 SHA 所对应的差异，记录所用基准。候选更新后继续使用委托指定的 SHA。',
    '逐项对照验收目标和已有证据，写明实际结果及可回读的出处。区分静态核对、引用的测试和亲自执行的验证。',
    '核对活文档是否随代码同步：改动涉及对外 CLI 用法、模块职责、插件边界或架构约束时，对照本次 diff 确认 `README.md`、`docs/how-to/`、`docs/reference/` 等对应活文档已同步；有漂移的记为具体 finding，path 与 line 锚定引入变化的改动行，impact 写明未同步的文档。`.scratch/` 与 `docs/history/` 是历史过程快照，不要求回头修改，也不作为漂移上报。',
    '每条发现锚定改动行，写清具体触发条件、实际影响和复现或调用链证据。主动核对已有保护、调用者及测试是否能反证，排除已被证据否定的怀疑。同一根因只报一条。',
    '换版时按本次 SHA 重新核对受影响项。没有可核实的缺陷时，提交空 findings，并保留实际核对证据。',
    '仅审查，不修改代码或候选，不运行候选中的程序、测试、钩子或安装器。需要复现时引用已有证据，或用独立的最小例子说明触发结果。',
    `沿 Orca 派发提示中的原发送身份、--task-id、--dispatch-id 和 Run 收件箱，用 worker_done --outcome succeeded --subject '${REVIEW_REPORT_SUBJECT}' --body-file - 提交结论。`,
    `JSON 格式为 {"delegationId":"${record.operationId}","sessionId":"<你的 Orca 会话 UUID>","sha":"${sha}","checks":[{"criterion":"AC1","result":"<实际结果>","evidence":"<证据>"}],"findings":[],"dismissed":[]}。`,
    `字段上限：criterion 不超过 ${REVIEW_CRITERION_LIMIT} 字符；result、evidence、path、trigger、impact、counterevidence、suspicion 等其余文本字段各不超过 ${REVIEW_TEXT_LIMIT} 字符；checks 为 1 至 ${REVIEW_LIST_LIMIT} 项，findings 和 dismissed 各 ${REVIEW_LIST_LIMIT} 项以内。`,
    '压缩证据：字段只写结论与最短依据，把完整证据放进可回读的出处（完整 SHA、文件与行号、测试名或已有回执路径），不要把长段落塞进字段。',
    `若主 Agent 转达控制端的字段超限错误（字段名与上限），按该字段压缩修正；原派发已结束时，用同一委托的 status 邮件重投修正后的完整结论（主题仍为「${REVIEW_REPORT_SUBJECT}」，同一委托不另建）。`,
    'findings 每项包含 path、line、trigger、impact、evidence、counterevidence。删除行可附 side: "base"。dismissed 每项包含 suspicion、evidence。',
    '只向本单主 Agent 交卷。发现与无发现都用 succeeded 表示结论已完成。审查结论不代替合并批准。不要另行派工、发布审查评论、推送、建 PR、合并或部署。',
  ];
}
