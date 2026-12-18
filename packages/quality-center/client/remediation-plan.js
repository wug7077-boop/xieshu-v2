import {auditProject,keyOf} from './governance.js';
import {sameRepository,isEarlier,roundKind,selectQualityRuns} from './projection.js';
import {businessProtection} from './impact.js';

export const routes = {
  repair:'排查失败', coverage:'补充测试', evidence:'补采证据', mapping:'整理登记', confirm:'负责人确认',
};
const routeOrder = Object.keys(routes);
const active = row => row.state !== 'resolved';
const pending = task => !['completed','failed','cancelled'].includes(task.status);
const byId = items => new Map((items ?? []).map(item=>[item.id,item]));
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);

function classifier(row,audit) {
  const hosts = new Map();
  for (const a of audit.assemblies) for (const m of a.members) {
    const missing = m.status === 'unknown';
    hosts.set(keyOf('evidence',a.id,m.componentId),{
      route:missing?'evidence':'repair', scope:a.host, title:(missing?'补采宿主加载证据':'排查宿主加载异常')+' · '+a.host,
    });
  }
  const failed = new Set(row.files?.flatMap(file=>file.results.filter(t=>t.status==='fail')
    .map(t=>keyOf('test',t.id))));
  const contracts = new Map();
  for (const {id,consumers,providerId} of row.catalog.contracts ?? []) {
    for (const member of [providerId,...consumers.map(c=>c.componentId)].filter(Boolean)) {
      contracts.set(keyOf('coverage',id,member),id);
    }
  }
  return f=>{
    if (hosts.has(f.id)) return hosts.get(f.id);
    if (contracts.has(f.id)) {
      const scope=contracts.get(f.id);
      return {route:'coverage',scope,title:'补充接口验证 · '+scope};
    }
    if (f.id.startsWith('test.')) {
      const bad=failed.has(f.id);
      return {route:bad?'repair':'evidence',scope:f.subject,title:(bad?'排查测试失败':'补充测试回执')+' · '+f.subject};
    }
    if (/^(unmapped|recovery)\./.test(f.id)) return {route:'coverage',scope:f.subject,title:'补充行为验证 · '+f.subject};
    if (/^candidate\./.test(f.id)) return {route:'mapping',scope:'components',title:'核对组件候选与源码归属'};
    if (f.id.startsWith('inventory.')) return {route:'mapping',scope:f.category,title:'核对'+(f.category==='tests'?'测试登记范围':'源码登记范围')};
    if (f.category==='baseline' || /^(responsibility\.|setting\.|empty\.|missing\.rules|checkout$|partial\.)/.test(f.id)) {
      return {route:'confirm',scope:f.id,title:f.message};
    }
    return {route:'mapping',scope:f.subject,title:f.message};
  };
}

// Grouping is a suggestion. Retain each original key and never combine two owners or tickets.
export function remediationPlan(row,previous) {
  return groupedPlan(row,auditProject(row,previous),previous);
}

// The portfolio already has the audit for each mainline. Reuse it for counts
// without evaluating every historical task on the cross-project landing page.
export function remediationSummary(row,audit,history) {
  const tasks=history?.tasks?.filter(t=>sameRepository(t.repository,row.catalog.repository))??[];
  const affected=history?.invalidRepositories;
  const invalid=history?.invalid && (!affected?.length || affected.includes(row.catalog.repository.toLowerCase()));
  return {groups:groupedPlan(row,audit).groups.length,active:tasks.filter(pending).length,
    partial:Boolean(history?.truncated || invalid),checkedAt:history?.checkedAt};
}

function groupedPlan(row,audit,previous) {
  const classify=classifier(row,audit);
  const expectations=new Map(row.catalog.behaviors.map(b=>[keyOf('unmapped',b.id),b]));
  const grouped=new Map();
  const groups=[];
  const items=audit.findings.filter(active).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  for (const f of items) {
    const {route,scope,title}=classify(f);
    const key=JSON.stringify([route,title,scope,f.owner,f.ticket]);
    let group=grouped.get(key);
    if (!group || group.findings.length===64) {
      group={id:f.id,route,title,owner:f.owner,ticket:f.ticket,
        canDeliver:['repair','coverage','mapping'].includes(route),findings:[]};
      grouped.set(key,group);
      groups.push(group);
    }
    const behavior=expectations.get(f.id);
    group.findings.push(behavior ? {...f,behavior:{
      feature:behavior.feature,expect:behavior.expect,componentIds:behavior.componentIds,
    }} : f);
  }
  groups.sort((a,b)=>routeOrder.indexOf(a.route)-routeOrder.indexOf(b.route));
  const {runId,headSha,catalogDigest}=row;
  return {repository:row.catalog.repository,runId,headSha,catalogDigest,branch:row.round?.branch,
    previousRunId:previous?.runId,total:items.length,groups,warnings:audit.scope.warnings};
}

