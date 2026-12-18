"use strict";

const byId = (id) => document.getElementById(id);
const fieldNames = {
  workflowType: "Workflow 类型",
  writerHolderWorkspace: "持有者登记的工作树身份", writerRecordNumber: "资源账本编号", writerStatus: "写入权结果", writerReason: "写入权原因",
  writerHolderTask: "当前持有任务", writerHolderSlice: "当前持有切片",
  activity: "Activity",
  workflowId: "Workflow", runId: "Run ID", mode: "发布方式", sourceWorkflowId: "归集 Workflow",
  sourceRunId: "归集 Run ID", deliveryCount: "交付子 Run 数",
  operationId: "原派发操作", sliceId: "切片", sliceCount: "切片数",
  sliceReason: "核对原因", reportFingerprint: "回报指纹",
  scheduledEventId: "调度事件",
  sequence: "任务对话事件序号",
  acceptedEventId: "批准受理事件",
  update: "Update",
  decisionId: "决定编号",
  agent: "执行 Agent",
  workspaceFingerprint: "工作树指纹",
  sessionFingerprint: "会话指纹",
  repository: "仓库",
  issue: "GitHub 工单号",
  targetBranch: "目标分支",
  branch: "工作分支",
  initialHead: "起始 SHA",
  candidateSha: "候选 SHA",
  head: "托管端 head SHA",
  remoteHead: "远端分支 SHA",
  mergeSha: "合并 SHA",
  pr: "PR",
  checkUrl: "CI 检查",
  verificationStage: "验证阶段", verificationRunId: "GitHub 运行号", verificationAttempt: "实际执行轮次", expectedAttempt: "请求的轮次",
  testedSha: "实际被测 SHA", verificationLog: "本轮验证日志",
  phase: "当前状态",
  status: "检查结果",
  attempt: "尝试次数",
  requiredJob: "必需检查",
  conclusion: "检查结论",
  sessionKind: "会话类型",
  startedEventId: "启动事件",
  initiatedEventId: "发起事件",
  workflowTaskCompletedEventId: "Workflow 任务完成事件",
  workflowTaskScheduledEventId: "Workflow 任务调度事件",
  timerId: "计时器 ID",
  startToFireTimeout: "计时器时长",
  activityId: "Activity ID",
  stepNumber: "步骤编号",
  stepName: "步骤名称",
  startedAt: "开始时间",
  completedAt: "完成时间",
  acceptedRequestSequencingEventId: "批准请求排序事件",
  activityName: "Activity 名称",
  approvalMatches: "批准与候选匹配",
  approvalSha: "获批 SHA",
  attemptLimit: "尝试次数上限",
  baseSha: "基准 SHA",
  candidatePresent: "存在候选",
  checkUrlPresent: "已记录检查链接",
  ciStatus: "CI 状态",
  headSha: "托管端 head SHA",
  heartbeatTimeout: "心跳超时",
  maximumAttempts: "最大尝试次数",
  previousFailureObserved: "已观察到前次失败",
  previousSha: "上一候选 SHA",
  resultPresent: "已记录结果",
  retryLimitBounded: "重试次数有上限",
  returnedSha: "返回的 SHA",
  scheduleToCloseTimeout: "调度至完成超时",
  scheduleToStartTimeout: "调度至开始超时",
  startToCloseTimeout: "执行超时",
  success: "执行成功",
  updateName: "Update 名称",
  workflowTaskTimeout: "Workflow 任务超时",
  reason: "原因",
  reviewCircuitBreaker: "审查停损熔断",
  roundCount: "审查打回轮次",
  maxRounds: "审查轮次上限",
  totalFindings: "阻塞发现总数",
  omittedFindings: "按预算省略发现数",
  advisoryFindings: "非阻塞建议数",
  delegationId: "审查委托 ID",
  acceptedDecision: "已接受风险决定",
  acceptedAt: "风险接受时间",
};
const sourceNames = {
  temporal: "Temporal",
  history: "本机 Temporal 历史",
  index: "签收索引摘要",
  orca: "Orca",
  github: "GitHub",
  live: "旧版 Temporal 运行记录",
};
const layerNames = { engine: "引擎层", domain: "领域层", pattern: "模式层" };
const phaseNames = {
  registered: "工单已登记",
  "awaiting-worktree-plan": "等待核对建树计划",
  launching: "正在创建工单工作树",
  "awaiting-worktree-reconciliation": "等待核对原建树回执",
  "awaiting-task-conversation": "等待接入任务对话",
  delivering: "已启动交付工作流",
  coordinating: "父单协调中",
  "read-only-acceptance": "等待只读验收结论",
  "collecting-candidates": "收集切片候选",
  "ready-for-integration": "待整合",
  "preparing-integration": "正在生成整合候选",
  "integration-blocked": "整合待核对",
  "needs-attention": "发布待处理",
  "discovering-candidate": "等待候选",
  "evaluating-gates": "核对交付门禁",
  "awaiting-review": "等待独立审查",
  publishing: "发布候选",
  "checking-ci": "等待 CI",
  "awaiting-approval": "等待批准",
  "awaiting-review-risk-decision": "审查超限待人工裁决",
  "rechecking-for-merge": "合并前复核",
  merging: "正在合并",
  merged: "已合并",
  closed: "已关闭（未合并）",
  cancelled: "已取消",
  failed: "执行失败",
  "sending-feedback": "发送失败反馈",
  "awaiting-feedback-reconciliation": "等待反馈回执核对",
  "awaiting-repair-candidate": "等待返修候选",
  "awaiting-merge-reconciliation": "等待核对合并回执",
  "awaiting-publication-reconciliation": "等待发布回读核对",
  "awaiting-initial-push-reconciliation": "等待核对首次推送",
  "pushing-initial-candidate": "正在准备首个候选分支",
  "awaiting-remote-read": "等待远端读取恢复",
  "awaiting-base-sync": "等待同步最新主线",
  "creating-initial-pr": "发布首个 PR",
  "awaiting-initial-publication-reconciliation": "等待找回首个 PR",
  "confirming-created-pr": "核对已创建的 PR",
  "reconciliation-required": "需要人工核对",
  "repair-budget-exhausted": "返修次数已用完",
};
const slicePhases = { dispatching: "待绑定", "awaiting-candidate": "等待候选", accepted: "已接受" };
const executionNames = {
  RUNNING: "运行中",
  COMPLETED: "已完成",
  FAILED: "执行失败",
  CANCELED: "已取消",
  TERMINATED: "已终止",
  TIMED_OUT: "已超时",
  CONTINUED_AS_NEW: "已续办",
};
let record;
let eventRequest = 0;
let deliveryRequest = 0;
let selectedSummary;
let selectedRepository = null;
let renderedFilter;
const rowLinks = new Map();
const expandedGroups = new Set();
const repositoryFormat = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}$/i;

