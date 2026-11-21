"use strict";

(() => {
  const sources = {
    capture: "本地试验捕获",
    "recorded-trace": "归档事件轨迹",
    "manifest-steps": "归档业务摘要",
  };
  const fields = {
    activityName: "活动", approvalMatches: "批准与候选匹配",
    approvalPrMatched: "批准的 PR 匹配", approvalPresent: "已有批准",
    approvalRepositoryMatched: "批准的仓库匹配", approvalSha: "批准的 SHA",
    approvalShaMatched: "批准的 SHA 匹配", attempt: "本次尝试",
    attemptLimit: "最大尝试次数", baseSha: "基准 SHA", branchMatched: "分支匹配",
    candidatePresent: "已有候选", checkUrl: "检查地址", checkUrlPresent: "已记录检查地址",
    ciHeadMatchesCandidate: "CI 检查的 SHA 与候选匹配", ciSource: "CI 来源",
    ciStatus: "CI 状态", count: "数量", decisionIdPresent: "已记录批准决定 ID",
    entryCount: "记录数", eventType: "事件类型", expected: "预期结果",
    failureObserved: "已观察到失败", finalCandidateMatched: "最终候选匹配",
    headMatchesCandidate: "当前 head 与候选匹配", headSha: "当前 head SHA",
    headSource: "head 来源", identityMatched: "身份匹配", intervalSeconds: "等待间隔（秒）", iteration: "迭代次数",
    matchingCount: "匹配数", matchingWorktreePlaceCount: "匹配的工作树位置数",
    maxRepairs: "返修次数上限", mergeSha: "合并 SHA", mode: "执行模式", outcome: "结果",
    phase: "工作流阶段", pr: "PR", previousFailureObserved: "已观察到前次失败",
    previousSha: "前次候选 SHA", probe: "反例探针", proposedSha: "提议的 SHA",
    receiptObserved: "已观察到反馈回执", receiptPresent: "已有反馈回执",
    repositoryMatched: "仓库匹配", resultPresent: "已记录返回值",
    retryLimitBounded: "已限制重试次数", returnedSha: "返回的 SHA", rootMatched: "根目录匹配",
    scheduleToStartSeconds: "排队时限（秒）", scheduledEventId: "调度事件号",
    sessionFingerprint: "会话指纹", sessionMatched: "会话匹配", sha: "SHA", signalPayloadPresent: "信号含有数据",
    shaMatches: "SHA 匹配", simulated: "模拟外部响应", startToCloseSeconds: "执行时限（秒）",
    startedEventId: "启动事件号", state: "状态", status: "状态", success: "成功",
    summaryPresent: "已记录摘要", updateName: "更新名称", verdict: "判定结果",
    worktreeBoundCount: "已绑定工作树数", worktreeMatched: "工作树匹配",
    worktreePlaceCount: "工作树位置数",
  };
  const verdicts = {
    eligible: "准入", "missing-approval": "缺少批准",
    "stale-candidate": "候选已过期", "unverified-candidate": "候选未通过验证",
  };
  const values = {
    acknowledgement: { lost: "丢失", received: "已收到" },
    ciSource: { "local-fixture": "本地试验夹具" },
    ciStatus: { passed: "通过", failed: "失败", pending: "等待中" },
    expected: verdicts, verdict: verdicts, headSource: { "local-fixture": "本地试验夹具" },
    intentState: { pending: "待核对", complete: "已核对完成" },
    mode: { "local-temporal-fixture-adapters": "本地 Temporal 与试验适配器" },
    phase: { initial: "初始", merged: "已合并", "reconciliation-required": "待核对" },
    state: { done: "已完成" },
    status: { accepted: "已接受", pending: "等待中" },
  };

  function label(dictionary, key) {
    return Object.hasOwn(dictionary, key) ? dictionary[key] : undefined;
  }

  function valueNode(value, key) {
    if (Array.isArray(value)) {
      if (!value.length) return el("span", "", "空列表");
      const list = el("ul");
      for (const item of value) {
        const entry = el("li");
        entry.append(valueNode(item, key));
        list.append(entry);
      }
      return list;
    }
    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value);
      if (!entries.length) return el("span", "", "未记录字段");
      const facts = el("dl", "human-fields");
      for (const [field, item] of entries) {
        const title = label(feedbackFields, field) || label(fields, field) || field;
        const content = el("dd");
        content.append(valueNode(item, field));
        facts.append(el("dt", "", title), content);
      }
      return facts;
    }
    let text = value;
    if (value == null) text = "未记录";
    else if (value === "") text = "空字符串";
    else if (typeof value === "boolean") text = value ? "是" : "否";
    else if (typeof value === "string") text = label(label(values, key) ?? {}, value) ?? value;
    return el("span", "", text);
  }

  function field(title, content) {
    const group = el("div", "detail-field");
    const description = el("dd");
    description.append(content);
    group.append(el("dt", "", title), description);
    return group;
  }

  function facts(record) {
    const body = el("dl", "detail-fields");
    for (const [key, title] of [["input", "输入"], ["decision", "判断"], ["output", "输出"]]) {
      body.append(field(title, valueNode(record[key], key)));
    }
    return body;
  }

  function references(options) {
    const { row, canOpenRelated, openRelated } = options;
    const ids = Array.isArray(row.relatedEventIds) ? row.relatedEventIds : [];
    const others = [...new Set(ids.filter(id => id != null).map(String))]
      .filter(id => id !== String(row.eventId));
    if (!others.length) return null;
    const links = el("div");
    for (const id of others) {
      if (links.childElementCount) links.append(" ");
      if (canOpenRelated(id) && openRelated) {
        const button = el("button", "back-to-step", "#" + id);
        button.type = "button";
        button.setAttribute("aria-label", "查看关联事件 #" + id);
        button.addEventListener("click", () => openRelated(id));
        links.append(button);
      } else {
        links.append(el("span", "", "#" + id));
      }
    }
    return field("关联事件", links);
  }

  window.renderExperimentHumanDetail = function (options) {
    const { row, display, source, coverage, evidenceLabel, sideLabel, eventLabel, returnToStep } = options;
    const root = el("div", "experiment-human-detail");
    const head = el("div", "detail-head");
    const heading = el("div");
    const layer = label(layerNames, row.layer);
    heading.append(
      el("span", "layer-tag" + (layer ? " " + row.layer : ""), layer || row.layer || "未知层"),
      el("h2", "", eventLabel + " · " + (row.title || row.stage || "事件")),
    );
    const origin = [sideLabel, "固定试验", label(sources, source) || source];
    if (coverage !== "summary" && evidenceLabel) origin.push(evidenceLabel);
    if ((row.stage === "merge" || row.output?.mergeSha) && !evidenceLabel?.includes("模拟")) {
      origin.push("模拟合并");
    }
    heading.append(el("p", "evidence-note", origin.filter(Boolean).join(" · ")));
    head.append(heading, eventStatus(display ?? unknownStatus));
    root.append(head);
    if (row.outcome && row.outcome !== row.decision) root.append(el("p", "", row.outcome));
    const body = facts(row);
    const related = references(options);
    if (related) body.append(related);
    root.append(body);

    if (Array.isArray(row.details) && row.details.length) {
      const section = el("div", "substeps");
      section.append(el("h3", "", row.evidence === "adapter" ? "适配器 / 规则执行细节" : "步骤细节"));
      for (const [index, step] of row.details.entries()) {
        const block = el("section", "substep");
        block.append(el("h4", "", (index + 1) + ". " + (step.title || "执行细节")), facts(step));
        section.append(block);
      }
      root.append(section);
    }
    if (returnToStep) {
      const back = el("button", "back-to-step", "返回所选步骤");
      back.type = "button";
      back.addEventListener("click", returnToStep);
      root.append(back);
    }
    return root;
  };
})();
