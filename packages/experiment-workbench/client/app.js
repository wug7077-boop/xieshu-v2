"use strict";
const $ = (id) => document.getElementById(id);
const state = {
  runs: [],
  key: null,
  data: null,
  scenario: null,
  selection: null,
  detailMode: "human",
  request: 0,
  eventRequest: 0,
  compareKey: "",
  compareData: null,
  compareError: null,
  layersReady: null,
  compareRequest: 0,
  layerRequest: 0,
  layers: {},
  layerFilter: "all",
  showTechnical: false,
  groupMode: true,
  expanded: {},
};
const initialParams = new URLSearchParams(location.search);
const initialSelection = {
  run: initialParams.get("run"),
  scenario: initialParams.get("scenario"),
  layer: initialParams.get("layer"),
  view: initialParams.get("view"),
  pending: true,
};
function syncUrl() {
  const url = new URL(location.href);
  if (state.key != null) url.searchParams.set("run", state.key);
  else url.searchParams.delete("run");
  if (state.scenario) url.searchParams.set("scenario", state.scenario);
  else url.searchParams.delete("scenario");
  url.searchParams.set("layer", state.layerFilter);
  url.searchParams.set("view", state.groupMode ? "grouped" : "flat");
  history.replaceState(history.state, "", url);
}
function updateLayerButtons() {
  for (const button of $("layer-filters").querySelectorAll("button"))
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.layer === state.layerFilter),
    );
}
const labels = {
  "candidate-scope": "核对候选范围", "candidate-publish-reconciliation": "沿原键只读核对发布",
  "verification-rerun": "请求合并前重测", "verified-rerun": "核对合并前重测", "issue-conversation": "接入任务对话",
  "reconcile-required": "外写结果待核对", "read-unavailable": "暂时无法读取", "reject-to-author": "退回作者",
  "block-for-human": "等待人工处理", pass: "通过", wait: "待定", observed: "已读取",
  "slice-collection-start": "发起双切片父任务", "slice-dispatched": "绑定切片会话",
  "rejected": "已拒绝", "slice-candidate-accepted": "候选通过核对", "slice-candidate-rejected": "拒绝错归属回报",
  "slice-candidate-scope-rejected": "拒绝越界候选", "slice-candidate-duplicate": "拒绝重复回报", "slice-worker-resumed": "接回原父 Run", "duplicate-report": "已识别重复回报",
  "slice-collection-completed": "两个切片收齐", "ready-for-integration": "待整合",
  "slice-pr-start": "发起切片 PR 交付", "slice-pr-integrated": "生成整合候选", "slice-pr-child-start": "启动交付子任务",
  "slice-pr-published": "发布 PR", "slice-pr-checked": "确认同一候选的 CI", "slice-pr-invalid-approval": "拒绝错绑批准",
  "slice-pr-approved": "接受指定 SHA 的批准", "slice-pr-merged": "回读合并结果", "slice-pr-completed": "收齐合并回执",
  "prepared": "已准备",
  "initial-push": "首次推送候选分支",
  "initial-push-reconciliation": "只读核对首次推送",
  "initial-push-worker-replay": "重启 Worker 核对首次推送",
  "approved-ci-worker-replay": "重启 Worker 继续合并前 CI 复核",
  "ci-pending-before-merge": "发起合并前 CI 待定",
  "ci-pending": "CI 待定",
  "known-pr-readback-worker-replay": "重启 Worker 核对已创建的 PR",
  "created-publication-confirmation": "按编号只读核对新 PR",
  "confirming-created-pr": "核对已创建的 PR",
  "created-pending-readback": "已创建，待核对详情",
  "awaiting-initial-push-reconciliation": "等待核对首次推送",
  "pushing-initial-candidate": "正在准备首个候选分支",
  "awaiting-remote-read": "等待远端读取恢复",
  "awaiting-base-sync": "等待同步最新主线",
  "creating-initial-pr": "发布首个 PR",
  "branch-ready": "候选分支已就绪",
  "resumed-same-run": "同一 Run 已恢复",
  "sent": "已发送",
  "resumed": "已接续",
  "candidate-read": "读取候选",
  "candidate-publish": "发布候选",
  "ci-check": "CI 检查",
  "feedback-delivery": "反馈交付",
  "feedback-reconciliation": "核对反馈回执",
  "publication-reconciliation": "核对原 PR 的发布结果",
  "initial-publication-reconciliation": "核对首次 PR 创建回执",
  "initial-publication-worker-replay": "重启 Worker 找回首个 PR",
  "awaiting-publication-reconciliation": "等待核对返修发布",
  "awaiting-initial-publication-reconciliation": "等待找回首个 PR",
  "workflow-task-failed": "工作流任务失败",
  "run-still-running": "取证时 Run 仍在运行",
  "merge-reconciliation": "只读核对合并回执",
  "awaiting-merge-reconciliation": "等待核对合并回执",
  conflict: "证据冲突",
  confirmed: "已核对回执",
  pending: "待定",
  "create-receipt-lost": "创建回执丢失",
  "candidate-observed": "已观察到候选",
  published: "已发布",
  "ci-failed": "CI 失败",
  "activity-failed": "活动失败",
  "ci-passed": "CI 通过",
  approved: "已批准",
  accepted: "已接受",
  "approval-request": "请求审批",
  "approval-update": "审批更新",
  merge: "合并",
  merged: "已合并",
  merging: "合并中",
  "checking-ci": "检查 CI",
  "awaiting-approval": "等待批准",
  "awaiting-review-risk-decision": "审查超限待人工裁决",
  "review-round-limit-reached": "发布前审查打回已达上限",
  "review-circuit-breaker": "发布前审查停损熔断",
  "review-risk-acceptance": "审查风险接受放行",
  workflow: "工作流",
  "workflow-completed": "流程结束",
  "reconciliation-required": "等待人工核对",
  "repair-budget-exhausted": "返修次数用尽",
  stale: "已过期",
  "final-state": "最终状态",
  "writer-unsupported": "该版本尚无写入权入口", "writer-independent": "分别申请独立工作树", "both-held": "两棵树各有持有者",
  "writer-race-granted": "胜方取得写入权", "writer-race-denied": "拒绝竞争者", "writer-held": "已取得写入权",
  "writer-pending": "原会话待核对", "writer-resume": "重启接回原会话", "writer-resumed": "已恢复持有", "writer-resume-denied": "重启后复核写入权",
  "writer-busy": "已被占用", "writer-invalid-release": "核对释放身份", "writer-denied": "拒绝释放",
  "writer-release": "原持有者释放", "writer-released": "已释放", "writer-successor": "新持有者接管",
  "writer-transferred": "写入权已移交", "writer-stale-release": "回读旧释放请求", "writer-protected": "保留新持有者",
  unsupported: "该版本尚无工单入口",
  "issue-intake": "从工单发起任务",
  "issue-workspace-plan": "登记创建操作",
  "issue-workspace-launch": "创建工作树",
  "issue-workspace-recovery": "回读原工作树",
  "issue-delivery-start": "接回原交付任务",
  registered: "已登记",
  planned: "已记录计划",
  "receipt-lost": "回执丢失",
  bound: "已绑定",
  passed: "通过",
  failed: "失败",
  same: "业务一致",
  changed: "业务有变化",
  local: "本地",
  archive: "归档",
};
const name = (value) => Object.hasOwn(labels, value) ? labels[value] : window.scenarioInfo(value)?.name ?? String(value ?? "—");
const el = (tag, cls, value) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (value !== undefined) n.textContent = value;
  return n;
};
const replace = (node, ...children) => node.replaceChildren(...children);
const short = (value) => (value ? String(value).slice(0, 8) : "—");
const mergeSubject = /^Merge pull request #(\d+)\b/;
function versionName(sha, subject) {
  if (typeof subject === "string" && subject) {
    const merge = subject.match(mergeSubject);
    return merge ? `PR #${merge[1]} 合并` : subject;
  }
  return short(sha);
}
function versionTitle(sha, subject) {
  return [subject, sha].filter(Boolean).join(" · ") || "—";
}
const differenceKeys = { stage: "环节", outcome: "结果", iteration: "第几轮", phase: "阶段", verdict: "试验结果", errorKind: "失败类型" };
function differenceText(val) {
  if (val == null) return "无对应记录";
  return Object.entries(val)
    .map(([key, value]) => {
      const label = differenceKeys[key] || key;
      if (value == null) return `${label}：—`;
      if (key === "iteration" && Number.isInteger(value))
        return `${label}：第 ${value} 轮`;
      if (typeof value === "object") return `${label}：${JSON.stringify(value)}`;
      return `${label}：${name(value)}`;
    })
    .join(" · ");
}
const date = (value) => {
  const d = new Date(value);
  return value && !isNaN(d)
    ? d.toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : "时间未知";
};
const code = (value) => el("code", "", value == null ? "—" : String(value));
async function get(path) {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) {
    const error = new Error(`请求失败（${res.status}）`);
    error.status = res.status;
    throw error;
  }
  return res.json();
}
function message(text, kind = "") {
  $("notice").className = "notice " + kind;
  $("notice").textContent = text;
}
function setMain(text) {
  $("main-state").hidden = false;
  $("main-state").textContent = text;
  $("content").hidden = true;
}
function renderRuns() {
  $("run-count").textContent = state.runs.length;
  const nodes = state.runs.map((run, i) => {
    const b = el("button", "run" + (run.key === state.key ? " active" : ""));
    b.type = "button";
    if (run.key === state.key) b.setAttribute("aria-current", "true");
    const top = el("div", "run-top");
    top.append(
      el("span", "run-index", `轮次 ${state.runs.length - i}`),
      el("span", "run-source", name(run.source)),
    );
    const title = el(
      "strong",
      "run-id",
      `${date(run.startedAt)} · ${versionName(run.candidate, run.candidateSubject)}`,
    );
    title.title = [run.id || run.key, versionTitle(run.candidate, run.candidateSubject)].join(" · ");
    const meta = el("div", "run-meta");
    meta.append(el("span", "status-dot"), el("span", "", name(run.status)));
    const revisions = el(
      "div",
      "run-revisions",
      `${versionName(run.base, run.baseSubject)} → ${versionName(run.candidate, run.candidateSubject)}`,
    );
    revisions.title = `${versionTitle(run.base, run.baseSubject)} → ${versionTitle(run.candidate, run.candidateSubject)}`;
    b.append(top, title, meta, revisions);
    b.addEventListener("click", () => {
      initialSelection.pending = false;
      selectRun(run.key);
    });
    return b;
  });
  replace(
    $("runs"),
    ...(nodes.length ? nodes : [el("p", "empty-sidebar", "暂无实验轮次")]),
  );
}
async function loadRuns(preferredRunId = null) {
  const token = ++state.request;
  $("refresh").disabled = true;
  message("");
  try {
    const data = await get("api/runs");
    if (token !== state.request) return;
    state.runs = Array.isArray(data.runs) ? data.runs : [];
    if (Array.isArray(data.warnings) && data.warnings.length)
      message(
        "部分数据未能读取：" +
          data.warnings
            .map((w) => (typeof w === "string" ? w : JSON.stringify(w)))
            .join("；"),
        "warning",
      );
    if (!state.runs.length) {
      state.key = null;
      renderRuns();
      setMain(document.body?.hasAttribute?.("data-observe-only")
        ? "暂无可回读的试验轮次。请核对试验归档后刷新。"
        : "暂无实验轮次。运行一次实验后，点击刷新查看。");
      return;
    }
    const preferred =
      preferredRunId && state.runs.find((r) => r.id === preferredRunId);
    const initial = initialSelection.pending;
    const fromUrl =
      initial && state.runs.find((r) => r.key === initialSelection.run);
    const requestedKey = initial ? initialSelection.run : state.key;
    if (!preferred && requestedKey && !state.runs.some(run => run.key === requestedKey)) {
      state.key = requestedKey;
      state.data = null;
      renderRuns();
      setMain("当前清单中未找到指定试验轮次。请刷新归档或从列表选择其他轮次。");
      return;
    }
    const key =
      preferred?.key ||
      fromUrl?.key ||
      (state.runs.some((r) => r.key === state.key)
        ? state.key
        : state.runs[0].key);
    const scenario = initial
      ? initialSelection.scenario
      : key === state.key
        ? state.scenario
        : null;
    if (initial) {
      state.layerFilter = ["all", "pattern", "domain", "engine"].includes(
        initialSelection.layer,
      )
        ? initialSelection.layer
        : "all";
      state.groupMode = initialSelection.view !== "flat";
      const grouping = $("grouping");
      if (grouping) grouping.checked = state.groupMode;
      updateLayerButtons();
      initialSelection.pending = false;
    }
    await selectRun(key, scenario);
  } catch (error) {
    if (token === state.request) {
      state.runs = [];
      state.key = null;
      renderRuns();
      setMain("无法加载实验轮次：" + error.message + "。请检查服务后重试。");
    }
  } finally {
    $("refresh").disabled = false;
  }
}
async function selectRun(key, requestedScenario = null) {
  state.key = key;
  ++state.compareRequest;
  ++state.layerRequest;
  state.layers = {};
  state.expanded = {};
  state.data = null;
  state.selection = null;
  const token = ++state.request;
  ++state.eventRequest;
  renderRuns();
  setMain("正在加载轮次详情…");
  try {
    const data = await get("api/runs/" + encodeURIComponent(key));
    if (token !== state.request) return;
    state.data = data;
    state.compareKey = "";
    state.compareData = null;
    state.compareError = null;
    const m = data.manifest || {};
    const scenarios = scenarioNames(m);
    if (requestedScenario && !scenarios.includes(requestedScenario)) {
      message("所选轮次没有链接指定的场景。页面已按本轮记录重新选取场景。", "warning");
    }
    state.scenario =
      (scenarios.includes(requestedScenario) && requestedScenario) ||
      scenarios.find((s) => m.comparisons?.[s]?.status === "changed") ||
      scenarios[0] ||
      null;
    syncUrl();
    $("main-state").hidden = true;
    $("content").hidden = false;
    render();
    loadLayers();
  } catch (error) {
    if (token === state.request)
      setMain(
        "无法加载轮次详情：" + error.message + "。请重试或选择其他轮次。",
      );
  }
}
function scenarioNames(m) {
  const keys = [...new Set([
    ...Object.keys(m.sides?.base?.scenarios || {}),
    ...Object.keys(m.sides?.candidate?.scenarios || {}),
    ...Object.keys(m.comparisons || {}),
  ])];
  return keys.sort((a, b) =>
    (window.scenarioInfo(a)?.id ?? "~" + a).localeCompare(window.scenarioInfo(b)?.id ?? "~" + b),
  );
}
function render() {
  renderHeader();
  renderCompareControl();
  renderScenarios();
  renderComparison();
  renderTimelines();
  renderDetail();
}
function renderCompareControl() {
  const select = $("compare-run");
  const options = [new Option("本次基线", "")];
  state.runs
    .filter((r) => r.key !== state.key)
    .forEach((r) => {
      const option = new Option(
        `${date(r.startedAt)} · ${versionName(r.candidate, r.candidateSubject)} · ${name(r.source)}`,
        r.key,
      );
      option.title = [r.id || r.key, versionTitle(r.candidate, r.candidateSubject)].join(" · ");
      options.push(option);
    });
  replace(select, ...options);
  select.value = state.compareKey;
}
async function loadComparison() {
  const token = ++state.compareRequest;
  state.compareData = null;
  state.compareError = null;
  renderScenarios();
  renderComparison();
  if (!state.compareKey) return;
  try {
    const data = await get(["api/compare", state.compareKey, state.key]
      .map((part, i) => i ? encodeURIComponent(part) : part).join("/"));
    if (token !== state.compareRequest) return;
    state.compareData = data.scenarios;
  } catch (error) {
    if (token !== state.compareRequest) return;
    state.compareError = error.message;
  }
  renderScenarios();
  renderComparison();
  renderTimelines();
}
$("compare-run").addEventListener("change", (e) => {
  state.compareKey = e.target.value;
  ++state.layerRequest;
  state.layers = {};
  state.expanded = {};
  loadComparison();
  loadLayers();
});
function renderHeader() {
  const m = state.data.manifest || {};
  const row = state.runs.find((r) => r.key === state.key) || {};
  const candidateSha = m.revisions?.candidate || m.sides?.candidate?.commit;
  const head = el("div", "run-header");
  const left = el("div");
  left.append(
    el(
      "h2",
      "",
      `${date(m.startedAt)} · ${versionName(candidateSha, row.candidateSubject)}`,
    ),
    el(
      "p",
      "header-meta",
      [name(state.data.source) + "记录", name(m.status), m.workflow].filter(Boolean).join(" · "),
    ),
  );
  left.querySelector("h2").title = [m.id || state.key, versionTitle(candidateSha, row.candidateSubject)].join(" · ");
  const pair = el("div", "revision-pair");
  for (const [key, title] of [
    ["base", "基准版本"],
    ["candidate", "候选版本"],
  ]) {
    const sha = m.revisions?.[key] || m.sides?.[key]?.commit;
    const subject = key === "base" ? row.baseSubject : row.candidateSubject;
    const item = el("div", "revision");
    item.append(
      el("span", "", title),
      el("strong", "revision-name", versionName(sha, subject)),
      code(short(sha)),
    );
    item.title = versionTitle(sha, subject);
    pair.append(item);
    if (key === "base") pair.append(el("span", "arrow", "→"));
  }
  head.append(left, pair);
  replace($("run-header"), head);
}
function scenarioPair(key) {
  const record = (map) => map && Object.hasOwn(map, key) ? map[key] : null;
  if (state.compareKey) return record(state.compareData) || {};
  const m = state.data.manifest;
  return {
    previous: record(m.sides?.base?.scenarios),
    current: record(m.sides?.candidate?.scenarios),
    comparison: record(m.comparisons),
  };
}
function selectScenario(key) {
  if (key === state.scenario) return;
  state.scenario = key;
  state.expanded = {};
  syncUrl();
  renderScenarios();
  loadLayers();
}
function renderScenarios() {
  const {manifest} = state.data;
  const keys = scenarioNames(manifest);
  const pending = state.compareKey && !state.compareData;
  const rows = keys.map((key) => {
    const row = {key, selected: key === state.scenario, workflow: manifest.workflow, behavior: state.data.scenarioBehaviors?.[key]};
    if (pending) {
      const label = state.compareError ? "读取失败" : "加载中";
      return {...row, resultLabel: label, differenceLabel: label};
    }
    const {previous, current, comparison} = scenarioPair(key);
    const verdict = (p) => p ? name(p.verdict ?? "未记录") : "无记录";
    const both = previous?.verdict && previous.verdict === current?.verdict;
    const resultLabel = both ? "两侧" + verdict(current)
      : (state.compareKey ? "对照" : "基准") + verdict(previous) + " · 候选" + verdict(current);
    let resultKind = "";
    if (previous?.verdict === "failed" || current?.verdict === "failed") resultKind = "failed";
    else if (both && current.verdict === "passed") resultKind = "passed";
    return {...row, resultLabel, resultKind, ...window.scenarioDifference(comparison)};
  });
  $("scenario-count").textContent = keys.length;
  const info = window.scenarioInfo(state.scenario, manifest.workflow, state.data.scenarioBehaviors?.[state.scenario]);
  $("timeline-scenario").textContent = info ? info.id + " " + info.name : state.scenario || "";
  const list = $("scenarios");
  const activeLabel = list.contains(document.activeElement) && document.activeElement.getAttribute("aria-label");
  window.renderScenarioList(list, rows, {onSelect: selectScenario, onJump: jumpToDifference});
  if (activeLabel) {
    const replacement = [...list.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === activeLabel);
    replacement?.focus({preventScroll: true});
  }
}
function differenceRow(side) {
  const step = sideSteps(side)?.[differenceIndex()];
  return window.scenarioEventIndex(step, state.layers[side]?.data?.rows);
}
async function jumpToDifference(key) {
  selectScenario(key);
  const token = state.layerRequest;
  const eventRequest = state.eventRequest;
  await state.layersReady;
  if (token !== state.layerRequest || eventRequest !== state.eventRequest || key !== state.scenario) return;
  let target;
  for (const side of ["base", "candidate"]) {
    const index = differenceRow(side);
    if (index < 0) continue;
    expandGroupOf(side, index);
    revealStep(state.layers[side].data.rows[index]);
    target = {side, index};
  }
  if (target) {
    selectStep(target.side, target.index, true);
  } else {
    const comparison = $("comparison");
    comparison.tabIndex = -1;
    comparison.focus({preventScroll: true});
    comparison.scrollIntoView({block: "center"});
  }
}
function renderComparison() {
  if (state.compareKey && !state.compareData) {
    replace($("comparison"), el("div", state.compareError ? "notice warning" : "state",
      state.compareError ? "无法加载跨轮对比：" + state.compareError : "正在加载跨轮对比…"));
    return;
  }
  const {previous, current, comparison: c} = scenarioPair(state.scenario);
  const d = c?.firstDifference;
  const {finalState} = window.scenarioDifference(c);
  const box = el(
    "div",
    "difference " + (c?.status === "changed" ? "is-changed" : ""),
  );
  const intro = el("div", "difference-intro");
  intro.append(
    el("span", "difference-icon", d ? "↗" : c?.status === "same" ? "✓" : "·"),
    el("div", "difference-label", d ? "首处分叉" : "对比结果"),
  );
  box.append(intro);
  const body = el("div", "difference-body");
  if (d) {
    body.append(
      el(
        "strong",
        "",
        finalState
          ? "最终状态出现差异"
          : `第 ${Number.isInteger(d.index) ? d.index + 1 : "—"} 步出现差异`,
      ),
    );
    const vals = el("div", "difference-values");
    for (const [side, label, val] of [
      ["base", state.compareKey ? "对照轮候选" : "基准", d.previous],
      ["candidate", state.compareKey ? "当前轮候选" : "候选", d.current],
    ]) {
      const v = el("div");
      v.append(el("span", "", label), code(differenceText(val)));
      if (val && !finalState) {
        const index = differenceRow(side);
        const row = state.layers[side]?.data?.rows?.[index];
        if (row) {
          const link = el("button", "scenario-difference-link", "查看事件 " + evidenceId(row.eventId));
          link.type = "button";
          link.addEventListener("click", () => {
            revealStep(row);
            selectStep(side, index);
          });
          v.append(link);
        } else if (!state.layers[side]?.loading) {
          v.append(el("small", "", "未找到对应事件"));
        }
      }
      vals.append(v);
    }
    body.append(vals);
  } else {
    body.append(
      el(
        "strong",
        "",
        c?.status === "same"
          ? "业务步骤及终态一致"
          : c?.status === "changed"
            ? "检测到变化，未提供首处分叉"
            : c?.status === "incomparable" ? "不可比较" : "暂无对比结果",
      ),
    );
    body.append(
      el(
        "small",
        "",
        c?.status === "same"
          ? "本次比较未发现业务步骤或终态差异，执行细节可在下方并排查看。"
          : !previous || !current ? "至少一侧缺少此场景记录。"
          : "选择其他场景或查看下方步骤。",
      ),
    );
  }
  box.append(body);
  replace($("comparison"), box);
}
const layerNames = { pattern: "模式层", domain: "领域层", engine: "引擎层" };
const unknownStatus = { status: "未记录", icon: "·", tone: "neutral" };
function sideTarget(side) {
  return side === "base" && state.compareKey
    ? { key: state.compareKey, side: "candidate" }
    : { key: state.key, side: state.compareKey ? "candidate" : side };
}
function loadLayers() {
  state.layersReady = readLayers();
}
async function readLayers() {
  const token = ++state.layerRequest;
  ++state.eventRequest;
  state.selection = null;
  state.layers = { base: { loading: true }, candidate: { loading: true } };
  renderComparison();
  renderTimelines();
  renderDetail();
  if (!state.scenario) {
    state.layers = {};
    state.expanded = {};
    renderTimelines();
    return;
  }
  const scenario = state.scenario;
  await Promise.all(
    ["base", "candidate"].map(async (side) => {
      if (missingSide(side)) {
        state.layers[side] = {};
        renderTimelines();
        renderComparison();
        return;
      }
      const target = sideTarget(side);
      try {
        const result = await get(
          ["api/runs", target.key, "layers", target.side, scenario]
            .map((part, i) => (i ? encodeURIComponent(part) : part))
            .join("/"),
        );
        if (token !== state.layerRequest) return;
        state.layers[side] = { data: result };
      } catch (error) {
        if (token !== state.layerRequest) return;
        state.layers[side] = { error: error.message };
      }
      renderComparison();
      renderTimelines();
    }),
  );
}
function evidenceId(id) {
  if (id == null) return "—";
  if (String(id).startsWith("ledger-")) return "账本 #" + id.slice(7);
  if (String(id).startsWith("transport-")) return "传输 #" + id.slice(10);
  if (String(id).startsWith("cli-")) return "CLI #" + id.slice(4);
  if (String(id).startsWith("approval-")) return "批准调用 #" + id.slice(9);
  if (String(id).startsWith("collection-")) return "候选归集 #" + id.slice(11);
  const child = /^child-(\d+)-(\d+)$/.exec(id);
  if (child) return "交付 " + child[1] + " · #" + child[2];
  return "#" + id;
}

