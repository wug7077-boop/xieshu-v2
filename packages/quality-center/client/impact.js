import {baselineConflict, sameRepository, isEarlier, projectSnapshot, previousFor } from './projection.js';

// A missing evidence section (legacy report) is different from a tracked file disappearing.
function compareTracked(current, previous, participants, note, unknown) {
  const tracked = row => row.governance?.tracked && new Map(row.governance.tracked.map(file => [file.path, file.blob]));
  const before = tracked(previous), after = tracked(current);
  const files = new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])]);
  for (const kind of ['contracts', 'assemblies']) {
    const prior = new Map(previous.catalog[kind]?.map(row => [row.id, row]));
    for (const item of current.catalog[kind] ?? []) {
      const old = prior.get(item.id);
      for (const path of item.paths ?? []) {
        if (!old?.paths?.includes(path)) continue; // Already covered by the declaration change.
        const related = [...files].filter(file => file === path || file.startsWith(path + '/'));
        if (!before || !after || !related.length) {
          unknown.add('缺少可比较的文件快照 ' + path);
          continue;
        }
        const changed = related.filter(file => before.get(file) !== after.get(file));
        if (!changed.length) continue;
        const service = kind === 'contracts';
        const ids = service ? participants(item.id) : [...old.componentIds, ...item.componentIds];
        note(ids, (service ? '接口文件变化 ' : '装配文件变化 ') + item.id + ' · ' + changed.join('、'));
      }
    }
  }
}

