import { acceptanceDefinition } from '../../business/acceptance/definition.mjs';
import { declareCapabilities } from './capability-catalog.mjs';
import { mergeGuardFloor } from '../../domain/guard-floor.mjs';
import { guardFloorViolation, mergePathPolicyFloor } from '../../domain/path-policy.mjs';
import { isValidPath, parsePathAllowlist, validStoredPathFloor } from '../../domain/project.mjs';
import {
  applyConfigPatch, configArray, configError, configObject, configValue, configValues,
  parseConfigDocument, platformSettingField, projectConfigField, resolveProjectConfig,
} from './platform-settings.mjs';

export const CONTAINER_CONFIG_SCHEMA_VERSION = 1;

const invalidContainer = 'invalid-container-config';
const invalidFloor = 'guard-floor-violation';
const writerRole = 'delivery';
const acceptanceRole = 'read-only-acceptance';
const writerNodes = mergeGuardFloor({role: writerRole}).mandatoryNodes;
const platformDeny = '.github/workflows/';
const gitHooks = 'gitHooks.installationRequested';
const writerCapabilities = declareCapabilities(['communication-thread', 'code-write', 'writer-claim']);
const singlePrCapabilities = declareCapabilities([...writerCapabilities, 'pr-merge']);

function contract(role, capabilities, fields) {
  return Object.freeze({role, capabilities: declareCapabilities(capabilities), fields: Object.freeze([...fields, 'guardFloor'])});
}

export const CONTAINER_CONFIG_REGISTRY = Object.freeze({
  'single-pr': contract(writerRole, singlePrCapabilities, [
    'admission.requireApprovedRevision', 'candidates.dualCandidate', 'review.dispatchEnabled', 'review.maxReviewRounds', gitHooks,
  ]),
  [acceptanceDefinition.businessType]: contract(acceptanceRole, acceptanceDefinition.capabilities, []),
  'standalone-task': contract(writerRole, writerCapabilities, [gitHooks]),
});

const CONTAINER_ONLY_FIELDS = Object.freeze({
  guardFloor: Object.freeze({
    path: 'guardFloor',
    label: '容器 Floor 声明覆盖',
    kind: 'floor-json',
    group: 'guards',
    scopes: Object.freeze(['container']),
    editable: true,
  }),
});

/** Read-side lookup. A named container with an unregistered type has no v1 contract. */
export function containerConfigContract(businessType) {
  if (typeof businessType === 'string' && Object.hasOwn(CONTAINER_CONFIG_REGISTRY, businessType)) {
    return CONTAINER_CONFIG_REGISTRY[businessType];
  }
  return undefined;
}

export function containerConfigField(path) {
  if (typeof path !== 'string') return undefined;
  if (Object.hasOwn(CONTAINER_ONLY_FIELDS, path)) return CONTAINER_ONLY_FIELDS[path];
  const field = platformSettingField(path);
  return field?.scopes.includes('container') ? field : undefined;
}

export function containerConfigFieldsFor(fields) {
  return Object.freeze(fields.map(path => {
    const field = containerConfigField(path);
    if (!field) throw configError(invalidContainer, `容器配置字段缺少说明：${path}`);
    return field;
  }));
}

export function containerConfigFields(businessType) {
  const definition = containerConfigContract(businessType);
  return definition ? containerConfigFieldsFor(definition.fields) : undefined;
}

function requireContract(businessType) {
  const definition = containerConfigContract(businessType);
  if (!definition) {
    const label = typeof businessType === 'string' ? `「${businessType}」` : '';
    throw configError(invalidContainer, `不支持的容器业务类型${label}`);
  }
  return definition;
}

function schemaFor({role, fields}) {
  return {
    version: CONTAINER_CONFIG_SCHEMA_VERSION,
    code: invalidContainer,
    fields: Object.fromEntries(fields.map(path => [path,
      path === 'guardFloor' ? value => parseGuardFloor(value, role) : projectConfigField(path)])),
  };
}

