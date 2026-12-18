import {add, request, stamp} from './ui.js';
import {link, tasks} from './overview.js';
import {category, combine, destinations, filterEvents, labels, seenAfter, taskKey, titleOf, mergeHead, pickEvent} from './activity-model.js';
import {changeNotifications, follow, notifyEnabled, pageOfEvents, updateBadge} from './activity-live.js';
import {replyPanel} from './activity-answer.js';
import {offerNewTask} from './new-task.js';

const $ = id => document.getElementById(id);
const {selected,href,has} = window.workbench;
const repository = selected();
const pendingOnly = document.querySelector('.wb').dataset.current === 'approvals';
const seenKey = 'xieshu:activity:seen';
const url = new URL(location.href);
const unreadOnly = !pendingOnly && url.searchParams.get('filter') === 'unread';
const readSeen = () => {
  try { return new Set(JSON.parse(localStorage.getItem(seenKey) || '[]')); } catch { return new Set(); }
};
let seen = readSeen();
let current = url.searchParams.get('event');
let events = [], open = [], visible = [], next, cursor, scopeId, requestPage, detailKey;
let available = false;
function message(key, text) {
  $(key).hidden = !text;
  $(key).textContent = text;
}
const notify = text => message('feedback',text);
function state(text,style) {
  $('connection').textContent = text;
  $('connection').className = style;
}
function mark(ids) {
  seen = seenAfter(readSeen(),ids);
  try { localStorage.setItem(seenKey, JSON.stringify([...seen])); } catch { notify('无法保存阅读记录，本次阅读不影响任务状态。'); }
}
function toggleLabel() {
  $('notify').hidden = !window.Notification || !has('communication');
  $('notify').textContent = notifyEnabled() ? '关闭桌面提醒' : '开启桌面提醒';
}
toggleLabel();
$('notify').onclick = async () => {
  try {
    await changeNotifications();
    notify(notifyEnabled() ? '工作台在后台打开时，会提醒新待办。' : '已关闭本浏览器的桌面提醒。');
  } catch(e) {notify(e.message);}
  toggleLabel();
};

function eventLabel(item,pending) {
  if (!pending && ['approval','review_risk','review_protocol_error','user_input','reply','investigation'].includes(item.kind)) return '历史事项';
  if (item.blockerType === 'handoff') return '执行交接';
  if (['revision','counterexample'].includes(item.blockerType)) return '重审约定';
  return labels[item.kind] || '动态';
}
function tabs() {
  const tabs = $('switches');
  tabs.replaceChildren();
  for (const [label,path,params,active] of [
    ['全部动态','home',{},!pendingOnly&&!unreadOnly],
    ['待我处理' + (available ? ' '+open.length : ''),'approvals',{},pendingOnly],
    ['未读','home',{filter:'unread'},unreadOnly],
  ]) {
    const a = link(tabs,label,href(path,repository,params),'switch');
    if (active) a.setAttribute('aria-current','page');
  }
}

function itemLine(item, pending) {
  const row = add($('rows'),'button','','event-row');
  row.type = 'button';
  if (item.id === current) row.setAttribute('aria-current','true');
  if (!seen.has(item.id)) row.classList.add('new');
  const top = add(row,'span','','event-meta');
  add(top,'span',eventLabel(item,pending),'label ' + (pending?'pending':category(item)));
  const time = add(top,'time',shortDate(item.createdAt));
  time.title = stamp(item.createdAt);
  add(row,'strong',titleOf(item));
  add(row,'span',item.repository + (item.issue ? ' · #'+item.issue : ''),'source');
  if (item.summary && item.summary !== titleOf(item)) add(row,'span',item.summary,'excerpt');
  row.onclick=()=>{
    current = item.id;
    mark([current]);
    $('layout').classList.add('focused');
    const nextUrl = new URL(location.href);
    nextUrl.searchParams.set('event',current);
    history.replaceState(null,'',nextUrl);
    draw();
    if (matchMedia('(max-width:800px)').matches) $('detail').scrollIntoView({block:'start'});
  };
}

const shortDate = value => {
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return '—';
  return at.toDateString() === new Date().toDateString() ?
    at.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}) :
    at.toLocaleDateString('zh-CN',{month:'short',day:'numeric'});
};

