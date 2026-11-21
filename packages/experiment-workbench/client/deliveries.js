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
};
const activityTitles = {
  readCandidate: "读取会话回报的候选",
  publishCandidate: "发布候选 PR",
  inspectCandidate: "检查候选 CI",
  mergeCandidate: "取得合并回执",
  sendFeedback: "发送返修反馈",
};
let record;
let eventRequest = 0;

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

function pageUrl(workflowId, eventId) {
  const url = new URL("deliveries", location.href);
  url.searchParams.set("delivery", workflowId);
  if (eventId != null) url.searchParams.set("event", eventId);
  return url;
}

function eventTitle(event) {
  if (event.activity) return activityTitles[event.activity] || event.activity;
  switch (event.eventType) {
    case "EVENT_TYPE_WORKFLOW_EXECUTION_STARTED":
      return "启动 Workflow 并绑定会话";
    case "EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED":
      return event.update === "approve"
        ? "接受候选合并批准"
        : "接受 Workflow Update";
    case "EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED":
      return "完成 Workflow Update";
    case "EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED":
      return "记录 Workflow 终态";
    default:
      return event.eventType;
  }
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
  byId("event-count").textContent =
    `${events.length} 个签收节点 · ${eventCount} 个历史事件`;
  byId("archive-source").textContent =
    record.evidenceSource === "history"
      ? "事件详情取自本机 Temporal 历史，文件指纹已与签收索引核对。"
      : "本机未保留 Temporal 历史，事件详情来自签收索引。";
  for (const event of events) {
    const item = element("li");
    const link = element("a");
    link.href = pageUrl(workflowId, event.eventId);
    link.dataset.event = event.eventId;
    link.append(
      element("span", "#" + event.eventId),
      element("strong", eventTitle(event)),
    );
    item.append(link);
    byId("delivery-events").append(item);
  }
  byId("delivery-notice").textContent = "";
  byId("delivery-record").hidden = false;
}

async function renderEvent(moveFocus = false) {
  const request = ++eventRequest;
  const requested = new URLSearchParams(location.search).get("event");
  const event =
    requested == null
      ? record.events[0]
      : record.events.find((entry) => String(entry.eventId) === requested);
  const panel = byId("event-content");
  for (const link of byId("delivery-events").querySelectorAll("a")) {
    if (link.dataset.event === String(event?.eventId))
      link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  }
  byId("event-heading").textContent = event
    ? "#" + event.eventId + " · " + eventTitle(event)
    : "事件详情";
  if (moveFocus) byId("event-detail").focus();
  if (!event) {
    panel.textContent =
      requested == null
        ? "此签收记录没有事件节点。"
        : "此事件未列入该任务的签收索引。";
    return;
  }
  panel.textContent = "正在读取事件…";
  try {
    const path =
      "/" +
      encodeURIComponent(record.workflowId) +
      "/events/" +
      encodeURIComponent(event.eventId);
    const detail = await getJson(path);
    if (request !== eventRequest) return;
    const source = element(
      "p",
      detail.source === "history"
        ? "来源 · 本机 Temporal 历史"
        : "来源 · 签收索引摘要",
    );
    source.className = "delivery-origin";
    const facts = element("dl");
    addFact(facts, "事件类型", detail.eventType);
    for (const [key, value] of Object.entries(detail.fields)) {
      if (key === "checkUrl")
        addFact(facts, fieldNames[key], githubLink(value));
      else if (value != null && typeof value !== "object")
        addFact(facts, fieldNames[key] || key, value);
    }
    panel.replaceChildren(source, facts);
  } catch (error) {
    if (request === eventRequest)
      panel.textContent = "事件读取失败 · " + error.message;
  }
}

byId("delivery-events").addEventListener("click", (event) => {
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
  if (link.href !== location.href) history.pushState(null, "", link.href);
  renderEvent(true);
});
window.addEventListener("popstate", () => {
  if (record) renderEvent();
});
byId("delivery-select").addEventListener("change", (event) => {
  location.assign(pageUrl(event.target.value));
});

async function loadDelivery() {
  const list = await getJson("");
  const params = new URLSearchParams(location.search);
  const requested = params.get("delivery");
  const select = byId("delivery-select");
  for (const row of list) {
    const option = element("option", row.workflowId);
    option.value = row.workflowId;
    select.append(option);
  }
  if (!list.length) {
    byId("delivery-notice").textContent = "暂无已签收的真实交付记录。";
    return;
  }
  byId("delivery-picker").hidden = false;
  const selected =
    requested == null
      ? list[0]
      : list.find((row) => row.workflowId === requested);
  if (!selected) {
    select.selectedIndex = -1;
    byId("delivery-notice").textContent =
      "找不到此任务的签收记录。请从已签收任务中选择。";
    return;
  }
  select.value = selected.workflowId;
  if (requested == null) {
    history.replaceState(
      null,
      "",
      pageUrl(selected.workflowId, params.get("event")),
    );
  }
  record = await getJson("/" + encodeURIComponent(selected.workflowId));
  renderRecord();
  await renderEvent(params.has("event"));
}

loadDelivery().catch((error) => {
  byId("delivery-notice").textContent = "签收记录读取失败 · " + error.message;
});
