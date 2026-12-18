// Pure read-only projections for issue-centric development tracking, candidate-vs-mainline diffs,
// post-merge mainline verification, local mainline checkout status, and historical issue review.
import {auditProject,keyOf,qualityPortfolio} from './governance.js';
import {businessProtection,regressionPlan} from './impact.js';
import {sameRepository,repositoryKey,repositoryEntry,compareRuns,deliveryFor,isEarlier,projectSnapshot,recordIssues,roundKind,selectQualityRuns,staleMainline} from './projection.js';
import {protectionChanged,remediationEvidence,findingChecks,mainlineCaseGap} from './remediation-plan.js';

const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting', 'cancelling']);
const CLOSED_STATUSES = new Set(['failed', 'cancelled']);

export const stepLabels = Object.freeze({
  approve_investigation: '待批准调查',
  join_investigation: '只读调查',
  run_investigation: '只读调查',
  close_topic: '整理结论',
  opening: '建树与启动',
  coding: '开发中',
  reviewing: '独立审查',
  publishing: '路径门禁与发 PR',
  checking_ci: '等待 CI',
  awaiting_approval: '待合并批准',
  rechecking: '批准后重测',
  merging: '合并回读',
  plan: '任务规划',
  fork_children: '并行派发',
  join_children: '等待子任务汇聚',
  aggregate: '汇总结论',
  planning: '任务规划',
  forking: '并行派发',
  joining: '汇聚结果',
  summarizing: '汇总结论',
});

export const statusLabels = Object.freeze({
  queued: '排队中',
  running: '进行中',
  waiting: '等待中',
  cancelling: '取消中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
});

export const verificationLabels = Object.freeze({
  verified: ['复核通过', 'good'],
  reopened: ['复核失败 · 回到待处理', 'bad'],
  review: ['保留待核实', 'warn'],
  waiting: ['待主线复核', 'warn'],
  pending: ['尚未合入', ''],
  analysis: ['只读调查', ''],
});

export const candidateStateLabels = Object.freeze({
  passed: ['当前候选通过', 'good'],
  failed: ['开发测试失败', 'bad'],
  review: ['待复核', 'warn'],
  'stale-candidate': ['候选已更新 · 旧轮次无效', 'warn'],
  unstable: ['检出有变化 · 待复核', 'warn'],
  unverified: ['来源待核对', 'warn'],
  'no-test': ['暂无测试', 'warn'],
});

export const syncStatusLabels = Object.freeze({
  synced: ['已同步', 'good'],
  ahead: ['领先', 'blue'],
  behind: ['落后', 'warn'],
  diverged: ['分叉', 'bad'],
  unknown: ['未知', 'warn'],
});

const byId = items => new Map((items ?? []).map(item => [item.id, item]));


export function taskStageLabel(task) {
  if (!task) return '未知';
  if (task.mergeState === 'unverified') return '合入状态待核对';
  if (task.mergeState === 'merged') return '已合入';
  if (ACTIVE_STATUSES.has(task.status) && task.step && stepLabels[task.step]) return stepLabels[task.step];
  return statusLabels[task.status] ?? task.status;
}

export function allRepositories(records) {
  const byLower = new Map();
  const add = repo => {
    if (typeof repo !== 'string' || !repo.trim()) return;
    const key = repositoryKey(repo);
    if (!byLower.has(key)) byLower.set(key, repo);
  };
  for (const s of records.snapshots ?? []) add(s.catalog?.repository);
  for (const m of records.mainlines ?? []) add(m.repository);
  for (const p of records.work?.projects ?? []) add(p.repository);
  for (const d of records.work?.deliveries ?? []) add(d.repository);
  for (const t of records.work?.tasks ?? []) add(t.repository);
  for (const c of records.checkouts?.checkouts ?? []) add(c.repository);
  for (const t of records.remediation?.tasks ?? []) add(t.repository);
  return [...byLower.values()];
}

const isCaseFailure = c => c.status === 'fail';

export function snapshotSummary(snapshot) {
  const view = projectSnapshot(snapshot);
  const passed = view.cases.filter(c => c.status === 'pass' && !c.fileFailed).length;
  const failedCases = view.cases.filter(isCaseFailure).map(c => {
    const behaviors = view.behaviors.filter(b => b.cases.some(item => item.id === c.id));
    const componentIds = [...new Set(behaviors.flatMap(b => b.componentIds))];
    const features = [...new Set(behaviors.map(b => b.feature))];
    return {
      id: c.id,
      name: c.name,
      file: c.file,
      status: c.status,
      behaviorIds: behaviors.map(b => b.id),
      features,
      componentIds,
    };
  });
  const failedFileList = (snapshot.files ?? []).filter(f => !f.success).map(f => f.file);
  const failedFiles = failedFileList.length;
  return {
    passed,
    total: view.cases.length,
    failedCount: failedCases.length,
    failedFiles,
    failedFileList,
    hasFailure: failedCases.length > 0 || failedFiles > 0,
    failedCases,
    unobserved: view.cases.length - passed - failedCases.length,
  };
}

function defaultBranchFor(records, repository) {
  const mainline = records.mainlines?.find(m => sameRepository(m.repository, repository));
  if (mainline?.status === 'verified' && mainline.branch) return mainline.branch;
  const project = records.work?.projects?.find(p => sameRepository(p.repository, repository));
  if (project?.baseBranch) return project.baseBranch;
  const checkout = records.checkouts?.checkouts?.find(c => sameRepository(c.repository, repository));
  if (checkout?.defaultBranch) return checkout.defaultBranch;
  return null;
}

function candidateShaOf(snapshot, records) {
  const delivery = deliveryFor(snapshot, records);
  if (delivery?.source === 'pinned' && delivery.headSha) {
    return {candidateSha: delivery.headSha, testedSha: snapshot.headSha, deliverySource: 'pinned', pr: delivery.pr ?? null, delivery};
  }
  if (delivery?.source === 'project') {
    return {
      candidateSha: snapshot.ci?.delivery?.headSha ?? null,
      testedSha: snapshot.headSha,
      deliverySource: 'project',
      pr: snapshot.ci?.delivery?.pr ?? null,
      delivery,
    };
  }
  return {candidateSha: snapshot.headSha, testedSha: snapshot.headSha, deliverySource: 'local', pr: null, delivery: null};
}

const taskKeyOf = task => task?.runId ?? task?.taskId ?? null;

function sameRepoTasks(task, records, repoTasks) {
  const raw = repoTasks ?? [...(records.work?.deliveries ?? []), ...(records.work?.tasks ?? [])];
  const seen = new Set();
  const out = [];
  for (const row of raw) {
    if (!row || !sameRepository(row.repository, task.repository)) continue;
    const key = taskKeyOf(row);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(row);
  }
  return out;
}

function pinnedPr(info, snapshot, repository) {
  const event = info.delivery;
  return event?.source === 'pinned' && event.event === 'pull_request' &&
    sameRepository(event.repository, repository) && event.testedSha === snapshot.headSha &&
    Boolean(event.headSha && event.runId && event.attempt);
}

// A shared PR is never enough to infer ownership. An earlier attempt of the
// same recorded CI run may be viewed in history, but cannot validate the task.
function ownsHistory(task, info) {
  const event = info.delivery;
  return task.pr === info.pr && task.sha === info.candidateSha &&
    task.ciRunId != null && String(task.ciRunId) === event.runId && task.ciAttempt >= event.attempt &&
    (task.ciAttempt !== event.attempt || ((!task.testedSha || task.testedSha === event.testedSha) &&
      (!task.testedBaseSha || task.testedBaseSha === event.baseSha)));
}

function supersedes(other, report) {
  const receipt = report.snapshot.ci?.delivery;
  return pinnedPr(other, other.snapshot, report.snapshot.catalog.repository) &&
    other.pr === report.pr && other.candidateSha === report.candidateSha &&
    other.delivery.runId === receipt?.runId && other.delivery.attempt > receipt.attempt;
}

// Display preference only. No fallback selected here can set matched.
function preferredReport(reports, sha, ciRunId) {
  const current = reports.filter(r => r.candidateSha === sha);
  const runId = ciRunId ?? current[0]?.snapshot.ci?.delivery?.runId;
  if (!runId) return current[0];
  const sameRun = current.filter(r => r.snapshot.ci?.delivery?.runId === runId);
  return sameRun.sort((a,b) => b.snapshot.ci.delivery.attempt - a.snapshot.ci.delivery.attempt ||
    Number(b.summary.hasFailure) - Number(a.summary.hasFailure))[0] ?? current[0];
}

