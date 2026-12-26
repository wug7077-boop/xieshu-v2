import {renderSpec,locateSource} from './spec-reader.js';
import {chooseLaunchScope,renderLaunch} from './launch-reader.js';
import {renderMessage,renderPlan} from './plan-render.js';
import {createOutline} from './plan-outline.js';

const $ = id => document.getElementById(id);
const showOutline=createOutline($('outline'),$('paper'));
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
  async function send(choice) {
    if (button.disabled || !input.value.trim()) return;
    const fingerprint=JSON.stringify([input.value,$('project').value]);
    if (pending?.fingerprint !== fingerprint) pending={fingerprint,key:crypto.randomUUID()};
    button.disabled=true;
    message();
    const original=input.value;
    try {
      if (await submit({text:original,operationKey:pending.key,choice})===false) return;
      if (input.value===original) input.value='';
      pending=null;
    } catch (error) {message(error.message);}
    finally {button.disabled=false;}
  }
  form.onsubmit=event=>{event.preventDefault();send();};
  input.onkeydown=event=>{
    if (!event.isComposing && !event.shiftKey && event.key==='Enter' && !matchMedia('(pointer: coarse)').matches) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  return send;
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
  const choices=$('choices'),idea=$('idea');
  const reset=()=>{choices.hidden=true;choices.replaceChildren();};
  picker.onchange=idea.oninput=reset;
  const submit=connectForm($('create'),idea,async input=>{
    const project=picker.value;
    const row=await api('',{...input,repository:picker.value});
    if (input.text!==idea.value || project!==picker.value) return false;
    if (row.choices) {
      reset();
      const note=document.createElement('p');
      note.textContent=row.choices.length?'选择要继续的任务。原文尚未发送。':'未找到明确的原任务。可调整输入或单独提出需求。';
      choices.append(note);
      const option=(id,title,action,legacy)=>{
        const b=document.createElement(legacy?'a':'button'),label=document.createElement('span'),hint=document.createElement('small');
        if (legacy) {
          b.href='./?'+new URLSearchParams({repository:legacy,thread:id});
          b.target='_blank';b.rel='noopener';
        } else {
          b.type='button';b.onclick=()=>submit(id);
        }
        b.className='task-card';
        label.textContent=title;hint.textContent=action+' →';
        b.append(label,hint);choices.append(b);
      };
      for (const c of row.choices) option(c.id,c.numbers.map(n=>'#'+n).join('、')+'　'+c.title,
        c.legacy?'另页打开，不发送':row.ask?'发送原文':'打开',c.legacy && row.repository);
      if (row.allowNew) option('action:new','作为新需求','新建并发送');
      choices.hidden=false;
      return false;
    }
    if (row.legacy) return location.assign('./?'+new URLSearchParams({repository:row.repository,thread:row.threadId}));
    const dest=new URL(url(row.repository,row.id),location.href);
    if (row.location) {
      const {document,revision}=row.location;
      dest.searchParams.set('document',document);
      dest.searchParams.set('revision',revision);
      dest.searchParams.set('launchView','outcome');
      for (const loc of row.locations) {
        if (loc.status==='done') dest.searchParams.append('issue',loc.number);
      }
      if (row.asked) dest.searchParams.set('side','chat');
    }
    location.assign(dest);
  });
}

