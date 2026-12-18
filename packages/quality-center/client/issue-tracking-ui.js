// Read-only UI components for the unified mainline/developing/local-mainline/history
// workflow, daily triage drill-down, candidate diff, post-merge verification, and context links.
import {badge,button,empty,esc,runLabel,select,short,stat,table,toolbar,when} from './portfolio.js';
import {sameRepository,repositoryEntry,roundKind,roundLabels} from './projection.js';
import {
  candidateStateLabels,
  defaultCandidateReport,
  describeRunCandidateMatch,
  syncStatusLabels,
  taskStageLabel,
  verificationLabels,
} from './issue-tracking.js';

const deployLabels = {
  pending: ['待部署', ''],
  deployed: ['已部署', 'good'],
  failed: ['部署失败', 'bad'],
  'rolled-back': ['已回滚', 'warn'],
  'rollback-unverified': ['回滚未核实', 'warn'],
  unknown: ['状态未知', 'warn'],
};

const envVerifyLabels = {
  pending: ['未验收', ''],
  passed: ['环境验收通过', 'good'],
  failed: ['环境验收失败', 'bad'],
  'rolled-back': ['回滚后恢复', 'warn'],
  unknown: ['未知', 'warn'],
};

const safeRepo = repo => typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo) && !/^local\//i.test(repo);
const safeRunId = id => typeof id === 'string' && /^[\w][\w.-]{0,127}$/.test(id);

export function contextLinks({repository, issue, runId, pr, deliveryWorkflowId, links = {}, offline = false}) {
  const parts = [];
  const validRepo = safeRepo(repository);
  let linkedOrchestration = false;
  let linkedDeliveries = false;
  if (!offline && validRepo) {
    if (issue && links.issues === '/xieshu/projects/issues') {
      const q = new URLSearchParams({repo: repository, issue: String(issue)});
      parts.push('<a class="chip" href="' + esc(links.issues + '?' + q) + '">工单 #' + esc(issue) + ' ↗</a>');
    }
    if (runId && safeRunId(runId) && links.orchestration === '/xieshu/orchestration/') {
      const q = new URLSearchParams({repo: repository});
      parts.push('<a class="chip" href="' + esc(links.orchestration + '?' + q + '#run=' + encodeURIComponent(runId)) + '">编排看板 ↗</a>');
      linkedOrchestration = true;
    }
    if (safeRunId(runId) && links.approvals === '/xieshu/projects/approvals') {
      const q = new URLSearchParams({repo: repository});
      parts.push('<a class="chip" href="' + esc(links.approvals + '?' + q) + '">交付审批 ↗</a>');
    }
    if ((safeRunId(runId) || safeRunId(deliveryWorkflowId)) && links.deliveries === '/xieshu/experiments/deliveries') {
      // Live delivery rows expose the kernel run ID as workflowId. Archived rows may only carry a workflow ID.
      const delivery = safeRunId(runId) ? runId : deliveryWorkflowId;
      const q = new URLSearchParams({repo: repository, ...(delivery ? {delivery} : {})});
      parts.push('<a class="chip" href="' + esc(links.deliveries + '?' + q) + '">交付记录 ↗</a>');
      linkedDeliveries = true;
    }
  }
  if (validRepo && issue) {
    parts.push('<a class="chip" href="' + esc('https://github.com/' + repository + '/issues/' + issue) +
      '" target="_blank" rel="noreferrer">GitHub #' + esc(issue) + ' ↗</a>');
  }
  if (validRepo && pr) {
    parts.push('<a class="chip" href="' + esc('https://github.com/' + repository + '/pull/' + pr) +
      '" target="_blank" rel="noreferrer">PR #' + esc(pr) + ' ↗</a>');
  }
  const allIds = [
    issue ? '工单 #' + issue : null,
    pr ? 'PR #' + pr : null,
    runId ? '任务 ' + runId : null,
    deliveryWorkflowId ? '交付 ' + deliveryWorkflowId : null,
  ].filter(Boolean);
  const missingIds = [
    runId && !linkedOrchestration ? '任务 ' + runId : null,
    deliveryWorkflowId && !linkedDeliveries ? '交付 ' + deliveryWorkflowId : null,
  ].filter(Boolean);
  const idText = (offline || !parts.length)
    ? (allIds.join(' · ') || repository)
    : missingIds.length ? missingIds.join(' · ') : '';
  const idHint = idText
    ? '<span class="sub">可核对标识 · ' + esc(idText) + '</span>'
    : '';
  return '<div class="flex context-links">' + parts.join('') + idHint + '</div>';
}

export function viewModeBar(activeView, {mainline = 0, developing = 0, localMainline = 0, history = 0} = {}) {
  const primary = [
    ['mainline', '远程主线', mainline],
    ['developing', '开发中', developing],
    ['local-mainline', '本地主线', localMainline],
  ];
  return '<div class="topline view-mode-bar" role="region" aria-label="视图视角">' +
    '<div class="mode-switch" role="group" aria-label="主视角切换">' +
    primary.map(([key, title, count]) =>
      '<button type="button" data-action="viewMode" data-value="' + key + '"' +
      (activeView === key ? ' aria-pressed="true"' : '') + '>' + esc(title) +
      ' <small>' + esc(count) + '</small></button>'
    ).join('') + '</div>' +
    '<div class="flex">' +
    '<button type="button" class="' + (activeView === 'history' ? 'toggle' : 'link') +
    '" data-action="viewMode" data-value="history"' +
    (activeView === 'history' ? ' aria-current="page"' : '') + '>历史记录 · ' + esc(history) + '</button>' +
    '</div></div>';
}