// Evaluate trusted snapshot linkage and candidate match for a single delivery task.
// Bind strictly by unique same-repo task+PR, candidate SHA, tested SHA, known CI runId, and exact attempt.
// Never let unverified, conflicted, stale rerun, branch-only, or same-SHA reports show current passed.
export function evaluateTaskCandidate(task, repoSnapshots, records, {defaultBranch, branchTaskCounts = new Map(), repoTasks} = {}) {
  const trusted = [];
  const unverified = [];
  const peers = sameRepoTasks(task, records, repoTasks);
  const myKey = taskKeyOf(task);
  const duplicatePr = Boolean(task.pr && peers.some(peer =>
    peer !== task && (!myKey || taskKeyOf(peer) !== myKey) && peer.pr === task.pr
  ));
  const branchCount = task.branch ? (branchTaskCounts.get(task.branch) ?? 0) : 0;

  for (const snapshot of repoSnapshots) {
    const kind = roundKind(snapshot);
    if (kind === 'mainline' || kind === 'experiment' || kind === 'legacy') continue;
    const info = candidateShaOf(snapshot, records);
    if (kind === 'pr') {
      const event = info.delivery;
      const pinned = task.pr && info.pr === task.pr && pinnedPr(info, snapshot, task.repository);
      const historical = pinned && duplicatePr && CLOSED_STATUSES.has(task.status) &&
        ownsHistory(task, info) && !peers.some(peer => taskKeyOf(peer) !== myKey && ownsHistory(peer, info));
      if (pinned && (!duplicatePr || historical)) {
        trusted.push({snapshot, linkKind: 'pinned-pr', ...info, summary: snapshotSummary(snapshot)});
      } else if (task.pr && (info.pr === task.pr || event?.pr === task.pr)) {
        const linkKind = duplicatePr ? 'duplicate-pr'
          : event?.source === 'pinned' ? 'mismatched-pr' : 'project-pr';
        unverified.push({snapshot, linkKind, ...info, summary: snapshotSummary(snapshot)});
      }
      continue;
    }
    // Local development reports matching only by branch or SHA never establish current passed status;
    // keep them as unverified history for maintainer inspection.
    if (kind === 'development' && task.branch && task.branch !== defaultBranch && snapshot.round?.branch === task.branch) {
      unverified.push({snapshot, linkKind: 'branch-local', ...info, summary: snapshotSummary(snapshot)});
    }
  }

  trusted.sort((a, b) => compareRuns(a.snapshot, b.snapshot));
  unverified.sort((a, b) => compareRuns(a.snapshot, b.snapshot));

  const taskSha = typeof task.sha === 'string' && task.sha ? task.sha : null;
  const taskCiRunId = task.ciRunId != null && task.ciRunId !== '' ? String(task.ciRunId) : null;
  const taskCiAttempt = Number.isSafeInteger(task.ciAttempt) && task.ciAttempt > 0 ? task.ciAttempt : null;

  let matched = null;
  let validationStatus = 'no-test';
  let matchState = 'no-test';
  let matchNote = '尚无匹配该任务的可信 PR 测试快照';

  if (task.ciPending) {
    validationStatus = matchState = 'unverified';
    matchNote = '合并前重测请求尚未确认，首轮及预期重测报告仅供核对';
  } else if (duplicatePr) {
    validationStatus = 'unverified';
    matchState = 'unverified';
    matchNote = `同仓多个任务共用 PR #${task.pr}，存在归属冲突，不能显示当前通过，已保留历史供核对`;
  } else if (!taskSha) {
    if (trusted.length || unverified.length) {
      validationStatus = 'unverified';
      matchState = 'unverified';
      matchNote = '任务缺少当前候选完整 SHA，无法核实当前测试归属，历史轮次已保留供核对';
    } else {
      matchNote = '任务尚未产生候选提交与测试快照';
    }
  } else if (!trusted.length || (!trusted.some(r => r.candidateSha === taskSha) &&
      unverified.some(r => r.linkKind === 'project-pr' && r.candidateSha === taskSha))) {
    if (unverified.some(item => item.linkKind === 'project-pr')) {
      validationStatus = 'unverified';
      matchState = 'unverified';
      matchNote = '仅有项目自报 PR 报告，尚未核对交付摘要，不能作为当前候选通过依据';
    } else if (unverified.some(item => item.linkKind === 'mismatched-pr')) {
      validationStatus = 'unverified';
      matchState = 'unverified';
      matchNote = 'PR 报告受测提交、仓库或事件与交付摘要不符，留待核对并保留历史';
    } else if (unverified.some(item => item.linkKind === 'branch-local')) {
      validationStatus = 'unverified';
      matchState = 'unverified';
      matchNote = '仅有同分支本地开发报告，缺少已核对的 PR CI 交付回执，不能代表当前候选通过，已保留历史';
    } else if (task.branch && branchCount > 1) {
      validationStatus = 'unverified';
      matchState = 'unverified';
      matchNote = '多个任务共用同一分支，本地开发报告无法自动归属，请核对已验真的 PR 报告';
    } else if (task.ciFailure) {
      validationStatus = 'unverified';
      matchState = 'unverified';
      matchNote = '控制端记录当前候选 CI 失败返修，尚未导入对应失败报告，留待核对';
    }
  } else {
    const shaMatched = trusted.filter(item => item.candidateSha === taskSha);
    if (!shaMatched.length) {
      validationStatus = 'stale-candidate';
      matchState = 'mismatch';
      matchNote = `最新已核对 PR 报告覆盖旧候选 ${trusted[0].candidateSha.slice(0, 9)}，与当前候选 ${taskSha.slice(0, 9)} 不符，旧绿灯不能代表新候选`;
    } else if (!taskCiRunId || !taskCiAttempt) {
      validationStatus = 'unverified';
      matchState = 'unverified';
      matchNote = '任务还未确认 CI 运行号和尝试号，报告仅供核对';
    } else {
      const runMatched = shaMatched.filter(item => String(item.delivery.runId) === taskCiRunId);
      const attemptMatched = runMatched.filter(item => item.delivery.attempt === taskCiAttempt);
      if (!runMatched.length) {
        validationStatus = 'unverified';
        matchState = 'mismatch';
        matchNote = `当前候选 PR 报告的 CI 运行号与任务已知运行 #${taskCiRunId} 不符，留待核对并保留历史`;
      } else if (runMatched.some(item => !Number.isSafeInteger(item.delivery.attempt) ||
          item.delivery.attempt < 1 || item.delivery.attempt > taskCiAttempt)) {
        // The task view can lag behind a rerun. An older matching green is no longer authoritative.
        validationStatus = 'unverified';
        matchState = 'mismatch';
        matchNote = `CI 报告尝试号无效或已超过任务记录的第 ${taskCiAttempt} 次，等待同步核对`;
      } else if (!attemptMatched.length) {
        validationStatus = 'stale-candidate';
        matchState = 'mismatch';
        matchNote = `仅有旧 CI 尝试的报告，当前任务已进入尝试 #${taskCiAttempt}，重跑旧绿灯不能代表当前尝试`;
      } else if (attemptMatched.length > 1) {
        validationStatus = 'unverified';
        matchState = 'unverified';
        matchNote = '同一 CI 运行与尝试存在多份冲突报告，不能按时间代选，留待核对';
      } else {
        const candidateItem = attemptMatched[0];
        const sourceDegraded = Boolean(projectionFault(records.work, task.repository) || records.work?.truncated || recordIssues(records, task.repository).length);
        if ((task.testedSha && task.testedSha !== candidateItem.delivery.testedSha) ||
            (task.testedBaseSha && task.testedBaseSha !== candidateItem.delivery.baseSha)) {
          validationStatus = 'unverified';
          matchState = 'mismatch';
          matchNote = '控制端实测提交或基点与报告不一致，不能核实当前候选';
        } else if (candidateItem.summary.hasFailure) {
          matched = candidateItem;
          validationStatus = 'failed';
          matchState = 'matched';
          matchNote = matched.summary.failedCount > 0 && matched.summary.failedFiles > 0
            ? `当前候选匹配，存在 ${matched.summary.failedCount} 条失败用例与 ${matched.summary.failedFiles} 个失败测试文件`
            : matched.summary.failedCount > 0
              ? `当前候选匹配，存在 ${matched.summary.failedCount} 条失败用例`
              : `当前候选匹配，测试文件运行失败（${matched.summary.failedFileList.join('、')}）`;
        } else if (task.linkStatus === 'unverified') {
          validationStatus = 'unverified';
          matchState = 'unverified';
          matchNote = '任务工单归属存在冲突或待核对，不能显示当前通过，已保留历史供核对';
        } else if (task.ciFailure) {
          validationStatus = 'unverified';
          matchState = 'unverified';
          matchNote = '控制端记录当前候选 CI 失败返修，该绿灯报告与返修状态冲突，不能显示当前通过';
        } else if (candidateItem.snapshot.dirty || candidateItem.snapshot.checkoutChanged) {
          matched = candidateItem;
          validationStatus = 'unstable';
          matchState = 'unstable';
          matchNote = '采集时检出有本地修改或版本变化，不能代表当前候选';
        } else if (sourceDegraded) {
          matched = candidateItem;
          validationStatus = 'unverified';
          matchState = 'unverified';
          matchNote = '任务或测试来源存在异常或截断，无法确认同仓唯一绑定，暂不显示当前通过';
        } else if (candidateItem.summary.total === 0 || candidateItem.summary.passed < candidateItem.summary.total) {
          matched = candidateItem;
          validationStatus = 'review';
          matchState = 'matched';
          matchNote = matched.summary.total === 0
            ? '当前候选匹配，但清单缺少已登记用例，需核实'
            : `当前候选匹配，但仍有 ${matched.summary.total - matched.summary.passed} 条未取得通过证据`;
        } else {
          matched = candidateItem;
          validationStatus = 'passed';
          matchState = 'matched';
          matchNote = '受测提交、候选 SHA 与 CI 运行/尝试均与当前任务一致，已登记用例全部通过';
        }
      }
    }
  }

  // The controller can report a failure before its test artifact arrives.
  if (task.ciFailure && !matched && !duplicatePr && taskSha && task.linkStatus !== 'unverified') {
    const confirmed = taskCiRunId && taskCiAttempt;
    validationStatus = confirmed ? 'failed' : 'unverified';
    matchState = 'unverified';
    matchNote = confirmed
      ? '控制端已确认当前候选 CI 失败，尚无一致的失败报告，历史轮次仅供核对'
      : '控制端记录 CI 失败返修，运行号或尝试号缺失，报告归属待核对';
  }

  const currentReport = taskSha && !matched && !task.ciFailure
    ? preferredReport(trusted, taskSha, taskCiRunId) ??
      preferredReport(unverified.filter(item => item.linkKind === 'project-pr'), taskSha, taskCiRunId)
    : null;
  const latest = matched ?? (task.ciFailure ? null : currentReport ?? trusted[0] ?? null);
  // The task may have failed even when no report can be bound to that failure.
  const taskStatus = task.ciFailure && taskSha ? 'failed' : validationStatus;

  return {
    validationStatus,
    taskStatus,
    matchState,
    matchNote,
    latest,
    matched,
    snapshots: trusted,
    unverifiedSnapshots: unverified,
  };
}

