import {parse,compare,markChanges} from './plan-render.js';

const $=id=>document.getElementById(id);
function el(tag,text,cls) {
  const e=document.createElement(tag);
  if (cls) e.className=cls;
  if (text) e.textContent=text;
  return e;
}
function button(label,fn,cls='plain') {
  const b=el('button',label,cls);
  b.type='button';
  b.onclick=fn;
  return b;
}
function drawer(title) {
  const dialog=$('spec-source'),box=$('source-detail');
  $('source-title').textContent=title;
  box.replaceChildren();
  $('source-close').onclick=()=>dialog.close();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop=0;
  return box;
}
const close=()=>$('spec-source').close();
const list=(xs,key)=>[...new Set(xs.map(x=>x[key]))];
const acLabel=(a)=>a.ac+' · '+a.text;

// 只准备一条给原主会话的消息，选择框不具有写文档、授权或发单的能力。
export function chooseLaunchScope(spec,existing,ask,selected) {
  const box=drawer('选择立项预览范围');
  box.append(el('h3',spec.draft.title),el('small','实施 Spec 第 '+spec.revision+' 轮 · 未选内容保留在原稿'));
  const entries=spec.draft.items.map(item=>{
    const mark=el('input');
    mark.type='checkbox';
    mark.checked=selected?selected.includes(item.id):true;
    mark.value=item.id;
    const label=el('label',null,'launch-choice'),text=el('span');
    const warning=spec.checks.changed.includes(item.id)?'依据有变化，请先核对':
      spec.checks.unconfirmed.includes(item.id)?'含讨论中依据':'所引规划已定稿';
    text.append(el('b',item.id+'　'),item.text,el('small',warning));
    label.append(mark,text);
    return {mark,item,label};
  });
  const actions=el('div',null,'launch-actions');
  function set(fn) {
    for (const {mark,item} of entries) mark.checked=fn(item);
    sync();
  }
  actions.append(button('全选',()=>set(()=>true)),button('清空',()=>set(()=>false)));
  const groups=new Map();
  for (const {item} of entries) for (const s of item.sources) {
    if (!s.confirmed || s.change) continue;
    const title=s.documentTitle+' · '+(s.currentTitle||s.title);
    if (!groups.has(title)) groups.set(title,new Set());
    groups.get(title).add(item.id);
  }
  if (groups.size) {
    const select=el('select');
    select.setAttribute('aria-label','选取已定稿的规划章节');
    select.add(new Option('按已定稿章节选取',''));
    for(const key of groups.keys()) select.add(new Option(key,key));
    select.onchange=()=>{
      if (select.value) set(item=>groups.get(select.value).has(item.id));
      select.value='';
    };
    actions.append(select);
  }
  const selectedIds=()=>entries.filter(e=>e.mark.checked).map(e=>e.item.id);
  const send=button('',()=>{
    const ids=selectedIds();
    close();
    ask('请依据实施 Spec '+spec.id+' 第 '+spec.revision+' 轮，仅为 '+ids.join('、')+
      (existing?' 修订现有立项预览第 '+existing.latest+' 轮。':' 生成立项预览。')+
      '核对规划依据、未定稿内容与项目现状，安排工单、实施依赖、逐项责任和整体验收，并保存预览。先不发布、不改树、不开工。');
  },'btn primary');
  function sync() {
    send.textContent='带到原会话 · '+selectedIds().length+' 项';
    send.disabled=!selectedIds().length;
  }
  for (const e of entries) e.mark.onchange=sync;
  const foot=el('div',null,'launch-submit');
  foot.append(send);
  box.append(actions,...entries.map(e=>e.label),foot);
  sync();
}