// GitHub 仓库身份不区分大小写。
const repositoryKey = (repository) =>
  typeof repository === "string" ? repository.toLowerCase() : null;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}

function addFact(list, label, value) {
  if (value == null || value === "") return;
  const item = element("dd");
  if (value instanceof Node) item.append(value);
  else item.textContent = String(value);
  list.append(element("dt", label), item);
}

function githubLink(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== "https://github.com" || url.username || url.password)
    return null;
  const link = element("a", label ?? url.href);
  link.href = url.href;
  return link;
}

async function getJson(path) {
  const response = await fetch("api/deliveries" + path);
  if (!response.ok) {
    const fallback = await response.json().catch(() => ({}));
    throw new Error(fallback?.error || "记录读取失败（HTTP " + response.status + "）");
  }
  return await response.json();
}

function readFilters(params) {
  const view = params.get("view");
  return {
    layer: Object.hasOwn(layerNames, params.get("layer")) ? params.get("layer") : "all",
    grouped: view !== "dates",
    highlights: view === "highlights",
    technical: params.get("technical") === "1",
  };
}

function matchesFilters(row, filters) {
  return (filters.layer === "all" || row.layer === filters.layer) &&
    (!filters.highlights || row.highlighted);
}

function filtersForEvent(filters, row) {
  return {
    ...filters,
    layer: filters.layer === "all" ? "all" : row.layer,
    highlights: filters.highlights && row.highlighted,
    technical: filters.technical || Boolean(row.technical),
  };
}

function pageUrl(workflowId, key, filters, runId = null) {
  const url = new URL("deliveries", location.href);
  url.searchParams.set("delivery", workflowId);
  if (key != null) url.searchParams.set("event", key);
  if (runId) url.searchParams.set("runId", runId);
  if (selectedRepository) url.searchParams.set("repo", selectedRepository);
  if (filters.highlights) url.searchParams.set("view", "highlights");
  else if (!filters.grouped) url.searchParams.set("view", "dates");
  if (filters.technical) url.searchParams.set("technical", "1");
  if (filters.layer !== "all") url.searchParams.set("layer", filters.layer);
  return url;
}

function factWithEvent(value, eventId) {
  if (value == null || value === "" || eventId == null) return value;
  const row = record.timeline.find((entry) => entry.key === String(eventId));
  if (!row) return value;
  const container = element("span");
  if (value instanceof Node) container.append(value);
  else container.append(document.createTextNode(String(value)));
  const filters = filtersForEvent(readFilters(new URLSearchParams(location.search)), row);
  const link = element("a", "查看事件 #" + eventId);
  link.className = "fact-event-link";
  link.dataset.event = row.key;
  link.href = pageUrl(record.workflowId, row.key, filters, record.runId);
  container.append(link);
  return container;
}

function workflowLink(workflowId, runId, label = workflowId) {
  if (!workflowId || !runId) return null;
  const link = element("a", label);
  link.href = pageUrl(workflowId, null, readFilters(new URLSearchParams()), runId);
  return link;
}

const checkStatus = {passed: "通过", pending: "等待结果", failed: "失败", stale: "已失效",
  requested: "已请求，等待结果", uncertain: "请求回执待核对"};

function addVerification(list, stage, receipt) {
  if (!receipt) return;
  addFact(list, stage, factWithEvent(checkStatus[receipt.status] || receipt.status, receipt.eventId));
  if (receipt.runId) {
    let run = "运行 #" + receipt.runId;
    if (receipt.attempt) run += " · 第 " + receipt.attempt + " 轮";
    else if (receipt.expectedAttempt) run += " · 请求第 " + receipt.expectedAttempt + " 轮";
    addFact(list, stage + "运行", githubLink(receipt.checkUrl, run) || run);
  } else {
    addFact(list, stage + "日志", githubLink(receipt.checkUrl, "查看 GitHub Actions"));
  }
  addFact(list, stage + "实际被测 SHA", receipt.testedSha);
  addFact(list, stage + "基线 SHA", receipt.baseSha);
}

const govShaFormat = /^[a-f0-9]{40}$/;
const govGateStatus = { pass: "通过", fail: "失败", error: "异常", warn: "告警", skipped: "跳过" };

function formatGovDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return Math.round(ms) + "ms";
  return (ms / 1000).toFixed(1) + "s";
}

function safeGovernanceHref(url, repository) {
  if (typeof url === "string" && url.startsWith("/xieshu/repo-governance/")) return url;
  return "/xieshu/repo-governance/" + (typeof repository === "string" && repository ? "?repository=" + encodeURIComponent(repository) : "");
}

