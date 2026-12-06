"use strict";

(() => {
  const sources = {
    capture: "本地试验捕获",
    "recorded-trace": "归档事件轨迹",
    "manifest-steps": "归档业务摘要",
  };
  const fields = {
    sourceWorkflowId: "候选归集 Workflow", sourceRunId: "候选归集 Run ID", sourceSlices: "源切片",
    sliceId: "切片", reportedSliceId: "回报中声明的切片", sliceCount: "切片数", repository: "仓库",
    runId: "父任务 Run ID", branch: "工作树分支", reportId: "会话回报 ID", writerLedgerEventId: "写入权账本事件号",
    acceptedSliceASha: "切片 A 的候选 SHA", acceptedSliceBSha: "切片 B 的候选 SHA",
    holderWorkspaceIdentity: "持有者登记的工作树身份", requesterHoldsResource: "请求方持有此树", workflowId: "请求任务", holderWorkflowId: "当前持有任务", sessionId: "会话编号", requestingSliceId: "请求切片", holderSliceId: "当前持有切片", holderOperationId: "持有操作键", launchCount: "会话启动次数", workspaceIdentity: "工作树身份", operationId: "派发操作键",
    activity: "Activity", activityId: "Activity ID", workflowType: "Workflow 类型",
    initialPhase: "首次取证阶段", childCandidateReadEventId: "子 Workflow 的首次读取事件",
    operationKey: "原操作键", round: "候选轮次",
    issue: "工单号", registrationCount: "登记数", createCount: "创建工作树次数", sessionCount: "执行会话数",
    deliveryCount: "交付 Workflow 数", exitCode: "CLI 退出码", childPrEventId: "子 Workflow 的 PR 确认事件",
    repository: "仓库", branch: "工作分支", targetBranch: "目标分支",
    initialHead: "起始 SHA", workspaceFingerprint: "工作树指纹",
    candidateSha: "候选 SHA", head: "托管端 head SHA", update: "Update",
    decisionId: "决定编号", messageFingerprint: "消息指纹",
    acceptedEventId: "批准受理事件", workflowTaskCompletedEventId: "工作流任务完成事件",
    acceptedRequestSequencingEventId: "批准请求排序事件", timerId: "计时器 ID",
    startToFireTimeout: "计时器时长", startToCloseTimeout: "执行超时",
    scheduleToStartTimeout: "调度至开始超时", scheduleToCloseTimeout: "调度至完成超时",
    heartbeatTimeout: "心跳超时", workflowTaskTimeout: "工作流任务超时",
    maximumAttempts: "最大尝试次数", retryState: "重试状态", failureKind: "失败类型",
    timeoutType: "超时类型", sendCount: "模拟发送次数", sendCountBefore: "核对前模拟发送次数",
    boundSessionFingerprint: "绑定会话指纹", targetSessionFingerprint: "目标会话指纹",
    operationFingerprint: "操作指纹", workerRestarted: "Worker 已重启",
    pushCount: "累计推送次数", preparedHead: "已确认的分支 SHA", observedPr: "推送前已见 PR",
    baseBranch: "目标分支", pushUncertain: "首次推送缺少回执", acknowledgement: "写入回执",
    createPostCount: "创建 PR 请求次数", createPushCount: "候选推送次数",
    prReadNumber: "本次读取的 PR 编号", prReadNumbers: "历次读取的 PR 编号",
    creationApplied: "PR 已创建", repositoryMatched: "仓库匹配",
    baseBranchMatched: "目标分支匹配", workflowMarkerMatched: "流程标记匹配",
    historyBodyMatched: "反馈正文匹配", messageIdMatched: "消息 ID 匹配",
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
    priorFeedbackEventId: "原失败反馈事件", priorFeedbackSendCount: "原反馈发送次数",
    repeatedCandidateSha: "重复报告的候选 SHA", reason: "核对依据", readNumber: "回读序号", sameRun: "同一 Run", runFingerprint: "Run 指纹",
    receiptUncertain: "合并回执不确定", runStatus: "取证时的 Run 状态", mergeWriteCount: "夹具累计合并请求数", maxRepairs: "返修次数上限", mergeSha: "合并 SHA", mode: "执行模式", outcome: "结果",
    phase: "工作流阶段", pr: "PR", previousFailureObserved: "已观察到前次失败",
    previousSha: "前次候选 SHA", probe: "反例探针", proposedSha: "提议的 SHA",
    receiptObserved: "已观察到反馈回执", receiptPresent: "已有反馈回执",
    repositoryMatched: "仓库匹配", resultPresent: "已记录返回值",
    retryLimitBounded: "已限制重试次数", remoteHead: "远端分支 SHA", returnedSha: "返回的 SHA", rootMatched: "根目录匹配",
    scheduleToStartSeconds: "排队时限（秒）", scheduledEventId: "调度事件",
    sessionFingerprint: "会话指纹", sessionMatched: "会话匹配", sha: "SHA", signalPayloadPresent: "信号含有数据",
    shaMatches: "SHA 匹配", simulated: "模拟外部响应", startToCloseSeconds: "执行时限（秒）",
    startedEventId: "启动事件", state: "状态", status: "状态", success: "成功",
    summaryPresent: "已记录摘要", updateName: "更新名称", verdict: "判定结果",
    worktreeBoundCount: "已绑定工作树数", worktreeMatched: "工作树匹配",
    worktreePlaceCount: "工作树位置数",
  };
  const verdicts = {
    eligible: "准入", "missing-approval": "缺少批准",
    "stale-candidate": "候选已过期", "unverified-candidate": "候选未通过验证",
  };
  const values = {
    mode: { split: "分开发布", combined: "合成发布" },
    reason: { "report-for-other-slice": "回报归属其他切片", "duplicate-report": "已处理的原回报", "candidate-outside-allowed-paths": "候选变更超出切片范围", "physical-worktree-held": "同一物理工作树已由另一身份持有", "confirmed-session-not-attached": "原会话当前未唯一挂在树上", "session-location-unavailable": "暂时无法核对会话挂接位置",
      "existing-session-attached": "工作树已有挂接的会话", "owner-state-changed": "持有者状态已变化",
      "operation-binding-mismatch": "原操作与请求身份不一致", "scope-mismatch": "原派发与请求范围不一致",
      "no-held-claim": "此操作当前没有写入权", "launch-already-attempted": "已有启动尝试，沿原操作核对",
      "launch-not-attempted": "尚未登记启动", "native-operation-mismatch": "Orca 操作键不一致", "session-mismatch": "会话身份不一致",
      "session-still-attached": "会话仍挂接", "worktree-held": "工作树已有持有者", "launch-receipt-unconfirmed": "启动回执尚未确认", "operation-released": "原操作已释放", "session-list-unavailable": "暂时无法读取会话列表", "branch-missing": "尚未看见远端分支", "remote-read-unavailable": "远端暂时无法读取",
      "remote-head-mismatch": "远端分支 SHA 与候选不同", "binding-or-scope": "任务绑定或范围不符" },
    acknowledgement: { lost: "丢失", received: "已收到" },
    ciSource: { "local-fixture": "本地试验夹具" },
    ciStatus: { passed: "通过", failed: "失败", pending: "等待中", stale: "候选已变化" },
    retryState: { RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED: "已达到最大尝试次数", RETRY_STATE_NON_RETRYABLE_FAILURE: "该失败不可重试" },
    failureKind: { applicationFailureInfo: "应用执行失败", timeoutFailureInfo: "超时", canceledFailureInfo: "已取消" },
    expected: verdicts, verdict: verdicts, headSource: { "local-fixture": "本地试验夹具" },
    intentState: { pending: "待核对", complete: "已核对完成" },
    mode: { "local-temporal-fixture-adapters": "本地 Temporal 与试验适配器" },
    phase: { "ready-for-integration": "待整合", "collecting-candidates": "归集候选", "pushing-initial-candidate": "正在准备首个候选分支", "awaiting-remote-read": "等待远端读取恢复", "awaiting-base-sync": "等待同步最新主线", "awaiting-initial-push-reconciliation": "等待核对首次推送", "creating-initial-pr": "发布首个 PR", "confirming-created-pr": "核对已创建的 PR",
      "awaiting-initial-publication-reconciliation": "等待找回首个 PR", initial: "初始", merged: "已合并", "reconciliation-required": "待核对", "awaiting-merge-reconciliation": "等待核对合并回执" },
    state: { done: "已完成" },
    status: { confirmed: "已确认", conflict: "证据冲突", accepted: "已接受", pending: "等待中", passed: "通过", failed: "未通过", stale: "候选已变化" },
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
        const title = label(fields, field) || field;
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
      const ref = options.evidenceId?.(id) ?? "#" + id;
      if (canOpenRelated(id) && openRelated) {
        const button = el("button", "back-to-step", ref);
        button.type = "button";
        button.setAttribute("aria-label", "查看关联事件 " + ref);
        button.addEventListener("click", () => openRelated(id));
        links.append(button);
      } else {
        links.append(el("span", "", ref));
      }
    }
    return field("关联事件", links);
  }

  function shortSha(value) {
    return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value) ? value.slice(0, 8) : "";
  }

  function summary(row, eventEvidence) {
    const input = row.input ?? {};
    const output = row.output ?? {};
    const event = eventEvidence?.fields ?? {};
    const pr = event.pr ?? input.pr ?? output.pr;
    const target = pr == null ? "候选 PR" : `PR #${pr}`;
    const sha = output.candidateSha ?? input.candidateSha ?? event.candidateSha ?? output.sha;
    const candidateId = shortSha(sha);
    const candidate = candidateId ? `候选 ${candidateId}` : "候选";
    const merge = shortSha(output.mergeSha ?? event.mergeSha);

    const writeCounts = output.pushCount != null && output.createPostCount != null
      ? `此时累计推送 ${output.pushCount} 次，创建 PR 请求 ${output.createPostCount} 次。` : "";

    switch (row.stage) {
      case "workflow-started": {
        if (!event.repository) break;
        const branch = event.branch ? ` 的 ${event.branch} 分支` : "";
        const targetBranch = event.targetBranch ? `，目标分支为 ${event.targetBranch}` : "";
        const session = event.sessionFingerprint ? `，绑定会话 ${event.sessionFingerprint}` : "";
        return `试验仓库 ${event.repository}${branch}已启动工作流${targetBranch}${session}。`;
      }
      case "candidate-read":
      case "activity-readCandidate-completed":
        if (output.repeatedCandidateSha && output.priorFeedbackSendCount === 1 && output.priorFeedbackEventId)
          return `原绑定会话再次报告了同一 SHA ${output.repeatedCandidateSha}，适配器未返回新候选。此前对应的失败反馈已发送一次并取得回执，可从关联事件核对。`;
        if (output.candidatePresent === false) return "此次读取尚未取得新候选。";
        if (output.candidatePresent || sha || row.outcome === "candidate-observed")
          return `已从会话读取${candidate}。`;
        break;
      case "activity-pushInitialCandidate-failed":
      case "activity-publishCandidate-failed":
        if (output.acknowledgement === "lost" && output.remoteHead && output.remoteHead === sha)
          return `模拟远端已收到${candidate}，Worker 未取得推送回执。` + writeCounts;
        break;
      case "activity-pushInitialCandidate-completed":
      case "initial-push":
        if ((output.returnedSha && output.returnedSha === sha) || row.outcome === "branch-ready")
          return `${candidate}的远端分支已就绪，可以继续发布首个 PR。`;
        break;
      case "initial-push-worker-replay":
        if (output.workerRestarted && output.sameRun)
          return `新 Worker 接手同一 Run，沿用${candidate}，等待只读核对原远端分支。` + writeCounts;
        break;
      case "initial-push-reconciliation":
      case "activity-reconcileInitialPush-completed":
        if (output.status === "confirmed" && output.remoteHead && output.remoteHead === sha)
          return `只读核对确认原远端分支指向${candidate}，可以继续发布首个 PR。` + writeCounts;
        if (output.status === "pending") return "本次回读尚未确认原远端分支，原 Run 继续等待。" + writeCounts;
        if (output.status === "conflict") return "远端分支或任务绑定与候选冲突，转人工核对。" + writeCounts;
        break;
      case "candidate-publish":
      case "activity-publishCandidate-completed":
        if (output.status === "created" && pr != null) {
          const count = output.createPostCount == null ? "" : "创建 PR 请求累计 " + output.createPostCount + " 次。";
          return "GitHub 已返回 " + target + " 的创建回执，详情和候选 SHA 尚未核对。" + count;
        }
        if (output.creationApplied === true && output.acknowledgement === "lost") {
          const count = output.createPostCount == null ? "" : "模拟创建请求共 " + output.createPostCount + " 次。";
          return "GitHub 已创建 " + target + "，但创建回执丢失。" + count;
        }
        if (output.creationApplied === true && output.acknowledgement === "received" && pr != null)
          return `已用原分支创建 ${target}，返回的 head 与${candidate}一致。` + writeCounts;
        if (candidateId && shortSha(output.returnedSha) && output.returnedSha.toLowerCase() !== sha.toLowerCase())
          return `${target} 返回的 head ${shortSha(output.returnedSha)} 与${candidate}不同，需核对。`;
        if (row.outcome === "published" || (pr != null && output.returnedSha))
          return `试验中已将${candidate}发布到 ${target}。`;
        break;
      case "known-pr-readback-worker-replay": {
        const count = output.createPostCount == null ? "" : "创建 PR 请求累计 " + output.createPostCount + " 次。";
        return "新 Worker 接手同一 Run，保留已创建的 " + target + "，继续按该编号只读核对。" + count;
      }
      case "created-publication-confirmation":
      case "activity-confirmCreatedPublication-completed": {
        const number = output.readNumber == null ? "按编号回读" : "第 " + output.readNumber + " 次按编号回读";
        const count = output.createPostCount == null ? "" : "创建 PR 请求累计 " + output.createPostCount + " 次。";
        if (output.status === "confirmed" && output.head === sha && output.remoteHead === sha)
          return number + "确认 " + target + " 与原候选 " + candidateId + " 匹配，可以继续检查 CI。" + count;
        if (output.status === "conflict") return number + "发现 " + target + " 与原任务绑定冲突，转人工核对。" + count;
        return number + "尚未读到完整的 " + target + " 绑定证据，原 Run 继续等待。" + count;
      }
      case "initial-publication-reconciliation":
      case "activity-reconcileInitialPublication-completed": {
        const number = output.readNumber == null ? "" : "第 " + output.readNumber + " 次回读";
        if (output.status === "confirmed" && pr != null && candidateId) {
          const ref = output.remoteHead && output.remoteHead === output.head ? "，远端分支也指向同一 SHA" : "";
          return number + "确认唯一的 " + target + " 指向原任务的候选 " + candidateId + ref + "，可以继续检查 CI。";
        }
        if (output.status === "conflict") return number + "发现 PR 与原任务绑定冲突，等待人工核对。";
        return number + "尚未取得唯一匹配的 PR，原 Run 继续等待。";
      }
      case "ci-check":
      case "activity-inspectCandidate-completed": {
        const result = output.ciStatus ?? event.status ?? row.outcome?.replace(/^ci-/, "");
        const verdict = label(values.ciStatus, result);
        if (!verdict) break;
        const head = output.headSha ?? event.head;
        const checked = pr == null ? candidate : `${target} 的${candidate}`;
        let match = "";
        if (shortSha(head) && shortSha(sha)) {
          match = head.toLowerCase() === sha.toLowerCase()
            ? "，回读的 head 与候选一致" : `，回读的 head ${shortSha(head)} 与候选不同，需核对`;
        }
        if (input.approvalSha && output.mergeWriteCount != null)
          return `${checked} 的合并前复核结果为${verdict}${match}。本次复核时，模拟 GitHub 已收到 ${output.mergeWriteCount} 次合并 PUT。`;
        return `${checked} 的 CI 检查结果为${verdict}${match}。`;
      }
      case "approved-ci-worker-replay":
        return output.sameRun && output.mergeWriteCount === 0
          ? `新 Worker 已接手同一 Run，继续按原批准核对 ${target}。重启前后的 CI 均为待定，模拟 GitHub 收到 0 次合并 PUT。`
          : row.decision;
      case "workflow-task-failed":
        if (output.runStatus === "RUNNING") return "Worker 处理合并失败事件时出错。取证时 Run 仍在运行，业务阶段未取得。";
        break;
      case "activity-mergeCandidate-failed":
        if (output.ciStatus === 'pending')
          return '合并适配器最后一次检查时，同一 SHA 的 CI 仍待定。' +
            (output.mergeWriteCount === 0 ? '模拟 GitHub 此时收到 0 次合并 PUT。' : '');
        if (output.acknowledgement === "lost" && output.mergeWriteCount != null)
          return `模拟 GitHub 已合并 ${target}，返回给 Worker 的回执丢失。夹具记录到 ${output.mergeWriteCount} 次合并请求。`;
        break;
      case "merge-worker-replay":
        return `Worker 重启后接手同一 Run，沿用原批准核对 ${target}。此时夹具累计收到 ${output.mergeWriteCount} 次合并请求。`;
      case "initial-publication-worker-replay": {
        const count = output.createPostCount == null ? "" : "创建请求仍为 " + output.createPostCount + " 次。";
        if (output.phase === "awaiting-initial-publication-reconciliation")
          return "Worker 重启后接手同一 Run，候选 SHA " + (output.candidateSha || "未记录") + "，仍等待核对首次创建的 PR。" + count;
        return "Worker 重启后接手同一 Run。" + count;
      }
      case "activity-reconcileMerge-completed":
      case "merge-reconciliation": {
        const count = output.mergeWriteCount != null ? `夹具累计收到 ${output.mergeWriteCount} 次合并请求。` : "";
        if (output.status === "confirmed" && merge) return `只读核对确认 ${target} 的获批候选已合并，合并提交为 ${merge}。${count}`;
        if (output.status === "pending") return `${output.reason || `当前回读缺少确认 ${target} 已合并的证据`}。原 Run 继续等待。${count}`;
        if (output.status === "conflict") return "回读证据与原合并绑定冲突，需人工核对。";
        break;
      }
      case "activity-mergeCandidate-completed":
      case "merge":
        if (merge) return `已取得 ${target} 的模拟合并回执，${candidate} 对应的合并提交为 ${merge}。` +
          (output.mergeWriteCount != null ? `模拟 GitHub 累计收到 ${output.mergeWriteCount} 次合并 PUT。` : '');
        if (row.outcome === "merged") return `归档记录了 ${target} 的模拟合并结果。`;
        break;
      case "activity-sendFeedback-failed":
        if (output.acknowledgement === "lost") {
          const session = output.targetSessionFingerprint ? `会话 ${output.targetSessionFingerprint}` : "原会话";
          const count = output.sendCount == null ? "" : `，模拟传输共发送 ${output.sendCount} 次`;
          return `${candidate}的失败反馈已发往${session}${count}。回执丢失，原操作待核对。`;
        }
        break;
      case "feedback-delivery":
        if (row.outcome === "delivered") return `归档记录显示${candidate}的失败反馈已回传。`;
        if (row.outcome === "activity-failed") return `归档记录显示${candidate}的反馈发送 Activity 失败。`;
        break;
      case "recovery-reconciliation": {
        const before = output.sendCountBefore;
        const after = output.sendCount;
        const count = before != null && after != null ? `模拟发送次数 ${before} → ${after}。`
          : after != null ? `模拟发送次数为 ${after}。` : "";
        if (output.messageIdMatched === true && output.intentState === "complete")
          return `已用原会话的消息核对回执，原操作核对完成。${count}`;
        if (output.messageIdMatched === false && output.intentState === "pending")
          return `原会话缺少匹配的反馈消息，原操作仍待核对。${count}`;
        if (output.workerRestarted && output.phase === "reconciliation-required")
          return `Worker 重启后，工作流仍待核对。${count}`;
        break;
      }
      case "workflow-execution-update-accepted":
        if (input.updateName === "approve" && shortSha(input.approvalSha) && pr != null)
          return `工作流已接受 ${target} 的批准请求，获批候选为 ${shortSha(input.approvalSha)}。`;
        break;
      case "approval-request":
        if (row.outcome === "accepted") return "归档记录显示工作流已接受批准请求。";
        break;
      case "approval-update":
        if (row.outcome === "approved") return "归档记录显示批准请求已完成。";
        break;
      case "workflow-completed":
        if (output.phase === "reconciliation-required") return "工作流已返回待核对状态，原操作需要核对。";
        if (output.phase === "merged") return "工作流已返回合并完成。";
        break;
      case "workflow":
        if (row.outcome === "workflow-completed") return "归档记录显示工作流已结束。";
    }
    return row.decision || row.outcome || "此步骤的已记录信息见下方。";
  }

  function eventReference(key, value, options) {
    if (!/EventId$/.test(key) || !options.canOpenRelated?.(value)) return valueNode(value, key);
    const button = el("button", "back-to-step", "#" + value);
    button.type = "button";
    button.setAttribute("aria-label", "查看" + (label(fields, key) || "关联事件") + " #" + value);
    button.addEventListener("click", () => options.openRelated(value));
    return button;
  }

  function evidence(options) {
    const { row, source, eventEvidence, evidenceFile } = options;
    const section = el("section", "substeps");
    section.append(el("h3", "", "事件证据"));
    const list = el("dl", "human-fields experiment-evidence-fields");
    const add = (title, content) => {
      const dd = el("dd");
      dd.append(content);
      list.append(el("dt", "", title), dd);
    };
    add("证据来源", el("span", "", label(sources, source) || source || "未记录"));
    if (row.evidence === "writer-ledger" || row.evidence === "writer-cli" || row.evidence === "slice-pr-delivery") {
      add("来源编号", el("span", "", options.evidenceId(row.eventId)));
      if (evidenceFile) add("原件", el("span", "", evidenceFile));
      if (options.rawResource) {
        for (const id of new Set([row.eventId, ...(row.sourceRefs ?? [])]))
          add("回读记录", options.rawResource(id));
      } else {
        const sources = row.evidence === "slice-pr-delivery" ? "父子 Run、CLI 与传输记录" : "CLI、传输与资源账本";
        add("留存范围", el("span", "", "此归档保留步骤投影。本地捕获可回读" + sources + "原件。"));
      }
    } else if (row.evidence === "scenario") {
      if (evidenceFile) add("原件", el("span", "", evidenceFile));
      add("来源记录", el("span", "", "试验观察，关联的 Temporal 事件见上方"));
    } else if (!eventEvidence) {
      add("原始事件", el("span", "", "此记录未保存可回读的原始历史"));
    } else {
      add("原件", el("span", "", evidenceFile || "本地试验捕获"));
      add("来源记录的时间", el("span", "", eventEvidence.time || "时间未记录"));
      add("事件类型", el("span", "", eventEvidence.eventType || "未记录"));
      for (const [key, value] of Object.entries(eventEvidence.fields ?? {})) {
        add(label(fields, key) || key, eventReference(key, value, options));
      }
    }
    if (row.evidence === "slice-collection") {
      if (options.rawResource) {
        for (const id of new Set([row.eventId, ...(row.sourceRefs ?? [])])) add("回读记录", options.rawResource(id));
      } else {
        add("留存范围", el("span", "", "此归档保留步骤投影。本地捕获还可回读原始 Temporal、CLI 与传输记录。"));
      }
    }
    section.append(list);
    return section;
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
    root.append(el("p", "", summary(row, options.eventEvidence)));
    const body = facts(row);
    const related = references(options);
    if (related) body.append(related);
    root.append(body);
    root.append(evidence(options));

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
