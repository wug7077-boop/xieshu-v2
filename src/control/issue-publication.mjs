import {communicationThreadId,onlyFields,validateOperationKey} from '../domain/communication.mjs';
import {conflict,requirePlan} from '../domain/planning.mjs';
import {checkRelations,issueIdentity,publicationManifest,publicationView,stepsFor,verifyIssue} from '../domain/issue-publication.mjs';
import {githubPublication} from '../github/issue-publication.mjs';
import {launchDocument} from './launch-documents.mjs';
import {specDocument} from './spec-documents.mjs';
import {permits,threadBusinessContext} from './communication-access.mjs';

const obsolete=Symbol('publication superseded');
const approvalWindow=24*60*60*1000;
const waitFor=message=>Object.assign(new Error(message),{code:'publication-waiting'});
const reuseOf=m=>m.cards.filter(c=>c.reuse).map(c=>({key:c.key,number:c.reuse}));
const issueStep=(row,key)=>row.steps.find(s=>s.kind==='issue' && s.key===key);

// 新发布和从入口找回共用同一占用判断，避免已登记工单绕过在途检查。
export function issueOccupied(store,repository,number) {
  const {threadId}=communicationThreadId(repository,{issue:number});
  return store.communicationThreads(repository).some(t=>t.issue===number && !t.releasedAt &&
    threadBusinessContext(store,t).businessType!=='acceptance') ||
    store.hasDeliveryReservation(threadId) ||
    store.orchestrator.listRuns({repository,issueNumber:number,status:['queued','running','waiting','cancelling'],limit:1}).length>0;
}