function addCodeGovernanceSummary(list, rawSummary, candidateSha, repository) {
  if (!rawSummary || typeof rawSummary !== "object") return;
  if (typeof candidateSha !== "string" || !govShaFormat.test(candidateSha)) return;
  if (rawSummary.candidateSha !== candidateSha) return;
  const report = rawSummary.report && typeof rawSummary.report === "object" &&
      rawSummary.report.commitSha === candidateSha && Array.isArray(rawSummary.report.gates)
    ? rawSummary.report
    : null;
  const conflicts = Array.isArray(rawSummary.conflicts)
    ? rawSummary.conflicts.filter((item) => item && typeof item === "object" && typeof item.code === "string")
    : [];
  if (!report && !conflicts.length) return;
  const governanceHref = safeGovernanceHref(rawSummary.governanceUrl, rawSummary.repository ?? repository);

  if (conflicts.length) {
    const alert = element("div");
    alert.className = "code-governance-conflict";
    alert.setAttribute("role", "alert");
    alert.dataset.governanceConflicts = "true";
    const head = element("div");
    head.className = "code-governance-conflict-head";
    const title = element("strong", "候选清单与控制端权威绑定冲突");
    const link = element("a", "前往治理中心核对");
    link.href = governanceHref;
    link.dataset.governanceLink = "true";
    head.append(title, " ", link);
    alert.append(head);
    const ul = element("ul");
    ul.className = "code-governance-conflict-list";
    for (const conflict of conflicts) {
      const li = element("li");
      const code = element("code", conflict.code);
      code.className = "code-governance-code";
      li.append(code, " ", element("span", conflict.message || conflict.code));
      ul.append(li);
    }
    alert.append(ul);
    addFact(list, "代码治理冲突", alert);
  }

  if (report) {
    const wrap = element("div");
    wrap.className = "code-governance-summary";
    wrap.dataset.governanceReport = "true";
    const head = element("div");
    head.className = "code-governance-summary-head";
    const warned = Number.isFinite(report.warned) ? report.warned : 0;
    const skipped = Number.isFinite(report.skipped) ? report.skipped : 0;
    const allPassed = report.total > 0 && report.passed === report.total && warned === 0 && skipped === 0;
    const text = `${report.passed}/${report.total} 门禁通过 · ${skipped} 跳过` +
      (warned > 0 ? ` · ${warned} 告警` : "") +
      ` · 耗时 ${formatGovDuration(report.durationMs)} · 匹配 SHA` +
      (report.failed > 0 ? ` · ${report.failed} 失败` : "");
    const badge = element("span", text);
    badge.className = "code-governance-badge " + (report.failed > 0 ? "is-failed" : allPassed ? "is-passed" : "is-warn");
    const link = element("a", "代码治理中心");
    link.href = governanceHref;
    link.className = "code-governance-link";
    link.dataset.governanceLink = "true";
    head.append(badge, " ", link);
    wrap.append(head);

    const details = element("details");
    details.className = "code-governance-details";
    details.append(element("summary", `展开门禁明细（${report.gates.length} 项）`));
    const ul = element("ul");
    ul.className = "code-governance-gate-list";
    for (const gate of report.gates) {
      const li = element("li");
      const id = element("code", gate.id);
      const status = element("span", govGateStatus[gate.status] || gate.status);
      status.className = "code-governance-gate-status is-" + (gate.status === "pass" ? "pass" : gate.status === "fail" || gate.status === "error" ? "fail" : "warn");
      li.append(id, " ", status, " · ", formatGovDuration(gate.durationMs));
      if (gate.skipReason) li.append(" · 原因：", gate.skipReason);
      if (Array.isArray(gate.violations) && gate.violations.length) {
        li.append(" · ", gate.violations[0].message || gate.violations[0].code);
      }
      ul.append(li);
    }
    details.append(ul);
    wrap.append(details);
    addFact(list, "代码治理门禁", wrap);
  }
}

const phaseText = (phase) =>
  typeof phase === "string" && Object.hasOwn(phaseNames, phase) ? phaseNames[phase] : null;

const liveFallbackPhase = (row, status) => {
  if (status === "RUNNING") return "状态暂不可用";
  if (row?.workflowType === "deliveryCoreV2" && status === "COMPLETED") return "运行已结束 · 状态待核对";
  return executionNames[status];
};

const publicationMode = {split: "分开发布", combined: "合成发布"};