export function freshnessBanner(freshness, {offline = false} = {}) {
  if (!freshness) return '';
  const {degraded, warnings, times} = freshness;
  const stamps = [
    offline && times.generatedAt ? '离线生成 ' + when(times.generatedAt) : null,
    times.workCheckedAt ? '任务同步 ' + when(times.workCheckedAt) : null,
    times.checkoutsCheckedAt ? '本地检出 ' + when(times.checkoutsCheckedAt) : null,
    times.remediationCheckedAt ? '整改同步 ' + when(times.remediationCheckedAt) : null,
    times.monitorFinishedAt ? '最近巡检 ' + when(times.monitorFinishedAt) : null,
  ].filter(Boolean);
  const timeBar = '<p class="freshness-stamps">' +
    badge(offline ? '离线快照' : '在线只读', offline ? 'warn' : 'blue') + ' ' +
    esc(stamps.join(' · ') || '数据时点待同步（尚无任务或检出同步记录）') + '</p>';
  if (!degraded) return timeBar;
  return timeBar + '<div class="note warn" data-source-degraded="true"><strong>来源异常或数据已截断，不能视为全部正常：</strong>' +
    warnings.map(w => esc(w)).join('；') + '</div>';
}

export function triagePanel(tracking, activeTriage = '') {
  const {triage, freshness} = tracking;
  const {mainlineAlerts, devFailures, pendingReviews, patrolAlerts} = triage;
  const cards = [
    ['mainline', '主线异常', mainlineAlerts.length, mainlineAlerts.filter(a => a.kind === 'failed').length
      ? mainlineAlerts.filter(a => a.kind === 'failed').length + ' 仓失败 · ' + mainlineAlerts.filter(a => a.kind === 'missing').length + ' 仓缺证'
      : mainlineAlerts.length ? mainlineAlerts.length + ' 仓缺少主线证据' : freshness.degraded ? '来源异常，请核对' : '当前无异常'],
    ['dev-failed', '开发测试失败', devFailures.length, devFailures.length
      ? '涉及 ' + new Set(devFailures.map(d => d.repository)).size + ' 个项目' : freshness.degraded ? '数据不完整，需核对' : '当前无失败候选'],
    ['pending-review', '待主线复核', pendingReviews.length, pendingReviews.length
      ? pendingReviews.filter(r => r.status === 'reopened').length + ' 项复核失败 · ' +
        pendingReviews.filter(r => r.status !== 'reopened').length + ' 项待复核/核实'
      : '暂无已合入待复核项'],
    ['patrol', '巡检异常', patrolAlerts.length, patrolAlerts.length
      ? '含巡检告警、未解决发现或来源异常' : freshness.degraded ? '来源存在异常' : '当前无巡检告警'],
  ];

  const cardButtons = '<div class="triage-grid" role="group" aria-label="日常异常下钻">' +
    cards.map(([key, title, count, hint]) => {
      const alertTone = count > 0 || (freshness.degraded && key === 'patrol');
      return '<button type="button" class="triage-card' + (alertTone ? ' has-alert' : '') +
        '" data-action="triage" data-value="' + (activeTriage === key ? '' : key) +
        '" aria-pressed="' + (activeTriage === key) + '">' +
        '<span class="sub">' + esc(title) + '</span>' +
        '<strong>' + esc(count) + (freshness.degraded && count === 0 ? ' ?' : '') + '</strong>' +
        '<small>' + esc(hint) + '</small></button>';
    }).join('') + '</div>';

  if (!activeTriage) return '<section class="triage-section">' + cardButtons + '</section>';

  let drawer = '';
  if (activeTriage === 'mainline') {
    drawer = mainlineAlerts.length
      ? mainlineAlerts.map(a => {
          const cases = a.failedCases.map(c =>
            button('portfolioCase', JSON.stringify([a.repository, a.runId, c.id]), c.id, 'chip bad')
          ).join(' ');
          const comps = [...new Set(a.failedCases.flatMap(c => c.componentIds))].map(cid =>
            button('consumer', JSON.stringify([a.repository, a.runId, cid]), cid, 'chip')
          ).join(' ');
          const actions = a.kind === 'failed'
            ? button('portfolioBusiness', JSON.stringify([a.repository, a.runId]), '业务保护 →') + ' ' +
              button('portfolioRun', JSON.stringify([a.repository, a.runId]), '巡检明细 →') + ' ' +
              button('portfolioTasks', JSON.stringify([a.repository, a.runId]), '整改入口 →')
            : button('roundProject', JSON.stringify([a.repository, 'mainline']), '核对主线状态 →');
          return '<div class="detail"><div class="topline"><strong>' + esc(a.repository) + '</strong>' +
            badge(a.kind === 'failed' ? '主线失败' : '缺主线证据', a.kind === 'failed' ? 'bad' : 'warn') +
            '</div><p>' + esc(a.message) + '</p>' +
            (cases ? '<div class="flex"><small>失败用例</small>' + cases + '</div>' : '') +
            (comps ? '<div class="flex"><small>关联组件</small>' + comps + '</div>' : '') +
            '<div class="flex">' + actions + '</div></div>';
        }).join('')
      : empty('当前没有主线异常项。');
  } else if (activeTriage === 'dev-failed') {
    drawer = devFailures.length
      ? [...devFailures, ...(triage.unidentifiedFailures ?? [])].map(item => {
          const target = JSON.stringify({
            repo: item.repository,
            ticket: item.issue,
            workTask: item.taskId,
            branch: item.branch,
            run: item.runId,
          });
          const cases = item.failedCases.map(c =>
            button('openIssueCase', JSON.stringify({
              repo: item.repository, ticket: item.issue, workTask: item.taskId,
              branch: item.branch, run: item.runId, caseId: c.id,
            }), c.id, 'chip bad')
          ).join(' ');
          const comps = [...new Set(item.failedCases.flatMap(c => c.componentIds))].map(cid =>
            button('openIssueComponent', JSON.stringify({
              repo: item.repository, ticket: item.issue, workTask: item.taskId,
              branch: item.branch, run: item.runId, component: cid,
            }), cid, 'chip')
          ).join(' ');
          const failBadge = item.failedCount > 0
            ? item.failedCount + ' 条失败'
            : (item.failedFiles > 0 ? item.failedFiles + ' 个文件失败' : '失败');
          return '<div class="detail"><div class="topline"><strong>' + esc(item.repository + ' · ' + item.title) + '</strong>' +
            badge(failBadge, 'bad') + '</div>' +
            '<p>' + esc([item.pr ? 'PR #' + item.pr : null, item.branch, short(item.headSha),
              item.runId ? '轮次 ' + item.runId : !item.ciRunId || !item.ciAttempt
                ? 'CI 已失败，运行号或尝试号待核对' : 'CI #' + item.ciRunId + ' / #' + item.ciAttempt + ' 已失败，待导入失败报告',
              item.failedFileList?.length ? '失败文件 ' + item.failedFileList.join('、') : null].filter(Boolean).join(' · ')) + '</p>' +
            (cases ? '<div class="flex"><small>失败用例</small>' + cases + '</div>' : '') +
            (comps ? '<div class="flex"><small>关联组件</small>' + comps + '</div>' : '') +
            '<div class="flex">' + button('openIssue', target, '查看候选详情与差异 →') + '</div></div>';
        }).join('')
      : empty('当前没有开发测试失败项。');
  } else if (activeTriage === 'pending-review') {
    drawer = pendingReviews.length
      ? pendingReviews.map(group => {
          const [label, tone] = verificationLabels[group.status] ?? ['待核实', 'warn'];
          const prs = group.items.map(i => i.pr ? 'PR #' + i.pr : short(i.task.mergeSha)).filter(Boolean).join('、');
          return '<div class="detail"><div class="topline"><strong>' + esc(group.repository + ' · ' + group.title) + '</strong>' +
            badge(label, tone) + '</div>' +
            '<p>' + esc([prs, group.multiPrPending ? `已完成 ${group.verifiedCount} / ${group.totalPrs} 个 PR（多 PR 未全部通过，不提前归档）` : group.items[0]?.verification.reason].filter(Boolean).join(' · ')) + '</p>' +
            '<div class="flex">' + button('openReviewRepo', JSON.stringify({repo: group.repository, ticket: group.issue}), '前往主线复核 →') + '</div></div>';
        }).join('')
      : empty('当前没有待主线复核项。');
  } else if (activeTriage === 'patrol') {
    drawer = patrolAlerts.length
      ? patrolAlerts.map(a => '<div class="detail"><div class="topline"><strong>' + esc(a.repository ?? '数据来源') + '</strong>' +
          badge(a.kind === 'source' ? '来源异常' : a.kind === 'monitor' ? '巡检状态' : '巡检待处理', 'warn') +
          '</div><p>' + esc(a.message) + '</p>' +
          (a.repository ? '<div class="flex">' +
            (a.runId ? button('portfolioRun', JSON.stringify([a.repository, a.runId]), '查看巡检明细 →') + ' ' +
              button('portfolioTasks', JSON.stringify([a.repository, a.runId]), '整改入口 →')
              : button('roundProject', JSON.stringify([a.repository, 'mainline']), '核对项目 →')) + '</div>' : '') +
          '</div>').join('')
      : empty('当前没有巡检异常项。');
  }

  return '<section class="triage-section">' + cardButtons +
    '<div class="surface triage-drawer"><div class="topline"><h3>' +
    esc(cards.find(c => c[0] === activeTriage)?.[1] ?? '异常下钻') + '</h3>' +
    button('triage', '', '收起', 'toggle') + '</div>' + drawer + '</div></section>';
}