// Unified candidate-match description shared by the issue context banner and the case evidence dialog,
// ensuring both always agree on authoritative CI run/attempt/source binding (R04).
export function describeRunCandidateMatch(item, currentRun, records = {}) {
  const reportDelivery = currentRun ? deliveryFor(currentRun, records) : null;
  const reportCiRunId = reportDelivery?.runId ?? currentRun?.ci?.delivery?.runId ?? null;
  const reportCiAttempt = reportDelivery?.attempt ?? currentRun?.ci?.delivery?.attempt ?? null;
  const reportDeliverySource = !currentRun ? null
    : reportDelivery?.source === 'pinned' ? '已核对交付摘要'
      : reportDelivery?.source === 'project' ? '项目自报（未核对）'
        : '本地开发 / 非 PR 交付';
  const task = item?.task ?? null;
  const candidate = item?.candidate ?? null;
  const snapInfo = currentRun
    ? (candidate?.snapshots?.find(s => s.snapshot.runId === currentRun.runId)
      ?? candidate?.unverifiedSnapshots?.find(s => s.snapshot.runId === currentRun.runId)
      ?? null)
    : null;
  const testedCandidateSha = snapInfo?.candidateSha
    ?? (reportDelivery?.source === 'pinned' && reportDelivery.headSha ? reportDelivery.headSha
      : currentRun?.ci?.delivery?.headSha ?? currentRun?.headSha ?? null);

  const meta = {
    reportDeliverySource,
    reportCiRunId: reportCiRunId != null ? String(reportCiRunId) : null,
    reportCiAttempt: reportCiAttempt ?? null,
    testedCandidateSha,
  };

  if (!task) {
    if (item?.unverifiedLink) {
      return {
        ...meta,
        matched: false,
        tone: 'warn',
        status: 'unverified',
        bannerTitle: '',
        bannerBody: '该轮次未关联受管任务或关联待核对，仅按分支/PR 呈现历史，不能代表当前候选通过。',
        shortText: '未关联受管任务或关联待核对，未绑定为当前候选权威依据，不能代表当前候选通过',
      };
    }
    return null;
  }

  if (!task.sha) {
    const note = candidate?.matchNote ?? '任务缺少当前候选完整 SHA，历史轮次仅供参考。';
    return {
      ...meta,
      matched: false,
      tone: 'warn',
      status: 'no-sha',
      bannerTitle: '当前候选提交未知：',
      bannerBody: note,
      shortText: '当前候选提交未知（' + note + '）',
    };
  }

  if (!currentRun) {
    return {
      ...meta,
      matched: false,
      tone: 'warn',
      status: 'no-run',
      bannerTitle: '',
      bannerBody: task.ciFailure ? candidate.matchNote : `当前候选 ${task.sha} 尚无匹配的测试快照。`,
      shortText: `当前候选 ${task.sha.slice(0, 9)} 尚无匹配的测试快照`,
    };
  }

  if (candidate?.matched && candidate.matched.snapshot.runId === currentRun.runId) {
    if (currentRun.dirty || currentRun.checkoutChanged) {
      return {
        ...meta,
        matched: false,
        tone: 'warn',
        status: 'unstable',
        bannerTitle: '',
        bannerBody: `当前轮次检出存在本地修改或变化，不能代表干净的当前候选 ${task.sha.slice(0, 9)}。`,
        shortText: `采集时检出有本地修改或变化，不能代表当前候选 (${task.sha.slice(0, 9)})`,
      };
    }
    if (candidate.validationStatus === 'failed') {
      return {
        ...meta,
        matched: true,
        tone: 'warn',
        status: 'failed',
        bannerTitle: '受测版本与当前候选一致，但测试失败：',
        bannerBody: candidate.matchNote,
        shortText: `与当前候选一致，但测试失败（${candidate.matchNote}）`,
      };
    }
    if (candidate.validationStatus === 'passed') {
      const ciTag = meta.reportCiRunId
        ? ` · CI #${meta.reportCiRunId}${meta.reportCiAttempt ? ' / #' + meta.reportCiAttempt : ''}`
        : '';
      return {
        ...meta,
        matched: true,
        tone: 'good',
        status: 'passed',
        bannerTitle: '',
        bannerBody: `受测版本、候选 SHA 与 CI 运行/尝试均与当前任务一致 · ${task.sha}`,
        shortText: `与当前候选一致 (${task.sha.slice(0, 9)}${ciTag})`,
      };
    }
    return {
      ...meta,
      matched: false,
      tone: 'warn',
      status: candidate.validationStatus,
      bannerTitle: '',
      bannerBody: candidate.matchNote,
      shortText: candidate.matchNote,
    };
  }

  if (testedCandidateSha && testedCandidateSha !== task.sha) {
    return {
      ...meta,
      matched: false,
      tone: 'warn',
      status: 'stale-sha',
      bannerTitle: '候选已变化 · 旧绿灯不能代表新候选：',
      bannerBody: `当前查看轮次受测候选为 ${testedCandidateSha.slice(0, 9)}，与当前任务最新候选 ${task.sha.slice(0, 9)} 不一致。`,
      shortText: `与当前候选不符（受测 ${testedCandidateSha.slice(0, 9)} ≠ 当前 ${task.sha.slice(0, 9)}，旧轮次不代表新候选）`,
    };
  }

  const note = candidate?.matched
    ? '所选历史轮次与任务绑定的报告不同，不能代表当前候选。'
    : candidate?.matchNote ?? '非当前候选对应的已核对 CI 运行/尝试，保留历史供核对。';
  return {
    ...meta,
    matched: false,
    tone: 'warn',
    status: 'unverified-run',
    bannerTitle: '当前查看轮次未绑定为权威通过依据：',
    bannerBody: note,
    shortText: `未绑定为当前候选权威依据（${note}）`,
  };
}

function scanIncomplete(snapshot) {
  return !snapshot?.governance?.scan?.testSelectors ||
    Boolean(snapshot.governance.scan.truncated) ||
    Boolean(snapshot.governance.scan.testSelectors.truncated);
}

function hasWholeFilePass(snapshot, file) {
  return (snapshot?.files ?? []).some(f => f.file === file && f.wholeFile === true && f.success === true);
}

function sameCaseIdentity(original, current) {
  return original.id === current.id &&
    original.name === current.name &&
    original.file === current.file &&
    (original.behaviorIds ?? []).every(id => (current.behaviorIds ?? []).includes(id));
}

function matchesDefectIssue(defect, repository, issue) {
  if (!defect || !issue) return false;
  const normalized = defect.trim().toLowerCase();
  const repo = repository.toLowerCase();
  return [
    `#${issue}`,
    `issue:${issue}`,
    `${repo}#${issue}`,
    `https://github.com/${repo}/issues/${issue}`,
  ].includes(normalized);
}

