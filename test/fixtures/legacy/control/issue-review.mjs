import { REVIEW_CRITERION_LIMIT, REVIEW_LIST_LIMIT, REVIEW_REPORT_SUBJECT, REVIEW_TEXT_LIMIT } from '../../../../src/domain/issue-review.mjs';

const TERMINATED_LIVENESS = new Set(['exited', 'dead']);
const TERMINATED_TERMINAL_STATES = new Set(['released', 'exited', 'closed']);
const TERMINATED_WORKER_STATES = new Set(['failed', 'exited', 'terminated', 'cancelled', 'canceled']);

export function isOrcaWorkerTerminated(lifecycle) {
  if (!lifecycle || lifecycle.status !== 'available') return false;
  const liveness = typeof lifecycle.liveness === 'string' ? lifecycle.liveness.trim().toLowerCase() : '';
  const terminalState = typeof lifecycle.terminalState === 'string' ? lifecycle.terminalState.trim().toLowerCase() : '';
  const state = typeof lifecycle.state === 'string' ? lifecycle.state.trim().toLowerCase() : '';
  return TERMINATED_LIVENESS.has(liveness) ||
    TERMINATED_TERMINAL_STATES.has(terminalState) ||
    TERMINATED_WORKER_STATES.has(state);
}

function ownsReview(record, owner) {
  return record.scope.review?.mode === 'full' &&
    record.owner.runId === owner.runId && record.owner.mainSessionId === owner.mainSessionId;
}

export function currentIssueReview(delegations, owner) {
  return delegations.findLast(record => ownsReview(record, owner));
}

export function deliveryIssueReview(delegations, owner, sha) {
  return delegations.findLast(record => record.deliveryReview && record.scope.baseSha === sha && ownsReview(record, owner));
}

const NON_MALFORMED_REJECTION_CODES = new Set([
  'report-sender-unavailable',
  'report-owner-mismatch',
  'worker-alert-unavailable',
]);

function formatActualValue(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 80 ? value.slice(0, 80) + '…' : value);
  return String(value);
}

function summarizeWorkerState(lifecycle) {
  const parts = [];
  if (lifecycle?.liveness) parts.push(`liveness=${lifecycle.liveness}`);
  if (lifecycle?.terminalState) parts.push(`terminalState=${lifecycle.terminalState}`);
  if (lifecycle?.state) parts.push(`state=${lifecycle.state}`);
  if (lifecycle?.stage) parts.push(`stage=${lifecycle.stage}`);
  return parts.join(', ');
}

