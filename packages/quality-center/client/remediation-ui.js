import {esc,badge,button,empty,select,stat,toolbar,short,when} from './portfolio.js';
import {routes,taskDraft} from './remediation-plan.js';

const stateNames={new:'新增',open:'持续存在',tracked:'已跟踪'};
const statuses={queued:'排队中',running:'办理中',waiting:'等待中',cancelling:'取消中',completed:'已完成',failed:'失败',cancelled:'已取消'};
const stages={approve_investigation:'待批准调查',join_investigation:'只读调查',run_investigation:'只读调查',close_topic:'整理结论',
  opening:'核对工单与建树',coding:'执行修改',reviewing:'独立审查',publishing:'提交 PR',checking_ci:'等待 CI',
  awaiting_approval:'待人工批准合并',rechecking:'批准后复测',merging:'合并回读'};
const verification={verified:['复核通过','good'],reopened:['仍有缺口','bad'],review:['依据不足','warn'],
  waiting:['待主线复测','warn'],pending:['交付未完成',''],analysis:['仅供参考','']};
const underway=task=>!['failed','completed','cancelled'].includes(task.status);
const stage=task=>task.action==='deliver' && task.status==='completed' ?
  (task.mergeSha?'已合入 · ':'')+verification[task.verification.status][0] : underway(task) && stages[task.step] || statuses[task.status];
const related=(board,group)=>board.tasks.filter(t=>group.related.includes(t.taskId));
const tone=route=>route==='repair'?'bad':route==='coverage'?'warn':route==='evidence'?'blue':'';
const origin=(task,id,label)=>button('taskOrigin',JSON.stringify([id,task.groupId,task.sourceRunId]),label+' · '+id);
const findText=(params,placeholder)=>'<input type="search" aria-label="'+placeholder+'" placeholder="'+placeholder+
  '" value="'+esc(params.get('q'))+'">';

export function previewCommand(repository,groupId,issue) {
  if (!/^[\w][\w.-]*\/[\w][\w.-]*$/.test(repository) || !/^[\w][\w.-]*$/.test(groupId) ||
      repository.startsWith('local/')) return '';
  const cmd='node bin/xieshu.mjs quality remediate preview --repository '+repository+' --group '+groupId+' --action ';
  if (issue===undefined) return cmd+'analyze';
  return /^[1-9]\d*$/.test(issue) && Number.isSafeInteger(Number(issue)) ? cmd+'deliver --issue '+issue : '';
}