function developingRow(group, {links, offline}) {
  const [stateLabel, stateTone] = candidateStateLabels[group.validationStatus] ?? ['未知', 'warn'];
  const primary = group.primary;
  const openSnap = defaultCandidateReport(primary);
  const openTarget = JSON.stringify({
    repo: group.repository,
    ticket: group.issue,
    workTask: primary.task?.runId ?? null,
    branch: primary.branch,
    run: openSnap?.runId ?? null,
  });
  const prSummary = group.prs.length ? group.prs.map(n => 'PR #' + n).join('、') : '尚无 PR';
  const latestSnap = primary.candidate.latest?.snapshot;
  const roundInfo = latestSnap
    ? [roundLabels[roundKind(latestSnap)], short(latestSnap.headSha), latestSnap.runId.slice(0, 8), when(latestSnap.startedAt)].join(' · ')
    : openSnap
      ? '待核对历史 · ' + roundLabels[roundKind(openSnap)] + ' · ' + openSnap.runId.slice(0, 8)
      : primary.task?.ciFailure ? 'CI 失败报告待导入' : '暂无测试';

  const branchDetails = group.items.map(item => {
    const [itemLabel, itemTone] = candidateStateLabels[item.candidate.validationStatus] ?? ['未知', 'warn'];
    const snap = item.candidate.latest?.snapshot ?? null;
    const inspectSnap = defaultCandidateReport(item);
    const itemTarget = JSON.stringify({
      repo: group.repository,
      ticket: group.issue,
      workTask: item.task?.runId ?? null,
      branch: item.branch,
      run: inspectSnap?.runId ?? null,
    });
    const failedChips = (item.candidate.latest?.summary.failedCases ?? []).map(c =>
      button('openIssueCase', JSON.stringify({
        repo: group.repository, ticket: group.issue, workTask: item.task?.runId ?? null,
        branch: item.branch, run: snap?.runId ?? null, caseId: c.id,
      }), c.id, 'chip bad')
    ).join(' ');
    const ciMeta = item.task?.ciRunId
      ? 'CI #' + item.task.ciRunId + (item.task.ciAttempt ? ' / 尝试 #' + item.task.ciAttempt : '')
      : item.task?.ciAttempt ? 'CI 尝试 #' + item.task.ciAttempt : null;
    const unverifiedCount = item.candidate.unverifiedSnapshots?.length ?? 0;
    return '<div class="branch-item">' +
      '<div class="topline"><strong>' + esc(item.branch ?? (item.pr ? 'PR #' + item.pr : '未命名分支')) + '</strong>' +
      '<div class="flex">' +
      (item.task ? badge(taskStageLabel(item.task), 'blue') : badge('未关联受管任务 · 待核对', 'warn')) +
      (item.task?.linkStatus === 'unverified' ? badge('关联待核对', 'warn') : '') +
      (item.task?.mergeState === 'unverified' ? badge('合入状态待核对', 'warn') : '') +
      badge(itemLabel, itemTone) + '</div></div>' +
      '<p class="sub">' + esc([
        item.pr ? 'PR #' + item.pr : '未建 PR',
        item.task?.sha ? '当前候选 ' + short(item.task.sha) : null,
        ciMeta,
        snap ? '最新 PR 轮次 ' + snap.runId + ' (' + short(snap.headSha) + ') · ' + when(snap.startedAt)
          : item.task?.ciFailure ? 'CI 失败报告待导入' : unverifiedCount ? `保留 ${unverifiedCount} 份待核对历史快照` : '暂无测试',
        item.task?.updatedAt ? '任务更新 ' + when(item.task.updatedAt) : null,
      ].filter(Boolean).join(' · ')) + '</p>' +
      '<p>' + esc(item.candidate.matchNote) + '</p>' +
      (failedChips ? '<div class="flex"><small>失败用例</small>' + failedChips + '</div>' : '') +
      '<div class="flex">' + button('openIssue', itemTarget, snap ? '进入该分支候选详情 →' : item.task?.ciFailure ? '查看失败任务 →' : '查看待核对历史详情 →', 'toggle') + '</div>' +
      contextLinks({
        repository: group.repository,
        issue: group.issue,
        runId: item.task?.runId,
        pr: item.pr,
        deliveryWorkflowId: item.task?.deliveryWorkflowId,
        links,
        offline,
      }) + '</div>';
  }).join('');

  return '<article class="surface pad issue-card" data-issue-key="' + esc(group.key) + '">' +
    '<div class="topline"><div><strong>' + esc(group.title) + '</strong> ' +
    (group.branchCount > 1 ? badge(group.branchCount + ' 个分支', 'blue') : '') +
    (group.fallbackLabel ? badge('无关联 Issue', '') : '') +
    (group.unverifiedLink ? badge('待核对', 'warn') : '') +
    '</div><div class="flex">' + badge(group.stage, 'blue') + badge(stateLabel, stateTone) + '</div></div>' +
    '<p class="sub">' + esc([prSummary, roundInfo, group.latestTime ? '最近更新 ' + when(group.latestTime) : null].filter(Boolean).join(' · ')) + '</p>' +
    '<div class="flex">' + button('openIssue', openTarget, '查看当前候选与主线差异 →', 'toggle') + '</div>' +
    (group.items.length > 1
      ? '<details class="branch-expand"><summary>展开 ' + group.items.length + ' 个分支 / 任务明细</summary>' + branchDetails + '</details>'
      : '<details class="branch-expand"><summary>查看分支、候选与上下文链接</summary>' + branchDetails + '</details>') +
    '</article>';
}