function evidenceLabel(row, coverage) {
  if (row.evidence === "slice-collection") return coverage === "cli" ? "实际 CLI 调用" : "同一父 Workflow 的 Temporal 历史";
  if (row.evidence === "slice-pr-delivery") {
    if (/^(cli|approval)-/.test(String(row.eventId))) return "实际 CLI 调用";
    return String(row.eventId).startsWith("child-") ? "交付子 Run 的 Temporal 历史" : "发布父 Run 的 Temporal 历史";
  }
  if (row.evidence === "writer-ledger") return "Git 仓库共享 SQLite 写入账本";
  if (row.evidence === "writer-cli") return "实际 CLI 调用";
  if (row.evidence === "intake") return "Temporal 历史与试验传输账本";
  if (row.evidence === "cli") return "实际 CLI 调用与传输账本";
  if (row.evidence === "adapter") return "实际执行的适配器/规则 · 外部响应模拟";
  if (row.evidence === "scenario")
    return row.stage === "workflow-task-failed" ? "试验采集时的 Run 状态" : "重启后的试验核对";
  if (row.evidence === "simulation") return "模拟";
  if (row.evidence === "history")
    return row.layer === "engine" ? "Temporal 历史" : "历史";
  if (row.layer === "engine" && coverage === "history") return "Temporal 历史";
  return "未取证";
}
function missingSide(side) {
  if (!state.scenario || (state.compareKey && !state.compareData)) return false;
  const pair = scenarioPair(state.scenario);
  return !(side === "base" ? pair.previous : pair.current);
}
function sideSteps(side) {
  const pair = scenarioPair(state.scenario);
  const projection = side === "base" ? pair.previous : pair.current;
  return Array.isArray(projection?.steps) && projection.steps.length
    ? projection.steps
    : null;
}
function groupRowsBySteps(rows, steps) {
  if (rows.some(row => ["writer-ledger", "writer-cli", "slice-collection", "slice-pr-delivery"].includes(row.evidence))) {
    // Group by completed checkpoints when concurrent branches can finish in a different order.
    const groups = steps.map((step, index) => ({step, index, rows: []}));
    const atCheckpoint = new Map(groups.map(group => [group.step.eventId, group]));
    let group = groups.at(-1);
    for (let index = rows.length - 1; index >= 0; index--) {
      group = atCheckpoint.get(rows[index].eventId) ?? group;
      group.rows.unshift({row: rows[index], index});
    }
    return groups;
  }
  // Each step carries its result event; rows before the next step's start
  // (scheduling, starting, workflow tasks) belong to that step.
  const bounds = steps.map((step) => {
    const value = Number.parseInt(step.scheduledEventId ?? step.eventId, 10);
    return Number.isInteger(value) ? value : null;
  });
  if (!bounds.some((value) => value != null)) return null;
  const groups = steps.map((step, index) => ({ step, index, rows: [] }));
  rows.forEach((row, index) => {
    const eventId = Number.parseInt(row.eventId, 10);
    let target = 0;
    if (Number.isInteger(eventId)) {
      for (let i = 0; i < bounds.length; i++) {
        if (bounds[i] == null) continue;
        if (eventId >= bounds[i]) target = i;
        else break;
      }
    }
    groups[target].rows.push({ row, index });
  });
  return groups;
}
function differenceIndex() {
  return window.scenarioDifference(scenarioPair(state.scenario).comparison).index;
}
function timelineDiff() {
  const groupsBySide = {};
  for (const side of ["base", "candidate"]) {
    const rows = Array.isArray(state.layers[side]?.data?.rows)
      ? state.layers[side].data.rows
      : [];
    const steps = sideSteps(side);
    groupsBySide[side] =
      state.groupMode && steps ? groupRowsBySteps(rows, steps) : null;
  }
  if (!groupsBySide.base || !groupsBySide.candidate) return null;
  const fork = differenceIndex();
  const limit =
    fork == null
      ? Math.min(groupsBySide.base.length, groupsBySide.candidate.length)
      : Math.min(fork, groupsBySide.base.length, groupsBySide.candidate.length);
  const rowKey = (row) =>
    [row.eventId ?? "", row.layer ?? "", row.title ?? row.stage ?? ""].join(
      "|",
    );
  const marks = { base: [], candidate: [] };
  const mismatchRows = new Set();
  let alignedGroups = 0;
  let comparedGroups = 0;
  let eventTotal = 0;
  let eventSame = 0;
  const compareGroup = (a, b, sideA, sideB) => {
    // 引擎内部调度行不参与核对：分叉后对侧多出的调度行会按区间
    // 落进分叉前的组，业务上并非差异。
    a = a.filter(({ row }) => !row.technical);
    b = b.filter(({ row }) => !row.technical);
    eventTotal += Math.max(a.length, b.length);
    let groupSame = a.length === b.length;
    const common = Math.min(a.length, b.length);
    for (let j = 0; j < common; j++) {
      if (rowKey(a[j].row) === rowKey(b[j].row)) {
        eventSame++;
        continue;
      }
      groupSame = false;
      mismatchRows.add(sideA + ":" + a[j].index);
      mismatchRows.add(sideB + ":" + b[j].index);
    }
    const extra = a.length > b.length ? [a, sideA] : [b, sideB];
    for (let j = common; j < extra[0].length; j++)
      mismatchRows.add(extra[1] + ":" + extra[0][j].index);
    return groupSame;
  };
  for (let i = 0; i < limit; i++) {
    comparedGroups++;
    const groupSame = compareGroup(
      groupsBySide.base[i].rows,
      groupsBySide.candidate[i].rows,
      "base",
      "candidate",
    );
    marks.base[i] = groupSame ? "same" : "warn";
    marks.candidate[i] = groupSame ? "same" : "warn";
    if (groupSame) alignedGroups++;
  }
  for (const side of ["base", "candidate"])
    for (let i = limit; i < groupsBySide[side].length; i++)
      marks[side][i] = i === fork ? "fork" : "after";
  const extraOnly = (side) =>
    fork == null
      ? 0
      : Math.max(0, groupsBySide[side].length - fork - 1);
  return {
    fork,
    marks,
    mismatchRows,
    alignedGroups,
    comparedGroups,
    eventTotal,
    eventSame,
    baseOnly: extraOnly("base"),
    candidateOnly: extraOnly("candidate"),
  };
}
function diffChip(type, icon, text, bold) {
  const chip = el("span", "diff-chip " + type);
  chip.append(el("span", "dot", icon));
  const label = el("span");
  if (bold) label.append(el("b", "", bold));
  if (text) label.append(document.createTextNode(text));
  chip.append(label);
  return chip;
}
function renderDiffSummary(diff) {
  const box = el("div", "diff-summary");
  const allSame = diff.alignedGroups === diff.comparedGroups;
  if (diff.fork == null) {
    box.append(
      diffChip(
        "same",
        "✓",
        allSame
          ? `（${diff.comparedGroups} 步 · ${diff.eventSame}/${diff.eventTotal} 事件）`
          : `（${diff.alignedGroups}/${diff.comparedGroups} 组 · ${diff.eventSame}/${diff.eventTotal} 事件）`,
        allSame ? "两侧逐行一致" : "部分组与对侧不一致",
      ),
    );
    return box;
  }
  box.append(
    diffChip(
      "same",
      "✓",
      allSame
        ? `（${diff.eventSame}/${diff.eventTotal} 事件）`
        : `（${diff.alignedGroups}/${diff.comparedGroups} 组 · ${diff.eventSame}/${diff.eventTotal} 事件）`,
      allSame
        ? `前 ${diff.fork} 步逐行一致`
        : `前 ${diff.fork} 步中 ${diff.alignedGroups} 组逐行一致`,
    ),
    el("span", "diff-sep", "·"),
    diffChip("fork", "▲", `（第 ${diff.fork + 1} 步）`, "两侧从这里开始不同"),
  );
  if (diff.candidateOnly)
    box.append(
      el("span", "diff-sep", "·"),
      diffChip(
        "after",
        "◆",
        `（分叉后独有）`,
        `候选多 ${diff.candidateOnly} 步`,
      ),
    );
  if (diff.baseOnly)
    box.append(
      el("span", "diff-sep", "·"),
      diffChip("after", "◆", `（分叉后独有）`, `基准多 ${diff.baseOnly} 步`),
    );
  return box;
}
function renderTimelines() {
  $("technical-label").textContent = state.scenario === "writer-contention" ? "展开全部资源账本事件" : "展开引擎内部调度";
  const diff = timelineDiff();
  const panels = ["base", "candidate"].map((side) => {
    const entry = state.layers[side];
    const data = entry?.data;
    const panel = el("section", "timeline");
    const head = el("div", "timeline-head");
    const title =
      side === "base"
        ? state.compareKey
          ? "对照轮候选"
          : "基准版本"
        : "当前轮候选";
    const titleBox = el("div");
    titleBox.append(el("h3", "", title));
    if (data?.coverage === "cli")
      titleBox.append(el("p", "coverage", "已实测 CLI 拒绝入口，未启动 Workflow"));
    else if (data?.coverage === "writer")
      titleBox.append(el("p", "coverage", data.phase === "writer-unsupported" ? "实际 CLI 拒绝启动，传输侧记录为零" : "共享 SQLite 写入账本、CLI 与模拟 Orca 传输记录"));
    else if (data?.coverage === "summary")
      titleBox.append(el("p", "coverage", "仅有摘要，未包含完整执行历史"));
    else if (data?.coverage === "history")
      titleBox.append(el("p", "coverage", "完整历史投影"));
    head.append(titleBox, el("span", "phase", data?.observedRun?.status === "RUNNING" ? "Run 仍在运行，业务阶段未取得" : data?.phase === "unsupported" ? "入口未支持" : (data?.coverage === "writer" || state.scenario === "parallel-slice-collection" ? name(data?.phase) : data?.phase) || ""));
    panel.append(head);
    if (missingSide(side)) {
      panel.append(el("p", "timeline-message", "此轮没有该场景记录。"));
      return panel;
    }
    if (entry?.loading) {
      panel.append(el("p", "timeline-message", "正在加载三层流程…"));
      return panel;
    }
    if (entry?.error) {
      panel.append(
        el(
          "p",
          "timeline-message error",
          "三层流程加载失败：" + entry.error + "。请刷新重试。",
        ),
      );
      return panel;
    }
    if (!data) {
      panel.append(el("p", "timeline-message", "暂无三层流程。"));
      return panel;
    }
    const rows = Array.isArray(data.rows) ? data.rows : [];
    if (rows.some(row => row.evidence === "slice-pr-delivery") && data.coverage === "history") {
      const links = el("div", "related-events slice-collection-links");
      links.setAttribute("aria-label", "交付 PR");
      for (const [index, row] of rows.entries()) {
        if (row.stage !== "slice-pr-published") continue;
        const button = el("button", "scenario-difference-link", "查看 PR #" + row.input.pr);
        button.type = "button";
        button.addEventListener("click", () => {
          revealStep(row);
          selectStep(side, index);
        });
        links.append(button);
      }
      if (links.childElementCount) panel.append(links);
    }
    if (state.scenario === "parallel-slice-collection" && data.coverage === "history") {
      const links = el("div", "related-events slice-collection-links");
      links.setAttribute("aria-label", "切片候选");
      for (const [index, row] of rows.entries()) {
        if (row.stage !== "slice-candidate-accepted") continue;
        const button = el("button", "scenario-difference-link", "切片 " + row.sliceId + " 的候选");
        button.type = "button";
        button.addEventListener("click", () => {
          revealStep(row);
          selectStep(side, index);
        });
        links.append(button);
      }
      if (links.childElementCount) panel.append(links);
    }
    const steps = sideSteps(side);
    const groups =
      state.groupMode && steps ? groupRowsBySteps(rows, steps) : null;
    if (state.groupMode && !groups && rows.length)
      titleBox.append(el("p", "coverage", "此轮没有业务步骤记录，按事件平铺"));
    const list = el("ol", "steps" + (groups ? " grouped" : ""));
    const rowVisible = (row) =>
      (state.layerFilter === "all" || row.layer === state.layerFilter) &&
      (state.showTechnical || !row.technical);
    const forkRow = differenceRow(side);
    const renderRow = (row, index, mismatch) => {
      const li = el("li", "step" + (mismatch || index === forkRow ? " diff" : ""));
      const selected =
        state.selection?.side === side && state.selection?.index === index;
      const button = el(
        "button",
        "step-button" + (selected ? " selected" : ""),
      );
      button.type = "button";
      button.setAttribute("aria-pressed", String(selected));
      const text = el("span", "step-text");
      text.append(
        el("strong", "", row.title || name(row.stage)),
        el(
          "small",
          "",
          [
            row.outcome
              ? name(row.outcome)
              : row.stage
                ? name(row.stage)
                : "无结果",
            evidenceLabel(row, data.coverage),
          ].join(" · "),
        ),
      );
      button.append(
        el("span", "step-number", String(index + 1).padStart(2, "0")),
        el(
          "span",
          "layer-tag " + (layerNames[row.layer] ? row.layer : ""),
          layerNames[row.layer] || row.layer || "未知层",
        ),
        text,
        eventStatus(data.display?.[index] ?? unknownStatus),
        el("span", "step-event", evidenceId(row.eventId)),
        el("span", "step-chevron", "›"),
      );
      button.addEventListener("click", () => selectStep(side, index));
      li.append(button);
      return li;
    };
    let shown = 0;
    if (groups) {
      const fork = differenceIndex();
      const markText = { same: "✓", warn: "⚠", fork: "▲", after: "◆" };
      for (const group of groups) {
        const key = side + ":" + group.index;
        const visible = group.rows.filter(({ row }) => rowVisible(row));
        shown += visible.length;
        const mark =
          diff?.marks?.[side]?.[group.index] ??
          (group.index === fork ? "fork" : null);
        const isFork = mark === "fork";
        const expanded = state.expanded[key] ?? isFork;
        const headItem = el(
          "li",
          "step-group" +
            (mark ? " " + mark : "") +
            (expanded ? " open" : ""),
        );
        const button = el("button", "group-button");
        button.type = "button";
        button.setAttribute("aria-expanded", String(expanded));
        const meta = [
          name(group.step.outcome),
          group.step.iteration ? `第 ${group.step.iteration} 轮` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        button.append(
          el("span", "group-caret", expanded ? "▾" : "▸"),
          el("span", "group-mark " + (mark || "none"), markText[mark] || ""),
          el("span", "step-number", String(group.index + 1).padStart(2, "0")),
          el("span", "group-name", name(group.step.stage)),
          el("span", "group-meta", meta || "—"),
        );
        if (isFork) button.append(el("span", "fork-tag", "分叉"));
        button.append(el("span", "group-count", visible.length + " 条"));
        button.dataset.groupKey = key;
        button.addEventListener("click", () => {
          const restoreFocus = document.activeElement === button;
          state.expanded[key] = !(state.expanded[key] ?? isFork);
          renderTimelines();
          if (restoreFocus)
            document
              .querySelector('[data-group-key="' + key + '"]')
              ?.focus({ preventScroll: true });
        });
        headItem.append(button);
        list.append(headItem);
        if (expanded) {
          for (const { row, index } of visible)
            list.append(
              renderRow(row, index, diff?.mismatchRows?.has(side + ":" + index)),
            );
          if (!visible.length)
            list.append(
              el("li", "empty-inline", "当前筛选下此步骤没有事件。"),
            );
        }
      }
    } else {
      rows.forEach((row, index) => {
        if (!rowVisible(row)) return;
        shown++;
        list.append(renderRow(row, index));
      });
    }
    if (!shown)
      list.append(
        el(
          "li",
          "empty-inline",
          rows.length
            ? "当前筛选下没有事件。可切换层级或展开内部调度。"
            : "此场景暂无三层事件。",
        ),
      );
    panel.append(list);
    return panel;
  });
  const summary = diff ? renderDiffSummary(diff) : null;
  replace($("timelines"), ...(summary ? [summary, ...panels] : panels));
  renderLayerComparison();
}
function eventStatus(display) {
  const badge = el("span", "event-state experiment-event-state");
  badge.dataset.tone = display.tone;
  const icon = el("span", "", display.icon);
  icon.setAttribute("aria-hidden", "true");
  badge.append(icon, document.createTextNode(" " + display.status));
  return badge;
}
function renderLayerComparison() {
  const container = $("layer-comparison");
  const left = state.layers.base;
  const right = state.layers.candidate;
  if (missingSide("base") || missingSide("candidate")) {
    replace(container, el("span", "", "缺少一侧场景记录，无法比较三层流程。"));
    return;
  }
  if (left?.error || right?.error) {
    replace(container, el("span", "", "三层比较不可用：一侧流程加载失败。"));
    return;
  }
  if (!left?.data || !right?.data) {
    replace(
      container,
      el(
        "span",
        "",
        state.scenario ? "正在等待两侧流程，暂不比较。" : "暂无三层比较。",
      ),
    );
    return;
  }
  if (typeof globalThis.compareExperimentLayer !== "function") {
    replace(container, el("span", "", "三层比较不可用：比较模块未加载。"));
    return;
  }
  let result;
  try {
    result = globalThis.compareExperimentLayer(
      left.data,
      right.data,
      state.layerFilter,
      state.showTechnical,
    );
  } catch (error) {
    replace(container, el("span", "", "三层比较失败：" + error.message));
    return;
  }
  if (!result || !["same", "changed", "incomparable"].includes(result.status)) {
    replace(container, el("span", "", "三层比较不可用：结果无法识别。"));
    return;
  }
  const scope =
    state.layerFilter === "all" ? "当前全部层" : layerNames[state.layerFilter];
  const summary = el("span", "layer-comparison-text");
  if (result.status === "incomparable") {
    summary.textContent = `${scope}：证据不足，无法可靠比较。`;
  } else if (result.status === "same") {
    summary.textContent = `${scope}：当前筛选范围内未发现差异。`;
  } else {
    const row = result.right || result.left;
    const detail =
      Number.isInteger(result.detailIndex) && result.detailIndex >= 0
        ? row?.details?.[result.detailIndex]
        : null;
    const step =
      Number.isInteger(result.index) && result.index >= 0
        ? `第 ${result.index + 1} 项`
        : "事件";
    const substep =
      Number.isInteger(result.detailIndex) && result.detailIndex >= 0
        ? ` · 子步 ${result.detailIndex + 1}${detail?.title ? `：${detail.title}` : ""}`
        : "";
    summary.textContent = `${scope}首个差异：${step}${row?.title || row?.stage ? ` · ${row.title || name(row.stage)}` : ""}${substep}。`;
  }
  const children = [summary];
  if (result.coverageChanged)
    children.push(
      el(
        "span",
        "coverage-warning",
        "两侧覆盖范围不同，请结合各侧覆盖提示查看。",
      ),
    );
  if (
    result.status === "changed" &&
    Number.isInteger(result.index) &&
    result.index >= 0
  ) {
    for (const [side, trace, row, label] of [
      ["base", left.data, result.left, "查看左侧事件"],
      ["candidate", right.data, result.right, "查看右侧事件"],
    ]) {
      const index = window.scenarioEventIndex(row, trace.rows);
      if (index < 0) continue;
      const button = el("button", "comparison-jump", label);
      button.type = "button";
      button.addEventListener("click", () => selectStep(side, index));
      children.push(button);
    }
  }
  replace(container, ...children);
}
const detailFields = {
  previousSha: "失败候选 SHA",
  remoteHead: "远端分支 SHA",
  head: "PR 当前 SHA",
  pr: "PR 编号",
  readNumber: "推送后第几次回读",
  beforePush: "推送前核对",
  pushCount: "修复候选推送次数",
  sameRun: "使用原 Run",
  runFingerprint: "Run 指纹",
  candidateSha: "候选 SHA",
  boundSessionFingerprint: "任务绑定会话指纹",
  targetSessionFingerprint: "实际收件会话指纹",
  operationFingerprint: "反馈操作指纹",
  acknowledgement: "传输回执",
  intentState: "本地回执状态",
  sendCountBefore: "核对前外部发送次数",
  sendCount: "外部发送总次数",
  messageIdMatched: "原消息 ID 与回执匹配",
  historyBodyMatched: "原会话中有匹配的反馈正文",
  workerRestarted: "Worker 已重启",
  simulated: "模拟",
  identityMatched: "身份匹配",
  repositoryMatched: "仓库匹配",
  worktreeMatched: "工作树匹配",
  rootMatched: "根目录匹配",
  branchMatched: "分支匹配",
  sha: "提交 SHA",
  shaMatches: "SHA 匹配",
  count: "数量",
  matchingCount: "匹配数量",
  worktreeBoundCount: "绑定工作树数量",
  sessionMatched: "会话匹配",
  worktreePlaceCount: "工作树位置数量",
  matchingWorktreePlaceCount: "匹配工作树位置数量",
  state: "状态",
  entryCount: "条目数量",
  finalCandidateMatched: "最终候选匹配",
  proposedSha: "提出的候选 SHA",
  sessionFingerprint: "会话指纹",
  status: "状态",
  phase: "阶段",
  historyMessageMatched: "原消息匹配",
  approvalPresent: "有人工批准",
  approvalRepositoryMatched: "批准仓库匹配",
  approvalPrMatched: "批准 PR 匹配",
  approvalShaMatched: "批准 SHA 匹配",
  verdict: "结论",
  headMatchesCandidate: "head 匹配候选",
  ciStatus: "CI 状态",
  ciHeadMatchesCandidate: "CI head 匹配候选",
  probe: "探针",
  expected: "预期",
};
const valueLabels = {
  accepted: "已接受",
  complete: "已完成",
  done: "完成",
  eligible: "准入",
  initial: "首次",
  "stale-candidate": "过期候选",
  "missing-approval": "缺少授权",
  "unverified-candidate": "未验证候选",
};
function displayValue(value) {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "string")
    return Object.hasOwn(labels, value)
      ? labels[value]
      : Object.hasOwn(valueLabels, value)
        ? valueLabels[value]
        : value;
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value))
    return value.length ? value.map(displayValue).join("、") : "无";
  const entries = Object.entries(value);
  return entries.length
    ? entries.map(([key, item]) => `${Object.hasOwn(detailFields, key) ? detailFields[key] : key}：${displayValue(item)}`).join("；")
    : "无";
}
function makeFields(row, includeRelated) {
  const fields = el("dl", "detail-fields");
  const values = [
    ["输入", row.input],
    ["判断", row.decision],
    ["输出", row.output],
  ];
  if (includeRelated) values.push(["关联事件号", row.relatedEventIds]);
  for (const [label, value] of values) {
    const field = el("div", "detail-field");
    field.append(el("dt", "", label), el("dd", "", displayValue(value)));
    fields.append(field);
  }
  return fields;
}
function revealStep(row) {
  if (state.layerFilter !== "all" && state.layerFilter !== row.layer) {
    state.layerFilter = "all";
    updateLayerButtons();
    syncUrl();
  }
  if (row.technical && !state.showTechnical) {
    state.showTechnical = true;
    $("technical").checked = true;
  }
}
function returnToStep(row) {
  revealStep(row);
  renderTimelines();
  const selected = document.querySelector(".step-button.selected");
  selected?.focus({ preventScroll: true });
  selected?.scrollIntoView({ block: "center", behavior: "auto" });
}
function renderDetail() {
  const box = $("detail");
  const selection = state.selection;
  const data = selection && state.layers[selection.side]?.data;
  const row = data?.rows?.[selection.index];
  if (!row) {
    replace(box, el("div", "detail-placeholder", "选择一个流程步骤以查看事件详情。"));
    return;
  }
  const { side, index } = selection;
  const title = side === "candidate" ? "当前轮候选" : state.compareKey ? "对照轮候选" : "基准版本";
  if (state.detailMode === "human") {
    const eventIndexes = new Map();
    data.rows.forEach((entry, i) => {
      if (entry.eventId == null || entry.eventId === "") return;
      const id = String(entry.eventId);
      if (!eventIndexes.has(id)) eventIndexes.set(id, i);
    });
    const eventEvidence = data.eventEvidence?.[row.eventId];
    replace(box, window.renderExperimentHumanDetail({
      row,
      eventEvidence,
      evidenceFile: data.evidenceFile,
      display: data.display?.[index] ?? unknownStatus,
      coverage: data.coverage,
      source: data.source,
      evidenceLabel: evidenceLabel(row, data.coverage),
      evidenceId,
      rawResource: (data.coverage === "writer" || row.evidence === "slice-collection" || row.evidence === "slice-pr-delivery") && data.source === "capture"
        ? (id) => rawEvent(side, id) : null,
      sideLabel: title,
      eventLabel: row.eventId == null || row.eventId === "" ? `步骤 ${index + 1}` : evidenceId(row.eventId),
      returnToStep: () => returnToStep(row),
      canOpenRelated: (id) => eventIndexes.has(String(id)),
      openRelated: (id) => {
        const targetIndex = eventIndexes.get(String(id));
        if (targetIndex === undefined) return;
        revealStep(data.rows[targetIndex]);
        selectStep(side, targetIndex);
      },
    }));
    return;
  }
  const head = el("div", "detail-head");
  const heading = el("div");
  heading.append(
    el(
      "span",
      "layer-tag " + (layerNames[row.layer] ? row.layer : ""),
      layerNames[row.layer] || row.layer || "未知层",
    ),
    el("h2", "", `${title} · ${row.title || name(row.stage)}`),
  );
  const back = el("button", "back-to-step", "返回所选步骤");
  back.type = "button";
  back.addEventListener("click", () => returnToStep(row));
  head.append(heading, back);
  heading.append(
    el(
      "p",
      "evidence-note",
      evidenceLabel(row, state.layers[side]?.data?.coverage),
    ),
  );
  const fields = makeFields(row, true);
  const substeps = el("div", "substeps");
  if (Array.isArray(row.details) && row.details.length) {
    substeps.append(
      el(
        "h3",
        "",
        row.evidence === "adapter" ? "适配器 / 规则执行细节" : "步骤细节",
      ),
    );
    row.details.forEach((item, index) => {
      const block = el("section", "substep");
      block.append(
        el("h4", "", `${index + 1}. ${item.title || "执行细节"}`),
        makeFields(item, false),
      );
      substeps.append(block);
    });
  }
  const projection = el("details", "raw-detail");
  projection.append(
    el("summary", "", "查看投影 JSON"),
    el("pre", "", JSON.stringify(row, null, 2)),
  );
  const eventIds = [...new Set([row.eventId, ...(row.relatedEventIds ?? []), ...(row.sourceRefs ?? [])]
    .filter((id) => id != null).map(String))];
  const events = eventIds.map(id => rawEvent(side, id));
  replace(box, head, fields, substeps, projection, ...events);
}
$("detail-modes").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-detail-mode]");
  if (!button || button.dataset.detailMode === state.detailMode) return;
  state.detailMode = button.dataset.detailMode;
  for (const item of $("detail-modes").querySelectorAll("button"))
    item.setAttribute("aria-pressed", String(item === button));
  ++state.eventRequest;
  renderDetail();
});
function expandGroupOf(side, index) {
  const rows = state.layers[side]?.data?.rows;
  const steps = sideSteps(side);
  if (!Array.isArray(rows) || !state.groupMode || !steps) return;
  const groups = groupRowsBySteps(rows, steps);
  const hit = groups?.find((group) =>
    group.rows.some((entry) => entry.index === index),
  );
  if (hit) state.expanded[side + ":" + hit.index] = true;
}
function selectStep(side, index, focusTimeline = false) {
  ++state.eventRequest;
  state.selection = { side, index };
  expandGroupOf(side, index);
  renderTimelines();
  renderDetail();
  if (focusTimeline) {
    const event = document.querySelector(".step-button.selected");
    event?.focus({preventScroll: true});
    event?.scrollIntoView({block: "center"});
    return;
  }
  const detail = $("detail");
  detail.focus({ preventScroll: true });
  detail.scrollIntoView({ block: "start", behavior: "auto" });
}
function rawEvent(side, id) {
  const element = el("details", "raw-detail");
  const output = el("pre", "", "展开后回读记录。");
  const label = /^(ledger|cli|transport|collection|child|approval)-/.test(String(id)) ? evidenceId(id) : "Temporal 事件 #" + id;
  element.append(el("summary", "", "回读 " + label), output);
  element.addEventListener("toggle", () => {
    if (element.open && !element.dataset.requested) {
      element.dataset.requested = "true";
      loadEvent(side, id, output);
    }
  });
  return element;
}
async function loadEvent(side, eventId, output) {
  const token = state.eventRequest;
  const sourceName = /^[0-9]+$/.test(String(eventId)) ? "Temporal 事件" : "来源记录";
  const target = sideTarget(side);
  const source = state.runs.find((run) => run.key === target.key)?.source;
  if (
    source === "archive" ||
    (target.key === state.key && !state.data.rawAvailable)
  ) {
    output.textContent =
      source === "archive"
        ? `归档记录无法回读${sourceName}，可查看上方摘要与投影。`
        : `此轮次没有可回读的${sourceName}。`;
    return;
  }
  output.textContent = "正在回读" + sourceName + "…";
  try {
    const result = await get(
      [
        "api/runs",
        target.key,
        "events",
        target.side,
        state.scenario,
        String(eventId),
      ]
        .map((part, i) => (i ? encodeURIComponent(part) : part))
        .join("/"),
    );
    if (token !== state.eventRequest) return;
    output.textContent = result.event
      ? JSON.stringify(result.event, null, 2)
      : "没有找到可回读的" + sourceName + "。";
  } catch (error) {
    if (token !== state.eventRequest) return;
    output.textContent =
      sourceName + "回读不可用：" + error.message + "。可能没有捕获原始记录。";
  }
}
$("layer-filters").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-layer]");
  if (!button) return;
  state.layerFilter = button.dataset.layer;
  updateLayerButtons();
  syncUrl();
  renderTimelines();
});
$("technical").addEventListener("change", (event) => {
  state.showTechnical = event.target.checked;
  renderTimelines();
});
$("grouping").addEventListener("change", (event) => {
  state.groupMode = event.target.checked;
  state.expanded = {};
  syncUrl();
  renderTimelines();
});
const experiment = {
  status: null,
  busy: false,
  timer: null,
  request: 0,
  awaitingCompletion: false,
};
function showExperimentStatus(text, error = false) {
  const status = $("experiment-status");
  status.textContent = text;
  status.classList.toggle("error", error);
}
function hideExperimentControls() {
  clearTimeout(experiment.timer);
  experiment.status = null;
  experiment.busy = false;
  experiment.awaitingCompletion = false;
  $("run-experiment").hidden = true;
  $("experiment-status").hidden = true;
}
function updateExperimentButton() {
  const running = experiment.status === "running";
  $("run-experiment").disabled =
    experiment.busy || running || experiment.status === null;
  $("run-experiment").textContent = running
    ? "试验进行中…"
    : experiment.busy
      ? "正在启动…"
      : "运行本版试验";
}
function scheduleExperimentPoll() {
  clearTimeout(experiment.timer);
  // 后台标签页暂停轮询，恢复可见时由 visibilitychange 立即补一次。
  if (document.hidden) return;
  experiment.timer = setTimeout(() => checkExperiment(), 2000);
}
async function checkExperiment(preservedError = "") {
  if (document.body?.hasAttribute?.("data-observe-only")) return;
  clearTimeout(experiment.timer);
  const token = ++experiment.request;
  try {
    const result = await get("api/experiment");
    if (token !== experiment.request) return;
    if (!["idle", "running", "passed", "failed"].includes(result.state))
      throw new Error("状态无法识别");
    $("run-experiment").hidden = false;
    $("experiment-status").hidden = false;
    experiment.status = result.state;
    experiment.busy = false;
    updateExperimentButton();
    const descriptions = {
      idle: "就绪",
      running: "试验进行中",
      passed: "试验已通过",
      failed: "试验失败",
    };
    showExperimentStatus(
      preservedError ||
        [descriptions[result.state], result.message]
          .filter(Boolean)
          .join(" · "),
      Boolean(preservedError) || result.state === "failed",
    );
    if (result.state === "running") {
      experiment.awaitingCompletion = true;
      scheduleExperimentPoll();
    } else if (experiment.awaitingCompletion) {
      // A reinstalled runner can already be idle. Recover completed rounds from the catalog.
      experiment.awaitingCompletion = false;
      await loadRuns(result.runId || null);
    }
  } catch (error) {
    if (token !== experiment.request) return;
    if (error.status === 404) {
      hideExperimentControls();
      return;
    }
    experiment.busy = false;
    $("experiment-status").hidden = false;
    const wasRunning = experiment.status === "running";
    if (!wasRunning) experiment.status = null;
    updateExperimentButton();
    showExperimentStatus(
      (preservedError ? preservedError + "；" : "") +
        "状态读取失败：" +
        error.message +
        (wasRunning ? "，正在重试。" : "，请刷新重试。"),
      true,
    );
    if (wasRunning) scheduleExperimentPoll();
  }
}
async function startExperiment() {
  if (
    experiment.busy ||
    experiment.status === "running" ||
    experiment.status === null
  )
    return;
  clearTimeout(experiment.timer);
  const token = ++experiment.request;
  experiment.busy = true;
  updateExperimentButton();
  showExperimentStatus("正在启动本版试验…");
  try {
    const response = await fetch("api/experiment", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (token !== experiment.request) return;
    if (response.status === 404) {
      hideExperimentControls();
      return;
    }
    if (!response.ok) {
      let detail = "";
      try {
        const body = await response.json();
        detail = body.message || "";
      } catch (_) {
        /* 响应不含 JSON 详情 */
      }
      throw new Error(detail || `请求失败（${response.status}）`);
    }
    experiment.awaitingCompletion = true;
    experiment.status = "running";
    await checkExperiment();
  } catch (error) {
    if (token !== experiment.request) return;
    experiment.busy = false;
    await checkExperiment("启动失败：" + error.message);
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && experiment.status === "running") checkExperiment();
});
$("refresh").addEventListener("click", () => {
  loadRuns();
  if (!experiment.busy) checkExperiment();
});
$("run-experiment").addEventListener("click", startExperiment);
loadRuns();
checkExperiment();
