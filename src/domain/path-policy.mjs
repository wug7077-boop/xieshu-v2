import { createHash } from 'node:crypto';
import { issueTaskId } from './issue-task.mjs';
import { intersectPathScopes, isValidPath, isValidPathPattern, matchesPath, parsePathAllowlist, validStoredPathFloor } from './project.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safePath = value => isValidPath(value) && !value.includes('\uFFFD');
const validExtensionPath = value => isValidPathPattern(value) && value === value.trim() && !value.includes('\uFFFD');
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
/** 普通工单的 strict 模式按开工时固定的精确路径与目录前缀核对。 */
const pathModes = ['open', 'strict'];
const issueNumber = (repository, taskId) => {
  const issue = typeof taskId === 'string' && /^issue-([1-9]\d*)-[a-f0-9]{24}$/.exec(taskId);
  const number = issue && Number(issue[1]);
  return Number.isSafeInteger(number) && issueTaskId(repository, number) === taskId ? number : undefined;
};

export function parsePathPolicy(repository, value) {
  if ((!exactKeys(value, ['rules']) && !exactKeys(value, ['rules', 'exceptions'])) ||
      !Array.isArray(value.rules) || (Object.hasOwn(value, 'exceptions') && !Array.isArray(value.exceptions))) {
    throw new Error('门禁配置须提供 rules 数组，可选 exceptions 数组');
  }
  const ids = new Set();
  const rules = value.rules.map(rule => {
    if (!exactKeys(rule, ['id', 'path']) || typeof rule.id !== 'string' ||
        !/^project\.[a-z0-9][a-z0-9.-]{0,63}$/.test(rule.id) || ids.has(rule.id) ||
        typeof rule.path !== 'string' || !safePath(rule.path.replace(/\/$/, ''))) {
      throw new Error('项目规则须使用唯一 project.* ID 和有效的精确路径或目录前缀');
    }
    ids.add(rule.id);
    return {id: rule.id, path: rule.path};
  }).sort((a, b) => compare(a.id, b.id));
  const version = digest([1, repository, rules]);
  const seen = new Set();
  const exceptions = (value.exceptions ?? []).map(exception => {
    const {taskId, path, rule} = exception ?? {};
    const issue = /^issue-([1-9]\d*)-[a-f0-9]{24}$/.exec(taskId ?? '');
    if (!exactKeys(exception, ['repository', 'taskId', 'version', 'rule', 'path']) ||
        exception.repository !== repository || exception.version !== version ||
        !issue || !Number.isSafeInteger(Number(issue[1])) || issueTaskId(repository, Number(issue[1])) !== taskId ||
        !safePath(path) || !rules.some(entry => entry.id === rule && matchesPath(entry.path, path))) {
      throw new Error('例外须匹配原仓库、普通工单任务 ID、项目规则版本和精确路径');
    }
    const key = JSON.stringify([taskId, rule, path]);
    if (seen.has(key)) throw new Error('项目规则例外重复');
    seen.add(key);
    return {repository, taskId, version, rule, path};
  }).sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
  return {rules, exceptions, version};
}

/** allowlist 只在给出时进入快照，既有登记（没有路径白名单绑定）的摘要保持不变。 */
export function bindPathPolicy(repository, taskId, configured, allowlist) {
  const {rules, exceptions, version} = parsePathPolicy(repository, {
    rules: configured.rules, exceptions: configured.exceptions,
  });
  const snapshot = {repository, taskId, version, rules, exceptions: exceptions.filter(entry => entry.taskId === taskId)};
  if (configured.floor !== undefined) snapshot.floor = mergePathPolicyFloor(configured.floor);
  if (allowlist !== undefined) {
    if (!allowlist || !pathModes.includes(allowlist.mode)) throw new Error('路径白名单模式须为 open 或 strict');
    snapshot.mode = allowlist.mode;
    if (allowlist.mode === 'strict') {
      snapshot.allowlist = parsePathAllowlist(allowlist.paths ?? []);
      if (!snapshot.allowlist.length) throw new Error('严格白名单须提供非空路径清单');
    }
  }
  if (snapshot.floor?.allow) {
    const allow = parsePathAllowlist(snapshot.floor.allow);
    const effective = snapshot.mode === 'strict' ? intersectPathScopes(snapshot.allowlist, allow) : allow;
    if (!effective.length) throw guardFloorViolation('严格白名单交集为空');
    snapshot.mode = 'strict';
    snapshot.allowlist = effective;
  }
  if (!validStoredPathFloor(snapshot)) throw guardFloorViolation('固定路径 Floor 无效或没有可写路径');
  return {...snapshot, digest: digest(snapshot)};
}

