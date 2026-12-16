import {ticketScope} from './projection.js';

// Keep report fields escaped in both the online and the standalone views.
export const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export const when = value => value ? new Date(value).toLocaleString('zh-CN', {hour12: false}) : '未采集';
export const badge = (text, color = '') => '<span class="badge ' + color + '">' + esc(text) + '</span>';
export const button = (action, value, text, cls = 'link') => '<button type="button" class="' + cls +
  '" data-action="' + action + '" data-value="' + esc(value) + '">' + esc(text) + '</button>';
export const select = (key, label, entries, value) => '<label>' + esc(label) + '<select data-key="' + key + '">' +
  entries.map(([id, text]) => '<option value="' + esc(id) + '"' + (id === value ? ' selected' : '') + '>' +
    esc(text) + '</option>').join('') + '</select></label>';
export const empty = text => '<div class="surface empty">' + esc(text) + '</div>';
export const table = (headers, body, stack = false) => '<div class="surface scroll' +
  (stack ? ' stack' : '') + '"><table><thead><tr>' +
  headers.map(title => '<th>' + esc(title) + '</th>').join('') + '</tr></thead><tbody>' +
  body.map(cols => '<tr>' + cols.map((cell, index) => '<td' +
    (stack ? ' data-label="' + esc(headers[index]) + '"' : '') + '>' + cell + '</td>').join('') + '</tr>').join('') +
  '</tbody></table></div>';
export const short = sha => sha?.slice(0, 9) ?? '—';
export const runLabel = row => (row.catalog?.version ? '产品版本 ' + row.catalog.version + ' · ' : '') +
  short(row.headSha) + ' · ' + when(row.startedAt) + ' · ' + row.runId.slice(0, 6);
export const toolbar = (heading, controls = '') => '<div class="toolbar"><h2>' + esc(heading) + '</h2><div class="flex">' +
  controls + '</div></div>';

export const stat = (title, figure, hint) => '<div class="stat"><span class="sub">' + esc(title) + '</span><strong>' +
  esc(figure) + '</strong><small>' + esc(hint) + '</small></div>';

export const tabs = {
  overview:'全部项目', business:'保护概览', features:'功能用例', tree:'项目全景', components:'组件矩阵',
  services:'接口与装配', dependencies:'依赖影响', audit:'质量巡检', plan:'登记规划', remediation:'整改任务', history:'版本变化', baseline:'基线试验',
};
const sections = [
  ['质量总览',['overview']], ['业务保护',['business','features']],
  ['组件质量',['tree','components','services','dependencies']],
  ['巡检整改',['audit','plan','remediation']], ['验证记录',['history','baseline']],
];

export function navigation(tab) {
  const [,pages] = sections.find(([,keys]) => keys.includes(tab));
  const entry = (key,label,active) => '<button type="button" data-action="tab" data-value="' + key + '"' +
    (active ? ' aria-current="page"' : '') + '>' + label + '</button>';
  return '<nav class="tabs" aria-label="测试中心导航">' +
    sections.map(([title,keys]) => entry(keys[0],title,keys === pages)).join('') + '</nav>' +
    (pages.length === 1 ? '' : '<nav class="subtabs" aria-label="组内视图">' +
      pages.map(key => entry(key,tabs[key],tab === key)).join('') + '</nav>');
}