// Keep changed evidence, suggested scope and actual pass/fail separate. Both the CLI
// and the browser use this projection. Edges point from consumer to provider.
export function regressionPlan(current, previous = null, {component, dependency, contract} = {}) {
  const view = projectSnapshot(current, previous);
  const prior = previous ? projectSnapshot(previous) : null;
  const components = new Map(view.components.map(item => [item.id, item]));
  const reasons = [], unknown = new Set(), affected = new Set(), seen = new Set();
  const mark = (componentId, reason) => {
    if (!components.has(componentId)) unknown.add(componentId + ' 已不在当前组件目录');
    const key = JSON.stringify([componentId, reason]);
    if (!seen.has(key)) reasons.push({componentId, reason});
    seen.add(key);
    affected.add(componentId);
  };
  const note = (ids, reason) => {
    if (!ids.length) unknown.add(reason + '，未关联消费组件');
    for (const id of ids) mark(id, reason);
  };
  if (component) {
    if (!components.has(component)) throw new Error('未找到组件 ' + component);
    mark(component, '指定复测组件');
  }
  const interfaces = new Map();
  const register = id => {
    if (!interfaces.has(id)) interfaces.set(id, new Set());
    return interfaces.get(id);
  };
  for (const [snapshot, projection] of [[current, view], [previous, prior]]) {
    for (const {id, providerId, consumers, external} of snapshot?.catalog.contracts ?? []) {
      const ids = register(id);
      if (providerId) ids.add(providerId);
      else if (snapshot === current && !external) unknown.add('接口未登记提供方 ' + id);
      for (const consumer of consumers) ids.add(consumer.componentId);
    }
    for (const {id, componentIds} of projection?.interfaces ?? []) {
      const ids = register(id);
      for (const componentId of componentIds) ids.add(componentId);
    }
  }
  const participants = id => interfaces.has(id) ? [...interfaces.get(id)] : null;
  if (contract) {
    const ids = participants(contract);
    if (!ids) throw new Error('未找到接口 ' + contract);
    note(ids, '指定接口 ' + contract);
  }
  if (!previous && !component && !dependency && !contract) unknown.add('首次采集，尚无同仓对照');
  if (current.dirty || current.checkoutChanged || previous?.dirty || previous?.checkoutChanged) {
    unknown.add('检出不干净或采集期间发生变化，请复核实际受测版本');
  }
  const dependencies = row => {
    const result = new Map();
    for (const item of row?.dependencies ?? []) {
      const name = (item.ecosystem ?? 'npm') + '/' + item.name;
      const key = JSON.stringify([name, item.source, item.kind]);
      result.set(key, {name, ids: [...item.componentIds].sort(), version: item.version, declared: item.declared});
    }
    return result;
  };
  const before = dependencies(previous), after = dependencies(current);
  for (const item of current.unresolvedDependencies ?? []) {
    const reason = '未找到登记的依赖声明 ' + item.name + ' · ' + item.source;
    unknown.add(reason);
    note(item.componentIds, reason);
  }
  let matched = false;
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(key), b = after.get(key);
    const name = (a ?? b).name;
    if (b && dependency === name) {
      matched = true;
      note(b.ids, '指定依赖 ' + name);
    }
    if (previous && JSON.stringify(a) !== JSON.stringify(b)) {
      note([...(a?.ids ?? []), ...(b?.ids ?? [])], '依赖记录变化 ' + name);
    }
  }
  for (const item of view.interfaces) {
    if (item.dependency && dependency === 'CLI/' + item.dependency) {
      matched = true;
      note(participants(item.id), '指定接口 ' + item.id);
    }
    if (['changed', 'missing', 'version-only'].includes(item.status)) {
      note(participants(item.id), '接口观测变化 ' + item.id);
    } else if (item.status === 'failed' || (item.status === 'unknown' && item.previousAt)) {
      unknown.add('接口未取证 ' + item.id);
    }
  }
  if (dependency && !matched) throw new Error('未找到依赖 ' + dependency);
  const oldComponents = new Map(prior?.components.map(item => [item.id, item]));
  for (const item of view.components) {
    if (item.paths?.length) mark(item.id, '源码变化 ' + item.paths.join('、'));
    const old = oldComponents.get(item.id);
    if (old && JSON.stringify([...old.dependsOn].sort()) !== JSON.stringify([...item.dependsOn].sort())) {
      mark(item.id, '内部依赖变化');
    }
    if (old && item.paths === null && (item.sourcePaths.length || old.sourcePaths.length)) {
      unknown.add('缺少可比较的源码快照 ' + item.id);
    }
  }
  for (const change of view.changes ?? []) {
    const {kind, id, from, to} = change;
    if (kind === 'components') mark(id, '组件登记变化');
    if (kind === 'contracts') note(participants(id), '接口约定变化 ' + id);
    if (kind === 'assemblies') note([...(from?.componentIds ?? []), ...(to?.componentIds ?? [])], '宿主装配变化 ' + id);
    if (kind === 'behaviors') note([...(from?.componentIds ?? []), ...(to?.componentIds ?? [])], '行为变化 ' + id);
    if (kind === 'cases') {
      if (!to) unknown.add('用例已移除 ' + id);
      for (const [item, snapshot] of [[from, previous], [to, current]]) {
        if (!item) continue;
        for (const behavior of snapshot.catalog.behaviors) {
          if (item.behaviorIds.includes(behavior.id)) note(behavior.componentIds, '用例变化 ' + id);
        }
      }
    }
  }
  if (previous) compareTracked(current, previous, participants, note, unknown);
  for (const {assemblyId, componentId, status} of current.governance?.observations ?? []) {
    if (status === 'loaded') continue;
    const reason = '装配 ' + assemblyId + ' · ' + componentId + (status === 'failed' ? ' 加载失败' : ' 未加载');
    unknown.add(reason);
    mark(componentId, reason);
  }
  const failedFiles = new Set(view.failedFiles);
  for (const behavior of view.behaviors) {
    if (behavior.cases.some(item => item.status !== 'pass' || failedFiles.has(item.file))) {
      note(behavior.componentIds, '执行异常或未取证 ' + behavior.id);
    }
  }
  // Iterating a Set visits newly added consumers exactly once, even for a cycle.
  for (const id of affected) {
    const consumers = new Set([...(components.get(id)?.consumers ?? []), ...(oldComponents.get(id)?.consumers ?? [])]);
    for (const next of consumers) {
      if (!affected.has(next)) mark(next, '使用受影响组件 ' + id);
    }
    if (components.get(id)?.behaviors.length === 0) unknown.add('组件未关联行为 ' + id);
  }
  const behaviors = view.behaviors.filter(item => item.componentIds.some(id => affected.has(id)));
  return {reasons, componentIds: [...affected], behaviorIds: behaviors.map(item => item.id),
    caseIds: [...new Set(behaviors.flatMap(item => item.cases.map(c => c.id)))],
    unmapped: view.unmapped.map(item => item.id), unknown: [...unknown]};
}

const unique = values => [...new Set(values)];
const indexById = items => new Map(items.map(row => [row.id,row]));
const sameSet = (a,b) => a.length === b.length && b.every(id => a.includes(id));
const priority = ['failed','changed','gap','unknown','passed'];
const worst = statuses => priority.find(value => statuses.includes(value)) ?? 'unknown';

