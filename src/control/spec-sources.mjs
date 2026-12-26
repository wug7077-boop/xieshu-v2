import {onlyFields} from '../domain/communication.mjs';
import {fingerprint,requirePlan,sections} from '../domain/planning.mjs';
import {specString} from '../domain/spec-preview.mjs';

function locate(doc, quote, section) {
  const bound=section?doc.headings.find(h=>h.id===section):null;
  if (section && !bound) return null;
  const {start=0,end=doc.text.length}=bound??{};
  const offset=doc.text.indexOf(quote,start);
  if (offset<0 || offset+quote.length>end) return null;
  const other=doc.text.indexOf(quote,offset+1);
  if (other>=0 && other+quote.length<=end) return null;
  const heading=doc.headings.findLast(h=>h.start<=offset && offset+quote.length<=h.end);
  // 锚点内同一句话的前后限定语发生变化时也应提示复核。
  const lineStart=offset?doc.text.lastIndexOf('\n',offset-1)+1:0;
  const lineEnd=doc.text.indexOf('\n',offset+quote.length);
  return {offset,section:heading?.id,title:heading?.title??'全文',
    signature:fingerprint(doc.text.slice(lineStart,lineEnd<0?undefined:lineEnd).trim())};
}

function coveringLock(doc,offset,length) {
  return doc.confirmations.find(lock=>{
    if (lock.id==='all') return true;
    const h=doc.headings.find(h=>h.id===lock.id);
    return h && h.start<=offset && offset+length<=h.end;
  });
}

// 缓存限定在一次请求内。绝不接受由调用方指定的任务或会话。
export function specSources(db,task) {
  const cache=new Map();
  function get(document,revision) {
    requirePlan(typeof document==='string' && Object.hasOwn(task.documents,document),'引用了不存在的规划文稿');
    const d=task.documents[document];
    requirePlan(Number.isSafeInteger(revision) && revision>0 && revision<=d.latest,'引用了不存在的规划轮次');
    const key=document+':'+revision;
    if (!cache.has(key)) {
      const row=db.revision(task.id,document,revision);
      requirePlan(row,'未找到引用的规划版本');
      cache.set(key,{text:row.text,headings:sections(row.text),confirmations:d.confirmations.filter(c=>
        c.revision<=revision && (!c.untilRevision || revision<c.untilRevision))});
    }
    return cache.get(key);
  }
  function resolve(input) {
    onlyFields(input,['document','revision','section','messageId','quote'],'Spec 来源');
    const quote=specString(input.quote,'引用原文',4000);
    if (input.messageId!==undefined) {
      requirePlan(Number.isSafeInteger(input.messageId) && input.document===undefined &&
        input.revision===undefined && input.section===undefined,'请分别提供规划来源或消息来源');
      const m=db.source(task.id,input.messageId);
      requirePlan(m && m.text.includes(quote),'找不到本任务的消息或原句');
      return {messageId:m.seq,role:m.role,quote};
    }
    const {document,revision,section}=input;
    requirePlan(section===undefined || typeof section==='string' && section,'请提供有效的来源章节');
    const doc=get(document,revision), anchor=locate(doc,quote,section);
    requirePlan(anchor,'原文不存在或有多处匹配，请指定当时的章节编号或扩大引用原句');
    const lock=coveringLock(doc,anchor.offset,quote.length);
    return {document,revision,quote,...anchor,...(lock && {confirmation:lock.source})};
  }
  function inspect(ref) {
    if (ref.messageId) return {...ref,confirmed:false};
    const {document,revision,quote,section}=ref;
    const {title:documentTitle,latest}=task.documents[document];
    const current=get(document,latest);
    const target=latest===revision?ref:(section && locate(current,quote,section)) || locate(current,quote);
    const change=!target?'原句已调整或无法唯一定位':target.signature!==ref.signature?'引用所在文字有变化':'';
    const lock=target && !change && coveringLock(current,target.offset,quote.length);
    const withdrawn=ref.confirmation && !lock;
    return {...ref,documentTitle,latest,confirmed:Boolean(lock),
      change:change || (withdrawn?'原定稿已变更':''),
      ...(target && {currentTitle:target.title})};
  }
  return {resolve,inspect};
}