function detail(item,pending) {
  const root = $('detail');
  const key = JSON.stringify([item,pending]);
  if (key === detailKey) return;
  detailKey = key;
  root.replaceChildren();
  const back = add(root,'button','‹ 返回列表','btn back');
  back.onclick = () => {$('layout').classList.remove('focused');$('rows').scrollIntoView({block:'nearest'});};
  if (!item) {
    add(root,'h2',pendingOnly ? '没有匹配的待办' : '选择事件查看详情');
    add(root,'p',available ? '可切换项目、筛选类别，或打开任务查看执行与验收记录。' : '核对数据来源后显示可处理事项。','muted');
    return;
  }
  const top = add(root,'div','','event-meta');
  add(top,'span',eventLabel(item,pending),'label ' + (pending?'pending':category(item)));
  add(top,'time',stamp(item.createdAt));
  add(root,'h2',titleOf(item));
  add(root,'p',item.repository + (item.issue ? '　/　工单 #'+item.issue : ''),'source');
  if (item.task && item.task !== titleOf(item) && item.task !== item.summary) add(root,'p',item.task,'context');
  if (item.summary && item.summary !== titleOf(item)) add(root,'p',item.summary,'summary');
  const targets = destinations(item,href);
  const choices = add(root,'div','','choices');
  if (pending) {
    add(choices,'strong','需要你处理');
    const hints = {
      approval:'核对任务版本、权限范围和验收证据后决定是否批准。',
      review_protocol_error:'请先排查审查回执故障，再对原候选重新派审或取消交付。',
      review_risk:'查看独立审查的阻塞问题。接受风险和批准合并分别记录。',
      user_input:'核对执行者报告的阻塞原因、原任务约定和可选操作。',
      investigation:'先核对调查范围、草稿版本与执行权限，再在原事项批准。',
    };
    if (hints[item.kind]) add(choices,'p',hints[item.kind]);
    if (item.kind === 'reply' && item.requestId && item.threadId) {
      const answer = add(choices,'div');
      replyPanel(answer,item,notify,()=>{detailKey = null; refresh();}).catch(error=>{
        if (answer.isConnected) answer.textContent = '问题暂不可用 · '+error.message;
      });
    }
  }
  const actions = add(choices,'div','','wb-links');
  const labelsByKind = {approval:'核对并审批',review_risk:'审阅风险',review_protocol_error:'核对审查回执',user_input:'处理阻塞'};
  link(actions,pending && labelsByKind[item.kind] || '查看任务',targets.task,'btn primary');
  link(actions,pending && item.kind === 'investigation' ? '打开审批卡' : '任务对话',targets.thread,'btn');
  link(actions,'调查详情',targets.investigation,'btn');
  link(actions,'核对工单',targets.issue,'btn');
  if (!actions.childElementCount) add(actions,'span','当前工作台未装配此事项的处理入口。','muted');
  if (item.runId) {
    const trace = add(root,'details');
    add(trace,'summary','追溯执行记录');
    add(trace,'code',item.runId);
    link(trace,'交付记录',href('deliveries',item.repository,{runId:item.runId,delivery:item.runId}),'trace-link');
  }
}

function filterTasks(all) {
  const picker = $('task');
  const options = new Map();
  for (const row of all) {
    const id = taskKey(row);
    if (!id || options.has(id)) continue;
    const name = row.issue ? '#' + row.issue : (row.rootRunId || row.runId || row.threadId).slice(0,10);
    options.set(id,row.repository+' · '+name+(row.task ? ' '+row.task.slice(0,42) : ''));
  }
  const value = picker.value;
  picker.replaceChildren(new Option('全部任务',''));
  for (const [key,title] of options) picker.add(new Option(title,key));
  if (options.has(value)) picker.value = value;
}

