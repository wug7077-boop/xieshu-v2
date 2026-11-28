// 协枢工作树显示名的纯规则：只依赖建树记录里的字段，不读开关，也不访问 Orca。
const singleLine = value => typeof value === 'string' && value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const issueNumber = issue => Number.isSafeInteger(issue) && issue > 0;

/** 单工单交付树。 */
export function issueDisplayName(issue, title) {
  return issueNumber(issue) && singleLine(title) ? `#${issue} ${title.trim()}` : null;
}

/** 委托角色只在本次委托明确给出时成立；候选槽位来自登记的候选轮次。 */
export function workerRole(kind, slot) {
  if (kind === 'candidate') return ['A', 'B'].includes(slot) ? `Worker 派工 · 候选 ${slot}` : 'Worker 派工';
  return {review: 'Worker 审查', investigate: 'Worker 调查', test: 'Worker 测试'}[kind] ?? null;
}

/** 新建的 Worker 树：工单号加本次委托已确认的角色。 */
export function workerDisplayName(issue, role) {
  return issueNumber(issue) ? `#${issue} ${role ?? '· Worker'}` : null;
}

/** 存量 Worker 树只有类别证据时使用的已核实类别名。 */
export function workerCategoryDisplayName(issue) {
  return issueNumber(issue) ? `工单 #${issue} · Worker` : null;
}

/** 澄清主题树：用主题标题，标题为空或无法单行显示时用主题标识。 */
export function clarificationDisplayName(title, topic) {
  const label = [title, topic].find(singleLine);
  return label ? `澄清 · ${label.trim()}` : null;
}

/** 文档治理树：计划 ID 是 64 位摘要，只取可辨认的前缀。 */
export function governanceDisplayName(baseBranch, planId) {
  return singleLine(planId) ? `文档治理 · ${singleLine(baseBranch) ? baseBranch.trim() + ' · ' : ''}${planId.trim().slice(0, 8)}` : null;
}

// 四个建树入口写进 Orca comment 的标记：显示名写入与存量补名都先按它核对原操作。
const MARKERS = Object.freeze({intake: 'xieshu-issue-intake', delegation: 'xieshu-issue-delegation',
  clarification: 'xieshu-clarification', governance: 'xieshu-governance'});

export function worktreeMarker(source, key) {
  return MARKERS[source] + ' ' + key;
}

/** 返回 {source, key}；没有协枢标记返回 null，认不出的 xieshu- 前缀记为 other。 */
export function parseWorktreeMarker(comment) {
  if (typeof comment !== 'string' || !comment.trim().startsWith('xieshu-')) return null;
  const text = comment.trim();
  const match = /^(xieshu-[a-z-]+)\s+(\S*)$/.exec(text);
  const source = Object.keys(MARKERS).find(source => MARKERS[source] === match?.[1]);
  return source && match[2] ? {source, key: match[2]} : {source: 'other', key: text.slice(0, 80)};
}

/** 建树时 Orca 使用的初始名称：name 是建树入口传给 Orca 的名称参数；存量补名只处理仍沿用初始名称的树。 */
export function initialDisplayName(source, key) {
  return {intake: key, delegation: key, clarification: 'clarification-' + key, governance: '治理-' + key.slice(-12)}[source] ?? null;
}

/** 现值既不是初始名称也不是计划名称时，视为人工命名并保留。 */
export function isManualDisplayName(current, initial, planned) {
  return Boolean(current) && current !== initial && current !== planned;
}