function instructions(draft,busy) {
  const analysis=previewCommand(draft.repository,draft.groupId);
  if (!analysis) return '<p>请先核对仓库和问题编号。</p>';
  if (busy) return '<p class="note blue">该组已有在途工作，请先查看任务进度，避免重复委派。</p>';
  const issue=draft.ticket?.match(/^(?:#|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/)?([1-9]\d*)$/)?.[1]??'';
  const delivery=draft.canDeliver ?
    '<h4>委派实施</h4><p>核对同仓已有工单和范围，保留独立审查、CI 和人工合并批准。可直接预览明确的修复任务。</p>'+
    '<label>同仓工单号<input inputmode="numeric" autocomplete="off" data-task-issue placeholder="填写数字" value="'+esc(issue)+'"></label>'+
    '<code data-issue-preview aria-live="polite">'+esc(previewCommand(draft.repository,draft.groupId,issue)||'输入工单号后生成预览命令')+'</code>' :
    '<p class="note warn">此组请先'+esc(routes[draft.route])+'。仅可申请只读调查，不能从这里委派改码。</p>';
  return '<details class="task-guide"><summary>如何交给 Agent 办理</summary>'+
    '<h4>申请只读调查</h4><p>在协枢目录执行预览。调查获批后返回逐项建议，不会自动实施。</p>'+
    '<code>'+esc(analysis)+'</code>'+delivery+
    '<p class="sub">命令只预览。使用独立数据目录时加上 --directory。核对清单与完整提交后，由本机操作员通过 dispatch 确认。页面不持有凭据。</p></details>';
}

function selectedGroup(board,group) {
  const draft=taskDraft(board,group.id);
  const tasks=related(board,group);
  const item=f=>'<li><div class="topline"><strong>'+esc(f.message)+'</strong>'+
    badge(f.recurring?'再次出现':stateNames[f.state],f.recurring?'bad':f.state==='new'?'blue':'')+'</div>'+
    '<p class="sub">'+esc(f.subject)+' · '+esc(f.id)+'</p>'+
    (f.behavior?'<p><strong>'+esc(f.behavior.feature)+' · '+esc(f.behavior.componentIds.join('、'))+'</strong></p><p>预期为 '+esc(f.behavior.expect)+'</p>':'')+
    '<p>'+esc(f.action)+'</p>'+
    button('planFinding',f.id,'查看依据与登记建议 →')+'</li>';
  return '<article class="surface pad task-detail" aria-label="问题组明细" tabindex="-1">'+
    '<div class="topline">'+badge(routes[group.route],tone(group.route))+badge(group.findings.length+' 项发现')+'</div>'+
    '<h3>'+esc(group.title)+'</h3><p>'+esc(group.owner||'负责人待确认')+' · '+esc(group.ticket||'未关联工单')+'</p>'+
    (tasks.length?'<div class="flex">'+tasks.map(t=>button('taskProgress',t.taskId,
      (t.action==='analyze'?'只读调查':'实施 #'+t.issue)+' · '+stage(t)+' →','chip')).join('')+'</div>':'')+
    '<div class="flex task-tools">'+button('saveTask',group.id,'导出任务草案','toggle')+
    (draft.canDeliver?button('saveIssue',group.id,'导出工单 Markdown','link'):'')+'</div>'+
    instructions(draft,tasks.some(underway))+
    '<details class="task-guide"><summary>查看办理范围与验收条件</summary><pre>'+esc(draft.issueBody)+'</pre></details>'+
    '<h4>原始发现</h4><ol>'+group.findings.map(item).join('')+'</ol></article>';
}

function suggestions(board,params,query) {
  const route=params.get('route');
  const groups=board.groups.filter(g=>(!route || g.route===route) &&
    [g.title,g.ticket,g.owner,...g.findings.flatMap(f=>[f.message,f.subject,f.id,f.action,
      f.behavior?.feature,f.behavior?.expect,...(f.behavior?.componentIds??[])])].join(' ').toLowerCase().includes(query));
  const target=params.get('taskGroup');
  const selected=target ? groups.find(g=>g.id===target) : groups[0];
  const filters=select('route','处理方式',[['','全部方式'],...Object.entries(routes)],route??'')+
    findText(params,'搜索问题、负责人或工单');
  const head=toolbar('办理建议 · '+groups.length+' 组',filters);
  if (!groups.length) return head+empty(board.total?'没有匹配的问题组，请调整筛选。':'当前主线没有待处理的巡检发现。');
  const list=groups.map(g=>{
    const counts=g.findings.length+' 项';
    const busy=related(board,g).some(underway);
    const again=g.findings.filter(f=>f.recurring).length;
    return '<button type="button" data-action="taskGroup" data-value="'+esc(g.id)+'"'+
      (g===selected?' aria-current="true"':'')+'><span class="topline">'+badge(routes[g.route],tone(g.route))+
      '<small>'+counts+'</small></span><strong>'+esc(g.title)+'</strong><small>'+
      esc([busy?'办理中':'',again?again+' 项重现':'',g.owner,g.ticket].filter(Boolean).join(' · ')||'待核对范围')+'</small></button>';
  }).join('');
  return head+'<div class="task-grid"><div class="surface task-list" aria-label="问题组">'+list+'</div>'+
    (selected?selectedGroup(board,selected):empty('当前筛选下找不到指定组，请从列表重新选择。'))+'</div>';
}

function taskRow(t,acceptance,boardPath) {
  const {status,reason,runId,headSha}=t.verification;
  const title=t.action==='analyze'?'只读调查':'实施 · 工单 #'+t.issue;
  const badges=acceptance ? badge(...verification[status]) :
    badge(stage(t),t.status==='failed'?'bad':underway(t)?'blue':verification[status][1]);
  const advice=t.advice.map(f=>'<li>'+esc(f.id)+'　'+badge(f.title,'blue')+'</li>').join('');
  const id=/^qc-[0-9a-f]{64}$/.test(t.taskId)?t.taskId:null;
  const link=boardPath==='/xieshu/orchestration/' && id ?
    '<a class="link" href="'+boardPath+'#run='+id+'">在编排看板核对 →</a>':'';
  return '<article class="surface pad task-row"><div class="topline"><h3>'+esc(title)+
    (t.pr?' · PR #'+t.pr:'')+'</h3>'+badges+'</div><p><strong>'+esc(t.groupId)+'</strong> · '+t.findingIds.length+' 项</p>'+
    (advice?'<h4>Agent 建议</h4><ul>'+advice+'</ul>':'')+
    (t.action==='deliver'?'<p>'+esc(reason)+'</p>':'<p class="sub">只读调查不触发实施，分析不作为验收结论。</p>')+
    '<div class="flex">'+link+origin(t,t.sourceRunId,'发起轮次')+
    (t.action==='deliver' && runId && runId!==t.sourceRunId ? origin(t,runId,'核对轮次'):'')+
    (!acceptance && t.mergeSha ? button('taskAcceptance',t.taskId,'查看验收 →'):'')+'</div>'+
    '<details class="task-guide"><summary>编排记录 · '+esc(short(t.taskId))+' · '+esc(when(t.updatedAt))+'</summary>'+
    '<p>编排运行号　'+esc(t.taskId)+'</p><p>发起主线　'+esc(t.branch)+' · '+esc(t.headSha)+'</p>'+
    (id?'<code>xieshu run show '+id+'</code>':'')+
    (t.sha?'<p>候选　'+esc(t.sha)+'</p>':'')+(t.mergeSha?'<p>合入　'+esc(t.mergeSha)+'</p>':'')+
    (acceptance && headSha?'<p>核对主线　'+esc(headSha)+'</p>':'')+
    '<p>范围　'+esc(t.findingIds.join('、'))+'</p></details></article>';
}

function progress(board,params,query,acceptance,boardPath) {
  const id=params.get('task');
  const tasks=board.tasks.filter(t=>(!acceptance || t.action==='deliver') && (!id || id===t.taskId) &&
    [t.taskId,t.sourceRunId,t.issue,t.pr,...t.findingIds].join(' ').toLowerCase().includes(query));
  return toolbar(acceptance?'主线验收':'Agent 进度',(id?button('allTasks','','清除任务定位'):'')+
    findText(params,'搜索运行号、工单或问题'))+
    (tasks.length?tasks.map(t=>taskRow(t,acceptance,boardPath)).join(''):empty(query || id?'未找到对应任务。':
      acceptance?'暂无实施任务。已合入的修复还需用主线新轮次复核。':'暂无编排回执。导出草案不会派发任务，已派发时请刷新登记库进度。'));
}

export function remediationPanel(board,params,{historical=false,offline=false,boardPath}={}) {
  const {tasks,groups}=board;
  const active=tasks.filter(underway).length;
  const due=tasks.filter(t=>['waiting','review','reopened'].includes(t.verification.status)).length;
  const repeat=groups.reduce((n,g)=>n+g.findings.filter(f=>f.recurring).length,0);
  const blocked=historical || board.status!=='ready';
  const view=params.get('taskView') || (blocked?'progress':'groups');
  const choices=[['groups','待处理分组'],['progress','Agent 进度'],['acceptance','主线验收']];
  const switcher='<nav class="subtabs task-switch" aria-label="整改办理">'+choices.map(([key,title])=>
    '<button type="button" data-action="taskView" data-value="'+key+'"'+(key===view?' aria-current="page"':'')+'>'+title+'</button>').join('')+'</nav>';
  const query=(params.get('q')??'').trim().toLowerCase();
  const notice=blocked ? '<div class="note warn">仅当前已核对的远程主线可生成任务。进度和验收按项目最近一次同步展示。 '+
    (historical ? button('taskLatest','','回到主线办理 →'):'')+'</div>':'';
  return '<section class="tasks">'+notice+(blocked?'':'<div class="summary">'+
    stat('待处理发现',board.total,repeat+' 项再次出现')+stat('建议分组',groups.length,'保留每条原始依据')+
    stat('办理中',active,'含待批准的调查与交付')+stat('待复核',due,'已合入或仍有缺口')+'</div>')+
    '<div class="topline task-nav">'+switcher+'<small>'+esc(offline?'离线快照 · ':'')+
    (board.checkedAt?'进度核对于 '+esc(when(board.checkedAt)):'尚无任务进度快照')+'</small></div>'+
    (board.invalid?'<p class="note warn">整改进度文件异常，无法确认任务状态。请重新同步。</p>':'')+
    (board.truncated?'<p class="note warn">仅展示最近的部分任务，完整记录请核对编排内核。</p>':'')+
    (view==='progress' || view==='acceptance'?progress(board,params,query,view==='acceptance',offline?null:boardPath):
      blocked ? '' : suggestions(board,params,query))+'</section>';
}