// Evaluate each independent requirement, including requirements the current
// catalog no longer knows about. A new mapping never replaces a pinned case.
function evaluator(snapshot, baseline) {
  const {cases,behaviors} = projectSnapshot(snapshot);
  const catalog = indexById(behaviors), live = indexById(cases), saved = indexById(baseline.cases);
  const ambiguous = new Set(snapshot.governance?.scan?.testSelectors?.files.flatMap(f => f.ambiguous));
  const unstable = snapshot.dirty || snapshot.checkoutChanged;
  return req => {
    const behavior = catalog.get(req.behaviorId);
    const issues = [];
    let binding;
    if (!behavior) {
      binding = 'gap';
      issues.push('当前清单缺少这项业务预期');
    } else if (behavior.expect !== req.expect || behavior.version !== req.version ||
        !sameSet(behavior.componentIds,req.componentIds) || !sameSet(behavior.interfaces,req.interfaces) ||
        (req.defect && behavior.defect !== req.defect)) {
      binding = 'changed';
      issues.push('预期、版本、组件、接口或缺陷关联与基线不一致，须核对原约定');
    }
    if (!req.caseIds.length) issues.push('基线尚未指定保护用例，需补测并复核绑定');
    const receipts = req.caseIds.map(id => {
      const expected = saved.get(id), item = live.get(id);
      const issue = (status,reason,available = false) => {
        issues.push(id + ' · ' + reason);
        return {id,status,available};
      };
      if (!item || !item.behaviorIds.includes(req.behaviorId)) return issue('gap','用例缺失或已解除关联');
      if (binding) return {id,status:binding,available:false};
      if (['name','file','level'].some(k => item[k] !== expected[k])) return issue('changed','测试名称、文件或层级变化');
      if (ambiguous.has(id) || item.status === 'ambiguous') return issue('unknown','无法唯一定位测试');
      if (unstable) return issue('unknown','无法确认受测版本',true);
      if (item.status === 'fail') return issue('failed','本轮验证失败',true);
      if (item.status !== 'pass') return issue('unknown','未取得通过回执（' + item.status + '）',true);
      if (item.fileFailed) return issue('unknown','所在测试文件执行异常',true);
      return {id,status:'passed',available:true};
    });
    const statuses = receipts.map(item => item.status);
    if (!statuses.length) statuses.push('gap');
    if (binding) statuses.push(binding);
    // Additional tests may flag a risk but cannot verify the original promise.
    const extra = behavior?.cases.filter(item => !req.caseIds.includes(item.id) && item.status === 'fail') ?? [];
    if (extra.length) {
      statuses.push('unknown');
      issues.push('基线外关联用例失败，请核实 ' + extra.map(row=>row.id).join('、'));
    }
    return {...req,defect:req.defect ?? behavior?.defect,status:worst(statuses),issues,cases:receipts};
  };
}

// A fix can cover several behaviors, some of which may share a case. Count
// the defect once and retain its pinned links even if today's case vanished.
function defectHistory(features, sources = []) {
  const history = indexById(sources);
  const groups = new Map();
  for (const feature of features) {
    for (const rule of feature.requirements) {
      if (!rule.defect) continue;
      if (!groups.has(rule.defect)) groups.set(rule.defect,[]);
      groups.get(rule.defect).push({featureId:feature.id,rule});
    }
  }
  return [...groups].map(([id,links])=>{
    const requirements = links.map(row=>row.rule);
    const receipts = Map.groupBy(requirements.flatMap(r=>r.cases),c=>c.id);
    const cases = [...receipts].map(([id,rows])=>({
      id,status:worst(rows.map(row=>row.status)),available:rows.every(row=>row.available),
    }));
    return {id,...history.get(id),status:worst(requirements.map(row=>row.status)),
      regressed:requirements.some(row=>row.regressed),
      featureIds:unique(links.map(row=>row.featureId)),behaviorIds:unique(requirements.map(r=>r.behaviorId)),
      caseIds:cases.map(c=>c.id),cases};
  });
}