// Verify a merged delivery task against the current verified remote mainline.
// Requires the real pre-merge candidate report and original problem mapping; prevents
// archiving on removed cases, missing whole-file proof, scan truncation, or degraded sources,
// and never counts unrelated mainline failures as original issue recurrence.
export function verifyMergedDelivery(task, records, boardCache = new Map(), {candidate = null, repoSnapshots = null, repoTasks = undefined} = {}) {
  const repo = task.repository;
  const scope = selectQualityRuns(records, repo);
  const {current, runs, status: mainlineStatus} = scope;
  const base = {
    runId: current?.runId ?? null,
    headSha: current?.headSha ?? null,
    mainlineBranch: scope.mainline?.branch ?? null,
    sourceRunId: null,
    candidateRunId: null,
    archived: false,
    checks: [],
  };

  if (task.scope?.truncated) {
    return {...base, status: 'review', reason: '显式验收范围已截断，需补齐全部验收项'};
  }
  const degraded = task.deployTruncated || task.deploy?.length > 16 || dataFreshness(records, repo).degraded;

  const passedCandidate = () => {
    const evaluation = candidate ?? evaluateTaskCandidate(task, repoSnapshots ?? runs, records, {
      defaultBranch: defaultBranchFor(records, repo), repoTasks,
    });
    return evaluation.validationStatus === 'passed' ? evaluation.matched?.snapshot : null;
  };

  let rem = null;
  if (task.remediationTaskId || task.kind === 'remediation') {
    if (!boardCache.has(repo)) boardCache.set(repo, remediationEvidence(records, repo));
    const board = boardCache.get(repo);
    rem = board.tasks.find(t => t.taskId === (task.remediationTaskId ?? task.runId));
    if (!rem) {
      if (task.mergeState === 'merged' || task.mergeSha) {
        return {...base, status: 'review', reason: '整改来源缺失，保留待核实'};
      }
      return {...base, status: 'pending', reason: '整改任务尚未核实合入'};
    }
    const identityMatch = rem.issue === task.issue && rem.mergeSha === task.mergeSha &&
      rem.pr === task.pr && rem.sha === task.sha;
    if (rem.status === 'completed' && rem.action === 'deliver' && (!identityMatch ||
        task.mergeState === 'unverified' || task.linkStatus === 'unverified')) {
      return {...base, status: 'review', reason: '整改回执与交付任务标识不一致，保留待核实'};
    }
    const {verification} = rem;
    base.sourceRunId = rem.sourceRunId;
    base.checks = verification.checks ?? rem.findingIds.map(id => ({
      id, kind: 'finding', status: 'pending', detail: verification.reason,
    }));
    // Only a confirmed group can contribute its original scope. Once confirmed,
    // both kinds of deliveries follow the same source → candidate → mainline checks.
    if (!verification.checks) return {...base, status: verification.status, reason: verification.reason};
    if ((task.scope?.sourceRunId && task.scope.sourceRunId !== rem.sourceRunId) ||
        (task.finishedAt && rem.finishedAt && task.finishedAt !== rem.finishedAt)) {
      return {...base, status: 'review', reason: '整改发起轮次或合入时点与任务不一致'};
    }
  }

  if (task.mergeState === 'unverified') {
    return {...base, status: 'review', reason: '无法核实合并回执，合入状态待核对'};
  }
  if (task.mergeState !== 'merged' || !task.mergeSha) {
    return {...base, status: 'pending', reason: '任务尚未核实合入'};
  }
  if (recordIssues(records, repo).length) {
    return {...base, status: 'review', reason: '本仓测试记录存在损坏或冲突，无法完成主线复核'};
  }
  if (mainlineStatus !== 'ready' || !current) {
    return {...base, status: 'waiting', reason: '等待当前远程主线的有效测试报告'};
  }
  if (task.baseBranch && current.round?.branch && current.round.branch !== task.baseBranch) {
    return {...base, status: 'waiting', reason: `当前远程主线分支为 ${current.round.branch}，与合入目标分支 ${task.baseBranch} 不符`};
  }
  const coversMerge = current.headSha === task.mergeSha || task.ancestorOf === current.headSha || rem?.ancestorOf === current.headSha;
  if (!coversMerge) {
    return {...base, status: 'waiting', reason: '尚未证实当前远程主线等于或包含合入提交，请核对检出并采集最新主线'};
  }
  if (!task.finishedAt || current.startedAt <= task.finishedAt) {
    return {...base, status: 'waiting', reason: '当前主线报告早于合入完成时间或缺少合入时点，等待合入后的完整复测'};
  }

  // Bind to the task's real verified pre-merge candidate report.
  const resolvedCandidate = passedCandidate();

  if (!resolvedCandidate || resolvedCandidate.startedAt >= task.finishedAt ||
      resolvedCandidate.dirty || resolvedCandidate.checkoutChanged) {
    return {
      ...base,
      status: 'review',
      reason: '缺少合入前已核对的干净候选测试报告，无法建立原问题对照，保留待核实',
    };
  }
  base.candidateRunId = resolvedCandidate.runId;

  const hasExplicitScope = Boolean(
    task.scope?.caseIds?.length || task.scope?.behaviorIds?.length ||
    task.scope?.componentIds?.length || task.scope?.findingIds?.length
  );
  if (!task.issue && !hasExplicitScope) {
    return {...base, status: 'review', reason: '缺少工单号与显式验收范围，保留待核实'};
  }

  const candidateDelivery = deliveryFor(resolvedCandidate, records);
  const sourceRunId = rem?.sourceRunId ?? task.scope?.sourceRunId;
  const baseShas = new Set([candidateDelivery?.baseSha, task.scope?.baseSha, task.baseSha,
    task.testedBaseSha, rem?.headSha].filter(Boolean));
  const preMergeBase = baseShas.size === 1 && runs.find(row =>
    (!sourceRunId || row.runId === sourceRunId) && baseShas.has(row.headSha) &&
    sameRepository(row.catalog.repository, repo) && roundKind(row) === 'mainline' &&
    !row.dirty && !row.checkoutChanged && row.round?.branch === current.round?.branch &&
    isEarlier(resolvedCandidate, row));
  if (!preMergeBase) {
    return {...base, status: 'review', reason: '合入前主线来源轮次缺失或不符合条件，保留待核实'};
  }
  base.sourceRunId = preMergeBase?.runId ?? null;

  const originalView = projectSnapshot(resolvedCandidate);
  const baseView = projectSnapshot(preMergeBase);
  const currentView = projectSnapshot(current, resolvedCandidate);
  const caseById = byId(currentView.cases);
  const behaviorById = byId(currentView.behaviors);
  const originalCaseById = byId(originalView.cases);
  const baseCaseById = baseView ? byId(baseView.cases) : new Map();

  const checks = [];
  const seenChecks = new Set();
  const pushCheck = (kind, itemId, status, detail) => {
    const key = `${kind}:${itemId}`;
    if (seenChecks.has(key)) return;
    seenChecks.add(key);
    checks.push({kind, id: itemId, status, detail});
  };

  // Collect original traceable scope from candidate, pre-merge base, tracked findings, task.scope, and baselines.
  const expectedCaseIds = new Set(task.scope?.caseIds ?? []);
  const expectedBehaviorIds = new Set(task.scope?.behaviorIds ?? []);
  const expectedComponentIds = new Set(task.scope?.componentIds ?? []);
  let incompleteMappingReason = null;

  const protection = businessProtection(current, records.businessBaselines ?? [], resolvedCandidate, {shadows: records.shadows});
  if (task.issue && !rem) {
    for (const view of [originalView, baseView].filter(Boolean)) {
      for (const behavior of view.behaviors ?? []) {
        if (!matchesDefectIssue(behavior.defect, repo, task.issue)) continue;
        expectedBehaviorIds.add(behavior.id);
        if (!behavior.cases.length) {
          pushCheck('behavior', behavior.id, 'missing', '原问题关联行为缺少用例映射');
        }
        for (const c of behavior.cases) expectedCaseIds.add(c.id);
      }
    }
    // A tracked test finding can identify the original issue even if its tracking entry
    // was removed during repair. Never ignore an unsupported tracked finding.
    for (const row of [preMergeBase, resolvedCandidate].filter(Boolean)) {
      for (const finding of row.catalog?.quality?.tracking ?? []) {
        if (!matchesDefectIssue(finding.ticket, repo, task.issue)) continue;
        const item = (row.catalog.cases ?? []).find(c => keyOf('test', c.id) === finding.id);
        if (!item) {
          incompleteMappingReason = `原问题跟踪映射不完整（${finding.id}）`;
          pushCheck('finding', finding.id, 'missing', '原问题跟踪记录未对应到有效用例');
          continue;
        }
        expectedCaseIds.add(item.id);
      }
    }
    for (const feature of protection.features) {
      for (const req of feature.requirements ?? []) {
        if (matchesDefectIssue(req.defect, repo, task.issue)) {
          expectedBehaviorIds.add(req.behaviorId);
          for (const cid of req.caseIds ?? []) expectedCaseIds.add(cid);
          if (req.status !== 'passed') {
            pushCheck('business', feature.id + '/' + req.behaviorId, 'incomplete',
              '原工单业务基线未核实：' + req.issues.join('；'));
          }
        }
      }
    }
  }

  const mainlineAudit = auditProject(current, preMergeBase);
  const auditVsCandidate = auditProject(current, resolvedCandidate);
  const caseGap = mainlineCaseGap(current, mainlineAudit, resolvedCandidate, auditVsCandidate);
  for (const cid of expectedCaseIds) {
    const item = caseById.get(cid);
    const orig = originalCaseById.get(cid) ?? baseCaseById.get(cid) ?? null;
    if (!item) {
      pushCheck('case', cid, 'missing', '当前主线清单中缺少该原问题用例（可能被移除）');
    } else if (item.status === 'fail' && (!orig || sameCaseIdentity(orig, item))) {
      pushCheck('case', cid, 'failed', '原问题关联用例在当前主线复测失败');
    } else if (!originalCaseById.has(cid)) {
      pushCheck('case', cid, 'missing', '合入前候选未覆盖该验收用例');
    } else if (item.fileFailed || item.status !== 'pass') {
      pushCheck('case', cid, 'incomplete', `当前主线未取得通过证据（${item.fileFailed ? '文件失败' : item.status}）`);
    } else if (caseGap(item)) {
      pushCheck('case', cid, 'incomplete', caseGap(item));
    } else if (!hasWholeFilePass(current, item.file)) {
      pushCheck('case', cid, 'incomplete', `当前主线缺少 ${item.file} 的整文件通过证据（wholeFile）`);
    } else if (orig && !sameCaseIdentity(orig, item)) {
      pushCheck('case', cid, 'incomplete', '用例名称、文件或行为绑定相对原候选已变化，需人工核实');
    } else {
      pushCheck('case', cid, 'passed', '当前主线整文件复测通过');
    }
  }

  for (const bid of expectedBehaviorIds) {
    const b = behaviorById.get(bid);
    if (!b) {
      pushCheck('behavior', bid, 'missing', '当前主线清单中缺少该原问题行为');
    } else if (!b.cases.length) {
      pushCheck('behavior', bid, 'missing', '行为未映射用例');
    } else if (b.cases.some(c => {
      const orig = originalCaseById.get(c.id) ?? baseCaseById.get(c.id) ?? null;
      return c.status === 'fail' && (!orig || sameCaseIdentity(orig, c));
    })) {
      pushCheck('behavior', bid, 'failed', '关联用例在当前主线失败');
    } else if (!originalView.behaviors.some(item => item.id === bid && item.cases.length)) {
      pushCheck('behavior', bid, 'missing', '合入前候选未覆盖该验收行为');
    } else if (b.cases.some(caseGap)) {
      pushCheck('behavior', bid, 'incomplete', b.cases.map(caseGap).find(Boolean));
    } else if (b.cases.some(c => c.fileFailed || c.status !== 'pass' || !hasWholeFilePass(current, c.file))) {
      pushCheck('behavior', bid, 'incomplete', '关联用例缺少整文件通过证据或未全部通过');
    } else {
      pushCheck('behavior', bid, 'passed', `关联 ${b.cases.length} 条用例在当前主线整文件通过`);
    }
  }

  for (const compId of expectedComponentIds) {
    const comp = currentView.components.find(c => c.id === compId);
    if (!comp) {
      pushCheck('component', compId, 'missing', '当前主线缺少该组件登记');
    } else if (!comp.cases.length) {
      pushCheck('component', compId, 'missing', '组件缺少关联用例');
    } else if (comp.cases.some(c => c.status === 'fail')) {
      pushCheck('component', compId, 'failed', '组件关联用例在当前主线失败');
    } else if (!originalView.components.some(item => item.id === compId && item.cases.length)) {
      pushCheck('component', compId, 'missing', '合入前候选未覆盖该验收组件');
    } else if (comp.cases.some(caseGap)) {
      pushCheck('component', compId, 'incomplete', comp.cases.map(caseGap).find(Boolean));
    } else if (comp.cases.some(c => c.fileFailed || c.status !== 'pass' || !hasWholeFilePass(current, c.file))) {
      pushCheck('component', compId, 'incomplete', '组件关联用例缺少整文件通过证据或未全部通过');
    } else {
      pushCheck('component', compId, 'passed', `组件 ${comp.cases.length} 条用例整文件通过`);
    }
  }

  const auditVsBase = auditProject(resolvedCandidate, preMergeBase);
  const findingIds = [...new Set([...(rem?.findingIds ?? []), ...(task.scope?.findingIds ?? [])])];
  for (const {id, status, detail} of findingChecks(findingIds, preMergeBase, current, mainlineAudit, caseGap)) {
    pushCheck('finding', id, status, detail);
  }

  // Only scoped original-problem failures reopen this issue; unrelated mainline failures
  // must NOT be falsely attributed as recurrence of this issue.
  const failedChecks = checks.filter(c => c.status === 'failed');
  if (failedChecks.length) {
    return {
      ...base,
      status: 'reopened',
      archived: false,
      reason: `${failedChecks.length} 项原问题验收范围复核失败（${failedChecks.map(c => c.id).join('、')}）`,
      checks,
    };
  }

  const reviewReasons = [];
  for (const check of findingChecks(findingIds, preMergeBase, resolvedCandidate, auditVsBase)) {
    if (check.status !== 'passed') {
      reviewReasons.push('合入前候选缺少原问题的完整验收依据（' + check.id + '）');
      pushCheck('candidate', check.id, 'incomplete', check.detail);
    }
  }
  if (rem && rem.verification.status !== 'verified') reviewReasons.push(rem.verification.reason);
  if (rem && resolvedCandidate.catalog.cases.some(item => !hasWholeFilePass(current, item.file))) {
    reviewReasons.push('整改候选覆盖的测试文件缺少主线整文件通过证据');
  }
  if (incompleteMappingReason) reviewReasons.push(incompleteMappingReason);
  if (!checks.length) reviewReasons.push('缺少可追溯的原问题验收映射（无关联用例、行为或跟踪记录）');
  if (checks.some(c => c.status === 'missing')) reviewReasons.push('部分原问题验收项缺失或用例被移除');
  if (checks.some(c => c.status === 'incomplete')) reviewReasons.push('部分验收项缺少整文件通过证据或证据不完整');
  if (scanIncomplete(resolvedCandidate) || scanIncomplete(current) || scanIncomplete(preMergeBase)) {
    reviewReasons.push('候选、基线或当前主线缺少完整选择器扫描或扫描已截断，证据不全');
  }
  if (protectionChanged(resolvedCandidate, current) || auditVsCandidate.scope.warnings.length) {
    reviewReasons.push('候选到当前主线存在保护减弱、用例移除或扫描范围缩小');
  }
  if (protectionChanged(preMergeBase, resolvedCandidate) || auditVsBase.scope.warnings.length) {
    reviewReasons.push('合入前基线到候选存在保护减弱、用例移除或扫描范围缩小');
  }
  if (protection.summary.regressed > 0) {
    reviewReasons.push('主线业务保护相对候选存在退化');
  }
  if (degraded) {
    reviewReasons.push('数据来源存在异常或截断，暂不自动归档');
  }

  if (reviewReasons.length) {
    return {...base, status: 'review', archived: false, reason: reviewReasons.join('；'), checks};
  }
  return {
    ...base,
    status: 'verified',
    archived: true,
    reason: `当前主线已覆盖合入提交，${checks.length} 项原问题可追溯验收范围逐项整文件通过`,
    checks,
  };
}

