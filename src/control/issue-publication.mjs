import {communicationThreadId,onlyFields,validateOperationKey} from '../domain/communication.mjs';
import {conflict,requirePlan} from '../domain/planning.mjs';
import {checkRelations,issueIdentity,publicationManifest,publicationView,stepsFor,verifyIssue} from '../domain/issue-publication.mjs';
import {githubPublication} from '../github/issue-publication.mjs';
import {launchDocument} from './launch-documents.mjs';
import {specDocument} from './spec-documents.mjs';

const obsolete=Symbol('publication superseded');
const waitFor=message=>Object.assign(new Error(message),{code:'publication-waiting'});
const reuseOf=m=>m.cards.filter(c=>c.reuse).map(c=>({key:c.key,number:c.reuse}));
const issueStep=(row,key)=>row.steps.find(s=>s.kind==='issue' && s.key===key);

export function publicationService(store,{get,assertLive,remote=githubPublication()}) {
  const db=store.planning,jobs=new Map(),timers=new Map();
  let closing=false;
  function current({task,id,repository,revision},reuse) {
    const t=get(task);
    assertLive(t);
    if (t.phase!=='discussion' || t.repository!==repository) throw conflict('请核对任务状态和目标仓库');
    requirePlan(Number.isSafeInteger(revision),'请选择立项预览轮次');
    return publicationManifest(t,launchDocument(db,t,id,revision),specDocument(db,t,id),reuse);
  }
  function available({repository,task,id},n) {
    const owner=db.issueOwner(repository,n);
    const linked=db.byIssue(repository,n);
    const {threadId}=communicationThreadId(repository,{issue:n});
    const legacy=store.communicationThread(threadId);
    if (owner && (owner.task!==task || owner.document!==id) || linked && linked.id!==task ||
        legacy && !legacy.releasedAt || store.hasDeliveryReservation(threadId))
      throw conflict('#'+n+' 已被其他任务占用');
  }
  function save(row,{authorize=false,claim=[]}={}) {
    store.transaction(()=>{
      const m=row.manifest;
      if (authorize) {
        if (closing) throw obsolete;
        if (current(m,reuseOf(m)).digest!==m.digest) throw conflict('批准内容已变化，停止写入');
        for (const s of row.steps) if (s.number) available(m,s.number);
      }
      for (const n of claim) available(m,n);
      row.updated=Date.now();
      if (!db.savePublication(row)) throw obsolete;
      for (const n of claim) db.claimIssue(m.repository,n,m.task,m.id);
      db.save(db.task(m.task));
    });
    row.version++;
  }

  // 部分复用时先检查已知的归属，避免在发现父级冲突前新建其他工单。
  async function relations(row,final=false) {
    const actual=new Map();
    for (const s of row.steps) if (s.kind==='issue' && s.number)
      actual.set(s.key,await remote.relations(row.manifest.repository,s.number));
    checkRelations(row,actual,final);
  }
  async function inspectReuse(row) {
    const m=row.manifest;
    for (const {key,number} of reuseOf(m)) {
      available(m,number);
      const card=m.cards.find(c=>c.key===key);
      const info=verifyIssue(m.repository,card,await remote.read(m.repository,number),issueStep(row,key));
      Object.assign(issueStep(row,key),info);
    }
    if (reuseOf(m).length) await relations(row);
  }
  function begin(row,s) {
    if (row.pending_op_key || s.status!=='planned') throw conflict('还有写入回执需要核对');
    s.status='pending';
    row.pending_op_key=s.op;
    save(row,{authorize:true});
  }
  function complete(row,s,info) {
    if (s.status==='done') return;
    Object.assign(s,info,{status:'done'});
    if (row.pending_op_key===s.op) row.pending_op_key=null;
    save(row,{claim:info?[info.number]:[]});
  }
  async function ensureIssue(row,card) {
    const {repository}=row.manifest,s=issueStep(row,card.key);
    if (!card.reuse && s.status==='planned') {
      begin(row,s);
      let receipt;
      try { receipt=await remote.create(repository,card); }
      catch (error) {
        if (error.code==='planning-conflict') throw error;
        // 可能已建单，沿持久化标识查找。
      }
      if (receipt) {
        Object.assign(s,issueIdentity(repository,receipt));
        save(row);
      }
    }
    if (!s.number) {
      const matches=await remote.find(repository,card.marker,row.approvedAt);
      if (matches.length!==1) throw waitFor(matches.length?'多个工单含同一发布标识，请人工核对':'尚未找到建单回执，只会回读，不重复建单');
      Object.assign(s,issueIdentity(repository,matches[0]));
      save(row);
    }
    if (row.steps.some(other=>other!==s && other.number===s.number)) throw conflict('多个步骤对应了同一工单');
    const info=verifyIssue(repository,card,await remote.read(repository,s.number),s);
    complete(row,s,info);
  }
  async function ensureEdge(row,s) {
    const {repository}=row.manifest,from=issueStep(row,s.from),to=issueStep(row,s.to);
    const has=()=>remote.has(repository,s,from,to);
    if (!await has()) {
      if (s.status==='done') throw Object.assign(conflict('#'+from.number+' 已核实的关系发生变化'),{
        number:from.number,difference:{field:s.kind==='parent'?'父工单':'阻塞依赖',expected:'#'+to.number,actual:'缺失'}});
      if (s.status==='planned') {
        begin(row,s);
        try { await remote.add(repository,s,from,to); }
        catch (error) {
          if (error.code==='planning-conflict') throw error;
          // 回执不明时以关系回读为准。
        }
      }
      if (!await has()) throw waitFor('#'+from.number+' 的关系尚未核实，不重复写入');
    }
    complete(row,s);
  }
  async function run(task,id) {
    const row=db.publication(task,id);
    if (!row || closing) return;
    try {
      row.status='publishing';
      row.problem=null;
      delete row.difference;
      save(row);
      const m=row.manifest;
      if (row.steps.some(s=>s.status==='planned')) await inspectReuse(row);
      for (const card of m.cards) await ensureIssue(row,card);
      if (m.edges.length) {
        await relations(row);
        for (const s of row.steps) if (s.kind!=='issue') await ensureEdge(row,s);
      }
      for (const card of m.cards) {
        const s=issueStep(row,card.key);
        verifyIssue(m.repository,card,await remote.read(m.repository,s.number),s);
      }
      await relations(row,true);
      row.status='verified';
      row.verifiedAt=Date.now();
      save(row);
    } catch(error) {
      if (error===obsolete) return;
      // 失败后只从最后一次成功提交的检查点继续，绝不能将尚未持久化的写入标为已发。
      const saved=db.publication(task,id);
      if (saved.version!==row.version) return;
      const blocked=error.status===409 || error.status===422;
      saved.status=blocked?'conflict':'waiting';
      if (error.difference) {
        const key=saved.steps.find(s=>s.number===error.number)?.key;
        const ac=saved.manifest.coverage.filter(c=>!key||c.owners.some(o=>o.key===key)).map(c=>c.ac);
        saved.difference={...error.difference,key,ac};
      }
      saved.problem=blocked || error.code==='publication-waiting'?error.message:'暂时无法核实 GitHub 回执，请检查访问权限和网络后重新核对';
      save(saved);
      return !blocked;
    }
  }

  function schedule(task,id,attempt=0) {
    const key=task+'/'+id;
    if (closing || jobs.has(key)) return;
    clearTimeout(timers.get(key));
    timers.delete(key);
    const job=run(task,id).then(waiting=>{
      if (!waiting || closing || attempt>=3) return;
      const timer=setTimeout(()=>schedule(task,id,attempt+1),15_000*2**attempt);
      timer.unref();
      timers.set(key,timer);
    }).catch(error=>{
      if (error!==obsolete) console.error('发布回执保存失败，等待从原操作恢复',task,id);
    }).finally(()=>jobs.delete(key));
    jobs.set(key,job);
  }
  async function publish(task,input,grant) {
    const fields=['action','repository','id','revision','reuse'];
    const {action,id,operationKey,digest}=onlyFields(input,[...fields,'digest','operationKey','confirm'],'工单发布');
    requirePlan(typeof id==='string' && Object.hasOwn(get(task).launches??{},id),'请选择立项预览');
    if (action==='reconcile') {
      onlyFields(input,['action','id','digest'],'回读发布');
      const saved=db.publication(task,id);
      if (!saved || saved.manifest.digest!==digest) throw conflict('请核对原发布记录');
      schedule(task,id);
      return publicationView(db.publication(task,id));
    }
    requirePlan(action==='prepare'||action==='confirm','请选择预检或确认发布');
    if (action==='prepare') onlyFields(input,fields,'发布预检');
    else {
      validateOperationKey(operationKey);
      requirePlan(input.confirm===true && typeof digest==='string','请明确确认本次发布清单');
    }
    const manifest=current({...input,task},input.reuse);
    const row={manifest,steps:stepsFor(manifest),status:'publishing',version:0};
    if (action==='confirm' && manifest.digest!==digest) throw conflict('发布清单已变化，请重新预检');
    const previous=()=>{
      const prior=db.receipt(task,'publish:'+operationKey);
      if (prior && prior.digest!==digest) throw conflict('操作键已用于另一份发布');
      const saved=db.publication(task,id);
      if (saved && (action==='prepare'||saved.manifest.digest!==digest)) throw conflict('本 Spec 已有发布记录，请回读原记录');
      return saved;
    };
    const existing=previous();
    if (existing) return publicationView(existing);
    try { await inspectReuse(row); }
    catch (error) {
      if (error.code==='planning-conflict') throw error;
      throw conflict('无法读取复用工单，请检查仓库、编号和访问权限');
    }
    return store.transaction(()=>{
      const prior=previous();
      if (prior) return publicationView(prior);
      if (current(manifest,input.reuse).digest!==manifest.digest) throw conflict('预览已更新，请重新预检');
      if (action==='prepare') return manifest;
      Object.assign(row,{approvedAt:Date.now(),principal:grant.id,operationKey});
      save(row,{authorize:true,claim:reuseOf(manifest).map(c=>c.number)});
      db.record(task,'publish:'+operationKey,digest,{id});
      // 事务提交之后才可开始任何远端操作。
      queueMicrotask(()=>schedule(task,id));
      return publicationView(row);
    });
  }
  return {
    publish,
    recoverPublications() {
      for (const {task,document} of db.pendingPublications()) schedule(task,document);
    },
    async close() {
      closing=true;
      for (const timer of timers.values()) clearTimeout(timer);
      await Promise.allSettled(jobs.values());
    },
  };
}
