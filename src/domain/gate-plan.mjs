// 只处理项目显式登记的计划。未登记的仓库继续按 v1 清单执行。
export const GATE_PLAN_PATH = 'docs/gate-plan.json';
export const PLAN_TIMINGS = Object.freeze(['local-ci', 'pr-ci', 'merge-queue']);

function requirePlan(condition, message) {
  if (!condition) throw new TypeError(`门禁执行计划：${message}`);
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function ids(list, gates, field) {
  requirePlan(Array.isArray(list) && new Set(list).size === list.length, `${field} 须为不重复的 ID 列表`);
  for (const id of list) requirePlan(gates.has(id), `${field} 引用了未知门禁 ${id}`);
  return list;
}

// 层号只用于读图。执行器在直接前置完成时即可放行，无需等同层其余检查。
export function buildGatePlans(manifest, config, workflows) {
  requirePlan(record(config) && config.schemaVersion === 1, `缺少或无法解析 ${GATE_PLAN_PATH} v1`);
  const keys = ['schemaVersion', 'orchestrator', 'needs', 'scopes', 'manual', 'advisory'];
  for (const key of Object.keys(config)) requirePlan(keys.includes(key), `不支持字段 ${key}`);
  const gates = new Map([...manifest.gates, ...manifest.extraGates].map(g => [g.id, g]));
  const orch = manifest.orchestrators.find(o => o.id === config.orchestrator);
  requirePlan(orch?.command && orch.gates.length && !gates.has(orch.id), '总入口缺失、未指定命令或与门禁重名');
  ids(orch.gates, gates, orch.id);
  const manual = ids(config.manual, gates, 'manual');
  const advisory = ids(config.advisory, gates, 'advisory');
  requirePlan(record(config.needs) && record(config.scopes), '需声明 needs 与 scopes');
  ids(Object.keys(config.needs), gates, 'needs');
  ids(Object.keys(config.scopes), gates, 'scopes');
  for (const [id, gate] of gates) {
    requirePlan(typeof config.scopes[id] === 'string' && config.scopes[id].trim(), `${id} 缺少检查范围`);
    ids(config.needs[id] ?? [], gates, id);
    if (manual.includes(id) || advisory.includes(id)) {
      requirePlan(!gate.fulfillsSlots?.length && !orch.gates.includes(id), `${id} 不能降为手动或告警`);
    }
    if (manual.includes(id)) {
      requirePlan(gate.timings.length === 1 && gate.timings[0] === 'local-ci' && gate.command
        && !config.needs[id]?.length && !advisory.includes(id), `${id} 必须是有命令的独立本机专项`);
    }
  }
  const plans = {};
  for (const timing of PLAN_TIMINGS) {
    const selected = new Map();
    const add = (id, entry) => {
      requirePlan(gates.get(id)?.timings.includes(timing) && !manual.includes(id), `${timing} 与 ${id} 的时机不符`);
      requirePlan(!selected.has(id), `${timing} 重复调度 ${id}`);
      selected.set(id, entry);
    };
    const expand = entry => {
      requirePlan(orch.timings.includes(timing), `${timing} 未接入 ${orch.id}`);
      for (const id of orch.gates) add(id, entry);
    };
    if (timing === 'local-ci') expand(orch.command);
    else for (const ci of manifest.ciBindings) {
      if (!ci.required || !ci.timings.includes(timing)) continue;
      const event = timing === 'pr-ci' ? 'pull_request' : 'merge_group';
      if (workflows) {
        const workflow = workflows[ci.workflow];
        requirePlan(workflow?.jobs?.[ci.job], `${timing} 缺少作业 ${ci.id}`);
        if (workflow.events) requirePlan(workflow.events.includes(event), `${ci.workflow} 尚未接入 ${event}`);
      }
      for (const id of ci.gates) {
        if (id === orch.id) expand(ci.id);
        else add(id, ci.id);
      }
    }
    for (const [id, gate] of gates) {
      if (gate.timings.includes(timing) && !manual.includes(id)) {
        requirePlan(selected.has(id), `${timing} 的 ${id} 缺少执行入口`);
      }
    }
    const levels = new Map();
    function level(id, path = []) {
      if (levels.has(id)) return levels.get(id);
      requirePlan(selected.has(id), `${timing} 缺少前置 ${id}`);
      requirePlan(!path.includes(id), `依赖环 ${[...path, id].join(' → ')}`);
      const needs = config.needs[id] ?? [];
      const depth = 1 + Math.max(0, ...needs.map(dep => {
        requirePlan(!advisory.includes(dep), `${id} 不能依赖告警项 ${dep}`);
        requirePlan(selected.get(dep) === selected.get(id), `${id} 与前置 ${dep} 必须在同一入口`);
        return level(dep, [...path, id]);
      }));
      levels.set(id, depth);
      return depth;
    }
    const steps = [...selected].map(([id, entry]) => ({
      id, entry, scope: config.scopes[id], needs: config.needs[id] ?? [],
      level: level(id), advisory: advisory.includes(id), pillar: gates.get(id).pillar,
      diagnostic: gates.get(id).command,
    })).sort((a, b) => a.level - b.level);
    plans[timing] = { timing, command: orch.command, steps, manual: timing === 'local-ci'
      ? manual.map(id => ({ id, scope: config.scopes[id], command: gates.get(id).command, pillar: gates.get(id).pillar })) : [] };
  }
  return plans;
}

export function parseExecution(value) {
  const keys = ['version', 'timing', 'planDigest', 'worktreeDigest', 'baseSha', 'testedSha',
    'runId', 'attempt', 'qualityRunId', 'qualityAttempt'];
  requirePlan(record(value) && value.version === 1 && Object.keys(value).every(k => keys.includes(k))
    && PLAN_TIMINGS.includes(value.timing), '无效的 execution v1');
  const sha = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
  const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  const attempt = n => Number.isSafeInteger(n) && n > 0;
  requirePlan(sha(value.testedSha) && digest(value.planDigest) && attempt(value.attempt)
    && typeof value.runId === 'string' && /^[\w-]{1,100}$/.test(value.runId), '无效受测版本、策略摘要或运行标识');
  if (value.timing === 'local-ci') {
    requirePlan(digest(value.worktreeDigest) && value.baseSha === undefined, '本机执行缺少工作树摘要或带有云端基线');
  } else {
    requirePlan(sha(value.baseSha) && value.worktreeDigest === undefined && /^\d+$/.test(value.runId), '云端执行缺少基线或运行号');
  }
  if (value.qualityRunId !== undefined || value.qualityAttempt !== undefined) {
    requirePlan(value.timing === 'pr-ci' && typeof value.qualityRunId === 'string'
      && /^\d+$/.test(value.qualityRunId) && attempt(value.qualityAttempt), '无效专项运行标识');
  }
  return { ...value };
}

// 仅使用调用方固定的时机与输入。不同工作流的运行号独立，但快照和计划必须一致。
export function assessGatePlan(plan, report, expected) {
  const execution = report?.execution;
  const local = plan.timing === 'local-ci';
  const problems = [];
  const mismatch = !execution || report.mode !== (local ? 'local' : 'ci')
    || report.repository !== expected.repository || report.commitSha !== expected.commitSha
    || execution.timing !== plan.timing || execution.planDigest !== expected.planDigest
    || (plan.timing === 'merge-queue' && execution.testedSha !== expected.commitSha)
    || (local && (execution.testedSha !== expected.commitSha || execution.worktreeDigest !== expected.worktreeDigest))
    || ['baseSha', 'testedSha', 'runId', 'attempt', 'qualityRunId', 'qualityAttempt']
      .some(key => expected[key] !== undefined && expected[key] !== execution[key]);
  if (report && mismatch) problems.push('回执与本轮仓库、时机、版本、运行标识或计划不符');
  const results = new Map(mismatch ? [] : report.gates.map(g => [g.id, g]));
  const steps = plan.steps.map(step => {
    const result = results.get(step.id);
    results.delete(step.id);
    let status = 'missing';
    if (result?.scope === step.scope) {
      status = result.skipped && result.skipReason?.startsWith('blocked:') ? 'blocked' : result.status;
    }
    if (!mismatch && status !== 'pass' && !(status === 'warn' && step.advisory)) {
      problems.push(`${step.id}（${step.scope}）：${status}`);
    }
    return { ...step, status, ...(status !== 'missing' && { durationMs: result.durationMs, counts: result.counts }) };
  });
  for (const id of results.keys()) problems.push(`本轮未安排 ${id}`);
  return { ...plan, steps, ok: !mismatch && !problems.length && steps.length > 0, problems };
}

export function joinGateReports(main, quality) {
  const first = main.execution;
  const second = quality.execution;
  requirePlan(first?.timing === 'pr-ci' && main.mode === 'ci' && quality.mode === 'ci'
    && main.repository === quality.repository && main.commitSha === quality.commitSha
    && ['timing', 'baseSha', 'testedSha', 'planDigest'].every(k => first[k] === second?.[k]),
  '专项与主流程的仓库、事件、候选、基线、受测提交或计划不一致');
  requirePlan(first.attempt === 1
    ? first.runId !== second.runId
    : first.runId === second.runId && first.attempt === second.attempt,
  '批准后重测必须使用同轮同次的专项回执');
  const gates = [...main.gates, ...quality.gates];
  requirePlan(new Set(gates.map(g => g.id)).size === gates.length, '主流程与专项回执重复');
  return { ...main, gates, execution: { ...first, qualityRunId: second.runId, qualityAttempt: second.attempt } };
}