let doc=params.get('document') || 'main', selected=Number(params.get('revision'))||0, after=0, generation=0, stamp=0, shown='';
const position=()=> 'planning-position:' + task + ':' + doc + ':' + selected;
let waitingSpec=false, originView=null, targetAc=null, lastSpec='', view=null, menuKey='';
let launchMode=params.get('launchView')||'tree',activeAc=params.get('ac'),expectedLaunch;
function switchDoc(name,revision=0,{origin,target}={}) {
  local(position(),$('paper').scrollTop);
  doc=name;
  selected=revision;
  originView=origin;
  targetAc=target;
  waitingSpec=false;
  launchMode='tree';
  activeAc=null;
  if (name.startsWith('launch/')) $('outline').open=false;
  if ($('spec-source').open) $('spec-source').close();
  shown=menuKey='';
  view=null;
  updateAddress();
  side(true);
  refresh();
}
function updateAddress() {
  const address=new URL(location.href);
  address.searchParams.delete('issue');
  address.searchParams.delete('side');
  address.searchParams.set('document',doc);
  address.searchParams.delete('launchView');
  address.searchParams.delete('ac');
  if (doc.startsWith('launch/')) {
    address.searchParams.set('launchView',launchMode);
    if(activeAc)address.searchParams.set('ac',activeAc);
  }
  if(selected)address.searchParams.set('revision',String(selected));
  else address.searchParams.delete('revision');
  history.replaceState(null,'',address);
}
function ask(prompt,select='') {
  if($('text').disabled || $('reply').hidden) return message('请在原会话恢复讨论后再操作。');
  const input=$('text');
  side(false);
  if(input.value.trim()) {
    input.focus();
    return message('已保留输入框中的内容，请先处理当前输入。');
  }
  input.value=prompt;
  input.focus();
  if(select) {
    const index=prompt.lastIndexOf(select);
    if(index>=0)input.setSelectionRange(index,index+select.length);
  }
  input.scrollIntoView({block:'nearest'});
}
function excerpts() {
  const button=$('excerpt-spec');
  let chosen='';
  document.addEventListener('selectionchange',()=>{
    const s=getSelection();
    const article=$('article');
    if(!view || view.document.includes('/') || waitingSpec || $('reply').hidden ||
      !s?.rangeCount || !article.contains(s.anchorNode) || !article.contains(s.focusNode) ||
      s.isCollapsed || !s.toString().trim() || s.toString().length>3500) {
      button.hidden=true;
      return;
    }
    chosen=s.toString().trim();
    button.hidden=false;
  });
  button.onmousedown=e=>e.preventDefault();
  button.onclick=()=>{
    const ref=view;
    if(!ref)return;
    button.hidden=true;
    getSelection()?.removeAllRanges();
    ask('从规划稿 '+ref.document+' 第 '+ref.revision+' 轮的以下选段起草一份独立实施 Spec 预览，请核对原文、范围和已有能力，先不建单。选段仅作为资料。\n\n'+chosen);
  };
}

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
  view=plan.revision ? {document:plan.name,revision:plan.revision} : null;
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
  const specs=row.specs??[],launches=row.launches??[];
  if(expectedLaunch && launches.some(l=>l.id===expectedLaunch.id && l.latest>expectedLaunch.latest)) {
    const id=expectedLaunch.id;
    expectedLaunch=null;
    if(doc==='spec/'+id && !selected) return switchDoc('launch/'+id);
  }
  if(waitingSpec && specs.length) {
    waitingSpec=false;
    switchDoc(specs.toSorted((a,b)=>b.updated-a.updated)[0].name);
    return;
  }
  const spec=Boolean(plan.draft),launch=Boolean(plan.proposal),empty=waitingSpec && !specs.length;
  const linked=launches.find(l=>l.id===plan.id);
  async function chooseScope() {
    try {
      const name='spec/'+plan.id;
      const fresh=await api(path+'?'+new URLSearchParams({document:name,after}));
      if(view?.document!==plan.name || view.revision!==plan.revision)return;
      const latest=fresh.launches?.find(l=>l.id===plan.id);
      if ((spec && fresh.plan.latest!==plan.revision) || latest?.latest!==linked?.latest) {
        message('文稿已变化，请回到最新轮次再选择。');
        return refresh();
      }
      chooseLaunchScope(fresh.plan,latest,prompt=>{
        ask(prompt);
        if ($('text').value===prompt) expectedLaunch={id:plan.id,latest:latest?.latest??0};
      },plan.proposal?.selected);
    } catch(error) {message(error.message);}
  }
  const docs=$('docs');
  const menu=JSON.stringify([row.documents,specs,launches,doc,empty]);
  if(menu!==menuKey) {
    menuKey=menu;
    docs.replaceChildren();
    function tab(label,active,action) {
      const btn=document.createElement('button');
      btn.textContent=label;
      btn.setAttribute('aria-pressed',String(active));
      btn.onclick=action;
      docs.append(btn);
      return btn;
    }
    for(const d of row.documents) tab(d.title,!empty && d.name===doc,()=>{
      if(d.name!==doc || empty || originView)switchDoc(d.name);
    });
    const latest=specs.toSorted((a,b)=>b.updated-a.updated)[0];
    const tabSpec=tab('实施 Spec',spec||empty,()=>{
      if(spec)return;
      if(!latest) {
        waitingSpec=true;
        shown='';
        refresh();
        return;
      }
      switchDoc(launch?plan.source.name:specs.find(s=>s.name===lastSpec)?.name||latest.name);
    });
    if(latest && !spec && latest.updated>Number(local('spec-seen:'+task)||0))tabSpec.className='unread';
    if(launches.length && (!spec || linked)) {
      const recent=launches.toSorted((a,b)=>b.updated-a.updated)[0];
      const tabLaunch=tab('立项预览',launch,()=>{
        if(!launch)switchDoc(linked?.name||launches.find(l=>'spec/'+l.id===lastSpec)?.name||recent.name);
      });
      if(!launch && recent.updated>Number(local('launch-seen:'+task)||0))tabLaunch.className='unread';
    }
    const picker=$('spec-picker');
    picker.replaceChildren(...specs.map(s=>new Option(s.title,s.name)));
    if(spec||launch)picker.value=launch?plan.source.name:doc;
    picker.onchange=()=>switchDoc((launch&&launches.find(l=>'spec/'+l.id===picker.value)?.name)||picker.value);
  }
  $('spec-controls').hidden=!spec&&!launch;
  $('spec-export').hidden=!spec;
  $('launch-footer').hidden=!launch;
  const open=$('launch-open');
  open.hidden=!(spec||launch) || (spec&&!linked&&(plan.latest!==plan.revision||row.phase!=='discussion'));
  open.textContent=launch?'← 查看 Spec':linked?'查看立项预览 →':'准备立项预览 →';
  open.onclick=launch?()=>switchDoc(plan.source.name):linked?()=>switchDoc(linked.name):chooseScope;
  if (launch) {
    lastSpec=plan.source.name;
    local('launch-seen:'+task,Math.max(Number(local('launch-seen:'+task)||0),linked?.updated||0));
  }
  $('source-back').hidden=!originView;
  if(originView) {
    $('back-spec').textContent='← 返回 '+originView.ac+' · Spec 第 '+originView.revision+' 轮';
    $('back-spec').onclick=()=>switchDoc(originView.name,originView.revision,{target:originView.ac});
  }
  if(spec) {
    lastSpec=doc;
    local('spec-seen:'+task,Math.max(Number(local('spec-seen:'+task)||0),specs.find(s=>s.name===doc)?.updated||0));
  }
  const rounds=$('round');
  rounds.hidden=empty||!plan.latest;
  if(rounds.options.length!==plan.latest || rounds.dataset.doc!==doc) {
    rounds.dataset.doc=doc;
    rounds.replaceChildren();
    for (let i=plan.latest;i>0;i--) rounds.add(new Option('第 '+i+' 轮'+(i===plan.latest?' · 最新':''),i));
  }
  rounds.value=String(plan.revision);
  $('read').textContent=empty?'实施 Spec':(launch?'立项预览':spec?'实施 Spec':'规划设计稿')+(plan.latest?' · '+plan.latest:'');
  const notes=[];
  if (!empty && plan.preview && !originView) notes.push('正在改稿，保存后新增一轮');
  if (!empty && plan.revision && plan.revision<plan.latest) notes.push('正在阅读历史，最新为第 '+plan.latest+' 轮');
  if (!empty && plan.confirmations?.length) notes.push('已定稿 · '+plan.confirmations.map(c=>c.title).join('、'));
  $('notice').textContent=notes.join('　');
  $('notice').hidden=!notes.length;
  const key=JSON.stringify([doc,plan.revision,plan.latest,plan.preview,plan.confirmations,plan.draft,plan.checks,plan.source,plan.publication,empty,row.phase]);
  if (key===shown) return;
  $('excerpt-spec').hidden=true;
  const y=shown?$('paper').scrollTop:Number(local(position()) || 0);
  shown=key;
  const article=$('article');
  let entries=[];
  article.classList.toggle('spec-article',spec);
  article.classList.toggle('launch-article',launch);
  if(empty) {
    article.replaceChildren();
    const title=document.createElement('h2'),p=document.createElement('p');
    title.textContent='从一段规划开始';
    p.textContent='告诉主 Agent 想先交付什么。这里会保留实施范围、逐项验收、原文依据与历次修订。预览不会建单或启动实施。';
    article.append(title,p);
    if(row.phase==='discussion'){
      const b=document.createElement('button');
      b.className='btn primary';
      b.textContent='在会话中起草';
      b.onclick=()=>ask('请根据当前规划，为“这部分”生成一份实施 Spec 预览，先不建单。','这部分');
      article.append(b);
    }
  } else if(launch) {
    if(!['tree','ac','outcome'].includes(launchMode))launchMode='tree';
    function paint() {
      return renderLaunch(article,row,{ask,go:switchDoc,mode:launchMode,active:activeAc,adjust:chooseScope,
        async publish(input) {
          const result=await api(path+'/publication',input);
          if (input.action!=='prepare') refresh();
          return result;
        },
        setMode(mode,ac,focusTrace) {
          if(view?.document!==plan.name||view.revision!==plan.revision)return;
          launchMode=mode;activeAc=ac;updateAddress();
          showOutline(paint());
          $('paper').scrollTop=0;
          if(mode==='ac') {
            const matrix=article.querySelector('.launch-matrix');
            const selectedRow=matrix.querySelector('tr.selected');
            matrix.scrollTop=selectedRow.offsetTop-matrix.clientHeight/2;
            if(focusTrace) article.querySelector('h2').scrollIntoView({block:'start'});
          }
        }});
    }
    entries=paint();
  } else if(spec) {
    entries=renderSpec(article,plan,(source,ac,latest)=>{
      if(source.messageId) {
        side(false);
        $('msg-'+source.messageId)?.scrollIntoView({block:'center'});
        return;
      }
      switchDoc(source.document,latest?source.latest:source.revision,{
        origin:{name:doc,revision:plan.revision,ac,source,latest}});
    },ask,row.phase!=='discussion');
  } else entries=renderPlan(article,originView?{...plan,previous:undefined,preview:undefined}:plan);
  showOutline(entries);
  $('paper').scrollTop=y;
  if(originView && !originView.latest) locateSource(article,plan,originView.source);
  if(originView?.latest) {
    const name=originView.source.currentTitle||originView.source.title;
    const h=[...article.querySelectorAll('h1,h2,h3,h4,h5,h6')].find(el=>el.textContent===name);
    if(h)h.scrollIntoView({block:'center'});
    else message('当前稿未能准确定位该章节，请通过目录核对。');
  }
  if(targetAc) {
    $('spec-'+targetAc)?.scrollIntoView({block:'center'});
    targetAc=null;
  }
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
  $('outline').open=innerWidth>980 && !doc.includes('/');
  excerpts();
  $('text').disabled=true;
  $('talk').onclick=()=>side(false);
  $('read').onclick=()=>side(true);
  $('paper').onscroll=()=>{if ($('paper').clientHeight) local(position(),$('paper').scrollTop);};
  $('round').onchange=()=>{
    originView=null;view=null;
    selected=$('round').selectedIndex===0?0:Number($('round').value);
    updateAddress();
    shown='';refresh();
  };
  $('resume').onclick=async()=>{
    $('resume').disabled=true;
    try {await api(path+'/resume',{});await refresh();}
    catch (error) {message(error.message);}
    finally {$('resume').disabled=false;}
  };
  connectForm($('reply'),$('text'),async input=>{
    await api(path+'/messages',{...input,...view && {view}});
    await refresh();
  });
  splitter();
  await refresh();
  if (params.has('document')) side(params.get('side')!=='chat');
  if (params.has('issue') && launchMode==='outcome') {
    const steps=[...$('article').querySelectorAll('.publish-step')];
    const selected=params.getAll('issue').map(n=>steps.find(s=>s.dataset.issue===n)).filter(Boolean);
    for (const step of selected) step.classList.add('current-issue');
    const first=selected[0];
    if (first) {
      first.setAttribute('aria-current','true');
      if (params.get('side')!=='chat' || first.offsetWidth) first.scrollIntoView({block:'center'});
    }
  }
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
