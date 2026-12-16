import { deliveryScenarioBehavior } from '@xieshu-v2/experiment-trace/scenario-behavior';

const names = {
  'issue-worktree-intake':'工单绑定工作树',
  'writer-contention':'工作树写入排他',
  'parallel-slice-collection':'双切片候选归集',
  'slice-pr-split':'切片分开发布 PR',
  'slice-pr-combined':'切片合成发布 PR',
  'slice-pr-split-repair':'分开 PR 的单切片返修',
  'publish-green':'候选首次通过',
  'publish-repair':'失败后修复',
  'publish-duplicate':'重复回报同一候选',
  'publish-ambiguous':'反馈写入结果不确定',
  'merge-receipt-lost':'合并回执丢失',
  'initial-push-receipt-lost':'首次推送回执丢失',
  'known-pr-readback-unavailable':'已知 PR 详情暂不可读',
  'create-pr-receipt-lost':'首个 PR 创建回执丢失',
  'publish-repair-readback':'返修发布回读延迟',
  'approved-ci-pending':'获批候选等待 CI',
};
const labels = {
  'candidate-scope':'核对候选范围', 'candidate-publish-reconciliation':'沿原键只读核对发布',
  'verification-rerun':'请求合并前重测', 'verified-rerun':'核对合并前重测', 'issue-conversation':'接入任务对话',
  'reconcile-required':'外写结果待核对', 'read-unavailable':'暂时无法读取', 'reject-to-author':'退回作者',
  'block-for-human':'等待人工处理', 'pass':'通过', 'wait':'待定', 'observed':'已读取',
  "writer-unsupported": "该版本尚无写入权入口", "writer-independent": "分别申请独立工作树", "both-held": "两棵树各有持有者",
  "writer-race-granted": "胜方取得写入权", "writer-race-denied": "拒绝竞争者", "writer-held": "已取得写入权",
  "writer-pending": "原会话待核对", "writer-resume": "重启接回原会话", "writer-resumed": "已恢复持有", "writer-resume-denied": "重启后复核写入权",
  "writer-busy": "已被占用", "writer-invalid-release": "核对释放身份", "writer-denied": "拒绝释放",
  "writer-release": "原持有者释放", "writer-released": "已释放", "writer-successor": "新持有者接管",
  "writer-transferred": "写入权已移交", "writer-stale-release": "回读旧释放请求", "writer-protected": "保留新持有者",
  'slice-collection-start':'发起双切片父任务', 'slice-dispatched':'绑定切片会话',
  'rejected':'已拒绝', 'slice-candidate-accepted':'候选通过核对', 'slice-candidate-rejected':'拒绝错归属回报',
  'slice-candidate-scope-rejected':'拒绝越界候选', 'slice-candidate-duplicate':'拒绝重复回报', 'slice-worker-resumed':'Worker 接回原父 Run', 'duplicate-report':'已识别重复回报',
  'slice-collection-completed':'两个切片收齐', 'ready-for-integration':'待整合',
  'slice-pr-start':'发起切片 PR 交付', 'slice-pr-integrated':'生成整合候选', 'slice-pr-child-start':'启动交付子任务',
  'slice-pr-published':'发布 PR', 'slice-pr-checked':'确认同一候选的 CI', 'slice-pr-invalid-approval':'拒绝错绑批准',
  'slice-pr-approved':'接受指定 SHA 的批准', 'slice-pr-merged':'回读合并结果', 'slice-pr-completed':'收齐合并回执',
  prepared:'已准备',
  unsupported:'该版本尚无所需入口', 'issue-intake':'从工单发起任务', 'issue-workspace-plan':'登记创建操作',
  'issue-workspace-launch':'创建工作树', 'issue-workspace-recovery':'回读原工作树', 'issue-delivery-start':'接回原交付任务',
  registered:'已登记', planned:'已记录计划', bound:'已绑定', 'receipt-lost':'回执丢失',
  passed:'通过', failed:'失败', running:'进行中', unavailable:'该版缺少工作流',
  same:'轨迹一致', changed:'轨迹有变化', incomparable:'证据不足',
  base:'对照版', candidate:'候选版', 'candidate-read':'读取候选','candidate-publish':'发布候选',
  'activity:watchCandidate':'观察候选变化','activity:watchIssueReview':'观察审查变化','activity:watchCandidateCheck':'观察 CI 变化',
  'activity:readPrePublishReview':'核对发布前审查与 HEAD','activity:watchPrePublishReview':'观察发布前审查与 HEAD','activity:checkPreReviewBaseDrift':'审查前核对目标分支前移',
  'ci-check':'检查 CI','feedback-delivery':'投递反馈','feedback-reconciliation':'核对反馈回执',
  'publication-reconciliation':'核对原 PR 的发布结果', 'awaiting-publication-reconciliation':'等待核对返修发布',conflict:'证据冲突',
  'pushing-initial-candidate':'正在准备首个候选分支', 'awaiting-remote-read':'等待远端读取恢复', 'awaiting-base-sync':'等待同步最新主线', 'initial-push':'首次推送候选分支', 'branch-ready':'候选分支已就绪',
  'initial-push-reconciliation':'只读核对首次推送', 'initial-push-worker-replay':'重启 Worker 核对首次推送',
  'awaiting-initial-push-reconciliation':'等待核对首次推送', 'creating-initial-pr':'发布首个 PR',
  'initial-publication-reconciliation':'核对首次 PR 创建回执',
  'initial-publication-worker-replay':'重启 Worker 等待找回首个 PR',
  'created-publication-confirmation':'按编号只读核对新 PR',
  'approved-ci-pending':'获批候选等待 CI', 'approved-ci-worker-replay':'重启 Worker 继续合并前 CI 复核',
  'ci-pending-before-merge':'发起合并前 CI 待定', 'ci-pending':'CI 待定',
  'known-pr-readback-worker-replay':'重启 Worker 核对已创建的 PR',
  'confirming-created-pr':'核对已创建的 PR',
  'created-pending-readback':'已创建，待核对详情',
  'awaiting-initial-publication-reconciliation':'等待找回首个 PR',
  'resumed-same-run':'同一 Run 已恢复',
  'workflow-task-failed':'工作流任务失败', 'run-still-running':'取证时 Run 仍在运行',
  'merge-reconciliation':'只读核对合并回执', 'awaiting-merge-reconciliation':'等待核对合并回执',
  confirmed:'已核对回执',pending:'待核对',approval:'批准',merge:'合并',workflow:'工作流',
  'candidate-observed':'已取得候选',published:'已发布','ci-failed':'检查失败','ci-passed':'检查通过',
  delivered:'已投递','activity-failed':'活动执行失败','approval-accepted':'接受批准请求',
  approved:'批准操作完成', merged:'已合并','workflow-completed':'运行结束','final-state':'最终状态',
  'approval-request':'批准请求','approval-update':'批准操作',accepted:'已受理',
  'previous-pr-head':'该 PR 上一次提交','pr-base':'PR 目标分支',
  'pr-base-previous-unavailable':'上一次提交不可用，采用 PR 目标分支','before-push':'推送前的提交',manual:'手工指定的对照',
  'reconciliation-required':'等待核对','awaiting-repair-candidate':'等待返修候选',
};
const text = value => String(value ?? '—').replace(/[&<>"']/g, char => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[char]);
const display = value => text(labels[value] ?? value);

function timeline(row) {
  if (!row) return '<p>尚无场景记录。</p>';
  const steps = (row.steps ?? []).map(step =>
    '<li><span>' + display(step.stage) + ' · ' + display(step.outcome) + '</span> <small>' +
    (step.eventId ? text(String(step.eventId).replace(/^ledger-/, '账本 #').replace(/^cli-/, 'CLI #')
      .replace(/^child-(\d+)-/, '交付 $1 · #').replace(/^approval-/, '批准调用 #').replace(/^(?=\d)/, '事件 ')) : '') + '</small></li>').join('');
  return '<p>' + display(row.verdict) + ' · <code>' + text(row.observedRun?.status === 'RUNNING' ? 'Run 仍在运行，业务阶段未取得' : row.phase) + '</code></p>' +
    (row.reason ? '<p>' + text(row.reason) + '</p>' : '') + '<ol>' + steps + '</ol>';
}

function difference(change) {
  if (!change) return '等待两侧记录';
  if (!change.firstDifference) return display(change.status) + (change.reason ? ' · ' + text(change.reason) : '');
  const {previous,current,index} = change.firstDifference;
  function brief(step) {
    if (!step) return '此侧无对应步骤';
    const parts = [step.stage,step.outcome,step.phase,step.verdict].filter(Boolean).map(display);
    if (Number.isInteger(step.iteration)) parts.push('第 ' + step.iteration + ' 轮');
    return parts.join(' · ');
  }
  return display(change.status) + ' · 首处分叉 ' + brief(previous) + ' → ' + brief(current) +
    (Number.isInteger(index) ? ' <small>（投影索引 ' + text(index) + '）</small>' : '');
}

export function renderReport(manifest) {
  const kernel = manifest.workflow === 'micro-orchestrator-kernel';
  const revisions = (kernel ? ['candidate'] : ['base','candidate']).map(key => {
    const side = manifest.sides[key];
    const sha = manifest.revisions[key];
    const revision = manifest.repositoryUrl ? '<a href="' + text(manifest.repositoryUrl + '/commit/' + sha) + '">' + text(sha) + '</a>' : text(sha);
    return '<tr><th>' + labels[key] + '</th><td><code>' + revision + '</code></td><td>' +
      (side ? display(side.status) : '待运行') + '</td><td>' + text(side?.reason ?? side?.workflowSha256?.slice(0,12) ?? '') + '</td></tr>';
  }).join('');
  const scenarioName = id => {
    if (manifest.workflow !== 'deliveryCoreV2') return names[id] ?? id;
    if (id === 'publish-ambiguous') {
      const behavior = deliveryScenarioBehavior(id, manifest.sides.candidate?.scenarios?.[id]);
      return {initial: '越界候选被拦截', current: '作者反馈回执丢失', unverified: '候选门禁'}[behavior];
    }
    return id === 'publish-repair-readback' ? '返修推送回执丢失' : names[id] ?? id;
  };
  const scenarios = kernel ? manifest.scenarioSet.map(id => {
    const row = manifest.sides.candidate.scenarios[id];
    const tests = (row?.tests ?? []).map(test => '<li>' + display(test.status) + ' · ' +
      text(test.name) + (test.error ? ' · ' + text(test.error) : '') + '</li>').join('');
    return '<section><h3>' + text(id) + '</h3><p>' + display(row?.verdict ?? 'unavailable') +
      '</p><ol>' + tests + '</ol></section>';
  }).join('') : manifest.scenarioSet.map(id =>
    '<section><h3>' + text(scenarioName(id)) + '</h3><p>' + difference(manifest.comparisons[id]) + '</p>' +
    '<details><summary>查看两版的业务步骤和历史事件编号</summary><div class="pair">' +
    ['base','candidate'].map(key => '<div><h4>' + labels[key] + '</h4>' + timeline(manifest.sides[key]?.scenarios[id]) + '</div>').join('') +
    '</div></details></section>').join('');
  const runLink = manifest.actionsUrl ? ' · <a href="' + text(manifest.actionsUrl) + '">Actions 运行及完整证据包</a>' : '';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>协枢 V2 · 迭代试验</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f6f5;color:#182d2b;font:16px/1.6 "Source Sans 3","Noto Sans CJK SC",sans-serif}main{max-width:1050px;margin:4vh auto;padding:20px}h1{font-size:clamp(26px,5vw,44px);line-height:1.2}h2{margin:28px 0 12px}h3,h4{margin:0}a{color:#05605b}p{margin:8px 0 14px}section{background:white;padding:16px 20px;border:1px solid #d3ddda;margin:10px 0}table{border-collapse:collapse;max-width:100%}td,th{padding:6px 14px 6px 0;text-align:left;border-bottom:1px solid #ccd8d4}summary{cursor:pointer;color:#125c51}.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;margin-top:12px}code,small{overflow-wrap:anywhere}small{color:#475d58}ol{padding-left:1.5em}.meta{color:#435e58}footer{margin-top:20px} @media(max-width:650px){.pair{grid-template-columns:1fr}main{padding:14px}section{padding:12px}td,th{padding-right:5px}th{min-width:3em}}
</style><main><h1>协枢 V2 迭代试验</h1>
<p><strong>${display(manifest.status)}</strong> · ${text(manifest.startedAt)}${manifest.workflow ? ' · <code>' + text(manifest.workflow) + '</code>' : ''} · <a href="manifest.json">机器可读记录</a>${runLink}</p>
<p>${kernel ? '只执行候选版的 Node.js 微编排测试。SQLite 使用临时库，Orca、GitHub 和部署响应使用本地替身。基线提交仅供追溯。'
  : '两版分别运行相同场景。Temporal 执行真实工作流，外部 Orca、GitHub 及批准输入使用本地试验数据。三层步骤记录在 manifest 中。'}</p>

${manifest.baseSelection ? '<p>对照来源 · ' + display(manifest.baseSelection) + '</p>' : ''}<table><thead><tr><th>版本</th><th>产品提交</th><th>试验</th><th>流程文件摘要 / 说明</th></tr></thead><tbody>${revisions}</tbody></table>
${manifest.reason ? '<p>' + text(manifest.reason) + '</p>' : ''}<h2>场景轨迹</h2>${scenarios}
<footer class="meta">编号仅在对应版本、场景及其证据来源内有效。试验驱动提交 <code>${text(manifest.experimentCommit)}</code>。<br>${text(manifest.temporal ?? '')} · Node ${text(manifest.node)}</footer></main></html>`;
}