function diff(box,plan) {
  if (!plan.prior) return;
  const changes=el('details',null,'launch-diff');
  changes.append(el('summary','与第 '+(plan.revision-1)+' 轮对比'));
  function delta(label,old,now) {
    if (old===now) return;
    const row=el('div'),content=el('span',now);
    if (!now) content.append(el('del',old));
    else if (!old) content.className='added';
    else markChanges(content,el('span',old));
    row.append(el('b',label+'　'),content);
    changes.append(row);
  }
  const a=plan.prior,b=plan.proposal;
  const child=c=>c && c.title+' · '+c.items.map(i=>i.id+' → '+(i.covers.join('、')||'无对应项')).join(' / ')+
    (c.depends.length?' · 前置 '+c.depends.join('、'):'');
  delta('范围',a.selected.join('、'),b.selected.join('、'));
  delta('拆分理由',a.reason,b.reason);
  for (const key of list([...a.children,...b.children],'key')) {
    delta(key,child(a.children.find(c=>c.key===key)),child(b.children.find(c=>c.key===key)));
  }
  for (const ac of new Set([...a.selected,...b.selected])) {
    delta(ac+' 核验',a.verification.find(v=>v.ac===ac)?.text,b.verification.find(v=>v.ac===ac)?.text);
  }
  delta('待核对',a.concerns.map(c=>c.kind+' · '+c.text).join('、'),b.concerns.map(c=>c.kind+' · '+c.text).join('、'));
  delta('Spec','第 '+a.specRevision+' 轮','第 '+b.specRevision+' 轮');
  for (const {key,text} of plan.bodies) {
    const prev=plan.priorBodies.find(p=>p.key===key);
    if (!prev || prev.text===text) continue;
    const part=el('details'),fragment=parse(text);
    compare(fragment,parse(prev.text));
    part.append(el('summary',(key||'整体')+' · 正文变更'),fragment);
    changes.append(part);
  }
  if (changes.childElementCount>1) {
    changes.open=true;
    box.append(changes);
  }
}