export function developingView(tracking, {repository = null, links = {}, offline = false} = {}) {
  const entries = repository
    ? [repositoryEntry(tracking.developingByRepo, repository)].filter(Boolean)
    : [...tracking.developingByRepo.values()];
  const head = toolbar(repository ? '开发中 · ' + repository : '开发中 · 按项目与 Issue 跟踪');
  const intro = '<p>按仓库和 Issue 聚合在途开发任务与分支测试。跨仓同号严格隔离；无 Issue 时回退 PR 标题或分支，绝不凭分支名、时间或同 SHA 猜测归属。</p>';
  if (!entries.length) {
    return head + intro + empty(repository
      ? '该项目当前没有在途开发任务或开发分支测试。'
      : '当前没有在途开发任务或开发分支测试。已接入项目请先运行质量同步刷新任务进度。');
  }
  return head + intro + entries.map(entry => {
    const repoHeader = '<div class="topline"><h3>' + esc(entry.repository) + '</h3>' +
      '<div class="flex">' +
      (entry.hasSnapshots ? '' : badge('暂无测试快照', 'warn')) +
      badge(entry.groups.length + ' 项开发中') + '</div></div>';
    if (!entry.groups.length) {
      return '<section class="surface pad repo-dev-section">' + repoHeader +
        '<p class="sub">已接入受管项目，当前尚无快照且暂无在途普通交付任务。</p></section>';
    }
    return '<section class="repo-dev-section">' + repoHeader +
      entry.groups.map(g => developingRow(g, {links, offline})).join('') + '</section>';
  }).join('');
}