export function taskDraft(plan,groupId) {
  const group=plan.groups.find(g=>g.id===groupId);
  if (!group) return null;
  const {repository,runId,headSha,catalogDigest,branch}=plan;
  const {title,findings,owner,ticket,route}=group;
  const items=findings.map(({id,message,subject,action,behavior})=>({id,message,subject,action,...(behavior && {behavior})}));
  const target='核实「'+title+'」涉及的 '+items.length+' 项发现。';
  const scope=items.map(i=>{
    const b=i.behavior;
    const detail=b ? '　'+b.feature+' · '+b.componentIds.join('、')+'　预期为 '+b.expect : '';
    return '- '+i.id+'　'+i.subject+'　'+i.message+detail.replace(/[\r\n\u2028\u2029]+/g,' ');
  }).join('\n');
  const source=[repository,branch,headSha,'质量轮次 '+runId,'清单 '+catalogDigest].join(' · ');
  const brief=[target,source,scope,'建议步骤',...[...new Set(items.map(i=>i.action))]].join('\n');
  const issueBody=['## 目标',target,source,'## 范围','### 纳入',scope,'### 排除',
    '不降低原有断言、不移除用例、不缩小扫描范围，不修改独立业务保护约定或批准豁免。',
    '## 验收条件','- AC1 - 逐项记录复现依据、处理结果和对应复测用例。',
    '- AC2 - 保留原有保护，核对通过的候选和合并后远程主线的实际回执。'].join('\n');
  return {schemaVersion:1,mode:'remediation-task',requiresConfirmation:true,repository,runId,headSha,
    catalogDigest,branch,groupId,title,route,owner,ticket,items,brief,issueBody,canDeliver:group.canDeliver};
}

function passed(snapshot,{wholeFiles=false}={}) {
  return new Set((snapshot.files??[]).filter(f=>f.success &&
    (!wholeFiles || (f.wholeFile===true && f.results.every(t=>t.status==='pass'))))
    .flatMap(f=>f.results.filter(t=>t.status==='pass').map(t=>t.id)));
}

// A filtered CI run is not a file inventory.
export function mainlineCaseGap(row, audit, candidate, candidateAudit) {
  const ambiguous = new Set(row.governance?.scan?.testSelectors?.files.flatMap(f => f.ambiguous));
  const dynamic = new Set(audit.scope.incompleteEvidence ? audit.scope.dynamicFiles : []);
  if (candidate) {
    const retained = new Set(candidateAudit.scope.retainedDynamicFiles);
    const counts = new Map(row.files.filter(f => f.wholeFile).map(f => [f.file, f.enumerated]));
    for (const f of candidate.files) {
      if (!f.wholeFile || !f.success || f.enumerated === undefined) continue;
      const count = counts.get(f.file);
      if (count === undefined ? retained.has(f.file) : f.enumerated > count) dynamic.add(f.file);
    }
  }
  return item => ambiguous.has(item.id) ? '静态选择器无法唯一定位用例 ' + item.id
    : dynamic.has(item.file) ? '动态用例范围未完整复核：' + item.file : null;
}