export function parseContainerOverrides(businessType, document) {
  return parseConfigDocument(document, schemaFor(requireContract(businessType)));
}

/** guardFloor is one override field. A present empty object still declares a path floor. */
export function applyContainerOverridePatch(businessType, current, patch) {
  return applyConfigPatch(current, patch, schemaFor(requireContract(businessType)));
}

function requireDenyPaths(deny) {
  if (!validStoredPathFloor({floor: {deny}})) throw guardFloorViolation('拒绝项须为仓库内的相对路径或目录前缀');
}

function bindingAllowPaths(paths) {
  try {
    return parsePathAllowlist(paths);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw guardFloorViolation(error.message);
  }
}

function requireBindableFloor(floor) {
  if (floor.allow === undefined) {
    requireDenyPaths(floor.deny);
    return;
  }
  // A binding can narrow its whitelist, as slices do. Preserve the original set and verify
  // that at least one normalized entry can be pinned without granting a new path.
  const original = new Set(floor.allow);
  const allowlist = bindingAllowPaths(floor.allow).filter(path => original.has(path));
  if (!validStoredPathFloor({floor, mode: 'strict', allowlist})) {
    throw guardFloorViolation('固定路径 Floor 无效或没有可写路径');
  }
}

function parseGuardFloor(value, role, {legacyDeclaration = false} = {}) {
  const floor = configObject(value, invalidFloor, 'guardFloor');
  for (const key of Object.keys(floor)) {
    if (key === 'nodes') floor.nodes = configObject(floor.nodes, invalidFloor, 'guardFloor.nodes');
    else if (key === 'deny') floor.deny = configArray(floor.deny, invalidFloor, 'guardFloor.deny');
    else if (key === 'allow') floor.allow = configArray(floor.allow, invalidFloor, 'guardFloor.allow');
    else throw guardFloorViolation(`guardFloor 不支持字段 ${key}`);
  }
  if (role === acceptanceRole && floor.nodes) {
    const writer = writerNodes.find(node => Object.hasOwn(floor.nodes, node));
    if (writer) throw guardFloorViolation(`只读验收不支持写者护栏节点 ${writer}`);
  }
  const {deny, allow} = mergeGuardFloor({role, container: floor});
  if (legacyDeclaration) requireDenyPaths(deny);
  else requireBindableFloor({deny, allow});
  return {
    ...(Object.hasOwn(floor, 'deny') && {deny}),
    ...(Object.hasOwn(floor, 'allow') && {allow}),
    ...(floor.nodes && {nodes: Object.fromEntries(Object.keys(floor.nodes).sort().map(node => [node, floor.nodes[node]]))}),
  };
}

function platformFloorForRole(value, role) {
  const platform = value === undefined ? {} : parseGuardFloor(value, writerRole);
  if (role === acceptanceRole && platform.nodes) {
    // Validate shared writer nodes before projecting them out of the read-only role.
    for (const node of writerNodes) delete platform.nodes[node];
  }
  return {...platform, deny: [platformDeny, ...(platform.deny ?? [])]};
}

function projectPathConstraints(policy, allowlist) {
  let deny = [];
  if (policy != null) {
    const {rules} = configObject(policy, invalidFloor, '项目路径策略');
    deny = configArray(rules, invalidFloor, '项目路径规则').map(rule => configObject(rule, invalidFloor, '项目路径规则').path);
  }
  let allow;
  if (allowlist != null) {
    const {enabled, paths} = configObject(allowlist, invalidFloor, '项目路径白名单');
    if (typeof enabled !== 'boolean') throw guardFloorViolation('项目路径白名单缺少有效的 enabled');
    if (enabled) allow = configArray(paths, invalidFloor, '项目路径白名单');
  }
  return {deny, allow};
}

function projectAllowView(paths) {
  if (paths === undefined) return undefined;
  if (!paths.length) throw guardFloorViolation('严格白名单须非空');
  try {
    const allow = parsePathAllowlist(paths);
    if (allow.length) return allow;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    if (!paths.every(isValidPath)) throw guardFloorViolation(error.message);
  }
  // A legacy registry can hold valid raw paths that the ordinary binding cannot normalize.
  return paths;
}

