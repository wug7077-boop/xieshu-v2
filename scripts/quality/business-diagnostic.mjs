import {normalizeBusinessBaseline} from '@xieshu-v2/quality-center/records';

// Only for checks just measured and adjudicated by business-experiment.
// A fault in an isolated copy is never a project run or a release decision.
export function businessDiagnostic(raw,check) {
  const {repository,version,digest,features,cases} = normalizeBusinessBaseline(raw);
  const context = {scope:'isolated-injection',repository,version,digest};
  const selected = cases.find(row=>row.id === check.caseId && row.file === check.file && row.name === check.name);
  const matched = features.filter(feature=>feature.requirements.some(req=>req.behaviorId === check.behaviorId &&
    req.componentIds.includes(check.componentId) && req.caseIds.includes(check.caseId)));
  if (!selected || !matched.length || check.verdict !== 'reproduced' || check.control?.status !== 'passed' ||
      check.trigger?.status !== 'detected' || check.restored?.status !== 'passed') {
    return {...context,risk:'unknown',features:[],retestIds:[]};
  }
  return {...context,risk:'high',assertionEscaped:check.weak?.status === 'survived',
    features:matched.map(({id,title,priority,impact,requirements})=>{
      const {expect,componentIds,interfaces} = requirements.find(r=>r.behaviorId === check.behaviorId);
      return {id,title,priority,impact,expect,componentIds,interfaces};
    }),
    retestIds:[...new Set([selected.id,...matched.flatMap(f=>f.requirements.flatMap(r=>r.caseIds))])]};
}