// Compare a candidate/development run against the comparable verified remote mainline
// (or an explicitly selected earlier same-repo run). Never counts missing baseline as zero diff.
export function candidateDiff(current, records, {baseRun = null} = {}) {
  if (!current) return {comparable: false, reason: '当前没有选定的测试轮次', baseline: null};
  const repository = current.catalog.repository;
  const scope = selectQualityRuns(records, repository);

  let baseline = null;
  let comparisonSource = 'mainline';
  let unavailableReason = null;

  if (baseRun) {
    if (!sameRepository(baseRun.catalog.repository,repository)) {
      unavailableReason = '对照轮次不属于同一仓库';
    } else if (baseRun.runId === current.runId) {
      unavailableReason = '不能与同一轮次自身对比';
    } else if (!isEarlier(current, baseRun)) {
      unavailableReason = '手动对照须选择同仓更早轮次';
    } else {
      baseline = baseRun;
      comparisonSource = baseRun === scope.reference ? 'mainline' : 'manual';
    }
  } else {
    if (scope.status !== 'ready' || !scope.reference) {
      const reasons = {
        unverified: '远程主线尚未核对，无法自动对照',
        unavailable: '远程主线核对失败，无法自动对照',
        missing: '远程主线当前提交尚无有效测试报告，无法自动对照',
        stale: '远程主线观测已过期，请先重新核对',
        incomplete: '本仓测试记录不完整，无法可靠对照远程主线',
        local: '本地项目没有远程主线，可手动选择同仓更早轮次对照',
        empty: '尚无已核实的远程主线报告',
      };
      unavailableReason = reasons[scope.status] ?? '没有可用的同仓已核实远程主线报告';
    } else if (scope.reference.runId === current.runId) {
      unavailableReason = '当前查看的正是远程主线基准轮次';
    } else {
      baseline = scope.reference;
      comparisonSource = 'mainline';
    }
  }

  if (!baseline) {
    return {
      comparable: false,
      comparisonSource,
      reason: unavailableReason,
      current,
      baseline: null,
      addedCases: null,
      removedCases: null,
      newFailures: null,
      newFailedFiles: null,
      persistentFailedFiles: null,
      fixedCases: null,
      persistentFailures: null,
      business: null,
      affectedComponents: null,
      reviewItems: null,
    };
  }

  const chronological = isEarlier(current, baseline);
  const currentView = projectSnapshot(current, baseline);
  const baseView = projectSnapshot(baseline);
  const currentCases = byId(currentView.cases);
  const baseCases = byId(baseView.cases);

  const addedCases = [];
  const removedCases = [];
  const newFailures = [];
  const failedFiles = row => (row.files ?? []).filter(file => !file.success).map(file => file.file);
  const previousFailures = new Set(failedFiles(baseline));
  const currentFailures = failedFiles(current);
  const newFailedFiles = currentFailures.filter(file => !previousFailures.has(file));
  const persistentFailedFiles = currentFailures.filter(file => previousFailures.has(file));
  const fixedCases = [];
  const persistentFailures = [];

  for (const c of currentView.cases) {
    const old = baseCases.get(c.id);
    const curFailed = isCaseFailure(c);
    const oldFailed = old ? isCaseFailure(old) : false;
    if (!old) {
      addedCases.push({id: c.id, name: c.name, file: c.file, level: c.level, status: curFailed ? 'fail' : c.status});
      if (curFailed) newFailures.push({id: c.id, name: c.name, file: c.file, kind: 'added-failed'});
    } else {
      if (curFailed && !oldFailed) newFailures.push({id: c.id, name: c.name, file: c.file, kind: 'regressed',
        fromStatus: old.fileFailed && old.status === 'pass' ? 'file-failed' : old.status});
      else if (!c.fileFailed && c.status === 'pass' && old.status === 'fail') fixedCases.push({id: c.id, name: c.name, file: c.file});
      else if (curFailed && oldFailed) persistentFailures.push({id: c.id, name: c.name, file: c.file});
    }
  }
  for (const old of baseView.cases) {
    if (!currentCases.has(old.id)) {
      removedCases.push({id: old.id, name: old.name, file: old.file, level: old.level, previousStatus: old.status});
    }
  }

  const curBiz = businessProtection(current, records.businessBaselines ?? [], baseline, {shadows: records.shadows});
  const baseBiz = businessProtection(baseline, records.businessBaselines ?? [], null, {shadows: records.shadows});
  let business;
  if (!curBiz.baseline) {
    business = {hasBaseline: false, reason: curBiz.warnings[0] ?? '本项目未接入业务基线，暂无法判定业务保护退化', regressedFeatures: [], failedFeatures: [], gapFeatures: []};
  } else {
    const oldFeatureMap = byId(baseBiz.features);
    const regressedFeatures = [];
    const failedFeatures = [];
    const gapFeatures = [];
    for (const f of curBiz.features) {
      const old = oldFeatureMap.get(f.id);
      if (f.status === 'failed') failedFeatures.push({id: f.id, title: f.title, status: f.status, priority: f.priority});
      if (f.status === 'gap' || f.gapRequirements > 0) gapFeatures.push({id: f.id, title: f.title, gapRequirements: f.gapRequirements});
      if (f.regressed) {
        regressedFeatures.push({
          id: f.id,
          title: f.title,
          from: old?.status ?? 'unknown',
          to: f.status,
          priority: f.priority,
        });
      }
    }
    business = {
      hasBaseline: true,
      version: curBiz.baseline.version,
      risk: curBiz.risk,
      regressedFeatures,
      failedFeatures,
      gapFeatures,
    };
  }

  const plan = regressionPlan(current, baseline);
  const compMap = byId(currentView.components);
  const reasonsByComp = new Map();
  for (const r of plan.reasons) {
    const list = reasonsByComp.get(r.componentId) ?? [];
    list.push(r.reason);
    reasonsByComp.set(r.componentId, list);
  }
  const affectedComponents = plan.componentIds.map(id => {
    const comp = compMap.get(id);
    return {
      id,
      title: comp?.title ?? id,
      reasons: reasonsByComp.get(id) ?? [],
      caseCount: comp?.cases.length ?? 0,
    };
  });

  const audit = auditProject(current, baseline);
  const reviewItems = [];
  if (!chronological) reviewItems.push({kind: 'timing', message: '远程主线报告未早于当前候选，仅对照版本，未推断业务保护退化'});
  if (current.dirty || current.checkoutChanged) reviewItems.push({kind: 'checkout', message: '当前候选采集时工作树有修改或变化'});
  if (removedCases.length) reviewItems.push({kind: 'removed', message: `候选移除 ${removedCases.length} 条原有登记用例，需核对保护是否减弱`});
  for (const warning of audit.scope.warnings) reviewItems.push({kind: 'scope', message: warning});
  for (const item of plan.unknown) reviewItems.push({kind: 'unknown', message: item});
  for (const f of audit.findings.filter(row => row.state === 'new')) {
    reviewItems.push({kind: 'finding', id: f.id, message: `新增巡检项：${f.message}`});
  }

  return {
    comparable: true,
    comparisonSource,
    chronological,
    reason: null,
    current,
    baseline,
    currentCandidate: candidateShaOf(current, records),
    baselineCandidate: candidateShaOf(baseline, records),
    addedCases,
    removedCases,
    newFailures,
    newFailedFiles,
    persistentFailedFiles,
    fixedCases,
    persistentFailures,
    business,
    affectedComponents,
    reviewItems,
  };
}

