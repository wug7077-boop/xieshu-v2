import {onlyFields} from './communication.mjs';
import {conflict,fingerprint,requirePlan} from './planning.mjs';

const hash=value=>fingerprint(JSON.stringify(value));
const normalize=s=>s.replaceAll('\r\n','\n').replace(/\n$/,'');
const same=(a,b)=>a.length===b.length && a.every(n=>b.includes(n));
function mismatch(number,field,expected,actual) {
  const a=String(expected),b=String(actual);
  let i=0;
  while (i<a.length && a[i]===b[i]) i++;
  const excerpt=text=>text.slice(Math.max(0,i-25),i+110)||'（空）';
  return Object.assign(conflict('#'+number+' 的'+field+'与批准稿不一致'),{
    number,difference:{field,expected:excerpt(a),actual:excerpt(b)}});
}
export const issueUrl=(repo,n)=>'https://github.com/'+repo+'/issues/'+n;
export function issueIdentity(repo,issue,number) {
  if (!issue || !Number.isSafeInteger(issue.number) || issue.number<1 ||
    (number!=null && number!==issue.number) || !Number.isSafeInteger(issue.id) || issue.id<1 ||
    issue.html_url?.toLowerCase()!==issueUrl(repo,issue.number).toLowerCase() || issue.pull_request) {
    throw conflict('远端身份不符，请核对仓库、编号及工单类型');
  }
  return {number:issue.number,id:issue.id};
}

export function verifyIssue(repository,card,issue,expected) {
  const info=issueIdentity(repository,issue,expected?.number??card.reuse);
  if (expected?.id && expected.id!==info.id) throw conflict('工单身份已变化 · #'+info.number);
  if (issue.state!=='open') throw conflict('工单已关闭 · #'+info.number);
  if (issue.title!==card.title) throw mismatch(info.number,'标题',card.title,issue.title);
  if (typeof issue.body!=='string'||normalize(issue.body)!==normalize(card.body))
    throw mismatch(info.number,'正文',normalize(card.body),normalize(issue.body??''));
  return info;
}

// 只接收当前主任务、固定版本和已核对的 Spec，不接收浏览器提供的正文或外部地址。
export function publicationManifest(task,plan,spec,reuse=[]) {
  const {proposal,checks,id,revision}=plan;
  if (plan.latest!==revision || spec.latest!==proposal.specRevision || checks.problems.length)
    throw conflict('请先核对最新立项预览、Spec 和范围检查');
  requirePlan(Array.isArray(reuse) && reuse.length<=plan.bodies.length,'请核对复用清单');
  const numbers=new Map();
  for (const item of reuse) {
    const {key,number}=onlyFields(item,['key','number'],'复用工单');
    requirePlan(plan.bodies.some(b=>b.key===key) && Number.isSafeInteger(number) && number>0 &&
      !numbers.has(key) && ![...numbers.values()].includes(number),'复用对象无效或重复');
    numbers.set(key,number);
  }
  const {repository,repositoryId}=task;
  const identity={task:task.id,repository,repositoryId,id,revision,specRevision:spec.revision};
  const children=proposal.children;
  const cards=plan.bodies.map(({key,text})=>{
    const title=key?children.find(c=>c.key===key).title:proposal.title;
    const existing=numbers.get(key);
    const op=hash([identity,key,text]);
    requirePlan(!text.includes('<!-- xieshu-publication:'),'工单正文中不能预置发布标识');
    const marker='<!-- xieshu-publication:'+op+' -->';
    const body=existing?text:text+'\n\n'+marker;
    requirePlan(body.length<=65536 && Buffer.byteLength(body)<128000 && title.length<=256,'请缩短工单正文或标题后再发布');
    return {key,title,body,op,...(existing?{reuse:existing}:{marker})};
  });
  const edges=children.flatMap(c=>[
    {kind:'parent',from:c.key,to:''},
    ...c.depends.map(to=>({kind:'blocked',from:c.key,to})),
  ]).map(edge=>({...edge,op:hash([identity,edge])}));
  const manifest={...identity,baseline:spec.draft.baseline??null,cards,edges,coverage:plan.coverage,
    sources:spec.draft.items.filter(i=>proposal.selected.includes(i.id)).map(i=>({id:i.id,
      sources:i.sources.map(s=>({document:s.document,revision:s.revision,messageId:s.messageId,
        signature:s.signature,confirmed:s.confirmed,quoteHash:fingerprint(s.quote)}))})),
    notes:checks.notes};
  return {...manifest,digest:hash(manifest)};
}

export function stepsFor(manifest) {
  return [
    ...manifest.cards.map(c=>({kind:'issue',key:c.key,op:c.op,status:'planned'})),
    ...manifest.edges.map(e=>({...e,status:'planned'})),
  ];
}

export function publicationView(row) {
  if (!row)return null;
  const {manifest:m,status,problem,updated,approvedAt,steps,verifiedAt}=row;
  return {id:m.id,repository:m.repository,revision:m.revision,specRevision:m.specRevision,digest:m.digest,
    status,problem,updated,approvedAt,verifiedAt,difference:row.difference,differences:row.differences,
    ...(row.renewable && {renew:row.version}),
    steps:steps.map(({kind,key,from,to,number,status})=>({
      kind,key,from,to,status,...(number && {number,url:issueUrl(m.repository,number)}),
      ...(kind==='issue' && {title:m.cards.find(c=>c.key===key).title,reused:Boolean(m.cards.find(c=>c.key===key).reuse)})}))};
}

// 已有关系可以复用。任何额外父级或阻塞项都必须先核对，不擅自删除或替换。
export function checkRelations(row,actual,final=false,report=error=>{throw error;}) {
  const issues=row.steps.filter(s=>s.kind==='issue');
  const number=key=>issues.find(i=>i.key===key)?.number;
  for (const item of issues) {
    if (!final && !item.number) continue;
    const {parent,blocked,children}=actual.get(item.key);
    const edges=row.steps.filter(e=>e.from===item.key);
    const allowed=edges.filter(e=>e.kind==='blocked').map(e=>number(e.to));
    const wanted=item.key?[]:issues.filter(i=>i.key).map(i=>i.number);
    const expectedParent=item.key?number(''):null;
    const refs=ns=>ns.filter(Boolean).map(n=>'#'+n).join('、')||'无';
    if (parent!==null && parent!==expectedParent || final && parent!==expectedParent)
      report(mismatch(item.number,'父工单',refs([expectedParent]),refs([parent])));
    if (children.some(i=>!wanted.includes(i)) || final&&!same(children,wanted))
      report(mismatch(item.number,'子工单',refs(wanted),refs(children)));
    if (blocked.some(i=>!allowed.includes(i)) || final&&!same(blocked,allowed))
      report(mismatch(item.number,'阻塞依赖',refs(allowed),refs(blocked)));
  }
}