// Audit disappearance alone does not establish that a repaired test actually ran.
export function findingChecks(ids,source,row,audit,caseGap) {
  if (!ids.length) return [];
  audit ??= auditProject(row,source);
  const before=byId(source.catalog.cases);
  const {cases,behaviors,contracts=[]}=row.catalog;
  const findings=byId(audit.findings);
  const ok=passed(row,{wholeFiles:true});
  const gap=roundKind(row)==='mainline' ? caseGap ?? mainlineCaseGap(row,audit) : null;
  const failed=new Set((row.files??[]).flatMap(f=>f.results.filter(t=>t.status==='fail').map(t=>t.id)));
  const mapped=predicate=>{
    const selected=new Set(behaviors.filter(predicate).map(b=>b.id));
    return cases.filter(c=>c.behaviorIds.some(b=>selected.has(b)));
  };
  return ids.map(id=>{
    const item=findings.get(id);
    const check=(status,detail)=>({kind:'finding',id,status,detail});
    const incomplete=()=>check('incomplete','缺少原问题对照、身份或整文件通过证据（wholeFile）');
    const failure=()=>check('failed','原问题仍在或复测失败');
    const prefix=id.split('.')[0];
    let required;
    if (['test','ambiguous','unconfirmed'].includes(prefix)) {
      required=cases.filter(c=>keyOf(prefix,c.id)===id);
    } else if (prefix==='coverage') {
      const matches=new Set();
      for (const contract of contracts) {
        for (const member of [contract.providerId,...contract.consumers.map(c=>c.componentId)].filter(Boolean)) {
          if (keyOf(prefix,contract.id,member)===id) matches.add(contract.id);
        }
      }
      required=mapped(b=>b.interfaces.some(contract=>matches.has(contract) &&
        b.componentIds.some(member=>keyOf(prefix,contract,member)===id)));
    } else if (prefix==='unmapped') {
      required=mapped(b=>keyOf(prefix,b.id)===id);
    } else if (prefix==='recovery') {
      required=mapped(b=>b.variant==='recovery' && b.componentIds.includes(item?.subject));
    } else if (/^inventory\.(tests|selectors)$/.test(id)) {
      required=cases.filter(c=>!before.has(c.id));
    } else if (id==='inventory.dynamic') {
      const files=auditProject(source).scope.dynamicFiles;
      if (files.some(file=>!cases.some(c=>c.file===file))) return incomplete();
      required=cases.filter(c=>files.includes(c.file));
    } else if (prefix==='evidence') {
      const observation=row.governance?.observations?.find(o=>keyOf(prefix,o.assemblyId,o.componentId)===id);
      if (['failed','unloaded'].includes(observation?.status)) return failure();
      if (observation?.status!=='loaded') return incomplete();
    }
    if (required) {
      if (!required.length) {
        if (['unmapped','coverage','recovery'].includes(prefix) && item && active(item)) return failure();
        return check('missing','当前主线缺少该发现对应的原用例或映射');
      }
      for (const c of required) {
        const old=before.get(c.id);
        if (old && (old.file!==c.file || old.name!==c.name || old.level!==c.level ||
            !old.behaviorIds.every(b=>c.behaviorIds.includes(b)))) return incomplete();
      }
      if (required.some(c=>failed.has(c.id))) return failure();
      const missing=gap && required.map(gap).find(Boolean);
      if (missing) return check('incomplete',missing);
      if (required.some(c=>!ok.has(c.id))) return incomplete();
    }
    if (!item) return incomplete();
    if (item.state==='resolved') return check('passed','原问题已逐项核实解决');
    return required || item.category==='tests' || item.category==='runtime' ? incomplete() : failure();
  });
}

export function protectionChanged(source,row) {
  const before=source.catalog,after=row.catalog;
  const retains=(a=[],b=[])=>a.every(item=>b.includes(item));
  const lost=(name,kept)=>{
    const current=byId(after[name]);
    return (before[name]??[]).some(item=>!current.has(item.id) || !kept(item,current.get(item.id)));
  };
  const now=passed(row);
  if ([...passed(source)].some(id=>!now.has(id))) return true;
  const loaded=snapshot=>new Set((snapshot.governance?.observations??[])
    .filter(o=>o.status==='loaded').map(o=>keyOf('evidence',o.assemblyId,o.componentId)));
  const activeMembers=loaded(row);
  if ([...loaded(source)].some(id=>!activeMembers.has(id))) return true;
  if (lost('cases',(a,b)=>a.level===b.level && a.name===b.name && a.file===b.file && retains(a.behaviorIds,b.behaviorIds)) ||
      lost('behaviors',(a,b)=>a.expect===b.expect && a.feature===b.feature && a.version===b.version &&
        a.variant===b.variant && (!a.defect || a.defect===b.defect) && retains(a.componentIds,b.componentIds) && retains(a.interfaces,b.interfaces)) ||
      lost('components',(a,b)=>a.type===b.type && retains(a.paths,b.paths) && retains(a.dependsOn,b.dependsOn)) ||
      lost('assemblies',(a,b)=>a.host===b.host && a.profile===b.profile && retains(a.componentIds,b.componentIds) && retains(a.paths,b.paths)) ||
      lost('contracts',(a,b)=>retains(a.paths,b.paths) && (!a.providerId || a.providerId===b.providerId) && a.consumers.every(c=>
        b.consumers.some(d=>c.componentId===d.componentId && (c.optional || !d.optional))))) return true;
  if (before.quality?.baseline && before.quality.baseline!==after.quality?.baseline) return true;
  return !retains(before.quality?.rules,after.quality?.rules) || !retains(before.quality?.templates,after.quality?.templates);
}