/** 不带项目敏感路径规则的工作树绑定：给出允许路径即固定为 strict 白名单，否则为 open。 */
export function bindWorktreeScope(repository, taskId, allowedPaths, floor) {
  return bindPathPolicy(repository, taskId, {rules: [], exceptions: [], floor},
    allowedPaths?.length ? {mode: 'strict', paths: allowedPaths} : {mode: 'open'});
}

export function matchesPathPolicyBinding(policy, repository, taskId, expectedDigest) {
  if (!policy || typeof expectedDigest !== 'string' || policy.repository !== repository || policy.taskId !== taskId ||
      (policy.mode !== undefined && !pathModes.includes(policy.mode))) return false;
  const pin = bindPathPolicy(repository, taskId, policy, policy.mode && {mode: policy.mode, paths: policy.allowlist});
  return pin.digest === expectedDigest && JSON.stringify(pin) === JSON.stringify(policy);
}

export function parseScopeExtensions(repository, version, value) {
  if (!exactKeys(value, ['scopeExtensions']) || !Array.isArray(value.scopeExtensions) || !value.scopeExtensions.length) {
    throw new Error('扩窗配置须单独提供非空 scopeExtensions 数组');
  }
  const seen = new Set();
  return value.scopeExtensions.map(entry => {
    if (!exactKeys(entry, ['repository', 'taskId', 'version', 'path']) || entry.repository !== repository ||
        !issueNumber(repository, entry.taskId) || entry.version !== version ||
        !validExtensionPath(entry.path)) {
      throw new Error('扩窗须匹配原仓库、完整普通工单任务 ID、当前规则版本和有效的精确路径或目录前缀');
    }
    const {taskId, path} = entry;
    const key = JSON.stringify([taskId, path]);
    if (seen.has(key)) throw new Error('扩窗条目重复');
    seen.add(key);
    return {repository, taskId, version, path};
  });
}

export const canExtendScope = policy => policy?.mode === 'strict' && Boolean(issueNumber(policy.repository, policy.taskId));

/** Validate against the original pin, plus any current Floor at authorization time. */
export function validateScopeExtension(policy, {repository, taskId, version, path}, currentFloor) {
  if (!canExtendScope(policy) || repository !== policy.repository || taskId !== policy.taskId || version !== policy.version ||
      !validExtensionPath(path)) {
    throw new Error('扩窗与原 strict 工单绑定不符或路径非法');
  }
  const overlaps = (left, right) => matchesPath(left, right) || matchesPath(right, left);
  if (overlaps('.github/workflows/', path.toLowerCase())) {
    throw guardFloorViolation('扩窗与平台敏感路径重叠');
  }
  for (const floor of [policy.floor, currentFloor]) {
    if (floor?.deny.some(rule => overlaps(rule, path)) ||
        floor?.allow && !floor.allow.some(rule => matchesPath(rule, path))) {
      throw guardFloorViolation('扩窗路径超出 Floor 或与拒绝项重叠');
    }
  }
  if (path.endsWith('/') ? policy.rules.some(rule => overlaps(rule.path, path)) : sensitivePaths(policy, [path]).length) {
    throw guardFloorViolation('扩窗与敏感路径规则重叠');
  }
}

/** The effective list is only a view used for the current check. */
export function effectiveAllowedPaths(policy, extensions) {
  return extensions.length ? [...new Set([...policy.allowlist, ...extensions.map(entry => entry.path)])] : policy.allowlist;
}

export function writableScopePaths(policy) {
  return policy.allowlist.filter(entry => !policy.floor.deny.some(rule => matchesPath(rule, entry)));
}