function renderDeployStage(task) {
  const deploys = task.deploy;
  const notice = task.deployTruncated || deploys?.length > 16
    ? '<p class="note warn">' + esc(['部署和验收记录已截断，请核对完整交付记录',
      task.omittedFailures && '未展示失败 ' + task.omittedFailures + ' 条',
      task.omittedRollbacks && '未展示回滚 ' + task.omittedRollbacks + ' 条'].filter(Boolean).join(' · ')) + '</p>' : '';
  if (!deploys?.length) {
    return notice + '<div class="stage-box"><small>部署</small>' + badge('未部署 / 暂无记录') +
      '</div><div class="stage-box"><small>环境验收</small>' + badge('未验收') + '</div>';
  }
  const depHtml = deploys.map(d => {
    const [lbl, tone] = deployLabels[d.deployStatus] ?? ['未知', 'warn'];
    const extra = [
      short(d.targetSha),
      d.restoredSha ? '恢复至 ' + short(d.restoredSha) : null,
      d.rollbackReason ? '原因：' + d.rollbackReason : null,
    ].filter(Boolean).join(' · ');
    return '<div>' + esc(d.environment) + ' · ' + badge(lbl, tone) + ' <small>' + esc(extra) + '</small></div>';
  }).join('');
  const verHtml = deploys.map(d => {
    const [lbl, tone] = envVerifyLabels[d.verifyStatus] ?? ['未知', 'warn'];
    const priorNote = d.priorVerifyStatus && (d.deployStatus === 'rolled-back' || d.deployStatus === 'rollback-unverified')
      ? ' · 回滚前' + (envVerifyLabels[d.priorVerifyStatus]?.[0] ?? d.priorVerifyStatus)
      : '';
    return '<div>' + esc(d.environment) + ' · ' + badge(lbl, tone) + ' <small>' + esc(when(d.updatedAt) + priorNote) + '</small></div>';
  }).join('');
  return notice + '<div class="stage-box"><small>部署</small>' + depHtml + '</div>' +
    '<div class="stage-box"><small>环境验收</small>' + verHtml + '</div>';
}

export function postMergeReviewPanel(tracking, {repository = null, links = {}, offline = false} = {}) {
  const groups = repository
    ? (repositoryEntry(tracking.pendingReviewByRepo, repository) ?? [])
    : [...tracking.pendingReviewByRepo.values()].flat();
  const head = toolbar('待主线复核 · ' + groups.length);
  const intro = '<p>PR 合入后进入待主线复核。仅在核实远程主线等于或包含合入提交且逐项复核通过后才归档；多 PR 同单不提前整单归档。合入、主线复核、部署及环境验收分别呈现，不自动关闭工单。</p>';
  if (!groups.length) return head + intro + empty('当前没有待主线复核的已合入任务。');

  return head + intro + groups.map(group => {
    const [gLabel, gTone] = verificationLabels[group.status] ?? ['待核实', 'warn'];
    const multiNote = group.multiPrPending
      ? '<p class="note warn">多 PR 关联同一 Issue：已通过 ' + group.verifiedCount + ' / ' + group.totalPrs + ' 个 PR' +
        (group.hasActiveBranches ? '，且仍有在途开发分支' : '') + '，整单暂不归档。</p>'
      : '';
    const prCards = group.items.map(({task, verification}) => {
      const [vLabel, vTone] = verificationLabels[verification.status] ?? ['待核实', 'warn'];
      const mergeBadge = task.mergeState === 'merged'
        ? badge('已核实合入 · ' + short(task.mergeSha), 'good')
        : badge('合入状态待核对', 'warn');
      const checksHtml = verification.checks?.length
        ? '<details><summary>逐项复核明细 · ' + verification.checks.length + ' 项</summary><ul>' +
          verification.checks.map(c => '<li><code>' + esc(c.id) + '</code> ' +
            badge(c.status === 'passed' ? '通过' : c.status === 'failed' ? '失败' : '待核实',
              c.status === 'passed' ? 'good' : c.status === 'failed' ? 'bad' : 'warn') +
            ' ' + esc(c.detail) + '</li>').join('') + '</ul></details>'
        : '<p class="sub">无逐项映射记录，保留待核实。</p>';
      return '<div class="detail"><div class="topline"><strong>' +
        esc([task.pr ? 'PR #' + task.pr : '交付任务', task.branch, short(task.runId)].filter(Boolean).join(' · ')) +
        '</strong>' + badge(vLabel, vTone) + '</div>' +
        '<div class="four-stages">' +
        '<div class="stage-box"><small>1. 合入</small>' + mergeBadge +
        (task.finishedAt ? '<small>' + esc(when(task.finishedAt)) + '</small>' : '') + '</div>' +
        '<div class="stage-box"><small>2. 主线复核</small>' + badge(vLabel, vTone) +
        '<small>' + esc(verification.runId ? '主线轮次 ' + verification.runId + ' · ' + short(verification.headSha) : '尚无匹配主线报告') + '</small></div>' +
        renderDeployStage(task) + '</div>' +
        '<p>' + esc(verification.reason) + '</p>' + checksHtml +
        '<div class="flex">' +
        (verification.runId ? button('roundProject', JSON.stringify([group.repository, 'mainline']), '查看当前远程主线 →') : '') +
        '</div>' +
        contextLinks({
          repository: group.repository, issue: group.issue, runId: task.runId,
          pr: task.pr, deliveryWorkflowId: task.deliveryWorkflowId, links, offline,
        }) + '</div>';
    }).join('');
    return '<article class="surface pad review-card" data-review-issue="' + esc(group.key) + '">' +
      '<div class="topline"><h3>' + esc(group.repository + ' · ' + group.title) + '</h3>' +
      badge(gLabel, gTone) + '</div>' + multiNote + prCards + '</article>';
  }).join('');
}

