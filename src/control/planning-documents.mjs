import { applyPlanEdit, conflict, fingerprint, portion, range, requirePlan, sections } from '../domain/planning.mjs';
import { onlyFields, validateOperationKey } from '../domain/communication.mjs';

export const initialPlan = () => ({title:'规划设计稿', latest:0, confirmations:[]});

export function planDocument(db, task, name = 'main', revision, includePrevious = false) {
  requirePlan(Object.hasOwn(task.documents,name), '没有这份规划稿');
  const doc = task.documents[name];
  const n = revision ?? doc.latest;
  requirePlan(Number.isSafeInteger(n) && n >= 0 && n <= doc.latest && (n || !doc.latest), '没有这一轮');
  const current = n ? db.revision(task.id,name,n) : {revision:0,text:''};
  requirePlan(current, '没有这一轮');
  return {...current, name, latest:doc.latest,
    confirmations:doc.confirmations.filter(lock => lock.revision <= n && (!lock.untilRevision || n < lock.untilRevision)),
    ...(includePrevious && n > 1 && {previous:db.revision(task.id,name,n-1)?.text}),
    ...(n === doc.latest && doc.preview?.until > Date.now() && {preview:doc.preview.text})};
}

export function planTool(store, id, input) {
  onlyFields(input,['action','operationKey','baseRevision','document','section','sourceMessageId','text',
    'before','edits','revision','preview','confirmationMessageId','changeConfirmationMessageId','outline','messageId'],'规划工具');
  const {action,document:name = 'main',section = 'all',baseRevision,operationKey} = input;
  const db = store.planning;
  return store.transaction(() => {
    const task = db.task(id);
    requirePlan(task && Object.hasOwn(task.documents,name), '任务或规划稿不存在');
    const doc = task.documents[name];
    if (action === 'read' || action === 'history') {
      const current = planDocument(db,task,name,input.revision);
      const messages = db.messages(id);
      return {title:task.title,documents:Object.keys(task.documents),latest:doc.latest,
        revision:current.revision, confirmations:current.confirmations, sources:current.sources,
        messages:messages.slice(-12).map(({seq,role,text}) => ({seq,role,excerpt:text.slice(0,100)})),
        ...(input.messageId && {source:db.source(id,input.messageId)}),
        ...(action === 'history' && {history:Array.from({length:doc.latest},(_,i) => i+1)}),
        ...(input.outline ? {sections:sections(current.text)} : {text:portion(current.text,section)})};
    }
    validateOperationKey(operationKey);
    const digest = fingerprint(JSON.stringify(input));
    const prior = db.receipt(id,operationKey);
    if (prior && prior.digest !== digest) throw conflict('此操作键已用于其他修改');
    if (prior) return prior.result;
    if (baseRevision !== doc.latest) throw conflict('稿件已更新，请按最新轮次重新定位');
    if (doc.preview?.until <= Date.now()) delete doc.preview;
    if (doc.preview && doc.preview.key !== operationKey && action !== 'cancel') {
      throw conflict('有未结束的改稿，请继续原操作或取消预览');
    }
    const original = db.revision(id,name,doc.latest)?.text ?? '';
    const now = Date.now();
    if (action === 'finalize') {
      requirePlan(original && !doc.preview, '请先保存完整稿件');
      const evidence = Number.isSafeInteger(input.confirmationMessageId) && db.source(id,input.confirmationMessageId);
      requirePlan(evidence?.role === 'user', '定稿须引用本任务用户的确认消息');
      const anchor = range(original,section);
      const hash = fingerprint(portion(original,section).trimEnd());
      if (!doc.confirmations.some(x => !x.untilRevision && x.id === section && x.hash === hash)) {
        doc.confirmations.push({id:section,title:anchor.title,revision:doc.latest,hash,at:now,source:evidence.seq});
      }
    } else if (action === 'cancel') {
      delete doc.preview;
    } else {
      const {text, sources} = applyPlanEdit(original,input,seq => db.source(id,seq));
      for (const lock of doc.confirmations) {
        if (lock.untilRevision) continue;
        if ((lock.id === 'all' || sections(text).some(h => h.id === lock.id)) &&
            lock.hash === fingerprint(portion(text,lock.id).trimEnd())) continue;
        const evidence = Number.isSafeInteger(input.changeConfirmationMessageId) && db.source(id,input.changeConfirmationMessageId);
        if (evidence?.role !== 'user' || evidence.seq <= lock.source) {
          throw conflict('修改涉及已定稿的「' + lock.title + '」，请先核对设计变更');
        }
        // 新版回到讨论状态，历史版本保留当时的定稿和后来的变更依据。
        if (!input.preview) Object.assign(lock,{untilRevision:doc.latest+1,changedBy:evidence.seq});
      }
      if (input.preview) {
        doc.preview = {key:operationKey,text,until:now + 300_000};
        db.save(task);
        return {preview:true,revision:doc.latest};
      }
      delete doc.preview;
      if (text !== original) db.append(id,name,++doc.latest,text,{sources,at:now,operationKey});
    }
    const result = {document:name,revision:doc.latest,action,operationKey};
    db.record(id,operationKey,digest,result);
    db.save(task);
    return result;
  });
}