export function nulPaths(output) {
  if (output === '') return [];
  if (!output.endsWith('\0')) throw new Error('Git 返回了不完整的路径列表');
  return output.slice(0, -1).split('\0');
}

export function sensitivePaths(policy, paths) {
  return [...new Set(paths)].sort().flatMap(path => {
    const parts = path.split('/');
    if (policy.floor?.deny.some(prefix => matchesPath(prefix, path))) return [{path, rule: 'container.path-floor'}];
    if (parts[0].toLowerCase() === '.github' && parts[1]?.toLowerCase() === 'workflows') {
      return [{path, rule: 'platform.github-workflows'}];
    }
    if (!safePath(path)) return [{path, rule: 'platform.invalid-path'}];
    return policy.rules.filter(rule => matchesPath(rule.path, path) &&
      !policy.exceptions.some(exception => exception.rule === rule.id && exception.path === path))
      .map(rule => ({path, rule: rule.id}));
  });
}

/** 提交前路径判定的唯一口径：敏感路径提示后放行，发布前仍按全历史阻断；strict 白名单之外的路径提交即阻断。空暂存放行。 */
export function evaluateCommitPaths(paths, binding, extensions = []) {
  if (!Array.isArray(paths)) throw new TypeError('提交路径须为数组');
  const sensitive = sensitivePaths(binding, paths);
  const allowlist = effectiveAllowedPaths(binding, extensions);
  const outside = [...new Set(paths)].filter(path => binding.mode === 'strict' &&
    !(isValidPath(path) && allowlist.some(rule => matchesPath(rule, path))) ||
    binding.floor?.deny.some(rule => matchesPath(rule, path)));
  return {status: outside.length ? 'blocked' : 'allowed', sensitive, outside};
}

export function guardFloorViolation(message) {
  return Object.assign(new Error(message), {status: 422, code: 'guard-floor-violation'});
}

function floorSet(value, name) {
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string' && entry.length)) {
    throw guardFloorViolation(name + ' 须为字符串数组');
  }
  return [...new Set(value)].sort();
}

/** Omitted sets inherit. A supplied container set declares its entire effective restriction. */
export function mergePathPolicyFloor(projectPolicy = {}, containerOverride = {}) {
  const deny = floorSet(projectPolicy.deny ?? [], 'deny');
  const effectiveDeny = containerOverride.deny === undefined ? deny : floorSet(containerOverride.deny, 'deny');
  if (deny.some(entry => !effectiveDeny.includes(entry))) throw guardFloorViolation('容器不能移除拒绝项');
  const allow = projectPolicy.allow === undefined ? undefined : floorSet(projectPolicy.allow, 'allow');
  const effectiveAllow = containerOverride.allow === undefined ? allow : floorSet(containerOverride.allow, 'allow');
  if ([allow, effectiveAllow].some(entries => entries?.some(entry => entry.endsWith('/') && !isValidPathPattern(entry)))) {
    throw guardFloorViolation('严格白名单含无效目录前缀');
  }
  if (effectiveAllow && (!effectiveAllow.length || allow && effectiveAllow.some(entry =>
    !allow.some(rule => matchesPath(rule, entry))))) {
    throw guardFloorViolation('严格白名单须非空且只能收紧');
  }
  if (effectiveAllow?.every(entry => effectiveDeny.some(rule => matchesPath(rule, entry)))) {
    throw guardFloorViolation('严格白名单中的路径全部被拒绝');
  }
  return {deny: effectiveDeny, ...(effectiveAllow && {allow: effectiveAllow})};
}

/** Validate the pin before any managed write, including controlled pushes. */
export function evaluateManagedWrite({managed, role, policy, repository, taskId, expectedDigest}) {
  if (role === 'read-only-acceptance') return {status: 'blocked', reason: 'read-only-workspace'};
  if (!managed) return {status: 'unmanaged'};
  try {
    if (matchesPathPolicyBinding(policy, repository, taskId, expectedDigest)) return {status: 'allowed'};
  } catch { /* Invalid stored shapes also fail closed. */ }
  return {status: 'blocked', reason: 'invalid-pinned-policy'};
}