export function publicationService(store,{get,assertLive,remote=githubPublication()}) {
  const db=store.planning,jobs=new Map(),timers=new Map();
  let closing=false;
  async function checkTarget(m) {
    const info=await remote.repository(m.repository);
    if (!Number.isSafeInteger(m.repositoryId) || info?.id!==m.repositoryId || info.full_name?.toLowerCase()!==m.repository.toLowerCase() ||
        info.archived || info.disabled || info.has_issues===false) throw conflict('GitHub 仓库身份已变化或工单已停用');
  }
  function current({task,id,repository,revision},reuse) {
    const t=get(task);
    assertLive(t);
    if (t.phase!=='discussion' || t.repository!==repository) throw conflict('请核对任务状态和目标仓库');
    requirePlan(Number.isSafeInteger(revision),'请选择立项预览轮次');
    const project=store.get(repository);
    if (project.state!=='active' || !Number.isSafeInteger(project.repositoryId) || project.repositoryId<1)
      throw conflict('请先核对已启用项目的 GitHub 仓库身份');
    return publicationManifest({...t,repositoryId:project.repositoryId},
      launchDocument(db,t,id,revision),specDocument(db,t,id),reuse);
  }
  function available({repository,task,id},n) {
    const owner=db.issueOwner(repository,n);
    const linked=db.byIssue(repository,n);
    if (owner && (owner.task!==task || owner.document!==id) || linked && linked.id!==task ||
        issueOccupied(store,repository,n))
      throw conflict('#'+n+' 已被其他任务占用');
  }
  function save(row,{authorize=false,claim=[]}={}) {
    store.transaction(()=>{
      const m=row.manifest;
      if (authorize) {
        if (closing) throw obsolete;
        const principal=store.communicationPrincipal(row.principal);
        if (current(m,reuseOf(m)).digest!==m.digest) throw conflict('批准内容已变化，停止写入');
        if (!['workbench','operator'].includes(principal?.role) || !permits(principal,m.repository) ||
            !(row.expiresAt>Date.now()))
          throw Object.assign(conflict('发布授权已失效，剩余写入需要重新批准'),{renewable:true});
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
  async function relations(row,final=false,report) {
    const actual=new Map();
    for (const s of row.steps) if (s.kind==='issue' && s.number)
      actual.set(s.key,await remote.relations(row.manifest.repository,s.number));
    checkRelations(row,actual,final,report);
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
  async function writeOnce(row,s,write) {
    if (row.pending_op_key || s.status!=='planned') throw conflict('还有写入回执需要核对');
    await checkTarget(row.manifest);
    s.status='pending';
    row.pending_op_key=s.op;
    save(row,{authorize:true});
    try { return await write(); }
    catch (error) {
      if (error.code==='planning-conflict') throw error;
      // 回执不明，调用方只能核对已保存的标识或关系。
    }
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
      const receipt=await writeOnce(row,s,()=>remote.create(repository,card));
      if (receipt) {
        Object.assign(s,issueIdentity(repository,receipt));
        save(row);
      }
    }
    let target=s;
    if (!s.number) {
      const matches=await remote.find(repository,card.marker,row.approvedAt);
      if (matches.length!==1) throw waitFor(matches.length?'多个工单含同一发布标识，请人工核对':'尚未找到建单回执，只会回读，不重复建单');
      // 搜索结果只是线索。单条回读中断后仍要重新判断标识是否唯一。
      target=issueIdentity(repository,matches[0]);
    }
    if (row.steps.some(other=>other!==s && other.number===target.number)) throw conflict('多个步骤对应了同一工单');
    const info=verifyIssue(repository,card,await remote.read(repository,target.number),target);
    complete(row,s,info);
  }
  async function ensureEdge(row,s) {
    const {repository}=row.manifest,from=issueStep(row,s.from),to=issueStep(row,s.to);
    const has=()=>remote.has(repository,s,from,to);
    if (!await has()) {
      if (s.status==='done') throw Object.assign(conflict('#'+from.number+' 已核实的关系发生变化'),{
        number:from.number,difference:{field:s.kind==='parent'?'父工单':'阻塞依赖',expected:'#'+to.number,actual:'缺失'}});
      if (s.status==='planned') {
        await writeOnce(row,s,()=>remote.add(repository,s,from,to));
      }
      if (!await has()) throw waitFor('#'+from.number+' 的关系尚未核实，不重复写入');
    }
    complete(row,s);
  }
  async function resume(row) {
    const m=row.manifest;
    if (row.steps.some(s=>s.status==='planned')) await inspectReuse(row);
    let recovering=row.steps.some(s=>s.kind==='issue' && s.status!=='planned');
    for (const card of m.cards) {
      if (recovering && !card.reuse && issueStep(row,card.key).status==='planned') {
        await relations(row);
        recovering=false;
      }
      await ensureIssue(row,card);
    }
    if (m.edges.length) {
      await relations(row);
      for (const s of row.steps) if (s.kind!=='issue') await ensureEdge(row,s);
    }
  }
  function describe(row,error) {
    const key=row.steps.find(s=>s.number===error.number)?.key;
    const ac=row.manifest.coverage.filter(c=>!key||c.owners.some(o=>o.key===key)).map(c=>c.ac);
    return {...error.difference,number:error.number,key,ac};
  }
  // 核对旧冲突时会先转入 publishing，断网时又会转为 waiting。
  // 在完整核实之前，入口仍须另行回读仓库和工单身份。
  function beginPublishing(row) {
    if (row.status==='conflict') row.recheckIdentity=true;
    row.status='publishing';
    row.problem=null;
    delete row.renewable;
  }
  async function run(task,id) {
    const row=db.publication(task,id);
    if (!row || closing) return;
    try {
      beginPublishing(row);
      save(row);
      const m=row.manifest;
      // 早期已核实记录未保存仓库 ID，仅允许按当前登记身份回读，不能据此新增写入。
      await checkTarget({...m,repositoryId:m.repositoryId??store.get(m.repository)?.repositoryId});
      if (row.steps.some(s=>s.status!=='done')) await resume(row);
      const changes=[];
      for (const card of m.cards) {
        const s=issueStep(row,card.key);
        try { verifyIssue(m.repository,card,await remote.read(m.repository,s.number),s); }
        catch (error) {
          if (!error.difference) throw error;
          changes.push(error);
        }
      }
      await relations(row,true,error=>changes.push(error));
      if (changes.length) {
        row.status='conflict';
        row.problem=changes.length===1?changes[0].message:changes.length+' 处工单或关系差异待核对';
        row.differences=changes.map(e=>describe(row,e));
        row.difference=row.differences[0];
        save(row);
        return;
      }
      delete row.difference;
      delete row.differences;
      delete row.recheckIdentity;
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
      if (error.renewable) saved.renewable=true;
      if (error.difference) {
        saved.difference=describe(saved,error);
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
    if (!remote) throw conflict('当前环境未配置工单发布适配器');
    const fields=['action','repository','id','revision','reuse','renew'];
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
      const prior=action==='confirm' && db.receipt(task,'publish:'+operationKey);
      if (prior && prior.digest!==digest) throw conflict('操作键已用于另一份发布');
      const saved=db.publication(task,id);
      if (prior && saved?.manifest.digest===digest) return saved;
      if (input.renew!==undefined) {
        if (!saved?.renewable || saved.version!==input.renew || saved.manifest.digest!==manifest.digest)
          throw conflict('请回读需要重新批准的原发布记录');
        return;
      }
      if (saved && (action==='prepare'||saved.manifest.digest!==digest)) throw conflict('本 Spec 已有发布记录，请回读原记录');
      if (saved && !prior) db.record(task,'publish:'+operationKey,digest,{id});
      return saved;
    };
    const existing=store.transaction(previous);
    if (existing) return publicationView(existing);
    try {
      await checkTarget(manifest);
      if (input.renew===undefined) await inspectReuse(row);
    }
    catch (error) {
      if (error.code==='planning-conflict') throw error;
      throw conflict('无法核对目标仓库或复用工单，请检查编号和访问权限');
    }
    return store.transaction(()=>{
      const prior=previous();
      if (prior) return publicationView(prior);
      if (current(manifest,input.reuse).digest!==manifest.digest) throw conflict('预览已更新，请重新预检');
      if (action==='prepare') return manifest;
      const record=input.renew===undefined?row:db.publication(task,id);
      const at=Date.now();
      if (record!==row) {
        (record.previousApprovals??=[]).push({principal:record.principal,operationKey:record.operationKey,
          approvedAt:record.approvedAt,expiresAt:record.expiresAt});
      }
      beginPublishing(record);
      Object.assign(record,{approvedAt:at,expiresAt:at+approvalWindow,principal:grant.id,operationKey});
      save(record,{authorize:true,claim:reuseOf(manifest).map(c=>c.number)});
      db.record(task,'publish:'+operationKey,digest,{id});
      // 事务提交之后才可开始任何远端操作。
      queueMicrotask(()=>schedule(task,id));
      return publicationView(record);
    });
  }
  return {
    publish,
    recoverPublications() {
      if (!remote) return;
      for (const {task,document} of db.pendingPublications()) schedule(task,document);
    },
    async close() {
      closing=true;
      for (const timer of timers.values()) clearTimeout(timer);
      await Promise.allSettled(jobs.values());
    },
  };
}
