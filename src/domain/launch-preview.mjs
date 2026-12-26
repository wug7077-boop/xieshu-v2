import {onlyFields} from './communication.mjs';
import {requirePlan} from './planning.mjs';
import {specMarkdown,specString} from './spec-preview.mjs';

const list=(v,label,max=200)=>{
  requirePlan(Array.isArray(v) && v.length<=max,'请核对'+label+'列表，最多 '+max+' 项');
  return v;
};
function unique(v,label,valid,max) {
  const values=list(v,label,max);
  requirePlan(new Set(values).size===values.length && values.every(x=>typeof x==='string' && valid(x)),
    label+'不存在或重复');
  return [...values];
}
const short=(v,label)=>specString(v,label,150,true);
const fields=['title','goal','scope','solution','excluded'];
function card(value) {
  const out={};
  for (const field of fields) {
    const v=value[field];
    if ((field==='solution'||field==='excluded') && (v===undefined||v==='')) continue;
    out[field]=field==='title'?short(v,'标题'):specString(v,field);
  }
  return out;
}

function child(value,known) {
  const {key,depends=[],items}=onlyFields(value,[...fields,'key','depends','items'],'子工单');
  requirePlan(typeof key==='string' && /^[A-Z][A-Z0-9-]{0,11}$/.test(key),'子工单使用 A、B 等固定短编号');
  const used=new Set();
  const local=list(items,'子工单验收').map(item=>{
    const {id,text,covers}=onlyFields(item,['id','text','covers'],'子工单验收');
    requirePlan(typeof id==='string' && /^AC[1-9]\d{0,7}$/.test(id) && !used.has(id),'子工单内验收编号无效或重复');
    used.add(id);
    return {id,text:specString(text,'子工单验收',4000,true),covers:unique(covers,'对应 Spec 验收项',x=>known.has(x))};
  });
  requirePlan(local.length,'子工单需要验收条件');
  return {key,...card(value),depends:unique(depends,'前置工单',()=>true,40),items:local};
}

// 整体要求始终从固定版本回取。局部范围由主会话重新表述，不能自动沿用整份 Spec 的目标和范围。
export function reviseLaunch(prior,input,spec) {
  const basis=spec.draft,known=new Set(basis.items.map(i=>i.id));
  const previous=prior??{};
  const selected=unique(input.selected??previous.selected??[...known],'选定验收项',x=>known.has(x));
  requirePlan(selected.length,'至少选择一项验收要求');
  const changed=prior && (prior.specRevision!==spec.revision || JSON.stringify(selected)!==JSON.stringify(prior.selected));
  if (changed || !prior && selected.length<known.size) {
    requirePlan(['goal','scope','title','children','verification'].every(k=>Object.hasOwn(input,k)),
      '调整范围或换版请重核标题、目标、范围、子工单与整体验收');
  }
  const base=changed?{}:previous;
  const root=card({...(selected.length===known.size?basis:{excluded:basis.excluded}),...base,...input});
  const children=list(input.children??base.children??[],'子工单',40).map(v=>child(v,known));
  const keys=new Set(children.map(c=>c.key));
  requirePlan(keys.size===children.length,'子工单编号重复');
  const verification={};
  for (const v of list(input.verification??base.verification??[],'整体核验')) {
    const {ac,text}=onlyFields(v,['ac','text'],'整体核验');
    requirePlan(selected.includes(ac)&&!Object.hasOwn(verification,ac),'整体核验编号不存在或重复');
    verification[ac]=specString(text,'核验步骤',4000);
  }
  const concerns=list(input.concerns??base.concerns??[],'待核对事项',60).map(v=>{
    const {kind,text}=onlyFields(v,['kind','text'],'待核对事项');
    requirePlan(['遗漏','越界','冲突','暂缓'].includes(kind),'请核对问题类型');
    return {kind,text:specString(text,'问题说明',2000)};
  });
  const result={specRevision:spec.revision,...root,selected,children,concerns,
    reason:specString(input.reason??base.reason,'拆分理由',8000),
    verification:Object.entries(verification).map(([ac,text])=>({ac,text}))};
  requirePlan(Buffer.byteLength(JSON.stringify(result))<=1_048_576,'立项预览过大，请缩小范围');
  return result;
}

function levels(children,problems) {
  const stages=[],done=new Set(),keys=new Set(children.map(c=>c.key));
  for (const c of children) for (const key of c.depends) {
    if (!keys.has(key)) problems.push(c.key+' 引用了不存在的前置工单 '+key);
  }
  while (done.size<keys.size) {
    const pending=children.filter(c=>!done.has(c.key));
    const ready=pending.filter(c=>c.depends.every(k=>done.has(k)));
    if (!ready.length) {
      problems.push('依赖成环或前置工单缺失，无法安排 '+pending.map(c=>c.key).join('、'));
      break;
    }
    stages.push(ready.map(c=>c.key));
    for (const c of ready) done.add(c.key);
  }
  return stages;
}

export function describeLaunch(proposal,spec) {
  const {selected,children,verification,concerns}=proposal;
  const items=spec.draft.items.filter(i=>selected.includes(i.id));
  const problems=concerns.map(c=>c.kind+' · '+c.text);
  const notes=[];
  const changed=spec.checks.changed.filter(x=>selected.includes(x));
  const unconfirmed=spec.checks.unconfirmed.filter(x=>selected.includes(x));
  if (spec.latest!==spec.revision) problems.push('Spec 已更新至第 '+spec.latest+' 轮，请重新核对立项依据');
  if (changed.length) problems.push('规划依据已变化 · '+changed.join('、'));
  if (unconfirmed.length) notes.push('含讨论中依据 · '+unconfirmed.join('、')+'。预览不代表定稿。');
  if (spec.checks.questions) notes.push('Spec 待核实 · '+spec.checks.questions);
  const titles=new Set([proposal.title]);
  for (const c of children) {
    if (titles.has(c.title)) problems.push('工单标题重复 · '+c.title);
    titles.add(c.title);
    for (const item of c.items) {
      if (!item.covers.length) problems.push(c.key+' / '+item.id+' 没有对应的 Spec 要求');
      for (const ac of item.covers) if (!selected.includes(ac)) problems.push(c.key+' / '+item.id+' 超出本轮范围 · '+ac);
    }
  }
  const coverage=items.map(i=>{
    const owners=children.flatMap(c=>c.items.filter(t=>t.covers.includes(i.id)).map(t=>({key:c.key,id:t.id})));
    const check=verification.find(v=>v.ac===i.id)?.text;
    if (children.length && !owners.length) problems.push(i.id+' 没有子工单承接');
    if (!check) problems.push(i.id+' 缺少整体核验步骤');
    return {ac:i.id,text:i.text,owners,check};
  });
  const stages=levels(children,problems);
  const bodies=[{key:'',text:specMarkdown({...proposal,items})},
    ...children.map(c=>({key:c.key,text:specMarkdown(c)}))];
  return {coverage,stages,bodies,checks:{problems,notes,changed,unconfirmed}};
}