export function localMainlinePanel(tracking, {repository = null} = {}) {
  const rows = repository
    ? tracking.localMainlines.filter(r => r.repository.toLowerCase() === repository.toLowerCase())
    : tracking.localMainlines;
  const head = toolbar(repository ? '本地主线 · ' + repository : '本地主线检出状态');
  const intro = '<p>依据本机可信检出与项目默认分支（支持非 main 分支）只读展示同步状态与本地测试。不自动切换或拉取用户工作树，独立任务工作树不冒充本地主线。</p>';
  if (!rows.length) return head + intro + empty('暂无本地主线检出记录。请先执行质量同步或主线核对。');

  const roleNote = row => {
    if (row.checkoutRole === 'task-worktree' || row.isLinkedWorktree) return badge('独立任务工作树（非本地主线）', 'warn');
    if (row.checkoutRole === 'other-branch') return badge('非默认分支 · ' + (row.branch ?? '分离头'), 'warn');
    if (row.checkoutRole === 'mainline-checkout') return badge('默认分支检出', 'good');
    return badge('检出依据不足', 'warn');
  };

  return head + intro + table(
    ['项目与默认分支', '本地主线同步', '未提交修改', '本地 / 远程提交', '采集时间', '匹配的本地测试'],
    rows.map(row => {
      const [sLabel, sTone] = syncStatusLabels[row.syncStatus] ?? ['未知', 'warn'];
      const syncDetail = row.syncStatus === 'ahead' ? `${sLabel} ${row.ahead}`
        : row.syncStatus === 'behind' ? `${sLabel} ${row.behind}`
          : row.syncStatus === 'diverged' ? `${sLabel} +${row.ahead} / -${row.behind}`
            : sLabel;
      const dirtyHtml = row.dirty === null ? badge('未知')
        : row.dirty ? badge('有未提交修改 · ' + (row.dirtyCount ?? '?') + ' 处', 'warn')
          : badge('干净', 'good');
      let testHtml = '<span class="sub">' + esc(row.matchedTestNote) + '</span>';
      if (row.matchedTest) {
        const {snapshot, summary, dirtyMismatch} = row.matchedTest;
        testHtml = button('portfolioRun', JSON.stringify([row.repository, snapshot.runId]),
          summary.passed + ' / ' + summary.total + ' 通过 · ' + snapshot.runId.slice(0, 8) + ' →') +
          (summary.failedCount ? ' ' + badge(summary.failedCount + ' 失败', 'bad') : '') +
          (dirtyMismatch ? '<p>' + badge('存在未提交修改，仅供参考', 'warn') + '</p>' : '') +
          '<p class="sub">' + esc(when(snapshot.startedAt)) + '</p>';
      }
      return [
        '<strong>' + esc(row.repository) + '</strong><p class="sub">默认分支：' + esc(row.defaultBranch ?? '未知') + '</p>' + roleNote(row),
        badge(syncDetail, sTone) + (row.reason ? '<p class="sub">' + esc(row.reason) + '</p>' : ''),
        dirtyHtml,
        '<p>本地 ' + esc(short(row.headSha)) + '</p><p class="sub">远程 ' + esc(short(row.remoteHeadSha)) + '</p>',
        esc(row.observedAt ? when(row.observedAt) : '未知'),
        testHtml,
      ];
    }),
    true,
  );
}

export function historyIssuesPanel(tracking, {repository = null, records, links = {}, offline = false} = {}) {
  const groups = repository
    ? (repositoryEntry(tracking.historyByRepo, repository) ?? [])
    : [...tracking.historyByRepo.values()].flat();
  const issueSection = toolbar(repository ? '按 Issue 回看历史 · ' + repository : '按 Issue 回看已归档与已关闭任务') +
    (groups.length
      ? groups.map(group => {
          const isArchived = group.archived;
          const badgeHtml = isArchived ? badge('已归档 · 主线复核通过', 'good') : badge('已关闭 / 未合入', '');
          const itemsHtml = group.items.map(({task, candidate, verification}) => {
            const snapLinks = (candidate?.snapshots ?? []).map(s =>
              button('openIssue', JSON.stringify({
                repo: group.repository, ticket: group.issue, workTask: task.runId,
                branch: task.branch, run: s.snapshot.runId, tab: 'history',
              }), '轮次 ' + s.snapshot.runId.slice(0, 8) + ' (' + short(s.snapshot.headSha) + ')', 'chip')
            ).join(' ');
            return '<div class="detail"><div class="topline"><strong>' +
              esc([task.pr ? 'PR #' + task.pr : task.runId, task.branch].filter(Boolean).join(' · ')) +
              '</strong>' + badge(taskStageLabel(task)) + '</div>' +
              '<p>' + esc(verification.reason) + '</p>' +
              (task.mergeSha ? '<p class="sub">合入提交 ' + esc(task.mergeSha) +
                (verification.runId ? ' · 复核主线轮次 ' + esc(verification.runId) : '') + '</p>' : '') +
              (task.deploy?.length || task.deployTruncated ? '<div class="four-stages">' + renderDeployStage(task) + '</div>' : '') +
              (snapLinks ? '<div class="flex"><small>历史轮次与版本差异</small>' + snapLinks + '</div>' : '') +
              contextLinks({
                repository: group.repository, issue: group.issue, runId: task.runId,
                pr: task.pr, deliveryWorkflowId: task.deliveryWorkflowId, links, offline,
              }) + '</div>';
          }).join('');
          return '<details class="surface pad history-issue"><summary><span class="topline"><strong>' +
            esc(group.repository + ' · ' + group.title) + '</strong>' + badgeHtml + '</span></summary>' +
            itemsHtml + '</details>';
        }).join('')
      : empty('尚无已归档或已关闭的历史任务。'));

  // Preserve independent experiment and legacy uncategorized report entries (AC7).
  const snapshots = (records.snapshots ?? []).filter(s => !repository || sameRepository(s.catalog.repository,repository));
  const byKind = {mainline: [], development: [], pr: [], experiment: [], legacy: []};
  for (const s of snapshots) byKind[roundKind(s)].push(s);
  const categoryButtons = Object.entries(roundLabels).map(([key, label]) => {
    const count = key === 'all' ? snapshots.length : byKind[key].length;
    return button('legacyKind', JSON.stringify([repository ?? '', key]), label + ' · ' + count, 'toggle');
  }).join(' ');

  const specialRows = [...byKind.experiment, ...byKind.legacy].map(s => [
    esc(s.catalog.repository),
    badge(roundLabels[roundKind(s)], roundKind(s) === 'experiment' ? 'blue' : ''),
    button('portfolioRun', JSON.stringify([s.catalog.repository, s.runId]), runLabel(s) + ' →'),
    button('openRunHistory', JSON.stringify([s.catalog.repository, s.runId]), '查看版本差异 →'),
  ]);

  const legacySection = toolbar('轮次归档、独立试验与未分类旧报告') +
    '<p>保留全部原有轮次类别、独立试验和未分类旧报告入口，以及原有版本差异对照。</p>' +
    '<div class="flex history-kinds">' + categoryButtons + '</div>' +
    (specialRows.length
      ? table(['仓库', '类别', '轮次与提交', '版本差异'], specialRows, true)
      : empty('当前范围没有独立试验或未分类旧报告。'));

  return issueSection + legacySection;
}