function renderRecord() {
  const {
    workflowId,
    runId,
    binding,
    repository,
    pr,
    targetBranch,
    ci,
    requiredJob,
    mergeSha,
    candidateSha,
    events = [],
    eventCount,
    githubReadback,
  } = record;
  if (globalThis.workbench) {
    const bar = byId('delivery-links');
    bar.replaceChildren();
    for (const [page,label,query] of [
      ['projects','项目概览'],['issues','关联工单',{issue:record.issue}],
      ['ci','CI 运行'],['approvals','审批与验收'],
    ]) {
      if (page === 'issues' && !record.issue) continue;
      const url = workbench.href(page,repository,query);
      if (url) { const a = element('a',label); a.href = url; a.className = 'btn sm'; bar.append(a); }
    }
    if (workbench.has?.('quality') && repository) {
      const q = new URLSearchParams({
        repo: repository,
        view: 'developing',
        ...(record.issue ? {ticket: String(record.issue)} : {}),
        ...(record.runId ? {workTask: String(record.runId)} : {}),
      });
      const a = element('a', '测试中心');
      a.href = '/xieshu/quality/#' + q;
      a.className = 'btn sm';
      bar.append(a);
    }
  }
  const readonly = record.capabilities?.includes("read-only-workspace");
  byId("task-heading").textContent = readonly ? "只读验收 · Issue #" + record.issue : workflowId;
  const completion = events.find(
    (e) => e.eventType === "EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED",
  );
  const phase = record.evidenceSource === "live"
    ? record.phase
    : (record.phase || completion?.phase);
  byId("delivery-phase").textContent = phaseText(phase) || phase ||
    (record.evidenceSource === "live" ? liveFallbackPhase(record, record.status) : "已签收");
  const selector = byId("delivery-run");
  selector.replaceChildren();
  const runs = [];
  for (const run of [...(selectedSummary?.runs || []), ...(record.runs || []), { runId }])
    if (run.runId && !runs.some((entry) => entry.runId === run.runId)) runs.push(run);
  for (const run of runs) {
    if (!run.runId) continue;
    const kind = runs.some(item => item.registration) ? (run.registration ? "工单登记" : "交付") : null;
    const option = element("option", [kind, run.runId, executionNames[run.status] || run.status, run.startedAt].filter(Boolean).join(" · "));
    option.value = run.runId;
    option.selected = run.runId === runId;
    selector.append(option);
  }
  byId("run-selector").hidden = selector.options.length < 2;
  const bound = byId("binding-facts");
  bound.replaceChildren();
  bound.previousElementSibling.textContent = record.slicePrDelivery ? "发布来源"
    : record.sliceCollection ? "切片工作树与会话"
    : record.slicePrChild ? "交付工作树" : "Orca 会话绑定";
  if (record.issue) {
    const issue = githubLink(`https://github.com/${repository}/issues/${record.issue}`, `Issue #${record.issue}`);
    const hasStart = record.evidenceSource !== "index" || events.some(e => e.eventId === 1 && e.issue === record.issue);
    addFact(bound, "关联工单", factWithEvent(issue, hasStart ? 1 : null));
  }
  if (record.registration) addFact(bound, "登记 Workflow", record.temporalWorkflowId);
  if (readonly) {
    const labels = {"read-only-workspace": "只读工作树", "communication-thread": "任务对话", "acceptance-report": "验收报告"};
    addFact(bound, "验收能力", record.capabilities.map(capability => labels[capability] ?? capability).join("、"));
  }
  if (record.slicePrDelivery || record.slicePrChild) {
    addFact(bound, "发布方式", publicationMode[record.mode]);
    addFact(bound, "原切片归集", workflowLink(record.sourceWorkflowId, record.sourceRunId, "查看归集 Run"));
    if (record.slicePrChild) addFact(bound, "发布父 Run", workflowLink(record.releaseWorkflowId, record.releaseRunId, "查看发布父 Run"));
  }
  addFact(bound, "执行 Agent", binding?.agent);
  addFact(bound, "会话指纹", binding?.sessionFingerprint);
  addFact(bound, "工作树指纹", binding?.workspaceFingerprint);
  addFact(bound, "工作分支", binding?.branch);
  addFact(bound, "运行 ID", runId);
  const delivery = byId("candidate-facts");
  delivery.replaceChildren();
  delivery.parentElement.hidden = record.capabilities?.includes("pr-merge") === false;
  delivery.previousElementSibling.textContent = record.slicePrDelivery ? "交付子 Run"
    : record.sliceCollection ? "切片候选" : "候选与合并";
  if (record.sliceCollection) {
    addFact(delivery, "目标仓库", repository);
    if (!Array.isArray(record.slices)) addFact(delivery, "切片明细", "完整历史暂不可读，切片明细暂缺");
    for (const slice of record.slices ?? []) {
      const name = "切片 " + slice.id;
      addFact(bound, name + " · 工作树指纹", factWithEvent(slice.workspaceFingerprint, slice.bindingEventId ?? 1));
      addFact(bound, name + " · 工作分支", factWithEvent(slice.branch, slice.bindingEventId));
      addFact(bound, name + " · 会话指纹", factWithEvent(slice.sessionFingerprint, slice.bindingEventId));
      addFact(delivery, name, factWithEvent(slicePhases[slice.phase], slice.candidateEventId ?? slice.bindingEventId));
      addFact(delivery, name + " · 候选 SHA", factWithEvent(slice.candidateSha, slice.candidateEventId));
    }
    if (record.evidenceEvents?.readyForIntegration)
      addFact(delivery, "父任务阶段", factWithEvent(phaseNames[record.phase], record.evidenceEvents.readyForIntegration));
  }
  if (record.slicePrDelivery) {
    if (!Array.isArray(record.deliveries)) addFact(delivery, "交付明细", "完整历史暂不可读，交付明细暂缺");
    for (const item of record.deliveries ?? []) {
      const label = record.mode === "combined" ? "整合交付" : "切片 " + item.id;
      addFact(delivery, label, factWithEvent(workflowLink(item.workflowId, item.runId, "查看" + label + "子 Run") || "等待子 Run", item.eventId));
      addFact(delivery, label + " · 候选 SHA", factWithEvent(item.sha, item.eventId));
      if (item.repairedSha)
        addFact(delivery, label + " · 返修 SHA", factWithEvent(item.repairedSha, item.completionEventId));
      for (const slice of item.sourceSlices ?? []) addFact(delivery, "来源切片 " + slice.id + " · SHA", slice.sha);
      if (item.pr) addFact(delivery, label + " · PR",
        factWithEvent(githubLink(`https://github.com/${repository}/pull/${item.pr}`, "PR #" + item.pr), item.completionEventId));
      addFact(delivery, label + " · 合并 SHA", factWithEvent(item.mergeSha, item.completionEventId));
    }
  }
  const archiveEvent = (activity, field, value) => events.findLast((event) =>
    event.activity === activity && event[field] === value,
  )?.eventId;
  const evidence = record.evidenceEvents ?? {
    candidate: archiveEvent("readCandidate", "candidateSha", candidateSha),
    ci: events.findLast((event) =>
      event.activity === "inspectCandidate" && event.head === candidateSha && event.status === "passed",
    )?.eventId,
    merge: archiveEvent("mergeCandidate", "mergeSha", mergeSha) ??
      events.findLast(e => e.activity === "reconcileMerge" && e.status === "confirmed" && e.mergeSha === mergeSha)?.eventId,
  };
  if (!record.sliceCollection) addFact(delivery, "目标仓库", repository);
  addFact(delivery, "目标分支", targetBranch);
  addFact(
    delivery,
    "拉取请求",
    githubLink(pr, "PR #" + String(pr).split("/").at(-1)),
  );
  addFact(delivery, "候选 SHA", factWithEvent(candidateSha, evidence.candidate));
  const circuitBreaker = record.reviewCircuitBreaker;
  if (circuitBreaker && typeof circuitBreaker === "object") {
    const rounds = [circuitBreaker.roundCount, circuitBreaker.maxRounds].every((n) => Number.isSafeInteger(n))
      ? `第 ${circuitBreaker.roundCount}/${circuitBreaker.maxRounds} 轮`
      : "已触发";
    addFact(delivery, "审查停损熔断", rounds + (record.reason === "review-round-limit-reached" ? " · 审查打回达上限" : ""));
    addFact(delivery, "熔断候选 SHA", circuitBreaker.sha);
    if (Number.isSafeInteger(circuitBreaker.totalFindings)) {
      const countText = `${circuitBreaker.totalFindings} 项` +
        (Number.isSafeInteger(circuitBreaker.omittedFindings) && circuitBreaker.omittedFindings > 0
          ? `（已省略 ${circuitBreaker.omittedFindings} 项）` : "") +
        (Number.isSafeInteger(circuitBreaker.advisoryFindings) && circuitBreaker.advisoryFindings > 0
          ? ` · 另有 ${circuitBreaker.advisoryFindings} 项建议` : "");
      addFact(delivery, "未清阻塞发现", countText);
    }
    addFact(delivery, "审查委托 ID", circuitBreaker.delegationId);
    const accepted = circuitBreaker.acceptedDecision;
    addFact(
      delivery,
      "已接受风险决定",
      accepted && typeof accepted === "object"
        ? [accepted.decisionId, accepted.reason, accepted.acceptedAt].filter(Boolean).join(" · ")
        : "尚未放行（等待维护者裁决）",
    );
  } else if (record.reason === "review-round-limit-reached") {
    addFact(delivery, "审查停损熔断", "发布前审查打回已达上限，等待维护者裁决");
  }
  const verification = record.gateEvidence?.verification;
  if (verification?.candidate) {
    addVerification(delivery, "候选验证", verification.candidate);
  } else {
    addFact(delivery, "候选检查", factWithEvent(githubLink(ci, requiredJob || "查看 GitHub Actions"), evidence.ci));
    if (record.ciStatus)
      addFact(delivery, "CI 状态", factWithEvent(checkStatus[record.ciStatus] || record.ciStatus, evidence.ci));
  }
  addVerification(delivery, "合并前重测", verification?.premerge);
  addCodeGovernanceSummary(
    delivery,
    record.codeGovernanceSummary ?? record.gateEvidence?.codeGovernanceSummary,
    candidateSha,
    repository,
  );
  addFact(delivery, "合并 SHA", factWithEvent(mergeSha, evidence.merge));
  if (githubReadback?.merged)
    addFact(delivery, "GitHub 回读", factWithEvent(["已合并", githubReadback.mergedAt].filter(Boolean).join(" · "), evidence.merge));
  else if (record.evidenceSource !== "live")
    addFact(delivery, "GitHub 回读", "本机缺少 GitHub 合并回读");
  byId("archive-source").textContent =
    record.historyUnavailable
      ? (eventCount != null
        ? `Temporal 确认此 Run 已终止，共 ${eventCount} 个事件。完整历史暂不可读。`
        : "Temporal 确认此 Run 已终止。完整历史暂不可读。")
      : record.registration
      ? `登记的运行共 ${eventCount} 个历史事件，其中 ${events.length} 条为工单与工作树重点事件。`
      : record.evidenceSource === "live"
      ? `旧版 Temporal 运行历史，共 ${eventCount ?? record.timeline.length} 个事件。`
      : record.evidenceSource === "history"
      ? `已核对全部 ${eventCount} 个 Temporal 历史事件。Orca 和 GitHub 记录单独标明来源。`
      : `此任务共有 ${eventCount} 个 Temporal 历史事件。本机缺少历史文件，可从索引回看 ${events.length} 个签收摘要。`;
  byId("timeline-clock").textContent =
    "时间 · " +
    Intl.DateTimeFormat().resolvedOptions().timeZone +
    "　/　间隔 · 距上一条已计时记录";
  byId("delivery-notice").textContent = "";
  byId("delivery-record").hidden = false;
  document.querySelector(".timeline-controls").hidden = false;
  for (const button of byId("pane-switch").querySelectorAll("button"))
    button.disabled = false;
  showPane("events");
}

