import {conflict, requirePlan} from '../domain/planning.mjs';
import {issueIdentity,verifyIssue} from '../domain/issue-publication.mjs';
import {threadBusinessContext} from './communication-access.mjs';

const pendingStep=p=>p.steps.find(s=>s.op===p.pending_op_key);
const unknown=p=>!pendingStep(p).number;
const pendingCard=p=>p.manifest.cards.find(c=>c.op===p.pending_op_key);
const unresolved=()=>conflict('工单身份或发布归属待核对，请从原任务的发布记录核对，未重复登记');

// 旧清单没有仓库数字身份。未收到编号的写入只有隐藏标识。两者在事务外只读核查。
// 完成网络操作后仍要回到登记事务，重查权限、当前归属和未完成操作。
export function inspectEntry(store,repository,intent,remote) {
  if (!intent.numbers.length) return;
  const db=store.planning;
  const lost=db.pendingIssueWrites(repository).filter(unknown);
  const needed=intent.numbers.filter(n=>{
    const owner=db.issueOwner(repository,n);
    return owner ? !db.publication(owner.task,owner.document)?.manifest.repositoryId :
      lost.length && !db.byIssue(repository,n);
  });
  if (needed.length) return readIdentities(repository,needed,remote,lost);
}

async function readIdentities(repository,numbers,remote,lost) {
  try {
    const repo=await remote.repository(repository);
    if (repo.full_name.toLowerCase()!==repository) throw unresolved();
    const issues=new Map();
    for (const n of numbers) {
      const issue=await remote.read(repository,n);
      const info=issueIdentity(repository,issue,n);
      info.createdAt=Date.parse(issue.created_at);
      for (const row of lost) {
        const card=pendingCard(row);
        if (!card?.marker || !issue.body?.includes(card.marker)) continue;
        const matches=await remote.find(repository,card.marker,row.approvedAt);
        if (matches.length!==1 || matches[0].id!==info.id) throw unresolved();
        verifyIssue(repository,card,issue,info);
        info.op=card.op;
      }
      issues.set(n,info);
    }
    return {repositoryId:repo.id,issues,checked:new Set(lost.map(p=>p.pending_op_key))};
  } catch {
    throw unresolved();
  }
}

function publicationTarget(db,repository,repoId,number,owner,pub,evidence) {
  const m=pub?.manifest;
  const row=db.task(owner.task);
  const proof=evidence?.issues.get(number);
  // 复用工单在批准时已预留，但此时步骤可能还没有编号。未核实的编号只能引导核对。
  const card=m?.cards.find(c=>c.reuse===number || (proof?.op && proof.op===c.op));
  const step=pub?.steps.find(s=>s.kind==='issue' && (s.number===number || s.op===card?.op));
  if (row?.repository!==repository || m?.repository!==repository || !step ||
      m.task!==row.id || m.id!==owner.document || !row.launches?.[m.id] ||
      !Number.isSafeInteger(repoId) || repoId<1 || (m.repositoryId??evidence?.repositoryId)!==repoId ||
      (step.status==='done' && (!step.id || step.number!==number)) ||
      (!m.repositoryId && (!step.id || proof?.id!==step.id))) throw unresolved();
  return {row,number,location:{document:'launch/'+owner.document,revision:m.revision,number,status:step.status}};
}

function target(store,communication,repository,number,evidence,pending) {
  const db=store.planning;
  const direct=db.byIssue(repository,number);
  const owner=db.issueOwner(repository,number);
  const {threadId}=communication.resolveSubject({repository,issue:number});
  const old=store.communicationThread(threadId);
  const legacy=old && !old.releasedAt;
  const proof=evidence?.issues.get(number);
  const inFlight=pending.filter(p=>pendingStep(p).number===number || p.pending_op_key===proof?.op);
  if (inFlight.length>1) throw unresolved();
  const pub=owner?db.publication(owner.task,owner.document):inFlight[0];
  if (owner && (!pub || (inFlight.length && inFlight[0].manifest.digest!==pub.manifest.digest))) throw unresolved();
  if (pub) {
    if (legacy || (direct && direct.id!==pub.manifest.task)) throw unresolved();
    const source=owner??{task:pub.manifest.task,document:pub.manifest.id};
    return publicationTarget(db,repository,store.get(repository)?.repositoryId,number,source,pub,evidence);
  }
  if (direct) {
    if (legacy || direct.repository!==repository) throw unresolved();
    return {row:direct,number};
  }
  if (legacy) return {legacy:true,threadId,repository,number};
  // 回执和正文标识都可能丢失。除非工单早于首次批准，否则不能排除是本次建单。
  for (const p of pending.filter(unknown)) {
    const approved=p.previousApprovals?.[0]?.approvedAt??p.approvedAt;
    if (!proof || !evidence.checked.has(p.pending_op_key) ||
        evidence.repositoryId!==store.get(repository)?.repositoryId ||
        !(proof.createdAt<Math.floor(approved/1000)*1000)) throw unresolved();
  }
  const bound=store.communicationThreads(repository).some(t=>t.issue===number && !t.releasedAt &&
    threadBusinessContext(store,t).businessType!=='acceptance');
  if (bound || store.hasDeliveryReservation(threadId) ||
      store.orchestrator.listRuns({repository,issueNumber:number,status:['queued','running','waiting','cancelling'],limit:1}).length)
    throw conflict('该工单已有其他在途任务，请先核对原任务');
  return {number};
}

export function resolveEntry(store,communication,repository,intent,choice,evidence) {
  if (!intent.numbers.length) {
    requirePlan(choice===undefined,'请先选择工单');
    return {};
  }
  const pending=store.planning.pendingIssueWrites(repository);
  const matches=intent.numbers.map(n=>target(store,communication,repository,n,evidence,pending));
  const groups=new Map();
  for (const m of matches) {
    if (!m.row && !m.legacy) continue;
    const id=m.row?.id??m.threadId;
    if (!groups.has(id)) groups.set(id,{id,title:m.row?.title??'历史会话',numbers:[],legacy:!!m.legacy});
    groups.get(id).numbers.push(m.number);
  }
  let match=matches[0];
  const ask=intent.kind!=='locate';
  const ambiguous=intent.kind==='choose' || (ask && match.legacy) ||
    (matches.length>1 && (groups.size!==1 || matches.some(m=>!m.row)));
  if (ambiguous) {
    const allowNew=intent.kind==='choose';
    if (choice===undefined) return {repository,choices:[...groups.values()],allowNew,ask};
    if (choice==='new' && allowNew) return {};
    requirePlan(groups.has(choice),'请重新核对目标任务');
    match=matches.find(m=>(m.row?.id??m.threadId)===choice);
  } else requirePlan(choice===undefined,'当前工单归属已变化，请重新核对');
  if (match.legacy) return match;
  if (!match.row) return {issue:match.number};
  if (ask && matches.some(m=>m.location && m.location.status!=='done')) throw unresolved();
  return {...match,ask};
}
