import {renderMessage,renderPlan} from './plan-render.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const task = params.get('task'), repo = params.get('repository') ?? '';
const url = (repository,id) => 'planning?' + new URLSearchParams({...repository && {repository},...id && {task:id}});
const path = task ? '/' + encodeURIComponent(task) : '';
const local = (key,value) => {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key,value);
  } catch { /* 无痕阅读仍可以操作。 */ }
};
const displayDate = time => new Date(time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const state = row => row.problem ? '待核对' : ({preparing:'准备中',creating:'正在建树',discussion:'讨论中',closed:'已结束'})[row.phase];
function message(value='') {
  $('error').hidden=!value;
  $('error').textContent=value;
}
async function api(route,body) {
  const response = await fetch('api/planning'+route,body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {});
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '协枢暂时不可用');
  return data;
}

function connectForm(form,input,submit) {
  const button=form.querySelector('button');
  let pending;
  form.onsubmit=async event=>{
    event.preventDefault();
    if (button.disabled || !input.value.trim()) return;
    const fingerprint=JSON.stringify([input.value,$('project').value]);
    if (pending?.fingerprint !== fingerprint) pending={fingerprint,key:crypto.randomUUID()};
    button.disabled=true;
    message();
    const original=input.value;
    try {
      await submit({text:original,operationKey:pending.key});
      if (input.value===original) input.value='';
      pending=null;
    } catch (error) {message(error.message);}
    finally {button.disabled=false;}
  };
  input.onkeydown=event=>{
    if (!event.isComposing && !event.shiftKey && event.key==='Enter' && !matchMedia('(pointer: coarse)').matches) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
}
async function home() {
  $('landing').hidden=false;
  const {tasks,repositories} = await api(repo ? '?' + new URLSearchParams({repository:repo}) : '');
  const picker=$('project');
  if (repositories.length!==1) picker.add(new Option('选择项目',''));
  repositories.forEach(name=>picker.add(new Option(name,name)));
  if (repo) picker.value=repo;
  if (!repositories.length) {
    $('hint').textContent='暂无已授权项目，请先从项目管理接入。';
    $('create').querySelector('button').disabled=true;
  }
  $('archive').href='./'+(repo?'?'+new URLSearchParams({repository:repo}):'');
  for (const row of tasks) {
    const card=document.createElement('a');
    card.className='task-card';
    card.href=url(row.repository,row.id);
    const icon=document.createElement('i');
    icon.textContent='≡';
    const block=document.createElement('span');
    const title=document.createElement('strong'),meta=document.createElement('small');
    title.textContent=(row.issue?'#'+row.issue+'　':'')+row.title;
    meta.textContent=[row.repository,state(row),row.revision?'第 '+row.revision+' 轮':'等待首稿',displayDate(row.updated)].join(' · ');
    block.append(title,meta);
    card.append(icon,block,row.phase==='closed'?'查看成果 →':'继续讨论 →');
    $('cards').append(card);
  }
  if (!tasks.length) $('cards').textContent='第一次发送后，就能从这里找回会话。';
  connectForm($('create'),$('idea'),async input=>{
    const row=await api('',{...input,repository:picker.value});
    location.assign(row.legacy?'./?'+new URLSearchParams({repository:row.repository,thread:row.threadId}):url(row.repository,row.id));
  });
}

let doc=params.get('document') || 'main', selected=0, after=0, generation=0, stamp=0, shown='';
const position=()=> 'planning-position:' + task + ':' + doc + ':' + selected;
const liveMessage=document.createElement('div');
function renderLive(text) {
  const chat=$('messages');
  const bottom=chat.scrollHeight-chat.scrollTop-chat.clientHeight<80;
  if (text) {
    renderMessage(liveMessage,{role:'assistant',text});
    chat.append(liveMessage);
  } else liveMessage.remove();
  if (bottom) chat.scrollTop=chat.scrollHeight;
}
function render(row) {
  const {plan}=row;
  $('title').textContent=row.title;
  document.title=row.title+' · 协枢';
  $('phase').textContent=state(row);
  $('finish').hidden=!['discussion','closed'].includes(row.phase)||row.pending;
  $('finish').textContent=row.phase==='closed'?'恢复讨论':'结束讨论';
  $('finish').onclick=async()=>{
    $('finish').disabled=true;
    try {
      await api(path+'/phase',{phase:row.phase==='closed'?'discussion':'closed',operationKey:crypto.randomUUID()});
      await refresh();
    } catch (error) {message(error.message);}
    finally {$('finish').disabled=false;}
  };
  $('resume').hidden=!row.problem && ['discussion','closed'].includes(row.phase) && !row.pending;
  $('delivery').textContent=row.problem || (row.pending ? '正在核对投递…' : row.limited ? '历史记录可能不完整，仅展示已核实的内容。' : '');
  $('reply').hidden=row.phase==='closed';
  $('text').disabled=row.phase!=='discussion'||row.pending;
  $('reply').querySelector('button').disabled=$('text').disabled;
  $('back').href=url(row.repository);
  const chat=$('messages');
  const bottom=!after||chat.scrollHeight-chat.scrollTop-chat.clientHeight<80;
  for (const m of row.messages) {
    if (m.seq<=after) continue;
    const el=document.createElement('div');
    renderMessage(el,m);
    el.id='msg-'+m.seq;
    if (liveMessage.isConnected) liveMessage.before(el);
    else chat.append(el);
    after=m.seq;
  }
  if (bottom) chat.scrollTop=chat.scrollHeight;
  const docs=$('docs');
  docs.replaceChildren();
  row.documents.forEach(d=>{
    const btn=document.createElement('button');
    btn.textContent=d.title;
    btn.setAttribute('aria-pressed',String(d.name===doc));
    btn.onclick=()=>{
      if(d.name===doc)return;
      doc=d.name;selected=0;shown='';
      const address=new URL(location.href);
      address.searchParams.set('document',doc);
      history.replaceState(null,'',address);
      refresh();
    };
    docs.append(btn);
  });
  const rounds=$('round');
  rounds.hidden=!plan.latest;
  rounds.replaceChildren();
  for (let i=plan.latest;i>0;i--) rounds.add(new Option('第 '+i+' 轮'+(i===plan.latest?' · 最新':''),i));
  rounds.value=String(plan.revision);
  $('read').textContent='规划设计稿'+(plan.latest?' · '+plan.latest:'');
  const notes=[];
  if (plan.preview) notes.push('正在改稿，保存后新增一轮');
  if (plan.revision && plan.revision<plan.latest) notes.push('正在阅读历史，最新为第 '+plan.latest+' 轮');
  if (plan.confirmations.length) notes.push('已定稿 · '+plan.confirmations.map(c=>c.title).join('、'));
  $('notice').textContent=notes.join('　');
  $('notice').hidden=!notes.length;
  const key=JSON.stringify([doc,plan.revision,plan.preview,plan.confirmations]);
  if (key===shown) return;
  const y=shown?$('paper').scrollTop:Number(local(position()) || 0);
  shown=key;
  renderPlan($('article'),$('toc'),plan);
  $('outline').hidden=!$('toc').childElementCount;
  $('paper').scrollTop=y;
}
async function refresh() {
  const token=++generation;
  try {
    const query=new URLSearchParams({document:doc,after,...selected&&{revision:selected}});
    const row=await api(path+'?'+query);
    if (token!==generation)return;
    stamp=row.updated;
    render(row);
  } catch (error) {message(error.message);}
}
function side(read) {
  $('panes').dataset.side=read?'draft':'chat';
  $('talk').setAttribute('aria-pressed',String(!read));
  $('read').setAttribute('aria-pressed',String(read));
  if (read) $('paper').scrollTop=Number(local(position())||0);
  else if (!$('messages').scrollTop) $('messages').scrollTop=$('messages').scrollHeight;
}
function splitter() {
  const grip=$('grip'),panes=$('panes');
  function resize(value) {
    const width=Math.max(28,Math.min(70,value));
    panes.style.setProperty('--ratio',width+'%');
    grip.setAttribute('aria-valuenow',String(Math.round(width)));
    local('planning-width',width);
  }
  resize(Number(local('planning-width'))||43);
  grip.onpointerdown=e=>grip.setPointerCapture(e.pointerId);
  grip.onpointermove=e=>{
    if (!grip.hasPointerCapture(e.pointerId)) return;
    const rect=panes.getBoundingClientRect();
    resize((e.clientX-rect.left)*100/rect.width);
  };
  grip.onkeydown=e=>{
    if (e.key==='ArrowLeft'||e.key==='ArrowRight') resize(Number(grip.getAttribute('aria-valuenow'))+(e.key==='ArrowLeft'?-3:3));
  };
}
async function room() {
  if(!/^[a-z0-9-]{1,128}$/.test(task)) throw Error('无效任务地址');
  $('room').hidden=false;
  $('outline').open=innerWidth>980;
  $('text').disabled=true;
  $('talk').onclick=()=>side(false);
  $('read').onclick=()=>side(true);
  $('paper').onscroll=()=>{if ($('paper').clientHeight) local(position(),$('paper').scrollTop);};
  $('round').onchange=()=>{
    selected=$('round').selectedIndex===0?0:Number($('round').value);
    shown='';refresh();
  };
  $('resume').onclick=async()=>{
    $('resume').disabled=true;
    try {await api(path+'/resume',{});await refresh();}
    catch (error) {message(error.message);}
    finally {$('resume').disabled=false;}
  };
  connectForm($('reply'),$('text'),async input=>{await api(path+'/messages',input);await refresh();});
  splitter();
  await refresh();
  if (params.has('document')) side(true);
  const events=new EventSource('api/events?task='+encodeURIComponent(task));
  events.onmessage=event=>{
    const data=JSON.parse(event.data);
    $('connection').textContent=({offline:'离线 · 保留已保存内容',working:'正在回复',idle:'已连接',done:'已连接'})[data.state]||'原会话';
    renderLive(data.live);
    if (data.stamp!==stamp) refresh();
  };
  events.onerror=()=>{$('connection').textContent='正在重新连接…';};
  addEventListener('pagehide',()=>events.close(),{once:true});
  addEventListener('pageshow',event=>{if(event.persisted) location.reload();});
}
(task?room():home()).catch(error=>message(error.message));