// Build local mainline checkout status paired with matching local test receipts.
// Supports non-main default branches and rejects linked task worktrees masquerading as local mainline.
export function localMainlineList(records) {
  const repos = allRepositories(records).filter(r => !r.startsWith('local/'));
  const checkoutMap = new Map((records.checkouts?.checkouts ?? []).map(c => [c.repository.toLowerCase(), c]));
  const mainlineMap = Map.groupBy(records.mainlines ?? [], m => repositoryKey(m.repository));
  const projectMap = new Map((records.work?.projects ?? []).map(p => [p.repository.toLowerCase(), p]));

  return repos.map(repository => {
    const key = repository.toLowerCase();
    let checkout = checkoutMap.get(key) ?? null;
    const heads = mainlineMap.get(key) ?? [];
    const mainline = heads.length === 1 ? heads[0] : null;
    if (checkout && heads.length > 1) {
      checkout = {...checkout, remoteHeadSha: null, syncStatus: 'unknown', ahead: null, behind: null,
        reason: '同仓远程主线指针冲突，请重新核对'};
    }
    const project = projectMap.get(key) ?? null;
    if (checkout && (!checkout.headSha || !checkout.remoteHeadSha || checkout.isLinkedWorktree ||
        checkout.checkoutRole !== 'mainline-checkout' || !Number.isSafeInteger(checkout.ahead) ||
        !Number.isSafeInteger(checkout.behind) || checkout.ahead < 0 || checkout.behind < 0 ||
        (checkout.headSha === checkout.remoteHeadSha) !== (checkout.ahead === 0 && checkout.behind === 0) ||
        checkout.syncStatus !== (checkout.ahead ? (checkout.behind ? 'diverged' : 'ahead') : checkout.behind ? 'behind' : 'synced'))) {
      checkout = {...checkout, syncStatus: 'unknown', ahead: null, behind: null};
    }
    if (checkout && mainline && staleMainline(mainline, records.snapshots)) {
      checkout = {...checkout, remoteHeadSha: null, syncStatus: 'unknown', ahead: null, behind: null,
        reason: '远程主线观测已过期，请重新核对并采集检出状态'};
    } else if (checkout && mainline && (!checkout.observedAt || mainline.observedAt >= checkout.observedAt)) {
      const verified = mainline.status === 'verified';
      const branch = verified ? mainline.branch : checkout.defaultBranch;
      if (!verified || branch !== checkout.defaultBranch || mainline.headSha !== checkout.remoteHeadSha) {
        checkout = {...checkout, defaultBranch: branch, remoteHeadSha: verified ? mainline.headSha : null,
          syncStatus: 'unknown', ahead: null, behind: null, reason: '远程主线观测已变化，请重新采集检出状态'};
      }
    }
    if (checkout?.checkoutRole === 'mainline-checkout' && checkout.branch !== checkout.defaultBranch) {
      checkout = {...checkout, checkoutRole: 'unknown', syncStatus: 'unknown', ahead: null, behind: null};
    }
    const defaultBranch = checkout?.defaultBranch
      ?? (mainline?.status === 'verified' ? mainline.branch : null)
      ?? project?.baseBranch
      ?? null;

    if (!checkout) {
      return {
        repository,
        defaultBranch,
        branch: null,
        headSha: null,
        remoteHeadSha: mainline?.status === 'verified' ? mainline.headSha : null,
        dirty: null,
        dirtyCount: null,
        isLinkedWorktree: false,
        checkoutRole: 'unknown',
        syncStatus: 'unknown',
        ahead: null,
        behind: null,
        observedAt: null,
        reason: '尚无本机可信检出采集记录',
        matchedTest: null,
        matchedTestNote: '缺少本地检出依据，无法匹配本地测试',
      };
    }

    let matchedTest = null;
    let matchedTestNote = '暂无匹配的本地测试';
    if (checkout.checkoutRole === 'task-worktree' || checkout.isLinkedWorktree) {
      matchedTestNote = '独立任务工作树不作为本地主线，已隔离其测试结果';
    } else if (checkout.checkoutRole !== 'mainline-checkout' || !checkout.headSha || !defaultBranch) {
      matchedTestNote = checkout.reason ?? '当前检出未指向项目默认分支，无法匹配本地主线测试';
    } else {
      const candidates = (records.snapshots ?? [])
        .filter(s => sameRepository(s.catalog.repository, repository) &&
          ['development', 'mainline'].includes(roundKind(s)) &&
          s.round?.branch === defaultBranch &&
          s.headSha === checkout.headSha)
        .sort(compareRuns);
      if (!candidates.length) {
        matchedTestNote = '尚无当前本地默认分支同提交的测试快照';
      } else if (checkout.dirty) {
        const latest = candidates[0];
        matchedTest = {
          snapshot: latest,
          summary: snapshotSummary(latest),
          dirtyMismatch: true,
        };
        matchedTestNote = '本地有未提交修改，同提交快照不能证明当前未提交更改已通过';
      } else {
        const clean = candidates.find(s => !s.dirty && !s.checkoutChanged);
        if (clean) {
          matchedTest = {
            snapshot: clean,
            summary: snapshotSummary(clean),
            dirtyMismatch: false,
          };
          matchedTestNote = '匹配本地默认分支当前提交的干净测试';
        } else {
          matchedTest = {
            snapshot: candidates[0],
            summary: snapshotSummary(candidates[0]),
            dirtyMismatch: true,
          };
          matchedTestNote = '仅有工作树脏状态下的测试，建议在干净检出复测';
        }
      }
    }

    return {
      ...checkout,
      repository,
      defaultBranch,
      remoteHeadSha: checkout.remoteHeadSha ?? (mainline?.status === 'verified' ? mainline.headSha : null),
      matchedTest,
      matchedTestNote,
    };
  });
}

function groupByIssue(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const hasVerifiedIssue = entry.task?.linkStatus === 'verified' && entry.task?.issue != null;
    const key = hasVerifiedIssue
      ? `issue:${entry.repository.toLowerCase()}#${entry.task.issue}`
      : entry.task
        ? `task:${entry.repository.toLowerCase()}:${entry.task.runId}`
        : `orphan:${entry.repository.toLowerCase()}:${entry.orphanKey}`;
    if (!groups.has(key)) {
      const title = hasVerifiedIssue
        ? `#${entry.task.issue}${entry.task.title && entry.task.title !== `Issue #${entry.task.issue}` && !entry.task.title.startsWith(`#${entry.task.issue}`) ? ' ' + entry.task.title : ''}`
        : entry.pr
          ? [`PR #${entry.pr}`, entry.task?.prTitle || (!entry.task?.issue && entry.task?.title) || entry.branch].filter(Boolean).join(' · ')
          : entry.task?.prTitle ?? entry.branch ?? entry.task?.title ?? `轮次 ${entry.latestSnapshot?.runId ?? ''}`;
      groups.set(key, {
        key,
        repository: entry.repository,
        issue: hasVerifiedIssue ? entry.task.issue : null,
        title,
        fallbackLabel: !hasVerifiedIssue,
        items: [],
      });
    }
    const group = groups.get(key);
    group.items.push(entry);
    // Prefer a richer non-generic issue title when multiple branches share an issue.
    if (hasVerifiedIssue && entry.task.title && group.title === `#${entry.task.issue}`) {
      group.title = `#${entry.task.issue} ${entry.task.title}`;
    }
  }
  return [...groups.values()];
}

function summarizeDevelopingGroup(group) {
  const prs = [...new Set(group.items.map(i => i.pr).filter(Boolean))];
  const branches = [...new Set(group.items.map(i => i.branch).filter(Boolean))];
  const states = group.items.map(i => i.candidate.validationStatus);
  const rank = ['failed', 'stale-candidate', 'unstable', 'unverified', 'review', 'no-test', 'passed'];
  const validationStatus = rank.find(code => states.includes(code)) ?? 'no-test';
  const latestTime = group.items
    .map(i => i.candidate.latest?.snapshot.startedAt ?? i.task?.updatedAt ?? '')
    .sort()
    .at(-1) ?? null;
  const primary = group.items.find(i => i.candidate.validationStatus === 'failed')
    ?? group.items.find(i => i.candidate.latest)
    ?? group.items[0];
  const unverifiedLink = group.items.some(i => i.unverifiedLink || i.task?.linkStatus === 'unverified' || i.task?.mergeState === 'unverified');
  return {
    ...group,
    prs,
    branches,
    branchCount: Math.max(branches.length, group.items.length),
    validationStatus,
    latestTime,
    primary,
    stage: primary.task ? taskStageLabel(primary.task) : '未关联受管任务',
    unverifiedLink,
  };
}

function summarizePostMergeGroup(group, hasActiveBranches) {
  const statuses = group.items.map(i => i.verification.status);
  const allVerified = !hasActiveBranches && group.items.length > 0 && statuses.every(s => s === 'verified');
  const status = statuses.includes('reopened') ? 'reopened'
    : statuses.includes('review') ? 'review'
      : statuses.includes('waiting') ? 'waiting'
        : hasActiveBranches ? 'waiting'
          : allVerified ? 'verified' : 'review';
  const verifiedCount = statuses.filter(s => s === 'verified').length;
  const multiPrPending = group.issue != null && (group.items.length > 1 || hasActiveBranches) && !allVerified;
  return {
    ...group,
    status,
    archived: allVerified,
    verifiedCount,
    totalPrs: group.items.length,
    hasActiveBranches,
    multiPrPending,
    latestTime: group.items.map(i => i.task.finishedAt ?? i.task.updatedAt).sort().at(-1) ?? null,
  };
}

function projectionFault(work, repository) {
  return work?.invalid || work?.invalidRepositories?.some(repo => !repository || sameRepository(repo, repository));
}

export function dataFreshness(records, repository = null) {
  const warnings = [];
  if ((records.mainlines ?? []).some(head => (!repository || sameRepository(head.repository, repository)) &&
      staleMainline(head, records.snapshots))) warnings.push('远程主线观测已过期，请先重新核对');
  const issues = recordIssues(records, repository);
  if (issues.includes('同仓远程主线指针冲突')) warnings.push('同仓远程主线指针冲突，请重新核对');
  if (issues.includes('同仓业务基线版本冲突')) warnings.push('同仓业务基线版本冲突，无法判定业务保护退化');
  if (issues.length) {
    warnings.push(repository
      ? `本仓有 ${issues.length} 份测试记录损坏、重复或未加载`
      : `有 ${issues.length} 份测试记录损坏、重复或未加载`);
  }
  if (projectionFault(records.work, repository)) warnings.push('开发任务投影存在损坏行，部分任务状态待核对');
  if (records.work?.truncated) warnings.push('开发任务投影已截断，仅展示最近部分任务');
  if (records.work?.deliveries?.some(task => (task.deployTruncated || task.deploy?.length > 16) &&
      (!repository || sameRepository(task.repository,repository)))) warnings.push('部署和环境验收记录已截断，请核对完整交付记录');
  if (projectionFault(records.checkouts, repository)) warnings.push('本地主线检出投影异常，部分仓库状态未知');
  if (records.checkouts?.truncated) warnings.push('本地主线检出投影已截断');
  const affected = records.remediation?.invalidRepositories;
  if (records.remediation?.invalid && (!repository || !affected?.length || affected.some(repo => sameRepository(repo, repository)))) warnings.push('整改任务投影异常，请重新同步');
  if (records.remediation?.truncated) warnings.push('整改任务投影已截断');
  if (records.monitor?.invalid) warnings.push('巡检摘要文件损坏，无法确认最近巡检完整性');
  const attempt = records.monitor?.attempt;
  if (attempt) {
    const rows = attempt.projects;
    const scoped = Array.isArray(rows) && rows.length && rows.every(row => typeof row?.repository === 'string' && row.repository && row.status) &&
      new Set(rows.map(row => row.repository.toLowerCase())).size === rows.length &&
      rows.some(row => ['error', 'unavailable'].includes(row.status));
    if (!repository || !scoped || !rows.some(row => sameRepository(row.repository, repository) && row.status === 'ready')) {
      warnings.push('常驻巡检正在执行或上次采集未落盘完整结果');
    }
  }
  if (records.changed) warnings.push('测试记录目录存在待刷新变更');
  if (records.service?.invalid) warnings.push('常驻巡检服务状态损坏');
  if (records.service?.failures > 0) warnings.push(`常驻巡检近期失败 ${records.service.failures} 次`);
  if (['stale', 'retrying'].includes(records.service?.phase)) {
    warnings.push(records.service.phase === 'stale' ? '常驻巡检心跳已过期' : '常驻巡检处于异常退避重试中');
  }
  const times = {
    generatedAt: records.generatedAt ?? null,
    workCheckedAt: records.work?.checkedAt ?? null,
    checkoutsCheckedAt: records.checkouts?.checkedAt ?? null,
    remediationCheckedAt: records.remediation?.checkedAt ?? null,
    monitorFinishedAt: records.monitor?.history?.[0]?.finishedAt ?? null,
    monitorAttemptedAt: records.monitor?.attempt?.attemptedAt ?? null,
  };
  return {degraded: warnings.length > 0, warnings, times};
}