function clockParts(time) {
  if (!time) return null;
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  const day = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-");
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(pad)
    .join(":");
  const fraction = time.match(/T\d{2}:\d{2}:\d{2}(\.\d{1,3})/i)?.[1] || "";
  return { day, clock: clock + fraction };
}

function intervalText(ms) {
  if (ms == null) return "—";
  if (ms > 0 && ms < 1) return "<1 ms";
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000)
    return (
      (ms / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 3 }) + " 秒"
    );
  const minutes = Math.floor(ms / 60000);
  return `${minutes} 分 ${Math.floor((ms % 60000) / 1000)} 秒`;
}

function statusBadge(presentation) {
  const badge = element("span");
  badge.className = "event-state";
  badge.dataset.tone = presentation.tone;
  const icon = element("span", presentation.icon);
  icon.setAttribute("aria-hidden", "true");
  badge.append(icon, element("span", presentation.status));
  return badge;
}

function eventName(row, heading) {
  heading.classList.add("event-name");
  const prefix = element(
    "span",
    [row.displayId, layerNames[row.layer]].filter(Boolean).join(" "),
  );
  prefix.className =
    "layer-tag " + (Object.hasOwn(layerNames, row.layer) ? row.layer : "");
  heading.replaceChildren(prefix, element("span", row.title));
  return heading;
}

function eventLink(row, filters) {
  const link = element("a");
  link.className = "timeline-link";
  link.dataset.event = row.key;
  link.href = pageUrl(record.workflowId, row.key, filters, record.runId);
  link.setAttribute("aria-controls", "event-detail");

  const name = eventName(row, element("strong"));
  const heading = element("span");
  heading.className = "event-title";
  heading.append(name, statusBadge(row.presentation));
  const description = element("span", row.presentation.description);
  description.className = "event-description";
  const meta = element("span");
  meta.className = "timeline-meta";
  const clock = clockParts(row.time);
  const stamp = element(clock ? "time" : "span", clock?.clock || "时间未记录");
  if (clock) {
    stamp.dateTime = row.time;
    stamp.title = row.time;
  }
  const gap = element("span", "间隔 " + intervalText(row.elapsedMs));
  gap.title = "距上一条已计时记录";
  meta.append(stamp, element("span", sourceNames[row.source]), gap);
  if (row.highlighted) meta.append(element("b", "签收重点"));
  link.append(heading, description, meta);
  return link;
}

// 按业务步骤归组：活动的调度行开新一轮；开始与结果行跟随当前同活动
// 组（中间隔着 GitHub 证据或引擎事务也算同一轮）；活动之间的行归上
// 一个活动；首个活动之前归「启动工作流」。
function groupTimelineByStep(rows) {
  const groups = [];
  let current = null;
  for (const row of rows) {
    const label = row.activityLabel || null;
    const role = row.activityRole || null;
    if (
      label &&
      (role === "scheduled" || !current || current.label !== label)
    ) {
      current = { label, rows: [] };
      groups.push(current);
    } else if (!label && !current) {
      current = { label: "启动工作流", rows: [] };
      groups.push(current);
    }
    current.rows.push(row);
  }
  const seen = new Map();
  for (const group of groups) {
    group.occurrence = (seen.get(group.label) ?? 0) + 1;
    seen.set(group.label, group.occurrence);
    const reversed = [...group.rows].reverse();
    const statusRow =
      reversed.find((r) => r.activityLabel === group.label) ??
      reversed.find((r) => !r.technical);
    group.status = statusRow?.presentation?.status || "";
  }
  return groups;
}

function updateControls(filters, shown) {
  renderedFilter = filters;
  byId("highlight-only").checked = filters.highlights;
  byId("step-grouping").checked = filters.grouped;
  byId("technical-rows").checked = filters.technical;
  for (const button of byId("layer-filters").querySelectorAll("button"))
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.layer === filters.layer),
    );
  for (const link of byId("delivery-list").querySelectorAll("a[data-workflow]"))
    link.href = pageUrl(link.dataset.workflow, null, filters);
  const total = record.timeline.length;
  byId("event-count").textContent =
    filters.layer === "all" && !filters.highlights
      ? `${total} 条记录 · ${record.events?.length ?? 0} 个签收重点`
      : `显示 ${shown} / ${total} 条记录`;
}