export function renderLaunch(article,row,{ask,go,mode,active,setMode,adjust,publish}) {
  const {plan}=row;
  const {proposal:d,source,coverage,checks,stages}=plan;
  const {children}=d,tree=children.length>0,problems=checks.problems;
  const writable=plan.latest===plan.revision && row.phase==='discussion';
  const owners=a=>tree?list(a.owners,'key'):['单工单'];
  const count=coverage.filter(a=>owners(a).length).length;
  const current=coverage.find(a=>a.ac===active)??coverage[0];
  const openAC=ac=>setMode('ac',ac,true);
  const entries=[];
  article.replaceChildren();
  function heading(title) {
    const h=el('h2',title);
    entries.push({title,level:2,target:h});
    article.append(h);
  }
  function origin(ac) {
    go(source.name,source.revision,{target:ac});
  }
  function discuss(q,select) {
    ask('针对立项预览 '+plan.id+' 第 '+plan.revision+' 轮，'+q,select);
  }
  function issue(key) {
    const child=children.find(c=>c.key===key);
    const name=cardName(key,tree);
    const body=plan.bodies.find(c=>c.key===key);
    const box=drawer(name+' · 拟发布正文');
    const paper=el('div',null,'rich launch-body');
    paper.append(parse(body.text));
    box.append(el('small',row.repository+' · 预览第 '+plan.revision+' 轮'),paper,el('h4','仅在协枢保留的关联'));
    if (child) {
      box.append(button('查看父工单 →',()=>issue('')));
      box.append(el('p','前置工单　'+(child.depends.join('、')||'无')));
      for (const i of child.items) {
        const links=el('div',null,'launch-actions');
        links.append(el('b',key+' / '+i.id+' →'));
        for (const ac of i.covers) {
          if (coverage.some(a=>a.ac===ac)) links.append(button(ac,()=>{close();openAC(ac);}));
          else links.append(el('span',ac+' 在本轮范围外','concern'));
        }
        box.append(links);
      }
    } else {
      for (const a of coverage) box.append(button(a.ac+' · '+(owners(a).join('、')||'未安排')+' →',()=>{close();openAC(a.ac);}));
    }
    if (writable) box.append(button('在原会话调整这张工单',()=>{
      close();discuss('请调整'+name+'的“这部分”，其余内容保持不变，只更新预览。','这部分');
    }));
  }
  function inspect() {
    const box=drawer('立项范围检查');
    box.append(el('h3',problems.length?problems.length+' 项问题待处理':'未发现结构性问题'),
      el('p','已安排 '+count+' / '+coverage.length+' 项，整体核验步骤 '+d.verification.length+' 项。此处只检查安排，尚未验证交付结果。'));
    for (const p of problems) box.append(el('p',p,'concern'));
    for (const s of checks.notes) box.append(el('p',s));
    if (source.deferred) box.append(el('h4','Spec 暂缓项'),el('p',source.deferred));
    box.append(el('small','程序核对来源版本、覆盖、依赖与整体验收。语义上的遗漏、越界和冲突，需由主 Agent 对照原文判断。'));
    if (writable) box.append(button('请主 Agent 复核范围',()=>{
      close();discuss('请复核范围、语义冲突和全部待核对项，能修复的只修订预览。涉及新增范围先讨论，不发布。');
    }));
  }
  const tabs=el('div',null,'launch-tabs');
  for(const [k,t] of [['tree','工单安排'],['ac','AC 关联'],['outcome',plan.publication?'发布记录':'预演与发布']]) {
    const b=button(t,()=>setMode(k,current.ac));
    b.setAttribute('aria-pressed',String(k===mode));
    tabs.append(b);
  }
  article.append(tabs);
  const title=el('h1',mode==='outcome'?row.title:d.title);
  article.append(title);
  const meta=el('div',null,'launch-meta');
  meta.append(el('span',row.repository),button('Spec 第 '+source.revision+' 轮 ↗',()=>origin()),
    el('span','选中 '+coverage.length+' / '+source.count+' 项'),el('span',plan.publication?
      '第 '+plan.publication.revision+' 轮 · '+progressName[plan.publication.status]:'未建单','launch-badge'));
  article.append(meta);
  if(problems.length) article.append(button(problems[0]+' · 查看检查 →',inspect,'plain concern'));
  if (mode==='tree') {
    diff(article,plan);
    heading(tree?'1 个父工单 · '+children.length+' 个子工单':'1 个独立工单');
    const root=button('',()=>issue(''),'launch-root');
    root.append(el('b',d.title),el('span',tree?'父工单　›':'查看正文　›'));
    article.append(root);
    const group=el('div',null,'launch-tree');
    for (const c of children) {
      const line=el('div',null,'launch-node');
      const name=button('',()=>issue(c.key),'launch-child');
      name.append(el('b',c.key),el('span',c.title));
      const chips=el('div',null,'launch-chips');
      for (const a of coverage.filter(a=>owners(a).includes(c.key))) chips.append(button(a.ac,()=>openAC(a.ac),'launch-chip'));
      line.append(name,chips,button('›',()=>issue(c.key),'launch-open'));
      line.lastChild.setAttribute('aria-label','查看 '+c.key+' 正文');
      group.append(line);
    }
    article.append(group);
    if(tree) {
      const lane=el('div',null,'launch-lane');
      lane.append(el('b','实施依赖'));
      for (const stage of stages) {
        if(lane.children.length>1)lane.append(' → ');
        const cell=el('span');
        for (const key of stage) cell.append(button(key,()=>issue(key)));
        lane.append(cell);
      }
      lane.append(stages.flat().length===children.length?' → 整体验收':' · 待核对');
      article.append(lane);
    }
    const reason=el('details',null,'launch-reason');
    reason.append(el('summary','为什么这样安排？'),el('p',d.reason));
    for(const c of children) reason.append(el('div',c.key+' 的前置工单　'+(c.depends.join('、')||'无')));
    article.append(reason);
    heading('验收要求 · 已安排 '+count+' / '+coverage.length);
    for (const a of coverage) {
      const line=button('',()=>openAC(a.ac),'launch-match');
      line.append(el('b',a.ac,'launch-badge'),el('span',a.text),el('small',owners(a).join(' · ')||'漏项'));
      article.append(line);
    }
    if (d.excluded||source.deferred) {
      heading('本期以外');
      for(const s of [d.excluded,source.deferred]) if (s) article.append(el('p',s,'launch-muted'));
    }
  }
  if (mode==='ac') {
    article.append(el('p','● 表示承担交付责任，尚未验证。点责任点看正文，点验收要求看完整分工。','launch-muted'));
    const wrap=el('div',null,'launch-matrix'),table=el('table'),head=table.createTHead().insertRow();
    head.append(el('th','整体 AC'));
    const columns=tree?children:[{key:'',title:d.title}];
    for(const c of columns) {
      const th=el('th'),b=button(c.key||'单工单',()=>issue(c.key));
      b.title=c.title;th.append(b);head.append(th);
    }
    const tbody=table.createTBody();
    for (const a of coverage) {
      const tr=tbody.insertRow();
      if(a===current)tr.className='selected';
      const label=button(acLabel(a),()=>openAC(a.ac));
      label.title=acLabel(a);
      tr.insertCell().append(label);
      for(const c of columns) {
        const cell=tr.insertCell();
        if (!tree||owners(a).includes(c.key)) {
          const b=button('●',()=>{openAC(a.ac);issue(c.key);});
          b.setAttribute('aria-label',a.ac+' · '+c.title);
          cell.append(b);
        } else cell.textContent='–';
      }
    }
    wrap.append(table);article.append(wrap);
    heading(current.ac+' · 责任与核验');
    const nav=el('div',null,'launch-actions');
    nav.append(button('返回关联矩阵 ↑',()=>setMode('ac',current.ac)),
      button('返回 Spec 的 '+current.ac+' ↗',()=>origin(current.ac)));
    article.append(el('p',current.text),nav);
    const trace=el('div',null,'launch-trace');
    trace.append(button((tree?'父工单':'独立工单')+' · '+current.ac+'　›',()=>issue('')));
    for (const key of tree?owners(current):[]) {
      const c=children.find(c=>c.key===key);
      trace.append(button(c.key+' · '+c.title+'　›',()=>issue(key)));
      for (const i of c.items.filter(i=>i.covers.includes(current.ac))) trace.append(el('p',key+' / '+i.id+'　'+i.text));
    }
    if (!owners(current).length) trace.append(el('p','尚未安排工单承接','concern'));
    trace.append(el('b','整体核验 · 待实施后验证'),el('p',current.check||'待补充核验步骤'));
    article.append(trace);
  }
  if (mode==='outcome' && plan.publication) showPublication(article,row,heading,publish,go);
  if (mode==='outcome' && !plan.publication) {
    article.append(el('p','以下只预演立项后的原任务，不会发布工单、改名、建立实施子树或开工。','launch-muted'));
    if (problems.length) article.append(button('先处理范围问题 →',inspect));
    else {
      heading('原任务与主树');
      article.append(el('p','原任务 '+row.id+' · 沿用原主会话与主树'),
        el('p','拟用树名　#待分配 '+d.title),el('p','建单后待核对工单版本和关系，定稿后仍需另行授权开工。'));
      heading('拟关联工单');
      article.append(button((tree?'父工单':'独立工单')+' · '+d.title+'　›',()=>issue('')));
      for (const c of children) article.append(button(c.key+' · '+c.title+'　›',()=>issue(c.key),'plain launch-result'));
      heading('后续实施与验收');
      article.append(button(count+' 项已安排 · 查看 AC 分工 →',()=>openAC(current.ac)),
        el('p','实施子树、候选 PR、验证证据与交付结果等待后续阶段接入。','launch-muted'));
    }
  }
  const foot=$('launch-footer');
  foot.replaceChildren(button(problems.length?'待处理 '+problems.length+' 项':checks.notes.length?'查看范围检查 · 有提示':'查看范围检查',inspect));
  if (writable && mode!=='outcome') foot.append(button('调整范围',adjust));
  if (mode==='tree'&&writable) foot.append(button('讨论拆分 →',()=>{
    discuss('请将“这部分”调整后保存新一轮，其他范围保持不变，不建单。','这部分');
  },'btn primary'));
  else if (mode==='outcome' && writable && !plan.publication && !problems.length)
    foot.append(button('准备发布 →',()=>preparePublication(row,publish,()=>setMode('outcome',current.ac)),'btn primary'));
  else foot.append(button('返回工单安排',()=>setMode('tree',current.ac),'btn'));
  if (checks.unconfirmed.length) meta.append(button('含未定稿依据',inspect,'plain launch-warning'));
  return entries;
}

