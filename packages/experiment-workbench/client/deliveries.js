"use strict";

const byId = (id) => document.getElementById(id);
const fieldNames = {
  workflowType: "Workflow 类型",
  activity: "Activity",
  scheduledEventId: "调度事件",
  acceptedEventId: "批准受理事件",
  update: "Update",
  decisionId: "决定编号",
  agent: "执行 Agent",
  workspaceFingerprint: "工作树指纹",
  sessionFingerprint: "会话指纹",
  repository: "仓库",
  targetBranch: "目标分支",
  branch: "工作分支",
  initialHead: "起始 SHA",
  candidateSha: "候选 SHA",
  head: "托管端 head SHA",
  mergeSha: "合并 SHA",
  pr: "PR",
  checkUrl: "CI 检查",
  phase: "最终状态",
  status: "检查结果",
  attempt: "尝试次数",
  requiredJob: "必需检查",
  conclusion: "检查结论",
  sessionKind: "会话类型",
  startedEventId: "启动事件",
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
};
const sourceNames = {
  temporal: "Temporal",
  history: "本机 Temporal 历史",
  index: "签收索引摘要",
  orca: "Orca",
  github: "GitHub",
};
const layerNames = { engine: "引擎层", domain: "领域层", pattern: "模式层" };
let record;
let eventRequest = 0;
let renderedFilter;
const rowLinks = new Map();
const expandedGroups = new Set();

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
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "记录读取失败");
  return result;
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
    layer: filters.layer === "all" ? "all" : row.layer,
    highlights: filters.highlights && row.highlighted,
  };
}

function pageUrl(workflowId, key, filters) {
  const url = new URL("deliveries", location.href);
  url.searchParams.set("delivery", workflowId);
  if (key != null) url.searchParams.set("event", key);
  if (filters.highlights) url.searchParams.set("view", "highlights");
  else if (!filters.grouped) url.searchParams.set("view", "dates");
  if (filters.technical) url.searchParams.set("technical", "1");
  if (filters.layer !== "all") url.searchParams.set("layer", filters.layer);
  return url;
}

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
    events,
    eventCount,
    githubReadback,
  } = record;
  byId("task-heading").textContent = workflowId;
  const completion = events.find(
    (e) => e.eventType === "EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED",
  );
  byId("delivery-phase").textContent =
    completion?.phase === "merged" ? "已合并" : completion?.phase || "已签收";
  const bound = byId("binding-facts");
  addFact(bound, "执行 Agent", binding?.agent);
  addFact(bound, "会话指纹", binding?.sessionFingerprint);
  addFact(bound, "工作树指纹", binding?.workspaceFingerprint);
  addFact(bound, "工作分支", binding?.branch);
  addFact(bound, "运行 ID", runId);
  const delivery = byId("candidate-facts");
  addFact(delivery, "目标仓库", repository);
  addFact(delivery, "目标分支", targetBranch);
  addFact(
    delivery,
    "拉取请求",
    githubLink(pr, "PR #" + String(pr).split("/").at(-1)),
  );
  addFact(delivery, "候选 SHA", candidateSha);
  addFact(
    delivery,
    "候选检查",
    githubLink(ci, requiredJob || "查看 GitHub Actions"),
  );
  addFact(delivery, "合并 SHA", mergeSha);
  addFact(
    delivery,
    "GitHub 回读",
    githubReadback?.merged
      ? "已合并 · " + githubReadback.mergedAt
      : "本机缺少 GitHub 合并回读",
  );
  byId("archive-source").textContent =
    record.evidenceSource === "history"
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
  link.href = pageUrl(record.workflowId, row.key, filters);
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
      ? `${total} 条记录 · ${record.events.length} 个签收重点`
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
    button.append(caret, number, groupName, meta, count);
    button.addEventListener("click", () => {
      if (expandedGroups.has(index)) expandedGroups.delete(index);
      else expandedGroups.add(index);
      renderTimeline(renderedFilter);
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
  const list = byId("delivery-events");
  if (!list.clientHeight) return;
  const area = list.getBoundingClientRect();
  const row = link.getBoundingClientRect();
  if (row.top < area.top) list.scrollTop += row.top - area.top;
  else if (row.bottom > area.bottom) list.scrollTop += row.bottom - area.bottom;
}

function factValue(key, value, filters) {
  if (key === "checkUrl" || key === "url" || key === "ci")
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
  if (requested.layer !== filters.layer || requested.highlights !== filters.highlights)
    history.replaceState(null, "", pageUrl(record.workflowId, key, filters));
  if (renderedFilter?.layer !== filters.layer || renderedFilter?.highlights !== filters.highlights)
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
    ? pageUrl(record.workflowId, key, filters).href
    : "";
  byId("copy-status").textContent = "";
  if (!row) {
    const missing = key != null;
    if (missing) notice.textContent = "此任务没有可回看的对应事件。";
    // 分组折叠时没有可见行链接属正常，按数据与筛选判断是否有可回看事件。
    else if (!record.timeline.some((row) => matchesFilters(row, filters)))
      notice.textContent = record.timeline.length
        ? "当前筛选条件下没有事件。"
        : "此任务没有可回看的时间线记录。";
    byId("event-heading").textContent = "";
    byId("detail-state").replaceChildren();
    byId("event-description").textContent = "";
    panel.textContent = missing
      ? notice.textContent
      : "从轨迹中选择事件，查看对应证据。";
    showPane("events");
    return;
  }
  const link = rowLinks.get(row.key);
  link.setAttribute("aria-current", "true");
  if (reveal) revealRow(link);
  eventName(row, byId("event-heading"));
  byId("detail-state").replaceChildren(statusBadge(row.presentation));
  byId("event-description").textContent = row.presentation.description;
  byId("detail-scroll").scrollTop = 0;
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
        encodeURIComponent(row.key),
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

byId("delivery-workspace").addEventListener("click", (event) => {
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
  navigate(pageUrl(record.workflowId, selected, filters), false);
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
  if (record)
    renderSelection(new URLSearchParams(location.search).has("event"));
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

async function loadDelivery() {
  const list = await getJson("");
  const params = new URLSearchParams(location.search);
  const id = params.get("delivery") ?? list[0]?.workflowId;
  for (const row of list) {
    const item = element("li");
    const link = element("a");
    link.dataset.workflow = row.workflowId;
    link.href = pageUrl(row.workflowId, null, readFilters(params));
    if (row.workflowId === id) link.setAttribute("aria-current", "page");
    link.append(
      element("strong", row.workflowId),
      element("span", row.repository + " · PR #" + row.pr.split("/").at(-1)),
    );
    item.append(link);
    byId("delivery-list").append(item);
  }
  if (!list.length) {
    byId("delivery-notice").textContent = "暂无已签收的真实交付记录。";
    return;
  }
  if (!list.some((row) => row.workflowId === id)) {
    byId("delivery-notice").textContent =
      "找不到此任务的签收记录。请从任务列表中选择。";
    return;
  }
  if (!params.has("delivery")) {
    const url = new URL(location.href);
    url.searchParams.set("delivery", id);
    history.replaceState(null, "", url.href);
  }
  record = await getJson("/" + encodeURIComponent(id));
  renderRecord();
  await renderSelection(params.has("event"));
}

loadDelivery().catch((error) => {
  byId("delivery-notice").textContent = "签收记录读取失败 · " + error.message;
});