function renderGroupedTimeline(filters) {
  const grid = byId("delivery-events");
  grid.replaceChildren();
  rowLinks.clear();
  const deepLink = new URLSearchParams(location.search).get("event");
  const list = element("ol");
  list.className = "steps grouped";
  const groups = groupTimelineByStep(record.timeline);
  groups.forEach((group, index) => {
    const matching = group.rows.filter((row) => matchesFilters(row, filters));
    const hiddenTech = matching.filter((row) => row.technical).length;
    if (
      deepLink &&
      !expandedGroups.has(index) &&
      matching.some((row) => row.key === deepLink)
    )
      expandedGroups.add(index);
    const expanded = expandedGroups.has(index);
    const item = element("li");
    item.className = "step-group" + (expanded ? " open" : "");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "group-button";
    button.setAttribute("aria-expanded", String(expanded));
    const caret = element("span", expanded ? "▾" : "▸");
    caret.className = "group-caret";
    const number = element("span", String(index + 1).padStart(2, "0"));
    number.className = "step-number";
    const groupName = element("span", group.label);
    groupName.className = "group-name";
    const meta = element(
      "span",
      [
        group.status,
        group.occurrence > 1 ? `第 ${group.occurrence} 次` : null,
      ]
        .filter(Boolean)
        .join(" · ") || "—",
    );
    meta.className = "group-meta";
    const count = element(
      "span",
      matching.length - (filters.technical ? 0 : hiddenTech) + " 条",
    );
    count.className = "group-count";
    button.dataset.groupKey = String(index);
    button.append(caret, number, groupName, meta, count);
    button.addEventListener("click", () => {
      const restoreFocus = document.activeElement === button;
      if (expandedGroups.has(index)) expandedGroups.delete(index);
      else expandedGroups.add(index);
      renderTimeline(renderedFilter);
      if (restoreFocus)
        grid.querySelector('[data-group-key="' + index + '"]')?.focus({preventScroll: true});
    });
    item.append(button);
    list.append(item);
    if (expanded) {
      for (const row of matching) {
        if (row.technical && !filters.technical) continue;
        const rowItem = element("li");
        rowItem.className = "step";
        const link = eventLink(row, filters);
        rowItem.append(link);
        list.append(rowItem);
        rowLinks.set(row.key, link);
      }
      if (!filters.technical && hiddenTech) {
        const note = element(
          "li",
          `另有 ${hiddenTech} 条引擎内部调度，可用开关展开。`,
        );
        note.className = "empty-inline";
        list.append(note);
      }
    }
  });
  grid.append(list);
  updateControls(filters, rowLinks.size);
}

function renderTimeline(filters) {
  if (filters.grouped && !filters.highlights) {
    renderGroupedTimeline(filters);
    return;
  }
  const grid = byId("delivery-events");
  grid.replaceChildren();
  rowLinks.clear();
  let previousHeading;
  let group;
  for (const row of record.timeline) {
    if (!matchesFilters(row, filters)) continue;
    const heading = filters.highlights
      ? row.presentation.group || "其他签收重点"
      : clockParts(row.time)?.day || "时间未记录";
    if (heading !== previousHeading) {
      const title = element("h3", heading);
      title.className = "timeline-day";
      group = element("ol");
      group.setAttribute("aria-label", heading);
      grid.append(title, group);
      previousHeading = heading;
    }
    const item = element("li");
    const link = eventLink(row, filters);
    item.append(link);
    group.append(item);
    rowLinks.set(row.key, link);
  }
  updateControls(filters, rowLinks.size);
}

function showPane(pane) {
  byId("delivery-workspace").dataset.pane = pane;
  for (const button of byId("pane-switch").querySelectorAll("button"))
    button.setAttribute("aria-pressed", String(button.dataset.pane === pane));
}

// Keep the selected row visible for deep links, related events and browser history.
function revealRow(link) {
  const list = byId("delivery-events").parentElement;
  if (!list?.clientHeight) return;
  const area = list.getBoundingClientRect();
  const row = link.getBoundingClientRect();
  if (row.top < area.top) list.scrollTop += row.top - area.top;
  else if (row.bottom > area.bottom) list.scrollTop += row.bottom - area.bottom;
}

function factValue(key, value, filters) {
  if (key === "verificationStage" && value === "candidate") return "候选验证";
  if (key === "reason" && value === "review-round-limit-reached")
    return "发布前审查打回已达上限（review-round-limit-reached）";
  if (key === "checkUrl" || key === "verificationLog" || key === "url" || key === "ci")
    return githubLink(value) || String(value ?? "未记录");
  if (/^(?:[a-zA-Z]+EventId|eventId)$/.test(key)) {
    const target = record.timeline.find(
      (entry) => entry.eventId === Number(value),
    );
    if (target) {
      const link = element("a", "#" + value);
      link.dataset.event = target.key;
      link.href = pageUrl(
        record.workflowId,
        target.key,
        filtersForEvent(filters, target),
        record.runId,
      );
      return link;
    }
  }
  if (value == null || value === "") return "未记录";
  if (typeof value === "object")
    return element("pre", JSON.stringify(value, null, 2));
  return value;
}

function fieldList(fields, filters) {
  const list = element("dl");
  for (const [key, value] of Object.entries(fields || {}))
    addFact(list, fieldNames[key] || key, factValue(key, value, filters));
  return list;
}

function stepFacts(step, row, filters) {
  const section = element("section");
  section.append(element("h4", "流程步骤"));
  for (const [label, values] of [
    ["输入", step.input],
    ["判断或记录说明", step.decision || row.presentation.description],
    ["输出", step.output],
  ]) {
    section.append(element("h5", label));
    if (typeof values === "string") section.append(element("p", values));
    else if (values && Object.keys(values).length)
      section.append(fieldList(values, filters));
    else section.append(element("p", "此事件未单独记录"));
  }
  section.append(element("h5", "关联事件"));
  const refs = element("div");
  refs.className = "related-events";
  for (const id of step.relatedEventIds || []) {
    const value = factValue("eventId", id, filters);
    refs.append(value instanceof Node ? value : element("span", "#" + id));
  }
  if (!refs.childElementCount) refs.textContent = "此事件未单独记录";
  section.append(refs);
  return section;
}