function verifyTask(task,current,runs,records,cache) {
  let checks;
  const result=(status,reason)=>({status,reason,checks,runId:current?.runId,headSha:current?.headSha});
  if (task.action==='analyze') return result('analysis','只读调查不构成修复或验收。');
  if (task.status!=='completed') return result('pending',pending(task)?'等待交付。':'交付未完成。');
  if (!task.mergeSha || !task.pr || !task.sha || !task.issue) return result('review','合入记录不完整。');
  const source=runs.find(row=>row.runId===task.sourceRunId);
  if (!source || source.headSha!==task.headSha || source.catalogDigest!==task.catalogDigest || source.dirty || source.checkoutChanged ||
      source.round?.branch!==task.branch || roundKind(source)!=='mainline') return result('review','发起轮次缺失或身份不符。');
  if (!current || current.round.branch!==task.branch || !isEarlier(current,source) || !task.finishedAt ||
      current.startedAt<=task.finishedAt) return result('waiting','等待合入后同分支主线的完整复测。');
  if (current.headSha!==task.mergeSha && task.ancestorOf!==current.headSha) {
    return result('waiting','未证实当前主线包含合入提交，请更新可信检出再核对。');
  }
  if (!cache.has(source.runId)) {
    const original=remediationPlan(source);
    const audit=auditProject(current,source);
    const level=businessProtection(current,records.businessBaselines,source,{shadows:records.shadows});
    const weak=audit.scope.warnings.length || !source.governance?.scan?.testSelectors ||
      !current.governance?.scan?.testSelectors || source.governance.scan.truncated || source.governance.scan.testSelectors.truncated ||
      protectionChanged(source,current) || level.summary.regressed || level.summary.failed;
    cache.set(source.runId,{original,audit,weak});
  }
  const {original,audit,weak}=cache.get(source.runId);
  const group=original.groups.find(g=>g.id===task.groupId);
  if (!group?.canDeliver || !same(task.findingIds,group.findings.map(i=>i.id))) return result('review','原问题组或办理范围不符。');
  checks=findingChecks(task.findingIds,source,current,audit);
  const remaining=checks.filter(c=>c.status==='failed');
  if (remaining.length) return result('reopened','仍有 '+remaining.length+' 项未解决或再次出现。');
  if (weak || checks.some(c=>c.status!=='passed')) {
    return result('review','检查范围、保护或逐项复测依据不足，需独立核对。');
  }
  return result('verified','同仓主线已覆盖合入提交，原问题逐项复核通过。');
}

// Always select the verified head again. A historical pair selected for browsing cannot authorize work.
export function remediationEvidence(records,repository) {
  const {current,prior,runs,status}=selectQualityRuns(records,repository);
  const plan=current ? remediationPlan(current,prior) : {repository,groups:[],total:0,warnings:[]};
  const history=records.remediation;
  const cache=new Map();
  const tasks=(history?.tasks??[]).filter(task=>sameRepository(task.repository,repository)).map(task=>({
    ...task,verification:verifyTask(task,current,runs,records,cache),
  }));
  // A ticket may outlive a fix. Tracking is independent from disappearance and recurrence.
  const unseen=new Set(plan.groups.flatMap(g=>g.findings.map(f=>f.id)));
  if (prior) for (const {id} of auditProject(prior).findings) unseen.delete(id);
  const recurring=new Set();
  if (prior) for (const row of runs) {
    if (!unseen.size) break;
    if (roundKind(row)!=='mainline' || row.round.branch!==prior.round.branch || row.dirty || row.checkoutChanged || !isEarlier(prior,row)) continue;
    for (const {id} of auditProject(row).findings) if (unseen.delete(id)) recurring.add(id);
  }
  for (const group of plan.groups) {
    for (const f of group.findings) if (recurring.has(f.id)) f.recurring=true;
    const keys=new Set(group.findings.map(f=>f.id));
    group.related=tasks.filter(task=>task.findingIds.some(id=>keys.has(id))).map(t=>t.taskId);
  }
  return {...plan,status,tasks,checkedAt:history?.checkedAt,invalid:history?.invalid &&
    (!history.invalidRepositories?.length || history.invalidRepositories.includes(repository.toLowerCase())),truncated:history?.truncated};
}