export function businessProtection(current, businessBaselines = [], previous = null, options = {}) {
  const repository = current.catalog.repository;
  if (previous && !sameRepository(previous.catalog.repository,repository)) throw new Error('仅可对比同一仓库');
  const warnings = [];
  if (previous && (previous.runId === current.runId || (previous !== options.verifiedReference && !isEarlier(current,previous)))) {
    warnings.push('对照轮次须早于本轮，未推断退化');
    previous = null;
  }
  const context = {repository,headSha:current.headSha,runId:current.runId,catalogDigest:current.catalogDigest,
    previousRunId:previous?.runId ?? null,previousHeadSha:previous?.headSha ?? null};
  const summary = {total:0,critical:0,criticalPassed:0,affected:0,regressed:0,defects:0,defectsAtRisk:0,
    passed:0,failed:0,gap:0,changed:0,unknown:0};
  const conflict = baselineConflict(businessBaselines,repository);
  if (conflict) warnings.push('同仓业务基线版本冲突，无法判定业务保护退化');
  const [baseline] = conflict ? [] : businessBaselines.filter(row=>sameRepository(row.repository,repository)).sort((a,b)=>b.version-a.version);
  if (!baseline) return {...context,baseline:null,summary,risk:'unknown',warnings,retestIds:[],features:[],defects:[]};
  const plan = regressionPlan(current,previous,options);
  const evaluate = evaluator(current,baseline), before = previous && evaluator(previous,baseline);
  const features = baseline.features.map(({requirements:rules,...feature}) => {
    const componentIds = unique(rules.flatMap(r=>r.componentIds));
    const caseIds = unique(rules.flatMap(r=>r.caseIds));
    const reasons = unique(plan.reasons.filter(row=>componentIds.includes(row.componentId))
      .map(row=>row.componentId + ' · ' + row.reason));
    const requirements = rules.map(rule => {
      const row = evaluate(rule);
      const regressed = row.status === 'failed' && before?.(rule).status === 'passed';
      if (regressed) row.issues.push('同一预期在对照轮次通过，本轮失败');
      return {...row,regressed};
    });
    const status = worst(requirements.map(row=>row.status));
    const gapRequirements = requirements.filter(row=>row.status === 'gap' || !row.caseIds.length ||
      row.cases.some(c=>c.status === 'gap')).length;
    const regressed = requirements.some(row=>row.regressed), affected = reasons.length > 0;
    const retestIds = affected || status !== 'passed'
      ? unique(requirements.flatMap(row=>row.cases.filter(c=>c.available).map(c=>c.id))) : [];
    summary.total++;
    summary[status]++;
    if (gapRequirements && status !== 'gap') summary.gap++;
    if (feature.priority === 'critical') {
      summary.critical++;
      if (status === 'passed') summary.criticalPassed++;
    }
    if (affected) summary.affected++;
    if (regressed) summary.regressed++;
    return {...feature,status,gapRequirements,regressed,affected,reasons,componentIds,caseIds,retestIds,requirements};
  });
  const defects = defectHistory(features,baseline.defects);
  summary.defects = defects.length;
  summary.defectsAtRisk = defects.filter(row=>row.status !== 'passed').length;
  const {version,digest,sourceSha} = baseline;
  // Independent checks have their own denominator. A review finding is a
  // release concern, never evidence of failure for a specific business case.
  const independent = current.dirty || current.checkoutChanged ? [] : (options.shadows ?? [])
    .filter(row=>sameRepository(row.repository,repository) && row.headSha === current.headSha)
    .map(({runId,verdict,expected,passed,findings})=>({runId,verdict,findings,expected:expected.length,
      passed:expected.filter(id=>passed.includes(id)).length}));
  for (const check of independent) {
    if (check.verdict === 'observed') continue;
    const reason = {gap:'保护有缺口',review:'需复核',unavailable:'证据不足'}[check.verdict];
    const changed = check.findings.filter(f=>f.code === 'source-changed' && f.file).map(f=>f.file);
    warnings.push('同一提交的独立复跑' + reason + '，通过 ' + check.passed + ' / ' + check.expected +
      (changed.length ? '，测试文件有变化 ' + changed.join('、') : '') + '。详见「基线试验」');
  }
  const review = independent.some(row=>row.verdict !== 'observed');
  const risk = summary.failed ? 'high' : review || summary.changed || summary.gap || summary.affected ? 'review' :
    summary.unknown || plan.unknown.length ? 'unknown' : 'none';
  warnings.push(...plan.unknown);
  if (summary.affected) warnings.push('影响范围包含组件变更、指定复测范围及执行异常，不代表功能已退化');
  warnings.push('仅核对基线内的约定、用例绑定和回执，不能证明断言未被削弱，也不代表发布批准');
  return {...context,baseline:{version,digest,sourceSha},summary,risk,warnings,independent,defects,
    retestIds:unique(features.flatMap(f=>f.retestIds)),features};
}

// readQualityRecords returns runs newest first, including interleaved projects.
export function businessSummary(snapshot, records) {
  const {businessBaselines,shadows} = records;
  const previous = previousFor(snapshot,records);
  const {baseline,summary,risk,previousRunId} = businessProtection(snapshot,businessBaselines,previous,{shadows});
  return {baseline,summary,risk,previousRunId};
}