async function renderSelection(openDetails = false, reveal = true) {
  const request = ++eventRequest;
  const params = new URLSearchParams(location.search);
  const key = params.get("event");
  const row = record.timeline.find((entry) => entry.key === key);
  const requested = readFilters(params);
  const filters = row ? filtersForEvent(requested, row) : requested;
  if (requested.layer !== filters.layer || requested.highlights !== filters.highlights || requested.technical !== filters.technical)
    history.replaceState(null, "", pageUrl(record.workflowId, key, filters, record.runId));
  if (renderedFilter?.layer !== filters.layer || renderedFilter?.highlights !== filters.highlights ||
      renderedFilter?.technical !== filters.technical || (row && !rowLinks.has(row.key)))
    renderTimeline(filters);
  const detail = byId("event-detail");
  const panel = byId("event-content");
  byId("delivery-events")
    .querySelector("a[aria-current]")
    ?.removeAttribute("aria-current");
  const notice = byId("timeline-notice");
  notice.textContent = "";
  byId("event-title").hidden = !row;
  byId("event-description").hidden = !row;
  byId("copy-event").hidden = !row;
  byId("copy-event").dataset.url = row
    ? pageUrl(record.workflowId, key, filters, record.runId).href
    : "";
  byId("copy-status").textContent = "";
  if (!row) {
    const missing = key != null;
    if (record.historyUnavailable) notice.textContent = "完整历史暂不可读，请刷新后重试。";
    else if (missing) notice.textContent = "此任务没有可回看的对应事件。";
    // 分组折叠时没有可见行链接属正常，按数据与筛选判断是否有可回看事件。
    else if (!record.timeline.some((row) => matchesFilters(row, filters)))
      notice.textContent = record.timeline.length
        ? "当前筛选条件下没有事件。"
        : "此任务没有可回看的时间线记录。";
    byId("event-heading").textContent = "";
    byId("detail-state").replaceChildren();
    byId("event-description").textContent = "";
    panel.textContent = missing || record.historyUnavailable
      ? notice.textContent
      : "从轨迹中选择事件，查看对应证据。";
    showPane("events");
    return;
  }
  const link = rowLinks.get(row.key);
  link?.setAttribute("aria-current", "true");
  if (reveal && link) revealRow(link);
  eventName(row, byId("event-heading"));
  byId("detail-state").replaceChildren(statusBadge(row.presentation));
  byId("event-description").textContent = row.presentation.description;
  byId("detail-scroll").parentElement.scrollTop = 0;
  panel.textContent = "正在读取事件…";
  if (openDetails) {
    showPane("details");
    if (byId("pane-switch").offsetWidth) detail.focus();
  }
  try {
    const data = await getJson(
      "/" +
        encodeURIComponent(record.workflowId) +
        "/events/" +
        encodeURIComponent(row.key) +
        "?runId=" + encodeURIComponent(record.runId),
    );
    if (request !== eventRequest) return;
    const facts = element("dl");
    addFact(facts, "验收环节", row.presentation.group);
    addFact(facts, "证据来源", sourceNames[data.source] || data.source);
    addFact(facts, "原件", data.evidenceFile);
    addFact(facts, "来源记录的时间", row.time || "时间未记录");
    addFact(facts, "事件类型", data.eventType);
    const evidence = element("section");
    evidence.append(element("h4", "事件证据"), facts);
    evidence.append(fieldList(data.fields, filters));
    const json = element("details");
    json.append(
      element("summary", "查看事件投影 JSON"),
      element("pre", JSON.stringify(data, null, 2)),
    );
    if (data.step) {
      byId("event-description").hidden = true;
      panel.replaceChildren(
        stepFacts(data.step, row, filters),
        evidence,
        json,
      );
    } else {
      panel.replaceChildren(evidence, json);
    }
  } catch (error) {
    if (request === eventRequest)
      panel.textContent = "事件读取失败 · " + error.message;
  }
}

function navigate(url, openDetails, reveal = true) {
  if (url.href !== location.href) history.pushState(null, "", url.href);
  renderSelection(openDetails, reveal);
}

document.querySelector(".delivery-shell").addEventListener("click", (event) => {
  const link = event.target.closest("a[data-event]");
  if (
    !link ||
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey
  )
    return;
  event.preventDefault();
  navigate(new URL(link.href), true, !link.classList.contains("timeline-link"));
});
function changeFilters(filters) {
  const key = new URLSearchParams(location.search).get("event");
  const current = record.timeline.find((row) => row.key === key);
  const selected = current && matchesFilters(current, filters) ? current.key : null;
  navigate(pageUrl(record.workflowId, selected, filters, record.runId), false);
}
byId("highlight-only").addEventListener("change", (event) => {
  changeFilters({ ...renderedFilter, highlights: event.target.checked });
});
byId("step-grouping").addEventListener("change", (event) => {
  expandedGroups.clear();
  changeFilters({ ...renderedFilter, grouped: event.target.checked });
});
byId("technical-rows").addEventListener("change", (event) => {
  changeFilters({ ...renderedFilter, technical: event.target.checked });
});
byId("layer-filters").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-layer]");
  if (button && button.dataset.layer !== renderedFilter.layer)
    changeFilters({ ...renderedFilter, layer: button.dataset.layer });
});
window.addEventListener("popstate", () => {
  const params = new URLSearchParams(location.search);
  if ((params.get("repo") ?? "") !== (selectedRepository ?? "") || !record ||
      params.get("delivery") !== record.workflowId ||
      ((params.get("runId") || selectedSummary?.runId) !== record.runId)) {
    loadDelivery().catch(showLoadError);
  } else {
    renderSelection(params.has("event"));
  }
});
byId("pane-switch").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-pane]");
  if (!button || button.disabled) return;
  showPane(button.dataset.pane);
  if (button.dataset.pane === "events") {
    const link = rowLinks.get(
      new URLSearchParams(location.search).get("event"),
    );
    if (link) revealRow(link);
  }
});
byId("copy-event").addEventListener("click", async () => {
  const url = byId("copy-event").dataset.url;
  const status = byId("copy-status");
  try {
    await navigator.clipboard.writeText(url);
    if (url === byId("copy-event").dataset.url)
      status.textContent = "已复制链接";
  } catch {
    if (url !== byId("copy-event").dataset.url) return;
    const field = element("input");
    field.readOnly = true;
    field.setAttribute("aria-label", "选中后复制事件链接");
    field.value = url;
    status.replaceChildren(field);
    field.select();
  }
});

byId("delivery-run").addEventListener("change", (event) => {
  const params = new URLSearchParams(location.search);
  const url = pageUrl(record.workflowId, null, readFilters(params), event.target.value);
  history.pushState(null, "", url);
  loadDelivery().catch(showLoadError);
});

byId("delivery-project").addEventListener("change", (event) => {
  const url = new URL(location.href);
  if (event.target.value) url.searchParams.set("repo", event.target.value);
  else url.searchParams.delete("repo");
  history.pushState(null, "", url);
  loadDelivery().catch(showLoadError);
});

byId("refresh-deliveries").addEventListener("click", () => {
  const url = new URL(location.href);
  url.searchParams.delete("runId");
  url.searchParams.delete("event");
  history.replaceState(null, "", url);
  expandedGroups.clear();
  loadDelivery().catch(showLoadError);
});

function showLoadError(error) {
  byId("refresh-deliveries").disabled = false;
  byId("delivery-notice").textContent = "交付记录读取失败 · " + error.message;
}