function draw() {
  tabs();
  const all = combine(events,open);
  const active = new Set(open.map(row=>row.id));
  filterTasks(all);
  visible = filterEvents(pendingOnly ? combine([],open) : all,{
    repository, task:$('task').value, group:$('kind').value, text:$('query').value, unread:unreadOnly, seen,
  });
  const linked = new URL(location.href).searchParams.get('event');
  const picked = pickEvent(visible,all,{linked,current,unreadOnly,seen});
  message('missing-event', available && linked !== null && !picked
    ? pendingOnly ? '原事项已处理或不在当前待办中。请从列表选择其他事项。'
      : '当前已加载的事件中没有这条记录。请核对项目或加载更早的事件。'
    : '');
  current = picked?.id;
  $('rows').replaceChildren();
  $('total').textContent = available ? visible.length+' 项 · '+(repository||'全部项目') : '暂不可用';
  $('seen').hidden = !visible.some(row=>!seen.has(row.id));
  $('more').hidden = pendingOnly || !next;
  for (const e of visible) itemLine(e,active.has(e.id));
  if (!visible.length) {
    const empty = add($('rows'),'div','','empty');
    add(empty,'strong',available ? (pendingOnly ? '当前没有匹配的待办' : '已加载范围内没有匹配的事件') : '未取得最新记录');
    add(empty,'p',!available ? '请查看上方提示。' : next&&!pendingOnly ? '可继续载入更早的记录。' : '可切换项目或查看全部任务。');
  }
  detail(picked,active.has(current));
  if (!picked) $('layout').classList.remove('focused');
}
function clearHistory() {
  requestPage?.abort();
  requestPage = null;
  $('more').disabled=false;
  next = cursor = scopeId = null;
  events = open = [];
  detailKey = null;
}
function failed(reason) {
  available = false;
  clearHistory();
  message('warning',reason);
  draw();
}
function receive(data) {
  available = true;
  message('warning','');
  if (scopeId && scopeId !== data.scopeId) {
    clearHistory();
    current = null;
    $('layout').classList.remove('focused');
    notify('可见范围已变化，已重新核对待办。');
  }
  if (cursor !== data.cursor || !data.scopeId) {
    ({events,next} = mergeHead({scopeId,events,next},data));
    scopeId = data.scopeId;
    cursor = data.cursor;
  }
  if (pendingOnly && current && open.some(row=>row.id===current) && !data.open.some(row=>row.id===current)) {
    $('layout').classList.remove('focused');
    if ($('feedback').hidden && !new URL(location.href).searchParams.has('event')) notify('上一条待办已关闭，最新状态已同步。');
    current = null;
  }
  open = data.open;
  draw();
}
$('more').onclick = async () => {
  if (requestPage || !next) return;
  const before = next;
  const controller = requestPage = new AbortController();
  $('more').disabled = true;
  try {
    const data = await pageOfEvents(repository,before,controller.signal);
    if (requestPage !== controller) return;
    if (scopeId !== data.scopeId) {failed('授权范围发生变化，正在重新读取。');refresh();return;}
    events = combine(events,data.events);
    if (before === next) next = data.next;
    draw();
    if (cursor !== data.cursor) refresh();
  } catch (e) {
    if (e.name !== 'AbortError') {failed(e.message);refresh();}
  } finally {
    if (requestPage === controller) { $('more').disabled = false; requestPage = null; }
  }
};
$('seen').onclick = () => {mark(visible.map(e=>e.id));draw();notify('已更新本机阅读记录，未办理任何待办。');};
$('query').oninput = $('task').onchange = $('kind').onchange = () => {
  const url = new URL(location.href);
  if (url.searchParams.has('event')) {
    url.searchParams.delete('event');
    history.replaceState(null,'',url);
  }
  current = null; $('layout').classList.remove('focused');draw();
};
window.addEventListener('storage',e=>{
  if (e.key===seenKey) { seen=readSeen();draw(); }
  toggleLabel();
});

$('subtitle').textContent = pendingOnly ? '集中审批、答复和处理阻塞。标为已读不会关闭待办。' :
  '汇总各仓库的任务进展、对话和决定。搜索与已读操作只覆盖已加载的内容。';
const shortcuts = $('shortcuts');
link(shortcuts,'查看工单',href('issues',repository));
link(shortcuts,'全部任务',href('orchestration',repository));
link(shortcuts,'项目巡检',href('projects',repository,repository?{section:'checks'}:{filter:'attention'}));
link(shortcuts,'交付记录',href('deliveries',repository));
request().then(rows => offerNewTask($('options'),rows)).catch(()=>link($('options'),'工单管理',href('issues',repository)));
if (current) $('layout').classList.add('focused');
async function standalone() {
  state('未装配事件服务','offline');
  try {
    const snapshot = has('orchestration') ? await tasks(repository) : null;
    const waits = (snapshot?.waits || []).map(w=>({
      id:w.waitId,repository:w.run.repository,runId:w.runId,waitId:w.waitId,kind:w.kind,
      title:w.card?.title ?? w.run.context?.title ?? '任务待处理',summary:w.card?.summary,createdAt:w.createdAt,
    }));
    receive({open:waits,events:[],cursor:'standalone',next:null});
    message('warning',snapshot?'仅显示已读取的任务裁决。启用任务对话插件后可汇总全部事件。':'此配置只提供项目管理。请装配任务对话和任务看板以使用工作台事件流。');
    updateBadge(waits.length);
  } catch(e) { failed(e.message); }
}
const refresh = has('communication') ? follow({repository,onData:receive,onState:state,onFailure:failed}) : standalone;
if (!has('communication')) standalone();
$('refresh').onclick=()=>{detailKey=null;refresh();};