// Unified portfolio model for Overview (mainline / developing / local-mainline / history)
// and project-level issue tracking.
export function defaultCandidateReport(item) {
  const candidate = item?.candidate;
  if (item?.task?.ciFailure) return candidate?.matched?.snapshot ?? null;
  return candidate?.latest?.snapshot ?? candidate?.unverifiedSnapshots?.find(r => r.linkKind !== 'duplicate-pr')?.snapshot ?? null;
}

export function issueTrackingPortfolio(records) {
  const repos = allRepositories(records);
  const boardCache = new Map();
  const developingByRepo = new Map();
  const pendingReviewByRepo = new Map();
  const historyByRepo = new Map();

  for (const repository of repos) {
    const repoSnapshots = (records.snapshots ?? [])
      .filter(s => sameRepository(s.catalog.repository, repository))
      .sort(compareRuns);
    const defaultBranch = defaultBranchFor(records, repository);
    const repoDeliveries = (records.work?.deliveries ?? [])
      .filter(d => sameRepository(d.repository, repository) && d.flowType !== 'deploy-verify' && d.flowType !== 'clarification')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId));

    // Also include remediation deliver tasks if .quality-work has not yet synced them.
    const existingIds = new Set(repoDeliveries.map(d => d.remediationTaskId ?? d.runId));
    for (const rt of (records.remediation?.tasks ?? []).filter(t => sameRepository(t.repository, repository) && t.action === 'deliver')) {
      if (existingIds.has(rt.taskId)) continue;
      repoDeliveries.push({
        runId: rt.taskId,
        rootRunId: rt.taskId,
        parentRunId: null,
        repository,
        flowType: 'single-pr-delivery',
        kind: 'remediation',
        status: rt.status,
        step: rt.step ?? null,
        issue: rt.issue,
        title: `巡检整改 #${rt.issue} · ${rt.groupId}`,
        pr: rt.pr ?? null,
        prTitle: null,
        branch: null,
        baseBranch: rt.branch,
        sha: rt.sha ?? null,
        baseSha: rt.headSha,
        mergeSha: rt.mergeSha ?? null,
        mergeState: rt.mergeSha ? 'merged' : (rt.status === 'completed' ? 'unverified' : 'none'),
        linkStatus: 'verified',
        ancestorOf: rt.ancestorOf ?? null,
        deliveryWorkflowId: null,
        waitKind: null,
        remediationTaskId: rt.taskId,
        scope: {findingIds: rt.findingIds, sourceRunId: rt.sourceRunId, baseSha: rt.headSha},
        deploy: [],
        createdAt: rt.updatedAt,
        updatedAt: rt.updatedAt,
        finishedAt: rt.finishedAt ?? null,
      });
    }

    const activeTasks = repoDeliveries.filter(d => ACTIVE_STATUSES.has(d.status));
    const mergedTasks = repoDeliveries.filter(d => d.mergeState === 'merged' || (d.status === 'completed' && d.mergeState === 'unverified'));
    const closedTasks = repoDeliveries.filter(d => CLOSED_STATUSES.has(d.status) ||
      (d.flowType === 'parent-multi-agent' && d.status === 'completed' && d.mergeState === 'none'));

    const branchTaskCounts = new Map();
    for (const t of activeTasks) {
      if (t.branch) branchTaskCounts.set(t.branch, (branchTaskCounts.get(t.branch) ?? 0) + 1);
    }

    const claimedSnapshots = new Set();
    const activeEntries = activeTasks.map(task => {
      const candidate = evaluateTaskCandidate(task, repoSnapshots, records, {defaultBranch, branchTaskCounts, repoTasks: repoDeliveries});
      candidate.validationStatus = candidate.taskStatus;
      // Keep branch-only reports independently reachable, even for a single same-name task.
      candidate.unverifiedSnapshots = candidate.unverifiedSnapshots.filter(s => s.linkKind !== 'branch-local');
      for (const report of [...candidate.snapshots, ...candidate.unverifiedSnapshots]) {
        if (report.linkKind === 'duplicate-pr') continue;
        // A PR alone cannot absorb an unbound failure. Known earlier candidates stay in history.
        const receipt = report.snapshot.ci?.delivery;
        const historical = (task.sha && report.candidateSha && task.sha !== report.candidateSha) ||
          (task.ciRunId && String(task.ciRunId) === String(receipt?.runId) && receipt?.attempt < task.ciAttempt) ||
          candidate.snapshots.some(other => supersedes(other, report));
        const sameAttempt = task.ciRunId && String(task.ciRunId) === String(receipt?.runId) &&
          task.ciAttempt === receipt?.attempt;
        const accounted = candidate.matched === report || (sameAttempt && candidate.matched?.summary.hasFailure);
        if (report.summary.hasFailure && !historical && !accounted) continue;
        claimedSnapshots.add(report.snapshot.runId);
      }
      return {
        repository,
        task,
        pr: task.pr,
        branch: task.branch,
        candidate,
        latestSnapshot: defaultCandidateReport({task, candidate}),
        unverifiedLink: task.linkStatus === 'unverified',
      };
    });

    // Unattached development / PR snapshots appear in developing as fallback PR or branch entries,
    // never guessed onto an Issue by branch name, timestamp, or SHA, and never shown as passed.
    const terminalPRs = Map.groupBy([...mergedTasks, ...closedTasks], t => t.pr);
    const activePRs = Map.groupBy(activeEntries, entry => entry.pr);
    const orphanMap = new Map();
    for (const snapshot of repoSnapshots) {
      if (claimedSnapshots.has(snapshot.runId)) continue;
      const kind = roundKind(snapshot);
      if (kind !== 'development' && kind !== 'pr') continue;
      if (kind === 'development' && defaultBranch && snapshot.round?.branch === defaultBranch) continue;
      const info = candidateShaOf(snapshot, records);
      // A pinned report for a completed PR belongs to review or history even when no active task claims it.
      if (pinnedPr(info, snapshot, repository) && terminalPRs.has(info.pr)) {
        const active = activePRs.get(info.pr);
        if (!active || (terminalPRs.get(info.pr).some(t => ownsHistory(t, info)) &&
            !active.some(entry => ownsHistory(entry.task, info)))) continue;
      }
      const key = info.pr ? `pr:${info.pr}:ci:${snapshot.ci?.delivery?.runId ?? snapshot.runId}:${info.candidateSha}`
        : `branch:${snapshot.round?.branch ?? snapshot.runId}`;
      const list = orphanMap.get(key) ?? [];
      list.push({snapshot, linkKind: kind === 'pr' ? (info.deliverySource === 'pinned' ? 'pinned-pr' : 'project-pr') : 'branch-local', ...info, summary: snapshotSummary(snapshot)});
      orphanMap.set(key, list);
    }
    for (const [orphanKey, items] of orphanMap) {
      items.sort((a, b) => (a.pr && (
        b.snapshot.ci?.delivery?.attempt - a.snapshot.ci?.delivery?.attempt ||
        Number(b.summary.hasFailure) - Number(a.summary.hasFailure)
      )) || compareRuns(a.snapshot, b.snapshot));
      // Only a verified later attempt on this same candidate can retire a failure.
      const latest = items[0].pr
        ? items.find(r => r.summary.hasFailure && !items.some(other => supersedes(other, r))) ?? items[0]
        : items[0];
      // Keep the controller notice without counting an independently visible failure twice.
      if (latest.pr && latest.summary.hasFailure) {
        const receipt = latest.snapshot.ci?.delivery;
        for (const {task, candidate} of activePRs.get(latest.pr) ?? []) {
          if (task.ciFailure && !candidate.matched && task.sha === latest.candidateSha &&
              (!task.ciRunId || String(task.ciRunId) === receipt?.runId) &&
              (!task.ciAttempt || task.ciAttempt === receipt?.attempt)) candidate.unidentifiedFailure = true;
        }
      }
      const validationStatus = latest.summary.hasFailure ? 'failed' : 'unverified';
      activeEntries.push({
        repository,
        task: null,
        orphanKey,
        pr: latest.pr,
        branch: latest.snapshot.round?.branch ?? null,
        candidate: {
          validationStatus,
          matchState: 'unverified',
          matchNote: latest.deliverySource === 'project'
            ? '项目自报 PR 报告，尚未核对交付摘要且未关联受管任务'
            : '未关联受管任务，仅按分支/PR 展示历史，归属待核对，不作为当前候选通过依据',
          latest,
          matched: null,
          snapshots: [],
          unverifiedSnapshots: items,
        },
        latestSnapshot: latest.snapshot,
        unverifiedLink: true,
      });
    }

    const activeIssues = new Set(activeEntries.filter(e => e.task?.linkStatus === 'verified' && e.task.issue).map(e => e.task.issue));
    const developingGroups = groupByIssue(activeEntries).map(summarizeDevelopingGroup);

    // Evaluate merged deliveries for post-merge mainline verification.
    const mergedEntries = mergedTasks.map(task => {
      const candidate = evaluateTaskCandidate(task, repoSnapshots, records, {defaultBranch, branchTaskCounts: new Map(), repoTasks: repoDeliveries});
      return {
        repository,
        task,
        pr: task.pr,
        branch: task.branch,
        candidate,
        verification: verifyMergedDelivery(task, records, boardCache, {
          candidate,
          repoSnapshots,
          repoTasks: repoDeliveries,
        }),
      };
    });
    const postMergeGroups = groupByIssue(mergedEntries)
      .map(group => summarizePostMergeGroup(group, group.issue != null && activeIssues.has(group.issue)));

    const pendingReviews = postMergeGroups.filter(g => !g.archived);
    const archivedGroups = postMergeGroups.filter(g => g.archived);

    const closedEntries = closedTasks.map(task => ({
      repository,
      task,
      pr: task.pr,
      branch: task.branch,
      candidate: evaluateTaskCandidate(task, repoSnapshots, records, {defaultBranch, branchTaskCounts: new Map(), repoTasks: repoDeliveries}),
      verification: {status: 'pending', archived: false, reason: `任务已结束（${statusLabels[task.status] ?? task.status}）`, checks: []},
    }));
    const closedGroups = groupByIssue(closedEntries).map(g => ({
      ...g,
      status: 'closed',
      archived: false,
      latestTime: g.items.map(i => i.task.finishedAt ?? i.task.updatedAt).sort().at(-1) ?? null,
    }));

    const enrolled = records.work?.projects?.find(p => sameRepository(p.repository, repository)) ?? null;
    if (developingGroups.length || (enrolled && !repoSnapshots.length)) {
      developingByRepo.set(repository, {
        repository,
        enrolled: Boolean(enrolled),
        hasSnapshots: repoSnapshots.length > 0,
        groups: developingGroups,
      });
    }
    if (pendingReviews.length) pendingReviewByRepo.set(repository, pendingReviews);
    if (archivedGroups.length || closedGroups.length) {
      historyByRepo.set(repository, [...archivedGroups, ...closedGroups]
        .sort((a, b) => (b.latestTime ?? '').localeCompare(a.latestTime ?? '')));
    }
  }

  // Build AC1 four-card daily triage drill-down.
  const mainlinePortfolio = qualityPortfolio(records, 'mainline');
  const mainlineAlerts = [];
  for (const project of mainlinePortfolio.projects) {
    const repo = project.snapshot.catalog.repository;
    const summary = snapshotSummary(project.snapshot);
    const biz = businessProtection(project.snapshot, records.businessBaselines ?? [], null, {shadows: records.shadows});
    if (summary.hasFailure || biz.summary.failed > 0) {
      mainlineAlerts.push({
        repository: repo,
        kind: 'failed',
        runId: project.snapshot.runId,
        headSha: project.snapshot.headSha,
        failedCount: summary.failedCount,
        failedFiles: summary.failedFiles,
        failedFileList: summary.failedFileList,
        failedCases: summary.failedCases,
        businessFailed: biz.summary.failed,
        message: [
          summary.failedCount ? `${summary.failedCount} 条主线用例失败` : '',
          summary.failedFiles ? `${summary.failedFiles} 个测试文件运行失败` : '',
          biz.summary.failed ? `${biz.summary.failed} 项业务保护失败` : '',
        ].filter(Boolean).join(' · '),
      });
    }
  }
  const seenMainlineRepos = new Set([
    ...mainlinePortfolio.projects.map(p => p.snapshot.catalog.repository.toLowerCase()),
    ...mainlinePortfolio.missing.map(g => g.repository.toLowerCase()),
  ]);
  for (const gap of mainlinePortfolio.missing) {
    mainlineAlerts.push({
      repository: gap.repository,
      kind: 'missing',
      status: gap.status,
      failedCount: 0,
      failedCases: [],
      businessFailed: 0,
      message: `缺少有效远程主线报告（${gap.status}）`,
    });
  }
  for (const project of records.work?.projects ?? []) {
    if (!project?.repository || (project.state && project.state !== 'active')) continue;
    if (project.repository.startsWith('local/')) continue;
    const key = project.repository.toLowerCase();
    if (seenMainlineRepos.has(key)) continue;
    seenMainlineRepos.add(key);
    mainlineAlerts.push({
      repository: project.repository,
      kind: 'missing',
      status: 'unverified',
      failedCount: 0,
      failedCases: [],
      businessFailed: 0,
      message: '已接入项目尚无远程主线核对与测试报告（缺证）',
    });
  }

  const devFailures = [], unidentifiedFailures = [];
  for (const [repository, entry] of developingByRepo) {
    for (const group of entry.groups) {
      for (const item of group.items) {
        if (item.candidate.validationStatus === 'failed') {
          const report = item.task ? item.candidate.matched : item.candidate.latest;
          const summary = report?.summary;
          const target = item.candidate.unidentifiedFailure ? unidentifiedFailures : devFailures;
          target.push({
            repository,
            issue: group.issue,
            title: group.title,
            taskId: item.task?.runId ?? null,
            pr: item.pr,
            branch: item.branch,
            runId: report?.snapshot.runId ?? null,
            headSha: report?.snapshot.headSha ?? item.task?.sha,
            ciRunId: item.task?.ciRunId,
            ciAttempt: item.task?.ciAttempt,
            failedCount: summary?.failedCount ?? null,
            failedFiles: summary?.failedFiles ?? null,
            failedFileList: summary?.failedFileList ?? [],
            failedCases: summary?.failedCases ?? [],
          });
        }
      }
    }
  }

  const pendingReviews = [...pendingReviewByRepo.values()].flat();

  const patrolByRepo = new Map();
  for (const row of records.monitor?.attempt?.projects ?? records.monitor?.projects ?? []) {
    if (row.status !== 'ready') {
      patrolByRepo.set(row.repository.toLowerCase(), {repository: row.repository, kind: 'monitor',
        status: row.status, message: '巡检状态 ' + row.status});
    }
  }
  for (const {snapshot, audit, patrol} of mainlinePortfolio.projects) {
    const repository = snapshot.catalog.repository;
    const count = audit.findings.filter(f => f.state !== 'resolved').length;
    const risk = ['attention', 'incomplete'].includes(patrol?.status);
    if (!count && !risk) continue;
    const previous = patrolByRepo.get(repository.toLowerCase());
    const message = [previous?.message, count && '主线巡检待处理 ' + count + ' 项',
      risk && (patrol.status === 'attention' ? '项目巡检需关注' : '项目巡检证据不完整'),
      patrol?.reassigned.length && '用例身份变化 ' + patrol.reassigned.join('、')].filter(Boolean).join('；');
    patrolByRepo.set(repository.toLowerCase(), {...previous, repository, kind: 'audit', count,
      runId: snapshot.runId, patrolStatus: patrol?.status, message});
  }
  const patrolAlerts = [...patrolByRepo.values()];
  const freshness = dataFreshness(records);
  if (freshness.degraded) {
    for (const msg of freshness.warnings) {
      patrolAlerts.push({repository: null, kind: 'source', message: msg});
    }
  }

  const localMainlines = localMainlineList(records);

  return {
    repositories: repos,
    freshness,
    developingByRepo,
    pendingReviewByRepo,
    historyByRepo,
    localMainlines,
    triage: {
      mainlineAlerts,
      devFailures,
      unidentifiedFailures,
      pendingReviews,
      patrolAlerts,
    },
  };
}