export function issueContextBar({repository, group, selectedItem, current, records = {}, links = {}, offline = false}) {
  if (!group && !selectedItem) return '';
  const item = selectedItem ?? group?.primary ?? null;
  const task = item?.task ?? null;
  const title = group?.title ?? (task?.issue ? '#' + task.issue + (task.title ? ' ' + task.title : '') : (task?.prTitle ?? item?.branch ?? '开发上下文'));
  const currentKind = current ? roundLabels[roundKind(current)] : '暂无测试';
  const matchInfo = describeRunCandidateMatch(item, current, records);

  let matchBanner = '';
  if (matchInfo) {
    const cls = matchInfo.tone === 'good' ? 'note good-note' : 'note warn';
    const attr = matchInfo.matched ? ' data-candidate-matched="true"' : ' data-candidate-mismatch="true"';
    matchBanner = '<div class="' + cls + '"' + attr + '>' +
      (matchInfo.bannerTitle ? '<strong>' + esc(matchInfo.bannerTitle) + '</strong>' : '') +
      esc(matchInfo.bannerBody) + '</div>';
  }

  const branchSwitch = group && group.items.length > 1
    ? '<div class="flex"><small>切换分支</small>' + group.items.map(branchItem => {
        const active = branchItem === item;
        const label = [branchItem.branch ?? '分支', branchItem.pr ? 'PR #' + branchItem.pr : null].filter(Boolean).join(' · ');
        return button('openIssue', JSON.stringify({
          repo: repository,
          ticket: group.issue,
          workTask: branchItem.task?.runId ?? null,
          branch: branchItem.branch,
          run: defaultCandidateReport(branchItem)?.runId ?? null,
        }), label, active ? 'toggle' : 'chip');
      }).join(' ') + '</div>'
    : '';

  const reportCiLabel = matchInfo?.reportCiRunId
    ? '#' + matchInfo.reportCiRunId + (matchInfo.reportCiAttempt ? ' / #' + matchInfo.reportCiAttempt : '')
    : null;
  const facts = [
    ['Issue / 上下文', title],
    ['来源', currentKind],
    ['受测提交', current?.headSha ?? '暂无'],
    ['测试运行号', current?.runId ?? '暂无'],
    ...(reportCiLabel ? [['报告 CI / 尝试', reportCiLabel]] : []),
    ...(task?.sha ? [['当前候选', task.sha]] : []),
    ...(task?.ciRunId ? [['任务 CI / 尝试', '#' + task.ciRunId + (task.ciAttempt ? ' / #' + task.ciAttempt : '')]] : []),
    ...(task ? [['任务阶段', taskStageLabel(task)]] : []),
  ];

  return '<section class="surface pad issue-context-bar" data-issue-context>' +
    '<div class="topline"><div><strong>' + esc(title) + '</strong> ' +
    (task ? badge(taskStageLabel(task), 'blue') : badge('待核对', 'warn')) + '</div>' +
    button('clearIssueContext', '', '退出 Issue 上下文', 'link') + '</div>' +
    '<div class="context-facts">' + facts.map(([k, v]) => '<span><small>' + esc(k) + '</small> <code>' + esc(v) + '</code></span>').join('') + '</div>' +
    branchSwitch + matchBanner +
    contextLinks({
      repository,
      issue: group?.issue ?? task?.issue ?? null,
      runId: task?.runId ?? null,
      pr: item?.pr ?? task?.pr ?? null,
      deliveryWorkflowId: task?.deliveryWorkflowId ?? null,
      links,
      offline,
    }) + '</section>';
}