function composeFloor(role, platform, project, declared, overrides) {
  if (declared === undefined && overrides === undefined) {
    // Legacy project rules report sensitive hits separately from strict allowlist checks.
    const allow = projectAllowView(project.allow);
    const inherited = mergeGuardFloor({role, platform, project: {allow}});
    const {deny} = mergePathPolicyFloor({deny: [...inherited.deny, ...project.deny]});
    return {...inherited, deny};
  }
  const inherited = mergeGuardFloor({role, platform, project, container: declared});
  if (overrides === undefined) return inherited;
  const {deny, allow, mandatoryNodes} = inherited;
  const nodes = Object.fromEntries(mandatoryNodes.map(node => [node, true]));
  return mergeGuardFloor({role, platform: {deny, allow, nodes}, container: overrides});
}

/**
 * Paths use the project registry shapes (pathPolicy.rules and pathAllowlist.enabled/paths).
 * Values report container, declared, project or default as their source. The Floor has its own layer view.
 */
export function resolveContainerConfig({
  businessType, declared, overrides, projectConfig, projectPathPolicy, projectPathAllowlist, platformFloor,
}) {
  const definition = requireContract(businessType);
  const {role, capabilities, fields} = definition;
  const explicit = overrides === undefined ? {} : parseConfigDocument(overrides, schemaFor(definition));
  const project = resolveProjectConfig(projectConfig);
  const component = declared == null ? {} : configObject(declared, invalidContainer, '容器声明');
  const values = [];
  const sources = {};
  for (const path of fields) {
    if (path === 'guardFloor') continue;
    const override = configValue(explicit, path);
    const declaredValue = path === gitHooks ? configValue(component, path) : undefined;
    if (declaredValue !== undefined && typeof declaredValue !== 'boolean') {
      throw configError(invalidContainer, `${path} 须为布尔值`);
    }
    values.push([path, override ?? declaredValue ?? configValue(project.values, path)]);
    sources[path] = override !== undefined ? 'container' : declaredValue !== undefined ? 'declared'
      : project.sources[path] === 'explicit' ? 'project' : 'default';
  }

  const declaredFloor = Object.hasOwn(component, 'guardFloor')
    ? parseGuardFloor(component.guardFloor, role, {legacyDeclaration: true}) : undefined;
  const overrideFloor = explicit.guardFloor;
  const hasPathFloor = declaredFloor !== undefined || overrideFloor !== undefined;
  const projectPaths = projectPathConstraints(projectPathPolicy, projectPathAllowlist);
  const {mandatoryNodes, ...effective} = composeFloor(role, platformFloorForRole(platformFloor, role),
    projectPaths, declaredFloor, overrideFloor);
  if (hasPathFloor) requireBindableFloor(effective);
  return {
    businessType, capabilities, values: configValues(values), sources,
    guardFloor: {mandatoryNodes, declared: declaredFloor, overrides: overrideFloor, effective},
    // An explicit container floor is the signal to pin a worktree path floor.
    effectivePathFloor: hasPathFloor ? effective : undefined,
  };
}

/** Run the same resolution against each child before committing the proposed parent settings. */
export function validateParentChangeImpact({containers, projectConfig, projectPathPolicy, projectPathAllowlist, platformFloor}) {
  const conflicts = [];
  for (const child of configArray(containers, invalidContainer, '子容器清单')) {
    const {containerId, businessType, declared, overrides} = configObject(child, invalidContainer, '子容器');
    try {
      resolveContainerConfig({businessType, declared, overrides, projectConfig, projectPathPolicy, projectPathAllowlist, platformFloor});
    } catch (error) {
      if (error.status !== 422) throw error;
      conflicts.push({containerId, businessType, code: error.code, message: error.message});
    }
  }
  return conflicts;
}
