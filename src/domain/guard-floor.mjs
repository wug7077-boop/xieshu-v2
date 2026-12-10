import { guardFloorViolation, mergePathPolicyFloor } from './path-policy.mjs';
import { intersectPathScopes, isValidPath } from './project.mjs';

export { evaluateManagedWrite } from './path-policy.mjs';

const writerStages = {
  pretool: ['pretool-r1-r4'], commit: ['path-policy'], push: ['block-direct-push'],
  delivery: ['delivery-verification'],
};
const roleStages = {
  delivery: writerStages, slice: writerStages, governance: writerStages,
  clarification: {commit: ['clarification-scope']},
  'read-only-acceptance': {pretool: ['read-only-workspace'], commit: ['read-only-workspace'], push: ['read-only-workspace']},
};

/** Platform and project express independent constraints. The override must satisfy both. */
export function mergeGuardFloor({role = 'delivery', stage, platform = {}, project = {}, container = {}} = {}) {
  if (!Object.hasOwn(roleStages, role) || stage !== undefined && !Object.hasOwn(writerStages, stage)) {
    throw guardFloorViolation('未知工作树角色或阶段');
  }
  const stages = roleStages[role];
  const mandatory = new Set(stage === undefined ? Object.values(stages).flat() : stages[stage] ?? []);
  for (const layer of [platform, project, container]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer) ||
        Object.keys(layer).some(key => !['deny', 'allow', 'nodes'].includes(key)) ||
        layer.nodes !== undefined && (!layer.nodes || typeof layer.nodes !== 'object' || Array.isArray(layer.nodes))) {
      throw guardFloorViolation('护栏覆盖须使用 deny、allow 和 nodes');
    }
    for (const [node, enabled] of Object.entries(layer.nodes ?? {})) {
      if (typeof enabled !== 'boolean' || !enabled && mandatory.has(node)) {
        throw guardFloorViolation(node + ' 始终启用，不能停用');
      }
      if (enabled) mandatory.add(node);
    }
  }
  const p = mergePathPolicyFloor(platform);
  const q = mergePathPolicyFloor(project);
  const allow = p.allow && q.allow ? intersectPathScopes(p.allow, q.allow) : p.allow ?? q.allow;
  return {...mergePathPolicyFloor({deny: [...p.deny, ...q.deny], allow}, container),
    mandatoryNodes: [...mandatory].sort()};
}

export function evaluateClarificationScope(topic, paths) {
  if (typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(topic) ||
      !Array.isArray(paths) || paths.some(file => !isValidPath(file) || !file.startsWith('.scratch/' + topic + '/'))) {
    throw guardFloorViolation('澄清树仅允许提交 .scratch/<topic>/ 内的主题文件');
  }
  return {status: 'allowed'};
}