function taskSummary(row, status) {
  const hasPhase = Object.hasOwn(row, "phase");
  const statusLabel = phaseText(row.phase) || row.phase ||
    (hasPhase && row.phase == null && row.evidenceSource === "live"
      ? liveFallbackPhase(row, status)
      : (row.registration && status === "RUNNING" ? "工单登记中" : executionNames[status]));
  return [
    row.repository,
    row.issue && `Issue #${row.issue}`,
    row.capabilities?.includes("read-only-workspace") && "只读验收",
    row.sliceCollection && "双切片父任务",
    row.slicePrDelivery && publicationMode[row.mode],
    row.slicePrChild && "发布子任务",
    row.pr && "PR #" + row.pr.split("/").at(-1),
    statusLabel,
  ].filter(Boolean).join(" · ");
}

// 未装配项目接入插件时没有这条路由，交付浏览照常可用。
async function readRegistered() {
  try {
    const response = await fetch("/xieshu/projects/api/repositories");
    if (response.status === 404) return { repositories: [] };
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "读取失败");
    if (!Array.isArray(result) || !result.every((repo) => typeof repo === "string"))
      throw new Error("仓库名单格式不正确");
    return { repositories: result };
  } catch (error) {
    return { repositories: [], notice: "项目接入名单读取失败 · " + error.message };
  }
}

// 选项合并项目接入登记与交付记录中的仓库；链接里的仓库两处都没有时仍保留为选项。
function renderProjectSelector(repositories, requested) {
  // 两处来源已由服务核对，只有链接里的仓库需要先按登记入口的格式规则核对。
  const candidates = repositoryFormat.test(requested ?? "")
    ? [...repositories, requested]
    : repositories;
  const options = new Map();
  for (const repository of candidates) {
    const key = repositoryKey(repository);
    if (key && !options.has(key)) options.set(key, repository);
  }
  const selected = options.get(repositoryKey(requested)) ?? null;
  const selector = byId("delivery-project");
  const all = element("option", "全部项目");
  all.value = "";
  selector.replaceChildren(all);
  for (const [, name] of [...options].sort())
    selector.append(Object.assign(element("option", name), { value: name }));
  selector.value = selected ?? "";
  byId("project-selector").hidden = !options.size;
  return selected;
}

async function loadDelivery() {
  const request = ++deliveryRequest;
  ++eventRequest;
  record = null;
  renderedFilter = null;
  expandedGroups.clear();
  rowLinks.clear();
  for (const id of ["delivery-record", "event-title", "event-description", "copy-event"]) byId(id).hidden = true;
  for (const id of ["archive-source", "timeline-clock", "delivery-events", "event-count", "timeline-notice", "event-content", "detail-state", "copy-status"])
    byId(id).replaceChildren();
  document.querySelector(".timeline-controls").hidden = true;
  for (const button of byId("pane-switch").querySelectorAll("button")) button.disabled = button.dataset.pane !== "tasks";
  showPane("tasks");
  byId("delivery-notice").textContent = "正在读取交付记录…";
  byId("refresh-deliveries").disabled = true;
  const [response, registered] = await Promise.all([
    getJson("?withStatus=1"),
    readRegistered(),
  ]);
  if (request !== deliveryRequest) return;
  const { deliveries: list, liveStatus } = response;
  const params = new URLSearchParams(location.search);
  const url = new URL(location.href);
  selectedRepository = renderProjectSelector(
    [...registered.repositories, ...list.map((row) => row.repository)],
    params.get("repo"),
  );
  const visible = selectedRepository
    ? list.filter((row) => repositoryKey(row.repository) === repositoryKey(selectedRepository))
    : list;
  // 换到别的项目后，原任务的 Run 和事件一并清空。
  const previous = list.find((row) => row.workflowId === params.get("delivery"));
  if (previous && !visible.includes(previous))
    for (const key of ["delivery", "runId", "event"]) {
      params.delete(key);
      url.searchParams.delete(key);
    }
  if (selectedRepository) url.searchParams.set("repo", selectedRepository);
  else url.searchParams.delete("repo");
  const id = params.get("delivery") ?? visible[0]?.workflowId;
  if (id && !params.has("delivery")) url.searchParams.set("delivery", id);
  if (url.href !== location.href) history.replaceState(null, "", url.href);
  selectedSummary = list.find((row) => row.workflowId === id);
  const listNode = byId("delivery-list");
  listNode.replaceChildren();
  for (const row of visible) {
    const item = element("li");
    const link = element("a");
    link.dataset.workflow = row.workflowId;
    link.href = pageUrl(row.workflowId, null, readFilters(params));
    if (row.workflowId === id) link.setAttribute("aria-current", "page");
    link.append(element("strong", row.workflowId));
    const summary = element("span", taskSummary(row, row.status));
    summary.dataset.summary = "";
    link.append(summary);
    item.append(link);
    listNode.append(item);
  }
  const sourceNotice = [
    liveStatus?.status === "offline"
      ? "在线交付暂不可用" + (liveStatus.message ? " · " + liveStatus.message : "")
      : liveStatus?.status === "disabled" ? "未配置在线交付观察" : "",
    registered.notice,
  ].filter(Boolean).join(" · ");
  if (!visible.length) {
    byId("delivery-notice").textContent = selectedRepository
      ? [sourceNotice, "该项目暂无交付记录"].filter(Boolean).join(" · ")
      : sourceNotice || "暂无真实交付记录。";
    byId("delivery-record").hidden = true;
    byId("refresh-deliveries").disabled = false;
    return;
  }
  if (!visible.some((row) => row.workflowId === id)) {
    byId("delivery-notice").textContent =
      [sourceNotice, "找不到此任务的交付记录。请从任务列表中选择。"].filter(Boolean).join(" · ");
    byId("delivery-record").hidden = true;
    byId("refresh-deliveries").disabled = false;
    return;
  }
  const runId = params.get("runId");
  const result = await getJson("/" + encodeURIComponent(id) +
    (runId ? "?runId=" + encodeURIComponent(runId) : ""));
  if (request !== deliveryRequest) return;
  record = result;
  renderRecord();
  if (record.runId === selectedSummary.runId) {
    const summary = listNode.querySelector('a[aria-current] [data-summary]');
    if (summary) summary.textContent = taskSummary(record, selectedSummary.status);
  }
  byId("delivery-notice").textContent = sourceNotice;
  byId("refresh-deliveries").disabled = false;
  await renderSelection(params.has("event"));
}

loadDelivery().catch(showLoadError);