// Compact per-repository tracking summary for repo-governance (AC7).
// Formal quality conclusion remains remote-mainline only.
export function governanceTrackingSummary(records, repository, sharedPortfolio) {
  const portfolio = sharedPortfolio ?? issueTrackingPortfolio(records);
  const scope = selectQualityRuns(records, repository);
  const mainSnap = scope.status === 'ready' ? scope.reference : null;
  const mainSummary = mainSnap ? snapshotSummary(mainSnap) : null;
  const mainlineVerdict = !mainSnap ? '缺证'
    : mainSummary.hasFailure ? '失败'
      : mainSummary.total > 0 && mainSummary.passed === mainSummary.total ? '通过' : '待核实';
  const devGroups = repositoryEntry(portfolio.developingByRepo, repository)?.groups ?? [];
  const failedDevCount = devGroups.filter(g => g.items.some(item =>
    item.candidate.validationStatus === 'failed' && !item.candidate.unidentifiedFailure)).length;
  const pendingReviewCount = (repositoryEntry(portfolio.pendingReviewByRepo, repository) ?? []).length;
  const local = portfolio.localMainlines.find(row => sameRepository(row.repository, repository)) ?? null;
  const isMainlineCheckout = Boolean(local && local.checkoutRole === 'mainline-checkout' && !local.isLinkedWorktree);
  const localRole = local?.checkoutRole ?? 'unknown';
  const degraded = dataFreshness(records, repository).degraded;
  if (mainlineVerdict !== '失败' && !devGroups.length && !pendingReviewCount && (!local || local.observedAt === null) && !degraded) return null;
  return {
    mainlineVerdict,
    developingCount: devGroups.length,
    failedDevCount,
    pendingReviewCount,
    localRole,
    localStatus: isMainlineCheckout ? (local.syncStatus ?? 'unknown') : 'unknown',
    localBranch: isMainlineCheckout ? (local.defaultBranch ?? null) : null,
    localDirty: isMainlineCheckout ? (local.dirty ?? null) : null,
    localObservedAt: local?.observedAt ?? null,
    checkedAt: records.work?.checkedAt ?? null,
    degraded,
  };
}

// Both public boards must require the same pre-merge candidate and protection checks.
export function remediationBoard(records, repository) {
  const board = remediationEvidence(records, repository);
  const cache = new Map([[repository, board]]);
  const tasks = board.tasks.map(rem => {
    if (rem.action !== 'deliver' || rem.status !== 'completed') return rem;
    const work = records.work?.deliveries?.find(task => sameRepository(task.repository, repository) &&
      (task.remediationTaskId ?? task.runId) === rem.taskId);
    const task = {...(work ?? rem), kind: 'remediation', remediationTaskId: rem.taskId, runId: work?.runId ?? rem.taskId};
    return {...rem, verification: verifyMergedDelivery(task, records, cache)};
  });
  return {...board, tasks};
}