const progressName={publishing:'发布中',waiting:'等待回执',conflict:'有差异待核对',verified:'已核实 · 待定稿'};
const edgeName=s=>s.kind==='blocked'?s.from+' 受 '+s.to+' 阻塞':s.from+' 归属父工单';
const cardName=(key,tree)=>key?'子工单 '+key:tree?'父工单':'独立工单';
function preparePublication(row,publish,done) {
  const {plan,repository}=row;
  const box=drawer('准备发布到 GitHub');
  const form=el('div'),inputs=[];
  const tree=plan.proposal.children.length>0;
  form.append(el('h3',repository),el('p',plan.publication?.renew?'仅接续原清单中未执行的步骤，已发布工单不重复创建。':
    '留空将新建工单。要沿用已有工单，请填入同仓库的编号。协枢会核对正文和归属，不会覆盖原工单。'));
  for (const {key} of plan.bodies) {
    const label=el('label',null,'publish-choice'),number=el('input');
    const title=key?plan.proposal.children.find(c=>c.key===key).title:plan.proposal.title;
    number.inputMode='numeric';
    number.placeholder='新建';
    if (plan.publication?.renew) {
      const step=plan.publication.steps.find(s=>s.kind==='issue' && s.key===key);
      number.disabled=true;
      if (step.reused) number.value=String(step.number);
      else number.placeholder=step.number?'#'+step.number:'原计划';
    }
    number.setAttribute('aria-label',cardName(key,tree)+'复用编号');
    label.append(el('span',cardName(key,tree)+' · '+title),number);
    form.append(label);
    inputs.push({key,number});
  }
  const error=el('p',null,'concern');
  error.setAttribute('role','alert');
  const next=button('核对发布内容 →',async()=>{
    next.disabled=true;
    error.textContent='';
    try {
      const reuse=[];
      for (const {key,number} of inputs) if (number.value.trim()) {
        if (!/^[1-9]\d*$/.test(number.value.trim())) throw Error('请填写正整数工单编号');
        reuse.push({key,number:Number(number.value)});
      }
      const request={repository,id:plan.id,revision:plan.revision,reuse,renew:plan.publication?.renew};
      const manifest=await publish({...request,action:'prepare'});
      if (form.isConnected && $('spec-source').open) review(manifest,request);
    } catch (e) {error.textContent=e.message;}
    finally {next.disabled=false;}
  },'btn primary');
  form.append(error,next);
  box.append(form);
  function review(m,request) {
    drawer('确认本轮发布');
    if (request.renew) box.append(el('h4','重新批准原清单 · 只接续未执行的步骤'));
    box.append(el('h3',m.repository),el('p','立项预览第 '+m.revision+' 轮 · Spec 第 '+m.specRevision+
      ' 轮 · '+m.cards.length+' 张工单 · '+m.edges.length+' 条关系'));
    for (const note of m.notes) box.append(el('p',note,'concern'));
    box.append(el('small','展开核对完整正文。新工单末尾的隐藏标识用于断线后找回原单。'));
    for (const c of m.cards) {
      const details=el('details',null,'publish-item');
      const number=plan.publication?.steps.find(s=>s.kind==='issue' && s.key===c.key)?.number;
      details.append(el('summary',(c.reuse?'复用 #'+c.reuse:number?'已登记 #'+number:'新建')+' · '+cardName(c.key,tree)+' · '+c.title),
        el('pre',c.body));
      box.append(details);
    }
    if (m.edges.length) box.append(el('h4','将建立或沿用以下关系'),el('p',m.edges.map(edgeName).join('，')));
    const label=el('label',null,'launch-choice'),mark=el('input');
    mark.type='checkbox';
    label.append(mark,el('span','我已核对以上内容和提示，批准在 24 小时内发布本轮工单及关系。规划和工单仍需另行定稿，不启动实施。'));
    const actions=el('div',null,'launch-actions');
    const back=button('上一步',()=>{drawer('准备发布到 GitHub');form.append(error,next);box.append(form);});
    const operationKey=crypto.randomUUID();
    const submit=button('确认发布到 GitHub',async()=>{
      if (submit.disabled || !mark.checked) return;
      submit.disabled=mark.disabled=back.disabled=true;
      error.textContent='';
      try {
        await publish({...request,action:'confirm',digest:m.digest,operationKey,confirm:true});
        if (label.isConnected) close();
        done();
      } catch (e) {
        error.textContent=e.message+'。若已提交，请回原任务核对进度。';
        submit.disabled=mark.disabled=back.disabled=false;
      }
    },'btn primary');
    submit.disabled=true;
    mark.onchange=()=>{submit.disabled=!mark.checked;};
    actions.append(back,submit);
    box.append(label,error,actions);
  }
}

