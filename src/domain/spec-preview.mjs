import { onlyFields } from './communication.mjs';
import { issueCard } from './issue-card.mjs';
import { requirePlan } from './planning.mjs';

const acId = /^AC[1-9]\d{0,7}$/;
const fields = ['title','goal','scope','excluded','solution','baseline','findings','questions','deferred'];
const details = ['reason','constraint','counterexample','evidence'];

export function specString(value, label, limit=24000, single=false) {
  requirePlan(typeof value==='string' && value.trim() && value.length<=limit &&
    (!single || !/[\r\n]/.test(value)), '请核对'+label+'，最长 '+limit+' 字符'+(single?'，须为单行':''));
  return value.trim();
}

function itemPatch(prior, patch, id, resolve) {
  const row = {id,text:prior?.text ?? '',sources:prior?.sources ?? []};
  if (Object.hasOwn(patch,'text')) row.text=specString(patch.text,id,4000,true);
  requirePlan(row.text, id+' 缺少可验证的结果');
  if (Object.hasOwn(patch,'sources')) {
    requirePlan(Array.isArray(patch.sources) && patch.sources.length<=16,'请逐条提供来源，每项最多 16 处');
    row.sources=patch.sources.map(resolve);
  }
  requirePlan(row.sources.length, id+' 缺少规划或讨论原文依据');
  for (const key of details) {
    const value=Object.hasOwn(patch,key)?patch[key]:prior?.[key];
    if (value!==undefined && value!=='') row[key]=specString(value,key,8000);
  }
  return row;
}

// AC 编号在一份 Spec 的整个生命周期内只分配一次。更新是局部补丁，省略的项不删除。
export function reviseSpec(previous, input, resolve) {
  const draft={};
  for (const key of fields) {
    const value=Object.hasOwn(input,key)?input[key]:previous?.[key];
    if (!['title','goal','scope'].includes(key) && (value===undefined || value==='')) continue;
    draft[key]=specString(value,key,key==='title'?150:24000,key==='title');
  }
  if (draft.baseline) requirePlan(/^[0-9a-f]{40}$/.test(draft.baseline),'基准请使用已核实的完整提交 SHA，未知时省略');
  const {items=[],remove=[]}=input;
  requirePlan(Array.isArray(items) && items.length<=200 && Array.isArray(remove) && remove.length<=200,
    'items、remove 需为列表，每次最多 200 条');
  const rows=new Map(previous?.items.map(i=>[i.id,i]));
  let next=previous?.next ?? 1;
  const seen=new Set();
  for (const id of remove) {
    requirePlan(typeof id==='string' && rows.delete(id),'请核对要移除的验收项');
    seen.add(id);
  }
  for (const patch of items) {
    onlyFields(patch,['id','text','sources',...details],'验收要求');
    const id=patch.id===undefined?'AC'+next:patch.id;
    requirePlan(typeof id==='string' && acId.test(id) && !seen.has(id),'验收编号无效或重复');
    seen.add(id);
    if (!rows.has(id)) {
      requirePlan(id==='AC'+next,'不能重用已删除的编号，新增时省略 id 或使用 AC'+next);
      next++;
    }
    rows.set(id,itemPatch(rows.get(id),patch,id,resolve));
  }
  requirePlan(rows.size && rows.size<=200,'请保留 1 到 200 项验收要求');
  draft.items=[...rows.values()];
  draft.next=next;
  requirePlan(Buffer.byteLength(JSON.stringify(draft))<=1_048_576,'Spec 内容和依据合计超过 1 MiB，请拆分交付范围');
  return draft;
}

// 只序列化可交付正文。来源、判断、未决事项和本地核查记录不进入候选工单。
export function specMarkdown(draft) {
  const {title,goal,scope,excluded,solution,items}=draft;
  const acceptance=items.map(i=>'- '+i.id+': '+i.text).join('\n');
  const text=['# '+title,'## 目标',goal,'## 范围',scope,...(excluded?['## 排除',excluded]:[]),
    ...(solution?['## 方案',solution]:[]),'## 验收条件',acceptance].join('\n\n');
  let card;
  try {
    // 这里只使用领域层解析器，不触发远端工单读写。
    card=issueCard('local/preview',1,{title,body:text});
  } catch(error) {
    requirePlan(false,'正文预检未通过，'+error.message);
  }
  requirePlan(card.goal===goal && card.scope===scope && card.excluded===excluded &&
    card.solution===solution && card.acceptance===acceptance && !card.document &&
    items.every(i=>card.acceptanceItems[i.id]===i.text),'正文会被工单格式截断，请检查标题、代码块或注释');
  return text;
}

export function specChecks(draft) {
  const changed=[],unconfirmed=[],inferred=[],unverified=[];
  for (const i of draft.items) {
    if (i.sources.some(s=>s.change)) changed.push(i.id);
    if (i.sources.some(s=>!s.confirmed)) unconfirmed.push(i.id);
    if (i.reason) inferred.push(i.id);
    if (!i.evidence) unverified.push(i.id);
  }
  return {count:draft.items.length,changed,unconfirmed,inferred,unverified,
    baseline:draft.baseline??null,questions:draft.questions??'',deferred:draft.deferred??''};
}
