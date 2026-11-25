import { createHash } from 'node:crypto';
import { issueTaskId } from './issue-task.mjs';
import { isValidPath } from './project.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safePath = value => isValidPath(value) && !value.includes('\uFFFD');
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const matches = (rule, path) => rule.path.endsWith('/')
  ? path === rule.path.slice(0, -1) || path.startsWith(rule.path)
  : path === rule.path;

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
        !safePath(path) || !rules.some(entry => entry.id === rule && matches(entry, path))) {
      throw new Error('例外须匹配原仓库、普通工单任务 ID、项目规则版本和精确路径');
    }
    const key = JSON.stringify([taskId, rule, path]);
    if (seen.has(key)) throw new Error('项目规则例外重复');
    seen.add(key);
    return {repository, taskId, version, rule, path};
  }).sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
  return {rules, exceptions, version};
}

export function bindPathPolicy(repository, taskId, configured) {
  const {rules, exceptions, version} = parsePathPolicy(repository, {
    rules: configured.rules, exceptions: configured.exceptions,
  });
  const snapshot = {repository, taskId, version, rules, exceptions: exceptions.filter(entry => entry.taskId === taskId)};
  return {...snapshot, digest: digest(snapshot)};
}

export function matchesPathPolicyBinding(policy, repository, taskId, expectedDigest) {
  if (!policy || typeof expectedDigest !== 'string' || policy.repository !== repository || policy.taskId !== taskId) return false;
  const pin = bindPathPolicy(repository, taskId, policy);
  return pin.digest === expectedDigest && JSON.stringify(pin) === JSON.stringify(policy);
}

export function nulPaths(output) {
  if (output === '') return [];
  if (!output.endsWith('\0')) throw new Error('Git 返回了不完整的路径列表');
  return output.slice(0, -1).split('\0');
}

export function sensitivePaths(policy, paths) {
  return [...new Set(paths)].sort().flatMap(path => {
    const parts = path.split('/');
    if (parts[0].toLowerCase() === '.github' && parts[1]?.toLowerCase() === 'workflows') {
      return [{path, rule: 'platform.github-workflows'}];
    }
    if (!safePath(path)) return [{path, rule: 'platform.invalid-path'}];
    return policy.rules.filter(rule => matches(rule, path) &&
      !policy.exceptions.some(exception => exception.rule === rule.id && exception.path === path))
      .map(rule => ({path, rule: rule.id}));
  });
}