function showPublication(article,row,heading,publish,go) {
  const {plan}=row,p=plan.publication;
  const complete=p.steps.filter(s=>s.status==='done').length;
  heading(progressName[p.status]+' · '+complete+' / '+p.steps.length+' 步');
  article.append(el('p','批准于 '+new Date(p.approvedAt).toLocaleString('zh-CN')+' · 预览第 '+p.revision+
    ' 轮 · Spec 第 '+p.specRevision+' 轮','launch-muted'));
  if (p.revision!==plan.revision) article.append(button('查看批准时的第 '+p.revision+' 轮 ↗',()=>go(plan.name,p.revision)));
  if (p.problem) article.append(el('p',p.problem,'concern'));
  for (const change of p.differences??(p.difference?[p.difference]:[])) {
    const box=el('div',null,'publish-diff');
    box.append(el('b',(change.number?'#'+change.number+' · ':'')+change.field+' · '+change.ac.join('、')),
      el('del','批准稿　'+change.expected),el('ins','GitHub　'+change.actual));
    article.append(box);
  }
  const tree=p.steps.some(s=>s.kind==='parent');
  for (const step of p.steps) {
    const line=el('div',null,'publish-step');
    const name=step.kind==='issue'?cardName(step.key,tree)+' · '+step.title:edgeName(step);
    const info=el('span',name);
    if (step.url) {
      line.dataset.issue=String(step.number);
      const link=el('a',(step.reused?'复用 ':'')+'#'+step.number+' ↗　');
      link.href=step.url;link.target='_blank';link.rel='noopener noreferrer';
      info.prepend(link);
    }
    const done=p.status==='verified'?'已核实':'此前已核实';
    line.append(info,el('small',({planned:'未执行',pending:'待回读',done})[step.status],
      step.status==='done' && p.status==='verified'?'launch-badge':'launch-muted'));
    article.append(line);
  }
  article.append(el('p','这里只发布工单和关系。原主树和会话保留，工单定稿、开工与交付另行办理。','launch-muted'));
  if (p.status==='publishing') return;
  if (p.renew && p.revision===plan.revision && row.phase==='discussion') {
    article.append(button('重新核对并批准剩余步骤',()=>preparePublication(row,publish,()=>{}),'btn'));
    return;
  }
  const error=el('p',null,'concern');
  const check=button(p.status==='verified'?'重新核对 GitHub':'核对并接续',async()=>{
    check.disabled=true;
    try {await publish({action:'reconcile',id:p.id,digest:p.digest});}
    catch (e) {error.textContent=e.message;}
    finally {check.disabled=false;}
  },'btn');
  article.append(check,error);
}