export function governanceLink(repository,path) {
  if (path !== '/xieshu/repo-governance/' || !/^[\w.-]+\/[\w.-]+$/.test(repository) || /^local\//i.test(repository)) return '';
  const query = new URLSearchParams({repository,pillar:'test'});
  return '<span class="governance-link"><a href="' + esc(path + '?' + query) +
    '">查看治理要求 →</a> 仅按仓库关联，需另核版本</span>';
}

function relation(providers, contract, consumers) {
  return '<div class="relation">' +
    '<div><small>提供方</small>' + (providers || badge('待确认', 'warn')) + '</div>' +
    '<i aria-hidden="true"></i><div><small>接口</small>' + contract + '</div>' +
    '<i aria-hidden="true"></i><div><small>消费方</small>' + (consumers || badge('未登记')) + '</div></div>';
}

const outstanding = audit => audit.findings.filter(item => item.state !== 'resolved');

const patrolStatus = {
  initial:['首次盘点','blue'], incomplete:['无法完整对比','warn'],
  attention:['发现变化，需复核','warn'], steady:['可比范围内无新增风险','good'],
};

const businessRisk = {
  high:['高风险','bad'], review:['需复核','warn'], none:['业务基线内已验证','good'], unknown:['风险待确认','warn'],
};
const criticalFigure = summary => summary.critical ? summary.criticalPassed + ' / ' + summary.critical : '未指定关键功能';

function businessEntry(target,business) {
  if (!business?.baseline) return button('portfolioBusiness',target,'业务保护 · 未接入或不可用 →');
  return button('portfolioBusiness',target,'业务保护 · ' + criticalFigure(business.summary) + ' →') +
    '<p>' + badge(...businessRisk[business.risk]) + '</p>';
}

// Only the projection selects a default run. Rendering a missing mainline
// must never turn another class of report into a successful result.
export function roundSelect(labels, kind, counts) {
  const count = key => key === 'all' ? Object.values(counts).reduce((sum,n) => sum + n,0) : counts[key];
  const options = Object.entries(labels).map(([key,title]) =>
    [key, title + ' · ' + (count(key) ?? 0)]);
  if (!Object.hasOwn(labels,kind)) options.unshift([kind,'无效类别，请重新选择']);
  return select('kind','轮次类别',options,kind);
}

const missingReason = {
  unverified:'尚未核对远程主线',
  stale:'有更新的主线观测，请重新核对远端',
  unavailable:'远程主线核对失败',
  missing:'该主线提交暂无符合条件的测试回执',
  incomplete:'记录不完整，无法核实主线结果',
  local:'本地项目没有远程主线',
  empty:'尚无此类轮次',
  invalid:'轮次或类别已失效',
};

export function mainlineNote(mainline) {
  if (!mainline) return '';
  const {branch,headSha,observedAt,status} = mainline;
  const label = status === 'verified' ? 'origin/' + branch + ' · ' + short(headSha) : '未取得远程提交';
  return esc(label + ' · ' + when(observedAt) + ' 核对');
}

function availableRounds(repository, counts, labels, historical) {
  return Object.keys(labels).filter(key => counts[key]).map(key =>
    key === 'mainline' && historical ? button('roundHistory',repository,'主线历史 · ' + counts[key],'toggle') :
      button('roundProject',JSON.stringify([repository,key]),labels[key] + ' · ' + counts[key],'toggle')).join('');
}

export function missingRound(repository, choice, labels) {
  const {mainline,status,counts,kind} = choice;
  const invalid = status === 'invalid';
  const reason = invalid ? '找不到该轮回执，或轮次类别与链接不符。' :
    kind === 'mainline' ? missingReason[status] : '暂时没有“' + labels[kind] + '”轮次。';
  const actions = availableRounds(repository, counts, labels, kind === 'mainline' && !invalid);
  return '<section class="surface pad no-round"><h3>' + esc(reason) + '</h3>' +
    (mainline ? '<p>' + mainlineNote(mainline) + '</p>' : '') +
    (kind === 'mainline' && !invalid && status !== 'local' ?
      '<p>请在可信检出中核对远程默认分支，采集并发布对应提交的回执。</p>' +
      '<code>node bin/xieshu.mjs quality mainline --root &lt;项目目录&gt;</code>' : '') +
    '<div class="flex">' + actions + (invalid ? button('latest','','重新查看远程主线') : '') +
    button('reset','','返回质量总览') + '</div></section>';
}

const monitorStates={
  unconfigured:['待接入','补充本机检出，使用 quality onboard 生成接入草案。'],
  inactive:['已停测','不在活跃名册中，核对后从本机配置移除。'],
  unavailable:['核对失败','检查检出位置、origin 与远程只读权限。'],
  missing:['缺主线回执','核对清单后采集主线，或导入项目已有的测试报告。'],
  'catalog-changed':['清单已变更','核对变更，在可信检出重新采集。'],
  'catalog-invalid':['清单不可用','检查清单路径、格式和仓库身份。'],
  'checkout-required':['检出待更新','准备与远程主线一致的干净检出。'],
  stale:['主线已变化','重新核对远程默认分支及最新提交。'],
  unverified:['主线未核对','重新核对远程默认分支。'],
  incomplete:['记录不完整','检查损坏、重复或缺失的回执。'],
  failed:['验证失败','查看失败用例及业务影响。'],
  error:['巡检出错','检查检出、运行环境与快照目录。'],
  review:['待复核','检查登记缺口、业务保护和巡检范围。'],
  ready:['已就绪','本轮巡检未发现待处理项。'],
};

export function capacityNotice(capacity) {
  if (!capacity) return '';
  const mb=n=>(n/2**20).toFixed(1);
  const used=capacity.count+' / '+capacity.maxCount+' 份，'+mb(capacity.bytes)+' / '+mb(capacity.maxBytes)+' MiB';
  return '<div class="note warn">快照目录'+(capacity.state==='full'?'已达上限':'接近上限')+' · '+esc(used)+
    '。请先完整归档再清理旧轮次，协枢不会自动删除证据。</div>';
}

const servicePhases={
  stopped:['已停用',''],pending:['等待守护进程接管','warn'],waiting:['在线 · 等待下轮','good'],
  running:['巡检中','good'],stopping:['正在停止','warn'],retrying:['等待重试','warn'],
  offline:['守护进程已退出','warn'],stale:['心跳已过期','bad'],
};
const serviceResults={
  ready:['就绪','good'],review:['待复核','warn'],failed:['用例或业务验证失败','bad'],
  error:['核对或采集异常','bad','请查看项目明细，检查只读访问权限与运行环境。'],
  config:['名册或配置异常','bad','检查活跃名册、接入配置与清单路径。'],
  busy:['已有巡检','warn','稍后将重试，请确认是否还有前台巡检在运行。'],
  storage:['存档异常','bad','检查目录权限、容量和巡检摘要，保留已有证据。'],
  timeout:['本轮超时','bad','检查主线访问和测试耗时，必要时调整单轮超时。'],
  interrupted:['服务中断','warn','请核对守护进程和本地环境。'],cancelled:['已取消',''],
};
const serviceBadge=result=>badge(...serviceResults[result]);

export function servicePanel(service,offline=false,changed=false) {
  const open='<section class="surface quality-service" data-quality-service>';
  const fresh=changed && !offline ? '<div class="note warn">有新巡检结果，当前项目明细仍是上次读取的记录。 '+
    button('reloadRecords','','刷新记录')+'</div>' : '';
  if (!service) return offline ? '' : open+'<details><summary>常驻巡检未配置</summary>'+
    '<p>在本机使用 <code>xieshu quality service configure</code> 设置巡检范围，核对后用 <code>service start</code> 启用。页面仅供查看。</p></details>'+fresh+'</section>';
  if (service.invalid || service.unreachable) return open+'<div class="note warn">'+(service.invalid ?
    '常驻巡检状态不可用，请核对本地存档。' : '暂时无法读取服务心跳，稍后自动重试。')+'</div>'+fresh+'</section>';
  const {phase,mode,interval,timeout,retestAfter,heartbeatAt,lastCompletedAt,nextDueAt,attempts,failures}=service;
  const last=attempts[0];
  const state=offline ? badge('离线快照 · 不显示实时状态') : badge(...servicePhases[phase]);
  const explain={pending:'启用请求已登记。请确认同一登记库的 xieshu-daemon 已启动。',
    offline:'重新启动同一登记库的守护进程后，按原到期时间继续。',stale:'无法确认服务是否在线，请检查守护进程与快照目录。',
    stopping:'正在结束本轮，停止后不再启动新的巡检。'};
  const hint=offline ? '' : explain[phase] ?? (failures && phase==='retrying' ?
    '连续 '+failures+' 轮未完成。'+(serviceResults[last?.result]?.[2] ?? '') : '');
  const cell=(label,value)=>'<div><small>'+esc(label)+'</small><strong>'+esc(value)+'</strong></div>';
  const timing=service.startedAt ? cell('本轮开始',when(service.startedAt)) :
    cell(phase==='retrying'?'预计重试':'下次巡检',nextDueAt && phase!=='pending'?when(nextDueAt):'—');
  const facts=[mode==='collect'?'按需采集':'只读核对','每 '+interval+' 分钟','超时 '+timeout+' 分钟',
    retestAfter?'回执满 '+retestAfter+' 分钟复测':'',service.offline?'生成离线页':''].filter(Boolean).join(' · ');
  return open+'<div class="topline"><h3>常驻巡检服务</h3>'+state+'</div><p>'+esc(facts)+'</p>'+
    (offline?'':'<div class="service-times">'+cell('最近心跳',heartbeatAt?when(heartbeatAt):'—')+
      cell('最近完整巡检',lastCompletedAt?when(lastCompletedAt):'暂无')+timing+'</div>')+
    (hint?'<p class="note warn">'+esc(hint)+'</p>':'')+fresh+
    (last?'<details><summary>最近 '+attempts.length+' 次执行 · 上次 '+serviceBadge(last.result)+'</summary>'+
      table(['开始时间','结束时间','执行结果'],attempts.map(row=>[esc(when(row.startedAt)),esc(when(row.finishedAt)),serviceBadge(row.result)]),true)+
      '</details>':'')+'</section>';
}

export function monitorPanel(monitor,available=new Set(),resident=false) {
  if (!monitor) return '';
  if (monitor.invalid) return '<div class="note warn">巡检摘要不可用，请检查本地存档。各轮测试原件仍可单独查询。</div>';
  const {attempt,history,nextDueAt}=monitor;
  const projects=attempt?.projects ?? monitor.projects;
  const last=attempt ?? history[0];
  const outcome=attempt ? when(attempt.attemptedAt)+' 本轮未完成' : when(last.finishedAt)+' 完成';
  const overdue=nextDueAt && Date.now()>Date.parse(nextDueAt);
  const modes={refresh:'只读核对',collect:'按需采集',retest:'强制复测'};
  const timing=nextDueAt ? (overdue?'已到期，尚无更新 · ':'预计下轮 ')+when(nextDueAt) : '单次运行';
  const delta=row=>row.previousStatus && row.previousStatus!==row.status;
  const detail=row=>{
    const [label,help]=monitorStates[row.status];
    const prior=delta(row)?monitorStates[row.previousStatus][0]+' → ':'';
    const access={'observe-only':'只读核对',configured:'已配清单',none:'未执行'}[row.access];
    const action={reused:'复用回执',collected:'新采集',checked:'核对回执'}[row.action];
    const note=row.status==='review' && row.baseline===false?'缺业务基线，请确认关键功能和预期。':help;
    const n=row.total===undefined?'':row.passed+' / '+row.total+' 通过 · '+row.findings+' 项待处理';
    const link=row.access!=='none' && available.has(row.repository) ?
      button('roundProject',JSON.stringify([row.repository,'mainline']),'查看当前主线 →'):'';
    return '<article class="monitor-project" data-state="'+row.status+'" data-changed="'+Boolean(delta(row))+'">'+
      '<div><strong>'+esc(row.repository)+'</strong><small>'+esc([access,action,row.headSha?.slice(0,9)].filter(Boolean).join(' · '))+'</small></div>'+
      '<div>'+badge(prior+label,row.status==='ready'?'good':(['failed','error'].includes(row.status)?'bad':'warn'))+
      '<small>'+esc(n)+'</small></div><div>'+esc(note)+' '+link+'</div></article>';
  };
  const ordered=[...projects].sort((a,b)=>Number(a.status==='ready')-Number(b.status==='ready'));
  const choices=[['all','全部项目 · '+last.total],['pending','待处理 · '+(last.total-last.ready)],['changed','状态变化 · '+last.changed]];
  const active=projects.filter(row=>row.status!=='inactive');
  const scope=last.managed ? '名册内 '+active.length+' 个活跃项目'+
    (active.length<projects.length?' · 已停管或未登记 '+(projects.length-active.length)+' 个':'') : '仅核对本机配置';
  const filter='<select aria-label="巡检筛选" data-monitor-filter>'+choices.map(([key,title])=>
    '<option value="'+key+'">'+title+'</option>').join('')+'</select>';
  return '<section class="surface monitor"><div class="topline"><h3>接入与持续巡检</h3>'+filter+'</div>'+
    '<p>'+esc([scope,modes[last.mode],outcome].join(' · '))+' '+
    (resident && !nextDueAt ? '' : badge(timing,overdue?'warn':''))+'</p>'+
    (attempt?'<p class="note warn">以下为本次尝试的逐仓结果。最近完整巡检 · '+
      (history.length ? esc(when(history[0].finishedAt)) : '暂无')+'</p>':'')+
    '<p>上轮结果 · 已配清单 '+projects.filter(row=>row.access==='configured').length+' · 仅观察 '+
    projects.filter(row=>row.access==='observe-only').length+' · 未执行 '+projects.filter(row=>row.access==='none').length+
    '。巡检历史独立于下方的测试回执。</p>'+
    ordered.map(detail).join('')+'<p data-monitor-empty'+(projects.length?' hidden':'')+'>当前范围没有项目。</p>'+
    '<details><summary>最近 '+history.length+' 轮巡检记录</summary>'+
    table(['完成时间','方式','就绪 / 核对','失败或出错','状态变化'],history.map(h=>[esc(when(h.finishedAt)),modes[h.mode],
      h.ready+' / '+h.total,h.failed,h.changed]),true)+'</details></section>';
}

export function overviewPanel({projects, shared, missing = [], kind, labels, monitor, service, offline, changed, capacity}) {
  const runs = new Map(projects.map(({snapshot}) => [snapshot.catalog.repository, snapshot.runId]));
  const endpoint = ({repository, componentId, version, caseIds, optional}) => {
    const target = JSON.stringify([repository, runs.get(repository), componentId]);
    return '<div>' + button('consumer', target, repository + ' · ' + componentId) + '<p>' +
      esc([version ? '版本 ' + version : '版本未知', ...(caseIds ? [optional ? '可选' : '必需', caseIds.length + ' 条关联用例'] : [])].join(' · ')) +
      '</p>' + (caseIds?.length ? '<details><summary>复测用例</summary>' +
        caseIds.map(id => button('portfolioCase', JSON.stringify([repository, runs.get(repository), id]), id, 'chip')).join(' ') +
        '</details>' : '') + '</div>';
  };
  const total = count => projects.reduce((sum, project) => sum + count(project), 0);
  const passed = snapshot => (snapshot.files ?? []).filter(file => file.success).flatMap(file => file.results).filter(r => r.status === 'pass').length;
  const pending = projects.flatMap(({audit}) => outstanding(audit));
  const main = kind === 'mainline';
  const chosen = labels?.[kind];
  const cards = stat(main ? '已取得主线回执' : '有对应轮次的项目', projects.length + ' / ' + (projects.length + missing.length),
      projects.length ? total(p => p.snapshot.catalog.components.length) + ' 个登记组件' : '暂无可评估的轮次') +
    stat('用例通过', projects.length ? total(p => passed(p.snapshot)) + ' / ' + total(p => p.snapshot.catalog.cases.length) : '—',
      main ? '仅统计已核对的主线提交' : '每仓按所选范围取最近一轮') +
    stat('待处理项', projects.length ? pending.length : '—', projects.length ?
      '其中 ' + pending.filter(f => f.state === 'tracked').length + ' 项已跟踪' : '暂无可评估的轮次') +
    stat('共享接口', projects.length ? shared.length : '—', '按共享标识关联项目');
  const gaps = missing.length ? '<section class="surface no-round"><div class="topline"><h3>' +
    (main ? '缺少主线证据' : '缺少所选类别的回执') + ' · ' + missing.length +
    ' 个项目</h3><small>以下项目未计入用例和巡检统计</small></div>' +
    missing.map(({repository,status,mainline,counts}) => '<div class="detail">' +
      '<div class="topline"><strong>' + esc(repository) + '</strong>' +
      badge(main ? missingReason[status] : '尚无此类轮次','warn') + '</div>' +
      (mainline ? '<p>' + mainlineNote(mainline) + '</p>' : '') +
      '<div class="flex">' + button('roundProject',JSON.stringify([repository,kind]),'核对项目 →') +
      availableRounds(repository,counts,labels,main) + '</div></div>').join('') + '</section>' : '';
  const counts = {};
  for (const project of [...projects,...missing]) {
    for (const [key,n] of Object.entries(project.counts ?? {})) counts[key] = (counts[key] ?? 0) + n;
  }
  const intro = toolbar('跨项目质量总览',labels ? roundSelect(labels,kind,counts) : '') +
    '<p>' + (main ? '按最近一次核对的远程默认分支提交汇总，缺少回执的项目单列。' :
      esc(chosen ?? '项目记录') + ' · 每仓取范围内最近一轮，仅供对照。') +
    '分类数量包含历史轮次。业务保护按各仓当前业务基线评估。</p><div class="summary global">' + cards + '</div>' +
    capacityNotice(capacity)+(main ? servicePanel(service,offline,changed)+monitorPanel(monitor,new Set([...runs.keys(),...missing.map(m=>m.repository)]),Boolean(service)) : '');
  if (!projects.length) return intro + gaps;
  return intro +
    table(['项目与轮次','项目模板','登记组件','通过 / 登记用例','关键功能验证','巡检分类','待处理项'], projects.map(({snapshot, audit, patrol, business, roundLabel, mainline, remediation}) => {
      const {repository, components, cases} = snapshot.catalog;
      const target = JSON.stringify([repository,snapshot.runId]);
      const pending = outstanding(audit);
      const count = status => audit.categories.filter(c => c.status === status).length;
      return [
        button('portfolioRun', target, repository + ' · 巡检整改 →') +
          '<p>' + (roundLabel ? badge(roundLabel,'blue') + ' ' : '') + esc(runLabel(snapshot)) + '</p>' +
          (main && mainline ? '<p>' + mainlineNote(mainline) + '</p>' : '') +
          (snapshot.dirty || snapshot.checkoutChanged ? badge('检出有变化', 'warn') : ''),
        esc(audit.templates.join(' · ') || '未登记'), components.length,
        passed(snapshot) + ' / ' + cases.length +
          (snapshot.files?.some(file => !file.success) ? '<p>' + badge('运行文件失败', 'bad') + '</p>' : ''),
        businessEntry(target,business),
        badge(count('review') + ' 需复核', count('review') ? 'warn' : '') + ' ' + badge(count('unknown') + ' 待取证') +
          (patrol ? '<p>' + button('portfolioPlan',target,patrolStatus[patrol.status][0] + ' →') + '</p>' : ''),
        badge(pending.length + ' 项', pending.length ? 'warn' : '') +
          '<p>其中 ' + pending.filter(f => f.state === 'tracked').length + ' 项已跟踪</p>' +
          (main && remediation ? button('portfolioTasks',target,remediation.groups+' 组整改建议 →')+
            (remediation.partial?'<p>进度待核对</p>':remediation.checkedAt?'<p>办理中 '+remediation.active+' 个任务</p>':'') : ''),
      ];
    }), true) + gaps + toolbar('共享接口影响') + '<p>仅按清单中明确登记的共享标识汇总。点击组件查看本仓详情，展开消费方可查看直接和间接关联的用例。版本差异需另行核对兼容性。</p>' +
    (shared.length ? '<section class="surface">' + shared.map(item => '<div class="detail">' +
      relation(item.providers.map(endpoint).join(''), '<strong>' + esc(item.key) + '</strong>',
        item.consumers.map(endpoint).join('')) + '</div>').join('') + '</section>'
      : empty('尚无跨项目共享接口。'));
}

const categoryStatus = {ok: '已核对', review: '需复核', unknown: '待取证', na: '不适用'};
const findingState = {new: '新增', open: '待处理', tracked: '跟踪中', resolved: '未再发现'};

export function auditPanel(audit, params, previous = null) {
  const {categories, findings, templates, scope = {}, uncovered = {}} = audit;
  const pending = outstanding(audit);
  const category = params.get('category');
  const state = params.get('finding');
  const query = (params.get('q') ?? '').trim().toLowerCase();
  const order = f => f.state === 'resolved' ? 5 : f.id.startsWith('test.') ? 0 :
    f.category === 'mapping' ? 1 : f.state === 'new' ? 2 : f.category === 'tests' ? 3 : 4;
  const shown = findings.filter(f => (!category || f.category === category) && (!state || f.state === state) &&
    [f.subject, f.id, f.message, f.action, f.owner, f.ticket].join(' ').toLowerCase().includes(query))
    .sort((a,b) => order(a) - order(b));
  const status = select('finding', '跟踪状态', [['', '全部状态'], ...Object.entries(findingState)], state ?? '');
  const search = '<input type="search" aria-label="搜索巡检记录" placeholder="查问题、负责人或工单" value="' +
    esc(params.get('q')) + '">';
  const one = shown.length === 1 && shown[0].state !== 'resolved' ? shown[0].id : '';
  return toolbar('本轮质量巡检', button('tab','remediation','查看整改任务','toggle') +
    button('planFinding',one,'查看登记规划','toggle') + button('tab', 'services', '查看接口与装配 →')) +
    '<details class="surface audit-scope"><summary>巡检分类与扫描范围 · ' +
    esc(scope.framework ?? '框架未登记') + (scope.warnings?.length ? ' · ' + badge(scope.warnings.length + ' 条范围提示','warn') : '') +
    '</summary><p>项目模板 · ' + esc(templates.join(' · ') || '未登记') + '　' +
    (previous ? '对照轮次 · ' + esc(runLabel(previous)) : '无对照轮次，仅看现有问题。') + '</p>' +
    (scope.warnings ?? []).map(message => '<p class="note warn">' + esc(message) + '</p>').join('') +
    '<p>实际环境 · ' + esc(scope.observedRuntime ?? '运行环境待取证') + '</p>' +
    '<p>要求的环境 · ' + esc(scope.runtime ?? '未登记') + '　工程规则 · ' +
    esc(scope.rules?.join('、') || '未登记') + '　基线入口 · ' + esc(scope.baseline ?? '未登记') + '</p>' +
    '<p>巡检核对清单和文件，规则执行及独立保护结果另行取证。' + (scope.truncated ? '扫描不完整。' : '') + '</p>' +
    [['source','源码',scope.sourceCount],['tests','测试',scope.testCount]].map(([id,title,count]) =>
      '<details><summary>' + title + '文件 · ' + (count ?? '未盘点') + '　未关联候选 · ' +
      (uncovered[id]?.length ?? '待确认') + '</summary><p>' + esc(uncovered[id]?.join(' · ')) + '</p></details>').join('') +
    (scope.testAssets?.length ? '<details><summary>测试辅助与示例 · ' + scope.testAssets.length +
      '（不计入用例）</summary>' + table(['文件','类型','归属组件'],scope.testAssets.map(a =>
        [esc(a.file),esc(({fixture:'夹具',runner:'运行入口',example:'示例'})[a.role]),esc(a.componentId)])) + '</details>' : '') +
    '<details><summary>静态选择器 · ' + (scope.selectorCount ?? '未盘点') +
    '　已盘点测试文件 · ' + (scope.selectorFileCount ?? '待确认') + '</summary><p>' +
    esc(uncovered.selectors?.map(row => row.file + ' · ' + row.count + ' 个未登记选择器').join('、') ??
      '本轮未提供静态选择器盘点。') + '</p><p>仅核对支持的静态选择器，动态生成的用例和实际执行结果需分别确认。</p></details>' +
    '<div class="audit-grid" role="group" aria-label="按巡检分类筛选">' +
    categories.map(({id, title, status}) => {
      const count = pending.filter(f => f.category === id).length;
      return '<button type="button" aria-pressed="' + (category === id) + '" data-action="category" data-value="' +
        esc(category === id ? '' : id) + '"><strong>' + esc(title) + '</strong><span>' +
        badge(categoryStatus[status], status === 'ok' ? 'good' : status === 'review' ? 'warn' : '') +
        (count ? '<small>' + count + ' 项</small>' : '') + '</span></button>';
    }).join('') + '</div><p>在项目清单 quality.tracking 按问题 ID 登记负责人和工单。未再发现表示本轮未检出，仍需核对两轮的检查范围。</p></details>' +
    toolbar('整改清单 · ' + shown.length + ' 项',
      (category || state || query ? button('tab', 'audit', '清空筛选') : '') +
      select('category','巡检分类',[['','全部分类'],...categories.map(c => [c.id,c.title])],category ?? '') + status + search) +
    (shown.length ? '<section class="surface">' + shown.map(f => {
      const followUp = [f.owner, f.ticket].filter(Boolean).join(' · ');
      return '<div class="item" data-finding="' + esc(f.id) + '"><div>' + badge(findingState[f.state],
        f.state === 'tracked' ? 'blue' : f.state === 'resolved' ? '' : 'warn') + '</div>' +
        '<div><strong>' + esc(f.message) + '</strong><p>' +
        esc(categories.find(c => c.id === f.category)?.title ?? f.category) + ' · ' + esc(f.subject) +
        '</p><p><code>' + esc(f.id) + '</code></p></div><div>' +
        (f.state === 'resolved' ? '请复核对照轮次的记录' : esc(f.action)) +
        (followUp ? '<p>' + esc(followUp) + '</p>' : '') + '</div>' +
        (f.state === 'resolved' ? '' : button('planFinding',f.id,'准备整改 →','toggle')) + '</div>';
    }).join('') + '</section>' : empty('本轮没有符合条件的巡检记录。'));
}

const runtimeStatus = {loaded: '已加载', failed: '加载失败', unloaded: '已卸载', unknown: '待验证'};

export function servicesPanel(catalog, assemblies, selected, advice) {
  const contracts = catalog.contracts ?? [];
  const names = new Map((catalog.components ?? []).map(c => [c.id, c.title]));
  const component = id => button('component', id, names.get(id) ?? id, 'chip');
  return toolbar('接口提供与消费', button('tab', 'overview', '查看跨项目共享接口 →')) +
    '<p>点击接口查看建议复测范围。箭头从提供方指向消费方。可选依赖也可能影响已启用的功能。</p>' +
    (selected && !contracts.some(c => c.id === selected) ? '<p class="note warn">本轮未登记所选接口。</p>' : '') +
    (contracts.length ? '<section class="surface">' + contracts.map(c => {
      const active = c.id === selected;
      const provider = c.providerId ? component(c.providerId) : c.external ? badge('外部提供') : '';
      const contract = button('contract', active ? '' : c.id, c.id, active ? 'toggle' : 'link') +
        '<p>' + esc(c.version ? '版本 ' + c.version : '版本未知') + (c.sharedKey ? ' · 共享标识 ' + esc(c.sharedKey) : '') + '</p>';
      const consumers = c.consumers.map(item => '<div>' + component(item.componentId) +
        '<p>' + (item.optional ? '可选' : '必需') + (item.version ? ' · 版本 ' + esc(item.version) : '') + '</p></div>').join('');
      return '<div class="detail">' + relation(provider, contract, consumers) +
        (c.paths?.length ? '<p>接口文件 · ' + esc(c.paths.join('、')) + '</p>' : '') +
        (active ? advice(c.id) : '') + '</div>';
    }).join('') + '</section>' : empty('本轮未登记接口提供与消费关系。独立命令观测可在组件矩阵中查看。')) +
    toolbar('宿主与装配') + '<p>清单声明、装配配置与实际加载分别核对。缺少对应运行证据时标为待验证。</p>' +
    (assemblies.length ? assemblies.map(a => '<section class="surface"><div class="topline"><h3>' +
      esc(a.host + ' · ' + a.profile) + '</h3>' + badge(a.configured == null ? '配置待核对' :
        a.configured ? '配置文件已核对' : '配置或成员缺失', a.configured === false ? 'warn' : '') + '</div>' +
      '<div class="detail"><p>装配声明 · ' + esc(a.id) + '　配置文件 · ' + esc(a.paths.join('、') || '未登记') +
      '</p>' + a.members.map(m => '<div class="flex">' + component(m.componentId) + badge(runtimeStatus[m.status],
        m.status === 'loaded' ? 'good' : m.status === 'failed' ? 'bad' : '') +
        (m.source === 'local-cordis' ? badge('本机临时装配','blue') : '') +
        (m.observedAt ? '<small>' + esc(when(m.observedAt)) + '</small>' : '') +
        (m.evidence ? '<code>' + esc(m.evidence) + '</code>' : '') + '</div>').join('') +
      '</div></section>').join('') : empty('本轮未登记宿主装配。无宿主的项目可略过此项。'));
}

const registrationGroups = {
  mapping:['未映射场景','从场景核对业务预期。已有断言沿用原用例 ID，缺少断言时先补测试。'],
  tests:['待核对测试文件','先查同名和未通过项。未登记数按文件内不同的静态选择器计算，具体名称用项目内的 discover 核对。'],
  source:['未归属源码','核对源码职责、提供和消费关系，再登记组件路径。辅助文件可由项目确认是否纳入。'],
  dependencies:['未标使用方的依赖','在声明文件和引用处核对消费组件。版本差异与调用兼容性分别取证。'],
};
const registrationCases = ids => ids.map(id => button('case',id,id,'chip')).join(' ');

export function draftPanel(draft) {
  const back = button('backToAudit','','返回巡检结果');
  if (!draft) return '<div class="note warn">本轮没有该待处理问题，无法准备整改。 ' + back + '</div>';
  const {finding:f,evidence} = draft;
  return '<section class="surface pad draft"><div class="topline"><h2>准备整改 · ' + esc(f.message) +
    '</h2>' + back + '</div><p>' + esc([draft.repository,short(draft.headSha),f.id].join(' · ')) +
    '</p><p>依据　' + esc(f.subject) + (evidence.inventory ? '（共 ' + evidence.inventory.length + ' 个文件）' : '') +
    '</p><p>建议　' + esc(f.action) + '</p>' +
    (evidence.caseIds.length ? '<p>关联用例　' + registrationCases(evidence.caseIds) + '</p>' : '') +
    '<p>跟踪　' + esc([f.owner,f.ticket].filter(Boolean).join(' · ') || '未登记，请先核对原工单') + '</p>' +
    '<div class="flex">' + button('exportDraft','','导出整改草稿 JSON','toggle') +
    button('taskFinding',f.id,'查看所属问题组 →') +
    '<small>仅下载到本地，需人工确认，不创建或关闭工单。</small></div></section>';
}

const sameCountChange = row => row.change === 'changed' && row.selectorChanged === true &&
  row.before.count === row.after.count;

function patrolFiles(files) {
  const value = (point,key) => point ? point[key] ?? '未盘点' : '—';
  return table(['测试文件','静态选择器（对照 → 本轮）','未登记（对照 → 本轮）'],files.map(row => {
    const {file,change,before,after,selectorChanged} = row;
    const state = change === 'added' ? '新增文件' : change === 'removed' ? '移除文件' :
      sameCountChange(row) ? '同数变化' : selectorChanged ? '选择器变化' :
      selectorChanged === false ? '登记变化' : '待核对';
    const delta = key => esc(value(before,key) + ' → ' + value(after,key));
    return ['<code>' + esc(file) + '</code> ' + badge(state), delta('count'), delta('missing')];
  }),true);
}

function patrolDetails({files,regressions,reassigned = [],newFindings,addedGaps},removed) {
  const gaps = [['未归属源码',addedGaps?.source],['未关联测试文件',addedGaps?.tests],
    ['未标使用方的依赖',addedGaps?.dependencies]].filter(([,items]) => items?.length);
  const moreGaps = files.filter(({before,after}) => after?.missing > (before?.missing ?? 0));
  const summary = [
    ['测试文件变化',files.length],['同数变化',files.filter(sameCountChange).length],
    ['缺口扩大文件',moreGaps.length],['用例退步',regressions.length],
    ['已移除登记',removed.length],['新增巡检项',newFindings.length],['选择器改绑',reassigned.length],
    ['新增未关联项',gaps.reduce((n,[,items]) => n + items.length,0)],
  ].filter(([,n]) => n).map(([title,n]) => title + ' ' + n).join(' · ');
  if (!summary) return '';
  const list = (label,items) => items.length ? '<p>' + label + '　<code>' + esc(items.join('、')) + '</code></p>' : '';
  return '<details><summary>' + esc(summary) + '</summary><div class="patrol-changes">' +
    (regressions.length ? '<p>对照轮次通过，本轮未取得完整通过证据　' + registrationCases(regressions) + '</p>' : '') +
    (reassigned.length ? '<p>相同 ID 改绑选择器　' + registrationCases(reassigned) + '</p>' : '') +
    list('已移除登记',removed) + list('新增巡检项',newFindings) +
    gaps.map(([label,items]) => list(label + ' ' + items.length,items)).join('') +
    (files.length ? patrolFiles(files) : '') + '</div></details>';
}

function patrolPanel({patrol,previous,changes},growth) {
  const heading = '<div class="registration-growth"><strong>' + esc(growth) + '</strong>' +
    (changes ? button('tab','history','查看登记变化 →') : '') + '</div>';
  if (!patrol) return '<div class="surface pad">' + heading + '</div>';
  const [label,tone] = patrolStatus[patrol.status];
  return '<section class="surface pad registration-patrol"><div class="flex"><h3>持续巡检</h3>' + badge(label,tone) +
    (previous ? '<small>对照轮次 ' + esc(previous.runId) + '</small>' : '') + '</div>' + heading +
    (previous && changes ? patrolDetails(patrol,changes.cases.removed) : '') + '</section>';
}

export function registrationPanel(plan,params,draft) {
  const {scope,groups,changes} = plan;
  const keys = Object.keys(registrationGroups);
  const selected = params.get('group');
  const group = keys.includes(selected) ? selected : keys.find(k => groups[k].length) ?? 'mapping';
  const query = (params.get('q') ?? '').trim().toLowerCase();
  const fields = {
    mapping:b => [b.feature,b.title,b.expect,b.id,...b.componentIds,...b.interfaces],
    tests:t => [t.file,...t.caseIds], source:s => [s.file,...s.plugins.flatMap(p => [p.id,...p.provides,...p.consumes])],
    dependencies:d => [d.name,d.source,d.kind,d.ecosystem ?? 'npm'],
  };
  const inventory = draft?.registration.group === group && draft.evidence.inventory;
  const paths = inventory && new Set(inventory.map(row => row.file ?? row));
  const rows = groups[group].filter(row => (!paths || paths.has(row.file)) &&
    fields[group](row).join(' ').toLowerCase().includes(query));
  const size = 20;
  const pages = Math.max(1,Math.ceil(rows.length / size));
  const page = Math.min(pages,Math.max(1,Number.parseInt(params.get('page'),10) || 1));
  const selectedRows = rows.slice((page-1)*size,page*size);
  const growth = changes ? [['components','组件'],['behaviors','行为'],['cases','用例']].map(([k,title]) =>
    title + ' +' + changes[k].added.length + ' / −' + changes[k].removed.length).join('　') : '首次查看或未选对照轮次，仅列已有登记。';
  const cards = keys.map(k => {
    const unknown = (k === 'source' && scope.sourceCount == null) || (k === 'tests' && scope.testCount == null);
    const count = unknown ? '待盘点' : groups[k].length;
    const missing = scope.missingSelectors ?? ('待盘点' + (scope.knownMissingSelectors ? '（已知 ' + scope.knownMissingSelectors + '）' : ''));
    return '<button type="button" data-action="group" data-value="' + k + '" aria-pressed="' + (k === group) +
      '"><strong>' + registrationGroups[k][0] + '</strong><span>' + count +
      (k === 'tests' ? '<small>未登记选择器 ' + missing + '</small>' : '') + '</span></button>';
  }).join('');
  const warnings = new Set([...scope.warnings,...(plan.patrol?.warnings ?? [])]);
  if (scope.selectorCount == null) warnings.add('缺少静态选择器明细，无法核对文件内漏登记的测试。');
  const back = params.has('fromAudit') ? button('backToAudit','','返回巡检结果') : button('tab','audit','查看巡检');
  const heading = toolbar('登记规划',(params.has('issue') ? '' : back) + button('exportPlan','','导出完整规划 JSON','toggle')) +
    patrolPanel(plan,growth) +
    (warnings.size ? '<div class="note warn">' + [...warnings].map(esc).join('<br>') + '</div>' : '') +
    '<p>登记变化按稳定 ID 比较。新增登记不代表新写了测试。请在项目本地运行 <code>xieshu quality enroll --output ~/quality-draft.json</code> ' +
    '生成待评审草案。草案含未登记测试名，请勿上传。</p>' +
    '<div class="audit-grid registration-groups" role="group" aria-label="选择登记范围">' + cards + '</div>' +
    toolbar(registrationGroups[group][0] + (paths ? ' · 当前问题范围' : '') + ' · ' + rows.length,
      '<input type="search" aria-label="搜索登记候选" placeholder="按名称、文件或 ID 搜索" value="' + esc(params.get('q')) + '">') +
    '<p>' + esc(registrationGroups[group][1]) + '</p>';
  const confirmed = scope.runtimeSelectorIds.filter(id => id.toLowerCase().includes(query));
  const groupInfo = group === 'tests' && confirmed.length ?
    '<div class="note">静态未识别，本轮运行已确认　' + registrationCases(confirmed) + '</div>' : '';
  if (!rows.length) return heading + groupInfo + empty(query ? '没有匹配的候选。' : '本轮可核对的范围内没有此类候选。');
  const render = {
    mapping:() => table(['功能与场景','预期','关联组件'], selectedRows.map(b => [
      '<strong>' + esc(b.feature) + '</strong><p>' + esc(b.title ?? b.id) + '</p>',esc(b.expect),
      b.componentIds.map(id => button('matrixBehavior',JSON.stringify([b.feature,id]),id,'chip')).join(' ')]),true),
    tests:() => table(['测试文件','未登记选择器','待核实原因','已登记用例'],selectedRows.map(row => [
      '<code>' + esc(row.file) + '</code>',row.missing ?? '未盘点',
      [!row.caseIds.length && '文件未关联',row.requiresInventory && '缺少静态盘点',row.dynamic && '动态名称须核对全量运行',
        !row.requiresInventory && row.unconfirmed.length && '选择器待核实 ' + row.unconfirmed.length,
        row.ambiguous.length && '同名歧义 ' + row.ambiguous.length,
        row.unverified.length && '未取得通过证据 ' + row.unverified.length, row.missing && '需核对漏登记'].filter(Boolean).join(' · '),
      registrationCases(row.caseIds) || '—']),true),
    source:() => table(['源码位置','插件候选','接口线索'],selectedRows.map(row => [
      '<code>' + esc(row.file) + '</code>',esc(row.plugins.map(p=>p.id).join('、') || '待核实职责'),
      esc(row.plugins.flatMap(p=>[...p.provides.map(id=>'提供 '+id),...p.consumes.map(id=>'消费 '+id)]).join('、') || '—')]),true),
    dependencies:() => table(['依赖','声明来源','声明 / 锁定'],selectedRows.map(d=>[
      button('impact',(d.ecosystem ?? 'npm')+'/'+d.name,d.name),esc(d.source+' · '+d.kind),
      esc((d.declared ?? '未知')+' / '+(d.version ?? '未知'))]),true),
  };
  return heading + groupInfo + '<div class="registration-list">' + render[group]() + '</div>' +
    (pages === 1 ? '' : '<div class="flex registration-pages">' +
      (page > 1 ? button('page',page-1,'上一页','toggle') : '') + '<span>第 ' + page + ' / ' + pages + ' 页</span>' +
      (page < pages ? button('page',page+1,'下一页','toggle') : '') + '</div>');
}

const businessStatus = {
  passed:['已验证','good'], failed:['验证失败','bad'], gap:['保护缺失','warn'],
  changed:['预期变化','warn'], unknown:['证据不足',''],
};

// Versioned links are independent of the search/filter state. Common filenames
// or matching titles never add a relation.
function ruleAnchor(row,id,path) {
  if (path !== '/xieshu/repo-governance/') return '<code>' + esc(id) + '</code>';
  const query = new URLSearchParams({repository:row.repository,rule:id,qualityRun:row.runId,mapping:row.digest});
  return '<a href="' + esc(path + '?' + query) + '">核对治理规则 ' + esc(id) + ' →</a>';
}

function reviewStatus(review) {
  if (!review) return '未取证';
  if (review.partial) return '仅部分用例有复核记录';
  if (review.status === 'reviewed' && Date.parse(review.expiresAt) <= Date.now()) return '已过期';
  return {reviewed:'本地复核通过',review:'待复核','review-invalid':'复核无效','review-expired':'已过期',
    gap:'保护缺失',observed:'无需等价复核',unavailable:'证据不足'}[review.status];
}

export function selectedRuleLinks(records,report) {
  return records.ruleLinks?.find(row=>row.repository === report.repository && row.headSha === report.headSha &&
    row.runId === report.runId && row.catalogDigest === report.catalogDigest && row.baseline.digest === report.baseline?.digest);
}

export function caseRuleLinks(report,row,caseId,path) {
  const applicable = row?.rules.filter(rule=>rule.requirements.some(link=>link.caseIds.includes(caseId) &&
    report.features.find(f=>f.id === link.featureId)?.requirements.some(r=>r.behaviorId === link.behaviorId &&
      r.version === link.version && r.cases.some(c=>c.id === caseId && c.available))));
  return '<p>治理规则　' + (applicable?.length ? applicable.map(rule=>ruleAnchor(row,rule.id,path)).join('　') :
    '本用例未关联可核验的规则') + '</p>';
}

function ruleSelection(report,row,params) {
  const pinned = params.has('rule') || params.has('mapping');
  if (pinned && (!row || ['repo','run','rule','mapping'].some(key=>params.getAll(key).length !== 1) ||
      params.get('repo') !== report.repository || params.get('run') !== report.runId ||
      params.get('mapping') !== row.digest || !row.rules.some(rule=>rule.id === params.get('rule')))) return null;
  return row?.rules.filter(rule=>!pinned || rule.id === params.get('rule')).map(rule=>({
    id:rule.id,requirements:rule.requirements.map(link=>{
      const feature = report.features.find(f=>f.id === link.featureId);
      const requirement = feature.requirements.find(r=>r.behaviorId === link.behaviorId && r.version === link.version);
      return {feature,requirement};
    }),
  }));
}

export function ruleRetest(report,row,params) {
  const rules = ruleSelection(report,row,params);
  if (!rules?.length) return null;
  const {repository,headSha,runId,catalogDigest,baseline,binding,digest} = row;
  const cases = rules.flatMap(rule=>rule.requirements.flatMap(r=>r.requirement.cases));
  const ids = available=>[...new Set(cases.filter(c=>c.available === available).map(c=>c.id))];
  return {schemaVersion:1,mode:'rule-retest',requiresConfirmation:true,repository,headSha,runId,catalogDigest,
    baseline,binding,mappingDigest:digest,ruleIds:rules.map(r=>r.id),retestIds:ids(true),unavailableCaseIds:ids(false),
    requirements:rules.flatMap(rule=>rule.requirements.map(({feature,requirement})=>({
      ruleId:rule.id,featureId:feature.id,behaviorId:requirement.behaviorId,version:requirement.version,
      status:requirement.status,issues:requirement.issues,
    })))};
}

export function ruleLinksPanel(report,row,params,path) {
  const selected = ruleSelection(report,row,params);
  if (selected === null) return '<div class="note warn">治理规则链接失效或版本不符，未选择其他规则。</div>';
  if (!row) return report.baseline ? '<p class="sub">本轮未关联同版治理规则。</p>' : '';
  const ticket = item => {
    const {number,review,waiverId,retest,originalRunId} = item;
    return '<div class="detail"><strong>原工单 #' + esc(number) + '</strong><p>等价复核 · ' +
      esc(reviewStatus(review)) + (review ? ' · ' + esc(review.runId) + ' · ' + esc(review.caseIds.join('、')) +
        (review.expiresAt ? ' · 到期 ' + esc(when(review.expiresAt)) : '') +
        '<br>证据摘要 <code>' + esc(review.evidenceDigest) + '</code>' : '') +
      '</p><p>治理豁免 · ' + (waiverId ? esc(waiverId) + '，请在治理中心核对当前决定' : '未关联') +
      '</p><p>整改复测 · ' + (originalRunId ? esc(originalRunId) + ' → ' + esc(row.runId) + '　' +
        badge(...businessStatus[retest]) : '缺少原轮次，待复测') + '</p></div>';
  };
  const body = selected.map(rule=>'<article class="detail" data-linked-rule="' + esc(rule.id) + '"><strong>' +
    ruleAnchor(row,rule.id,path) + '</strong>' + rule.requirements.map(({feature,requirement:r})=>
      '<p>' + esc(feature.title) + ' · ' + esc(r.behaviorId) + ' v' + esc(r.version) +
      '　' + badge(...businessStatus[r.status]) + '</p><p>' + esc(r.expect) + '</p><div class="flex">' +
      (r.cases.map(c=>c.available ? button('case',c.id,c.id,'chip') : badge(c.id + ' · 未取证','warn')).join(' ') ||
        badge('未绑定用例','warn')) + '</div>').join('') + '</article>').join('');
  const rules = row.rules.filter(r=>selected.some(rule=>rule.id === r.id));
  const tickets = row.tickets.filter(t=>rules.some(rule=>t.ruleIds.includes(rule.id)))
    .map(t=>ticketScope(t,rules));
  return '<details class="surface pad business-source"' + (params.has('rule') ? ' open' : '') +
    '><summary>治理规则与整改工单 · ' + selected.length + ' 条规则 · ' + tickets.length + ' 张工单</summary>' +
    '<p>治理模板 ' + esc(row.binding.template) + ' · 修订 ' + row.binding.revision + ' · 业务基线 v' +
    row.baseline.version + ' · 运行号 ' + esc(row.runId) + '</p>' +
    '<small>关联来自项目提供的版本化清单。复核、豁免与复测独立记录，均不授予合并权限。</small>' +
    '<div class="flex">' + button('exportRuleRetest','','导出规则复测范围','toggle') +
    (params.has('rule') ? button('clearRule','','查看全部关联规则') : '') + '</div>' +
    body + tickets.map(ticket).join('') + '</details>';
}

function businessWarnings(warnings) {
  if (!warnings.length) return '';
  const [first,...more] = warnings;
  return '<div class="note warn business-warnings">' + esc(first) +
    (more.length ? '<details><summary>另有 ' + more.length + ' 条提示</summary>' +
      more.map(text => '<div>' + esc(text) + '</div>').join('') + '</details>' : '') + '</div>';
}

function businessSummary({summary:s,previousRunId}) {
  const ratio = s.critical ? Math.round(s.criticalPassed * 100 / s.critical) + '% · 已验证 / 基线内关键功能' : '未指定关键功能';
  return '<details class="business-summary"><summary>关键功能 · ' + esc(criticalFigure(s)) +
    '　失败 ' + s.failed + '　缺保护 ' + s.gap + '　查看统计</summary><div class="summary">' +
    stat('关键功能已验证',s.critical ? criticalFigure(s) : '—',ratio) +
    stat('变更或异常涉及',s.affected,previousRunId ? '涉及变更或执行异常的功能数' : '暂无对照轮次，按本轮证据判断') +
    stat('验证失败',s.failed,previousRunId ? '其中退化 ' + s.regressed + ' 项' : '缺少对照，无法判断退化') +
    stat('保护缺失',s.gap,'预期变化 ' + s.changed + ' · 证据不足 ' + s.unknown) + '</div></details>' +
    (s.defects == null ? '' : '<p class="business-history">已关联历史缺陷 ' + esc(s.defects) +
      ' 项，需复核 ' + esc(s.defectsAtRisk) + ' 项' +
      (s.defects ? '　' + button('defectList','','查看回归用例 ↓') : '') + '</p>');
}

function featureCard(feature,links,open) {
  const {component,contract,receipt} = links;
  const requirements = feature.requirements.map(req => {
    const interfaces = req.interfaces.map(contract).join(' ');
    const receipts = req.cases.map(item => receipt(item.id,item.status,item.available)).join(' ');
    return '<div class="business-requirement" data-behavior="' + esc(req.behaviorId) + '">' +
      '<div class="flex">' + badge(...businessStatus[req.status]) + '<strong>' + esc(req.expect) + '</strong></div>' +
      '<small>' + esc(req.behaviorId) + ' · v' + esc(req.version) + '</small>' +
      (req.defect ? '<p class="business-defect">历史缺陷　<code>' + esc(req.defect) + '</code> ' +
        (req.status === 'passed' ? '' : badge('需复核','warn')) + '</p>' : '') +
      req.issues.map(issue => '<p class="business-issue">' + esc(issue) + '</p>').join('') +
      '<div class="business-links"><small>组件</small><div>' + req.componentIds.map(component).join(' ') + '</div></div>' +
      (interfaces ? '<div class="business-links"><small>接口</small><div>' + interfaces + '</div></div>' : '') +
      '<div class="business-links"><small>用例回执</small><div>' + (receipts || badge('尚未指定保护用例','warn')) + '</div></div></div>';
  }).join('');
  return '<details class="business-feature" data-feature="' + esc(feature.id) + '" data-status="' + esc(feature.status) +
    '"' + (open ? ' open' : '') + '><summary><span class="business-title"><strong>' + esc(feature.title) + '</strong>' +
    (feature.gapRequirements ? badge('待补 ' + feature.gapRequirements + ' 项预期','warn') : '') +
    badge(feature.priority === 'critical' ? '关键' : '重要') + (feature.affected ? badge('受影响','blue') : '') +
    (feature.regressed ? badge('退化','bad') : '') + badge(...businessStatus[feature.status]) + '</span></summary>' +
    '<div class="business-content"><p><strong>业务影响　</strong>' + esc(feature.impact) + '</p>' +
    (feature.reasons.length ? '<p><strong>复核依据　</strong>' + esc(feature.reasons.join('、')) + '</p>' : '') +
    (feature.retestIds.length ? '<div class="business-links"><small>建议复测</small><div>' +
      feature.retestIds.map(id => receipt(id)).join(' ') + '</div></div>' : '') +
    '<h3>不可退化预期 · ' + feature.requirements.length + '</h3>' + requirements + '</div></details>';
}

function defectPanel(defects,features,receipt) {
  if (!defects.length) return '';
  const titles = new Map(features.map(f=>[f.id,f.title]));
  const cards = defects.map(d=>{
    const verify = d.status !== 'passed';
    const sources = d.fixSha ? '<details><summary>核对修复提交 · ' + esc(short(d.fixSha)) +
      '</summary><p>修复前　<code>' + esc(d.beforeSha) + '</code></p><p>修复后　<code>' +
      esc(d.fixSha) + '</code></p></details>' : '<small>未登记修复提交</small>';
    return '<article data-defect="' + esc(d.id) + '"><div class="flex"><strong>' +
      esc(d.id) + (d.title ? '　' + esc(d.title) : '') + '</strong>' +
      (verify ? badge('需复核','warn') : badge('关联验证通过','good')) + '</div>' +
      '<div class="business-links"><small>功能</small><div>' +
      button('businessDefect',d.id,d.featureIds.map(id=>titles.get(id)).join('、') + ' →') + '</div></div>' +
      '<div class="business-links"><small>回归用例</small><div>' +
      (d.cases.map(c=>receipt(c.id,c.status,c.available)).join(' ') || badge('缺少保护用例','warn')) +
      '</div></div>' + sources + '</article>';
  });
  return toolbar('历史缺陷与回归用例 · ' + defects.length,'<small>按缺陷去重，关联验证异常时需核对根因</small>') +
    '<section class="surface defect-list">' + cards.join('') + '</section>';
}

function businessSelection({features,summary:s,previousRunId,defects=[]},catalog,params) {
  const components = new Map(catalog.components.map(c => [c.id,c.title]));
  const query = (params.get('q') ?? '').trim().toLowerCase();
  const selected = params.get('businessDefect');
  const byId = new Map(defects.map(row=>[row.id,row]));
  const options = [['','全部功能 ' + s.total],['critical','关键功能 ' + s.critical],['affected','受影响 ' + s.affected]];
  if (previousRunId) options.push(['regressed','退化 ' + s.regressed]);
  if (s.defectsAtRisk) options.push(['defectRisk','历史缺陷需复核']);
  for (const [key,[label]] of Object.entries(businessStatus)) options.push([key,label + ' ' + s[key]]);
  const filter = options.find(([key]) => key === params.get('businessFilter'))?.[0] ?? '';
  const matches = feature => !query || [feature.id,feature.title,feature.impact,...feature.reasons,...feature.caseIds,
    ...feature.retestIds,...feature.componentIds.flatMap(id => [id,components.get(id)]),
    ...feature.requirements.flatMap(req => [req.behaviorId,req.expect,req.defect,byId.get(req.defect)?.title,
      ...req.interfaces,...req.issues])].join(' ').toLowerCase().includes(query);
  const rows = features.filter(row => (!selected || byId.get(selected)?.featureIds.includes(row.id)) &&
    (!filter || row.priority === filter || row.status === filter || (filter === 'gap' && row.gapRequirements) ||
    (filter === 'affected' && row.affected) || (filter === 'regressed' && row.regressed) ||
    (filter === 'defectRisk' && row.requirements.some(req => req.defect && req.status !== 'passed'))) && matches(row));
  const rank = row => ['failed','gap','changed','unknown','passed'].indexOf(row.status);
  rows.sort((a,b) => rank(a) - rank(b) || Number(b.regressed) - Number(a.regressed) ||
    Number(b.priority === 'critical') - Number(a.priority === 'critical') || Number(b.affected) - Number(a.affected));
  return {components,selected,options,filter,rows};
}

const retestIds = rows => [...new Set(rows.flatMap(row => row.retestIds))];

export function businessRetest(report,catalog,params) {
  if (!report.baseline) return null;
  const {rows} = businessSelection(report,catalog,params);
  if (!rows.length) return null;
  const {repository,runId,headSha,catalogDigest,previousRunId,previousHeadSha,baseline,warnings} = report;
  return {schemaVersion:1,mode:'business-retest',requiresConfirmation:true,
    repository,runId,headSha,catalogDigest,previousRunId,previousHeadSha,baseline,warnings,
    retestIds:retestIds(rows),features:rows.map(({id,title,status,reasons,retestIds,requirements}) => ({
      id,title,status,reasons,retestIds,defectIds:[...new Set(requirements.map(r => r.defect).filter(Boolean))],
      review:requirements.filter(r => r.issues.length).map(r => ({
        behaviorId:r.behaviorId,status:r.status,issues:r.issues,
        unavailableCaseIds:r.cases.filter(c => !c.available).map(c => c.id),
      })),
    })),
    nextStep:'按当前业务基线和筛选范围给出建议，请在项目或 CI 中复测，再导入新回执。'};
}

function businessFeatures(report,catalog,params) {
  const {features,defects=[]} = report;
  const {components,selected,options,filter,rows} = businessSelection(report,catalog,params);
  const contracts = new Set(catalog.contracts?.map(c => c.id));
  const cases = new Set(catalog.cases.map(c => c.id));
  const links = {
    component:id => components.has(id) ? button('treeComponent',id,components.get(id) ?? id,'chip') : badge(id + ' · 未登记','warn'),
    contract:id => contracts.has(id) ? button('contract',id,id,'chip') : badge(id),
    receipt:(id,status,available = true) => {
      if (!cases.has(id)) return badge(id + ' · 未登记','warn');
      if (!available) return badge(id + ' · 回执不可用','warn');
      const [label,tone] = status ? businessStatus[status] : ['',''];
      return button('case',id,label ? id + ' · ' + label : id,'chip ' + tone);
    },
  };
  const controls = (selected ? button('businessDefect','','清除缺陷筛选 ' + selected + ' ×','chip') : '') +
    select('businessFilter','筛选功能',options,filter) +
    '<input type="search" aria-label="搜索业务功能" placeholder="功能、缺陷、预期或用例" value="' + esc(params.get('q')) + '">';
  const visible = defects.filter(d=>(!selected || d.id === selected) &&
    (filter !== 'defectRisk' || d.status !== 'passed') && rows.some(row=>d.featureIds.includes(row.id)));
  const ids = retestIds(rows);
  const download = rows.length ? button('exportRetest','','导出复测范围 · ' + ids.length + ' 条','toggle') : '';
  return toolbar('业务功能 · ' + rows.length,controls + download) +
    (rows.length ? '<section class="surface business-list">' + rows.map(row => featureCard(row,links,
      rows.length === 1 || row.caseIds.includes(params.get('case')) || row.retestIds.includes(params.get('case')))).join('') +
      '</section><small>复测范围仅含筛选出的功能，按用例去重。下载后由项目或 CI 执行复测。</small>' :
      empty('没有匹配的业务功能。')) + defectPanel(visible,features,links.receipt);
}

function assessmentPanel(rows) {
  if (!rows.length) return '';
  return '<section class="surface assessments"><div class="topline"><h3>留存评估 · ' + rows.length +
    ' 份</h3><small>仅代表导入时记录的基线与对照范围</small></div>' +
    rows.map(({baseline,summary:s,previousRunId,previousHeadSha}) =>
      '<details class="detail"><summary>业务基线 v' + esc(baseline.version) + ' · ' +
      (previousRunId ? '对照 ' + esc(previousRunId) : '未选对照') +
      ' · 关键功能 ' + esc(criticalFigure(s)) + ' · 验证失败 ' + esc(s.failed) + ' · 保护缺失 ' + esc(s.gap) +
      '</summary><p>预期变化 ' + esc(s.changed) + ' · 证据不足 ' + esc(s.unknown) + '</p>' +
      (previousHeadSha ? '<p>对照提交　<code>' + esc(previousHeadSha) + '</code></p>' : '') +
      '<p>基线来源提交　<code>' + esc(baseline.sourceSha) + '</code></p>' +
      '<p>基线摘要　<code>' + esc(baseline.digest) + '</code></p></details>').join('') + '</section>';
}

export function businessPanel(report,catalog,params,historical = false,assessments = []) {
  const {baseline,risk,warnings} = report;
  const saved = assessmentPanel(assessments.filter(row => row.repository === report.repository &&
    row.runId === report.runId && row.headSha === report.headSha && row.catalogDigest === report.catalogDigest));
  if (!baseline) return '<section class="business-protection">' + toolbar('业务保护') + saved +
    '<div class="surface pad business-empty"><h3>本项目尚未取得可用的业务基线</h3>' +
    '<p>请先在项目内列出关键功能、不可退化预期和对应的用例 ID。由项目负责人复核后，在协枢目录执行以下命令，将 FILE 替换为业务基线文件路径。</p>' +
    '<code>node bin/xieshu.mjs quality publish --business FILE --offline</code>' +
    businessWarnings(warnings) + '<div class="flex">' + button('tab','plan','查看登记规划 →') +
    button('tab','tree','查看项目全景 →') + '</div></div></section>';
  return '<section class="business-protection">' + saved + toolbar(saved ? '按当前基线重评 · v' + baseline.version : '业务保护',
    '<span class="business-risk">' + badge(...businessRisk[risk]) + '</span>' +
    button('tab','baseline','查看基线试验 →')) +
    (historical && !saved ? '<div class="note warn reassessment">历史回执按当前业务基线 v' + esc(baseline.version) +
      ' 重评。未保存原基线绑定，无法还原当时结论。</div>' : '') + businessSummary(report) +
    '<details class="business-source"><summary>业务基线 v' + esc(baseline.version) +
    ' · 试点建议，不授予发布权限</summary><p>基线来源提交　<code>' + esc(baseline.sourceSha) +
    '</code></p><p>基线摘要　<code>' + esc(baseline.digest) + '</code></p>' +
    '<p>业务保护按功能预期核对本轮回执。提交匹配与固定的独立测试基线请在「基线试验」中核对。</p></details>' +
    businessWarnings(warnings) + businessFeatures(report,catalog,params) + '</section>';
}