export function candidateDiffPanel(diff, {alternatives = [], selectedBaseId = '', isManual = false} = {}) {
  if (!diff) return '';
  const basePicker = select('candidateBase', '手动选择同仓更早轮次', [
    ['', '默认对照同仓已核实远程主线'],
    ...alternatives.map(row => [row.runId, roundLabels[roundKind(row)] + ' · ' + runLabel(row)]),
  ], isManual ? selectedBaseId : '');

  if (!diff.comparable) {
    return '<section class="surface pad candidate-diff" data-candidate-diff="unavailable">' +
      toolbar('候选与主线差异', basePicker) +
      '<div class="note warn"><strong>暂无可用对照（未计为零差异）：</strong>' + esc(diff.reason) + '</div></section>';
  }

  const {current, baseline, addedCases, removedCases, newFailures, fixedCases, persistentFailures, business, affectedComponents, reviewItems} = diff;
  const modeBadge = diff.comparisonSource === 'mainline'
    ? badge('对照同仓已核实远程主线', 'blue')
    : badge('手动对照同仓更早轮次', '');
  const pairInfo = '<p class="sub">所选轮次：' + esc(roundLabels[roundKind(current)] +
    (diff.currentCandidate.deliverySource === 'pinned' ? ' · 候选 ' + short(diff.currentCandidate.candidateSha) : '') +
    ' · 实测 ' + short(current.headSha) + ' · ' + current.runId) +
    '　vs　对照方：' + esc(roundLabels[roundKind(baseline)] + ' · ' + short(baseline.headSha) + ' · ' + baseline.runId) + '</p>';

  const summaryCards = '<div class="summary">' +
    stat('用例变化', '+' + addedCases.length + ' / −' + removedCases.length,
      removedCases.length ? '存在用例移除，请核对保护' : '无用例移除') +
    stat('新增失败', newFailures.length + ' 条用例 · ' + diff.newFailedFiles.length + ' 个文件',
      '已修复 ' + fixedCases.length + ' · 持续失败 ' + persistentFailures.length) +
    stat('业务保护退化', !business.hasBaseline ? '未接入' : diff.chronological ? business.regressedFeatures.length : '依据不足',
      business.hasBaseline ? '业务基线 v' + business.version + ' · 失败 ' + business.failedFeatures.length : business.reason) +
    stat('受影响组件 / 待复核', affectedComponents.length + ' / ' + reviewItems.length,
      reviewItems.length ? '请逐项展开核对' : '可比范围内无新增待复核项') +
    '</div>';

  const caseLink = c => button('case', c.id, c.id + (c.status === 'fail' ? ' · 失败' : ''), 'chip' + (c.status === 'fail' ? ' bad' : ''));
  const details = [];
  const fromState = {pass:'通过', skip:'跳过', todo:'待办', unobserved:'未取证', incomplete:'执行不完整',
    ambiguous:'同名歧义', 'file-failed':'文件失败'};
  if (diff.newFailedFiles?.length) {
    details.push('<div class="detail"><h4>新增失败文件 · ' + diff.newFailedFiles.length + '</h4>' +
      diff.newFailedFiles.map(file => badge(file, 'bad')).join(' ') + '</div>');
  }
  if (diff.persistentFailedFiles.length) {
    details.push('<div class="detail"><h4>持续失败文件 · ' + diff.persistentFailedFiles.length + '</h4>' +
      diff.persistentFailedFiles.map(file => badge(file, 'bad')).join(' ') + '</div>');
  }
  if (newFailures.length) {
    details.push('<div class="detail"><h4>新增失败 · ' + newFailures.length + '</h4><div class="flex">' +
      newFailures.map(c => button('case', c.id, c.id + ' · ' + (c.kind === 'added-failed' ? '新增即失败' : '由' + (fromState[c.fromStatus] ?? '未取证') + '变为失败'), 'chip bad')).join(' ') +
      '</div></div>');
  }
  if (addedCases.length || removedCases.length) {
    details.push('<div class="detail"><h4>用例新增与移除</h4>' +
      (addedCases.length ? '<p>新增 (' + addedCases.length + ')：' + addedCases.map(caseLink).join(' ') + '</p>' : '') +
      (removedCases.length ? '<p>移除 (' + removedCases.length + ')：' +
        removedCases.map(c => badge(c.id + ' (' + c.file + ')', 'warn')).join(' ') + '</p>' : '') +
      '</div>');
  }
  if (business.hasBaseline && (business.regressedFeatures.length || business.failedFeatures.length)) {
    details.push('<div class="detail"><h4>业务保护退化与失败</h4><div class="flex">' +
      business.regressedFeatures.map(f => button('tab', 'business', f.title + ' (' + f.from + ' → ' + f.to + ')', 'chip bad')).join(' ') +
      business.failedFeatures.filter(f => !business.regressedFeatures.some(r => r.id === f.id))
        .map(f => button('tab', 'business', f.title + ' · 失败', 'chip bad')).join(' ') +
      '</div></div>');
  }
  if (business.gapFeatures?.length) {
    details.push('<div class="detail"><h4>业务保护缺口</h4><div class="flex">' +
      business.gapFeatures.map(f => button('tab', 'business', f.title + ' · 缺口', 'chip warn')).join(' ') +
      '</div></div>');
  }
  if (affectedComponents.length) {
    details.push('<div class="detail"><h4>受影响组件 · ' + affectedComponents.length + '</h4><div class="flex">' +
      affectedComponents.map(c => button('component', c.id, c.title + ' · ' + c.caseCount + ' 条用例', 'chip')).join(' ') +
      '</div></div>');
  }
  if (reviewItems.length) {
    details.push('<div class="detail"><h4>待复核事项 · ' + reviewItems.length + '</h4><ul>' +
      reviewItems.map(item => '<li>' + esc(item.message) +
        (item.id ? ' ' + button('planFinding', item.id, '查看明细 →') : '') + '</li>').join('') +
      '</ul></div>');
  }

  return '<section class="surface pad candidate-diff" data-candidate-diff="ready">' +
    toolbar('候选差异对照', modeBadge + ' ' + basePicker +
      (isManual ? button('defaultBase', '', '恢复默认对照主线', 'link') : '')) +
    pairInfo + summaryCards +
    (details.length ? '<details open><summary>查看差异明细</summary>' + details.join('') + '</details>'
      : '<p class="sub">两轮可比范围内用例与受影响组件无差异。</p>') +
    '</section>';
}