function boundedReason(text, max = 400) {
  if (typeof text !== 'string') return '';
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

/** Classify rejected review mail, native failure alerts and worker lifecycle into a deterministic anomaly or null. */
export function classifyDeliveryReviewFailure({delegationId, sha, rejected = [], alerts = [], lifecycle = null}) {
  const rejectedList = Array.isArray(rejected) ? rejected : [];
  const alertList = Array.isArray(alerts) ? alerts : [];
  const workerState = lifecycle?.status === 'available'
    ? {
        state: lifecycle.state ?? null,
        stage: lifecycle.stage ?? null,
        liveness: lifecycle.liveness ?? null,
        terminalState: lifecycle.terminalState ?? null,
      }
    : null;

  const malformedDone = rejectedList
    .filter(item => item?.type === 'worker_done' && !NON_MALFORMED_REJECTION_CODES.has(item.code))
    .at(-1) ?? null;
  if (malformedDone) {
    const parts = [malformedDone.code || 'invalid-review-conclusion'];
    if (malformedDone.field !== undefined) {
      parts.push(malformedDone.actual !== undefined
        ? `${malformedDone.field}=${formatActualValue(malformedDone.actual)}`
        : String(malformedDone.field));
    }
    if (malformedDone.limit !== undefined) parts.push(`limit=${malformedDone.limit}`);
    if (malformedDone.messageId) parts.push(`msg=${malformedDone.messageId}`);
    const reason = boundedReason(
      `review-malformed-submission: ${parts.join(' ')} - ${malformedDone.error || '审查结论校验失败'}`,
    );
    return {
      kind: 'review-malformed-submission',
      recoverable: true,
      reason,
      receipt: {
        kind: 'review-malformed-submission',
        recoverable: true,
        delegationId,
        sha,
        messageId: malformedDone.messageId ?? null,
        type: malformedDone.type,
        code: malformedDone.code,
        error: malformedDone.error,
        ...(malformedDone.field !== undefined && {field: malformedDone.field}),
        ...(malformedDone.limit !== undefined && {limit: malformedDone.limit}),
        ...(malformedDone.actual !== undefined && {actual: malformedDone.actual}),
        ...(workerState && {workerState}),
      },
    };
  }

  if (rejectedList.some(item => item?.code === 'report-sender-unavailable')) {
    return {kind: 'read-unavailable', reason: 'review-sender-unavailable'};
  }

  const terminated = isOrcaWorkerTerminated(lifecycle);
  const fatalAlert = alertList.filter(item => ['providerResponseFailed', 'turnFailed'].includes(item?.reason)).at(-1) ?? null;
  const latestAlert = fatalAlert ?? alertList.at(-1) ?? null;
  const lastRejected = rejectedList.filter(item => !NON_MALFORMED_REJECTION_CODES.has(item?.code)).at(-1) ?? null;

  if (terminated) {
    const stateDesc = summarizeWorkerState(workerState);
    const alertDesc = latestAlert ? `; alert=${latestAlert.reason}` : '';
    const rejectDesc = lastRejected ? `; lastRejected=${lastRejected.code}${lastRejected.field !== undefined ? `(${lastRejected.field})` : ''}` : '';
    const reason = boundedReason(`review-worker-exited: ${stateDesc}${alertDesc}${rejectDesc}`);
    return {
      kind: 'review-worker-exited',
      recoverable: true,
      reason,
      receipt: {
        kind: 'review-worker-exited',
        recoverable: true,
        delegationId,
        sha,
        workerState,
        ...(latestAlert && {alert: {
          messageId: latestAlert.source?.messageId ?? null,
          reason: latestAlert.reason,
        }}),
        ...(lastRejected && {lastRejected}),
      },
    };
  }

  // Conservative: when worker-show is unavailable or confirms the worker is still live,
  // a native escalation alone must never trigger a second review dispatch.
  return null;
}

export function reviewerBrief(record, { submitCommand, retryNotice } = {}) {
  const {baseSha: sha, review} = record.scope;
  const legacyStrictFindings = review?.respectSeverity === false;
  const submitCli = typeof submitCommand === 'string' && submitCommand.trim()
    ? submitCommand.trim()
    : 'npm run --silent project -- communication submit-review';
  const priorFailure = typeof retryNotice === 'string' && retryNotice.trim()
    ? retryNotice.trim()
    : typeof review?.retrySummary === 'string' && review.retrySummary.trim()
      ? review.retrySummary.trim()
      : null;
  return [
    `本次${review.mode === 'full' ? '完整审查' : '定向核对'}固定候选 ${sha}。`,
    ...(priorFailure
      ? [`自动补派重审提醒：上一次针对本候选的审查未产合法结论（${priorFailure}）。本次请务必避免重犯，并严格通过下方本地强校验命令交卷。`]
      : []),
    `用 git --no-replace-objects diff --no-ext-diff --no-textconv ${review.diffBaseSha}...${sha} 读取候选差异，用 git show 在固定提交回读调用者、保护条件和测试。`,
    '已有 PR 时，核对 PR 的实际基准与本次固定 SHA 所对应的差异，记录所用基准。候选更新后继续使用委托指定的 SHA。',
    '逐项对照验收目标和已有证据，写明实际结果及可回读的出处。区分静态核对、引用的测试和亲自执行的验证。',
    legacyStrictFindings
      ? '严守范围边界：以本单冻结的「范围 / 排除（非目标）」为红线，仅在工单范围内核对改动与回归，不得对工单显式排除（非目标）的边界项提出要求扩面的阻断 finding。'
      : '严守范围边界：以本单冻结的「范围 / 排除（非目标）」为红线，仅在工单范围内核对改动与回归，不得对工单显式排除（非目标）的边界项提出要求扩面的 blocking finding。',
    '核对活文档是否随代码同步：改动涉及对外 CLI 用法、模块职责、插件边界或架构约束时，对照本次 diff 确认 `README.md`、`docs/how-to/`、`docs/reference/` 等对应活文档已同步；有漂移的记为具体 finding，path 与 line 锚定引入变化的改动行，impact 写明未同步的文档。`.scratch/` 与 `docs/history/` 是历史过程快照，不要求回头修改，也不作为漂移上报。',
    legacyStrictFindings
      ? '核对活文档防膨胀：若改动在 `AGENTS.md` 或活文档中新增规则、重复已有主落点说明或堆叠长段流程文字，核对其中可机械判定的约束是否应下沉为测试、架构检查或 Hook，重复事实应改为指向主落点的简短链接；确属膨胀或重复的记为 finding。'
      : '核对活文档防膨胀：若改动在 `AGENTS.md` 或活文档中新增规则、重复已有主落点说明或堆叠长段流程文字，核对其中可机械判定的约束是否应下沉为测试、架构检查或 Hook，重复事实应改为指向主落点的简短链接；确属膨胀或重复的记为 finding（一般标为 advisory，涉及硬约束缺失或明显漂移时标为 blocking）。',
    '每条发现锚定改动行，写清具体触发条件、实际影响和复现或调用链证据。主动核对已有保护、调用者及测试是否能反证，排除已被证据否定的怀疑。同一根因只报一条。',
    ...(legacyStrictFindings
      ? ['本单沿用历史门禁口径：任何写入 findings 的发现都会阻断发布并退回作者返修；仅报告需要修复的真实缺陷，非阻塞建议或风格意见不要写入 findings，没有可核实的缺陷时提交空 findings。']
      : ['按真实运行威胁模型为每条发现标注严重度（severity）：blocking 限于真实运行路径可达的功能错误、契约违背、安全/越权、重放/原键对账破坏、测试造假或对外活文档明显漂移，会阻断发布并退回返修；advisory 用于不影响主路径或需手工精确篡改内部受信任 SQLite 字段才能构造的理论边角、已有硬熔断兜底的次生情形，以及非核心措辞或代码风格建议，会保留在原审查委托结论中但不阻断发布，禁止为此强制要求叠加防御性代码。']),
    '换版时按本次 SHA 重新核对受影响项。没有可核实的缺陷时，提交空 findings，并保留实际核对证据。',
    '仅审查，不修改代码或候选，不运行候选中的程序、测试、钩子或安装器。需要复现时引用已有证据，或用独立的最小例子说明触发结果。',
    `交卷命令（发件前本地强校验，请勿跳过校验裸调 orca orchestration send）：沿 Orca 派发提示中的原发送身份（--from）、--task-id、--dispatch-id 和 Run 收件箱（--to），执行 ${submitCli} --delegation ${record.operationId} --sha ${sha} --session <你的 Orca 会话 UUID> --to <Run 收件箱> --from <原发送身份> --task-id <原 taskId> --dispatch-id <原 dispatchId> --type worker_done --body-file - 。`,
    legacyStrictFindings
      ? '该命令会在发件前本地校验 Schema（含 side 仅允许 "base" | "candidate"、path/line 定位及字段长度上限）；校验不通过时会输出精确字段路径与原因并拒绝发件，修正后重试即可。'
      : '该命令会在发件前本地校验 Schema（含 side 仅允许 "base" | "candidate"、severity 仅允许 "blocking" | "advisory"、path/line 定位及字段长度上限）；校验不通过时会输出精确字段路径与原因并拒绝发件，修正后重试即可。',
    legacyStrictFindings
      ? `JSON 格式为 {"delegationId":"${record.operationId}","sessionId":"<你的 Orca 会话 UUID>","sha":"${sha}","checks":[{"criterion":"AC1","result":"<实际结果>","evidence":"<证据>"}],"findings":[],"dismissed":[]}。`
      : `JSON 格式为 {"delegationId":"${record.operationId}","sessionId":"<你的 Orca 会话 UUID>","sha":"${sha}","checks":[{"criterion":"AC1","result":"<实际结果>","evidence":"<证据>"}],"findings":[{"path":"src/example.mjs","line":1,"side":"candidate","severity":"blocking","trigger":"<触发条件>","impact":"<实际影响>","evidence":"<证据>","counterevidence":"<反证核对>"}],"dismissed":[]}（无发现时 findings 为 []）。`,
    `字段上限：criterion 不超过 ${REVIEW_CRITERION_LIMIT} 字符；result、evidence、path、trigger、impact、counterevidence、suspicion 等其余文本字段各不超过 ${REVIEW_TEXT_LIMIT} 字符；checks 为 1 至 ${REVIEW_LIST_LIMIT} 项，findings 和 dismissed 各 ${REVIEW_LIST_LIMIT} 项以内。`,
    '压缩证据：字段只写结论与最短依据，把完整证据放进可回读的出处（完整 SHA、文件与行号、测试名或已有回执路径），不要把长段落塞进字段。',
    `若主 Agent 转达控制端的字段超限或校验错误（字段名与上限），按该字段压缩修正；原派发已结束时，用同一委托的 status 邮件重投修正后的完整结论（通过上述 submit-review 命令并指定 --type status，主题仍为「${REVIEW_REPORT_SUBJECT}」，同一委托不另建）。`,
    legacyStrictFindings
      ? 'findings 每项包含 path、line、trigger、impact、evidence、counterevidence。删除行可附 side: "base"（side 仅允许 "base" | "candidate"）。dismissed 每项包含 suspicion、evidence。'
      : 'findings 每项包含 path、line、trigger、impact、evidence、counterevidence，并支持 severity: "blocking" | "advisory"（省略默认 "blocking"）。删除行可附 side: "base"（side 仅允许 "base" | "candidate"）。dismissed 每项包含 suspicion、evidence。',
    '只向本单主 Agent 交卷。发现与无发现都用 succeeded 表示结论已完成。审查结论不代替合并批准。不要另行派工、发布审查评论、推送、建 PR、合并或部署。',
  ];
}
