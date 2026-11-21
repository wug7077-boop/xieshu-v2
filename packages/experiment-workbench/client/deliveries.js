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
};
const sourceNames = {
  temporal: "Temporal",
  history: "本机 Temporal 历史",
  index: "签收索引",
  orca: "Orca",
  github: "GitHub",
};
let record;
let eventRequest = 0;
let renderedFilter;
const rowLinks = new Map();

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

function pageUrl(workflowId, key, highlights = false) {
  const url = new URL("deliveries", location.href);
  url.searchParams.set("delivery", workflowId);
  if (key != null) url.searchParams.set("event", key);
  if (highlights) url.searchParams.set("view", "highlights");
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
  const highlights = record.timeline.filter((row) => row.highlighted).length;
  byId("event-count").textContent =
    `${record.timeline.length} 条记录 · ${highlights} 个签收重点`;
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

function eventLink(row, highlights) {
  const link = element("a");
  link.className = "timeline-link";
  link.dataset.event = row.key;
  link.href = pageUrl(record.workflowId, row.key, highlights);
  const clock = clockParts(row.time);
  const stamp = element(clock ? "time" : "span", clock?.clock || "时间未记录");
  if (clock) {
    stamp.dateTime = row.time;
    stamp.title = row.time;
  }
  const body = element("span");
  body.className = "timeline-action";
  const meta = element(
    "span",
    [sourceNames[row.source], row.eventId && "#" + row.eventId]
      .filter(Boolean)
      .join(" · "),
  );
  meta.className = "timeline-meta";
  if (row.highlighted) meta.append(element("b", "签收重点"));
  body.append(meta, element("strong", row.title));
  const gap = element("span", intervalText(row.elapsedMs));
  gap.className = "timeline-gap";
  gap.title = "距上一条已计时记录";
  link.append(stamp, body, gap);
  return link;
}

function renderTimeline(highlights) {
  const grid = byId("delivery-events");
  // Return the reusable details panel to the document before rebuilding its row.
  byId("timeline").append(byId("event-detail"));
  grid.replaceChildren();
  rowLinks.clear();
  let currentDay;
  let group;
  for (const row of record.timeline) {
    if (highlights && !row.highlighted) continue;
    const day = clockParts(row.time)?.day || "时间未记录";
    if (day !== currentDay) {
      const heading = element("h3", day);
      heading.className = "timeline-day";
      group = element("ol");
      group.setAttribute("aria-label", day);
      grid.append(heading, group);
      currentDay = day;
    }
    const item = element("li");
    const link = eventLink(row, highlights);
    item.append(link);
    group.append(item);
    rowLinks.set(row.key, link);
  }
  renderedFilter = highlights;
  byId("highlight-only").checked = highlights;
}

function factValue(key, value, highlights) {
  if (key === "checkUrl" || key === "url" || key === "ci")
    return githubLink(value);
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
        highlights && target.highlighted,
      );
      return link;
    }
  }
  return typeof value === "object" ? null : value;
}

async function renderSelection(moveFocus = false) {
  const request = ++eventRequest;
  const params = new URLSearchParams(location.search);
  const key = params.get("event");
  const requested = record.timeline.find((row) => row.key === key);
  const highlights =
    params.get("view") === "highlights" &&
    (!requested || requested.highlighted);
  if (renderedFilter !== highlights) renderTimeline(highlights);
  const row =
    key == null
      ? record.timeline.find((entry) => rowLinks.has(entry.key))
      : requested;
  const detail = byId("event-detail");
  byId("delivery-events")
    .querySelector("a[aria-current]")
    ?.removeAttribute("aria-current");
  const notice = byId("timeline-notice");
  notice.textContent = "";
  if (!row) {
    detail.hidden = true;
    notice.textContent =
      key != null
        ? "此任务没有可回看的对应事件。"
        : highlights
          ? "此任务没有签收重点。"
          : "此任务没有可回看的时间线记录。";
    return;
  }
  const link = rowLinks.get(row.key);
  link.setAttribute("aria-current", "true");
  link.after(detail);
  detail.hidden = false;
  byId("event-heading").textContent =
    (row.eventId ? "#" + row.eventId + " · " : "") + row.title;
  byId("copy-status").textContent = "";
  byId("copy-event").dataset.url = pageUrl(record.workflowId, row.key).href;
  const panel = byId("event-content");
  panel.textContent = "正在读取事件…";
  if (moveFocus) detail.focus();
  try {
    const data = await getJson(
      "/" +
        encodeURIComponent(record.workflowId) +
        "/events/" +
        encodeURIComponent(row.key),
    );
    if (request !== eventRequest) return;
    const facts = element("dl");
    addFact(facts, "证据来源", sourceNames[data.source] || data.source);
    addFact(facts, "原件", data.evidenceFile);
    addFact(facts, "来源记录的时间", row.time || "时间未记录");
    addFact(facts, "事件类型", data.eventType);
    for (const [name, value] of Object.entries(data.fields)) {
      addFact(
        facts,
        fieldNames[name] || name,
        factValue(name, value, highlights),
      );
    }
    panel.replaceChildren(facts);
  } catch (error) {
    if (request === eventRequest)
      panel.textContent = "事件读取失败 · " + error.message;
  }
}

function navigate(url, focusDetail) {
  if (url.href !== location.href) history.pushState(null, "", url.href);
  renderSelection(focusDetail);
}

byId("timeline").addEventListener("click", (event) => {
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
  navigate(new URL(link.href), true);
});
byId("highlight-only").addEventListener("change", (event) => {
  const highlights = event.target.checked;
  const key = new URLSearchParams(location.search).get("event");
  const current = record.timeline.find((row) => row.key === key);
  navigate(
    pageUrl(
      record.workflowId,
      !highlights || current?.highlighted ? key : null,
      highlights,
    ),
    false,
  );
});
window.addEventListener("popstate", () => {
  if (record) renderSelection();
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
    link.href = pageUrl(row.workflowId);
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
