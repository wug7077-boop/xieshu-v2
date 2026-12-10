import { createHash } from 'node:crypto';

const SINGLE_PR_KEYS = ['workflow', 'job', 'allowedPaths', 'issueAdmission', 'pathAllowlist', 'issuePolicy', 'guardFloor'];
const PROJECT_KEYS = ['repository', 'baseBranch', 'containers', ...SINGLE_PR_KEYS];
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:yml|yaml)$/;
const FORBIDDEN_REF_CHARS = /[\x00-\x20\x7f~^:?*\\\[\]]/;

function fail(message) {
  throw new TypeError(`Invalid project: ${message}`);
}

export function isValidRepository(repository) {
  if (typeof repository !== 'string') return false;
  const parts = repository.split('/');
  return parts.length === 2 && OWNER.test(parts[0]) && REPOSITORY_NAME.test(parts[1]) && !parts[1].includes('..');
}

export function isValidBranch(branch) {
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 255) return false;
  if (branch === '@' || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/')) return false;
  if (branch.includes('..') || branch.includes('@{') || FORBIDDEN_REF_CHARS.test(branch)) return false;
  if (branch.split('/').some((part) => part.length === 0 || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) return false;
  return true;
}

function validRepoPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('/') || value.includes('\\')) return false;
  if (/[\x00-\x1f\x7f:]/.test(value) || value.split('/').some((part) => part === '' || part === '.' || part === '..')) return false;
  const parts = value.split('/');
  if (parts.some((part) => part.toLowerCase() === '.git')) return false;
  return true;
}

export function isValidPath(value) {
  return validRepoPath(value) && !/^\.github\/workflows(?:\/|$)/i.test(value);
}

export function isValidPathPattern(value) {
  return typeof value === 'string' && isValidPath(value.replace(/\/$/, ''));
}

/** Prefixes include their root. A prefix can also cover a narrower prefix. */
export function matchesPath(pattern, path) {
  return pattern.endsWith('/') ? path === pattern.slice(0, -1) || path.startsWith(pattern) : path === pattern;
}

export function intersectPathScopes(left, right) {
  const overlap = new Set();
  for (const a of left) {
    for (const b of right) {
      if (matchesPath(b, a)) overlap.add(a);
      else if (matchesPath(a, b)) overlap.add(b);
    }
  }
  return [...overlap].sort();
}

// Git and PreTool read the same normalized floor and effective whitelist.
export function validStoredPathFloor(policy) {
  const sortedSet = (values, valid) => Array.isArray(values) &&
    values.every((value, i) => valid(value) && (!i || values[i - 1] < value));
  if (policy.mode === 'strict') {
    if (!sortedSet(policy.allowlist, isValidPathPattern) || !policy.allowlist.length) return false;
  } else if (Object.hasOwn(policy, 'allowlist') || policy.mode !== undefined && policy.mode !== 'open') return false;
  if (!Object.hasOwn(policy, 'floor')) return true;
  const floor = policy.floor;
  if (!isRecord(floor) || Object.keys(floor).some(key => key !== 'allow' && key !== 'deny') ||
      !sortedSet(floor.deny, value => typeof value === 'string' && validRepoPath(value.replace(/\/$/, '')))) return false;
  if (Object.hasOwn(floor, 'allow') && (!sortedSet(floor.allow, isValidPathPattern) || policy.mode !== 'strict' ||
      !policy.allowlist.every(entry => floor.allow.some(rule => matchesPath(rule, entry))))) return false;
  return policy.mode !== 'strict' || policy.allowlist.some(entry => !floor.deny.some(rule => matchesPath(rule, entry)));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function checkFields(value, keys) {
  if (!isRecord(value)) fail('expected an object');
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`unknown field: ${key}`);
}

// Other business types own their config schema. Keep a detached, deterministic JSON snapshot.
function frozenJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Object.freeze(value.map(frozenJson));
  if (!isRecord(value)) fail('container config must contain JSON values');
  return Object.freeze(Object.fromEntries(Object.keys(value).sort().map(key => [key, frozenJson(value[key])])));
}

function parseAllowedPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) fail('allowedPaths must be a non-empty array');
  const allowedPaths = [];
  const seen = new Set();
  for (const item of paths) {
    if (!isValidPathPattern(item)) fail(`invalid or forbidden path: ${String(item)} (expected a relative file path or directory prefix ending in /)`);
    if (seen.has(item)) fail(`duplicate allowed path: ${item}`);
    seen.add(item);
    allowedPaths.push(item);
  }
  return Object.freeze(allowedPaths.sort());
}

function parseSinglePr(value) {
  checkFields(value, SINGLE_PR_KEYS);
  if (Object.hasOwn(value, 'issuePolicy') && !['required', 'off'].includes(value.issuePolicy)) {
    fail('issuePolicy must be required or off');
  }
  if (Object.hasOwn(value, 'issueAdmission') && value.issueAdmission !== 'required') {
    fail('issueAdmission must be required when supplied');
  }
  const issueAdmission = value.issueAdmission ?? (value.issuePolicy === 'required' ? 'required' : undefined);
  let fallbackPaths = value.pathAllowlist;
  if (isRecord(fallbackPaths)) {
    checkFields(fallbackPaths, ['enabled', 'paths']);
    if (Object.hasOwn(fallbackPaths, 'enabled') && typeof fallbackPaths.enabled !== 'boolean') fail('invalid pathAllowlist.enabled');
    fallbackPaths = fallbackPaths.paths;
  }
  const fallback = Object.hasOwn(value, 'pathAllowlist') ? parseAllowedPaths(fallbackPaths) : undefined;
  const allowedPaths = Object.hasOwn(value, 'allowedPaths') ? parseAllowedPaths(value.allowedPaths) : fallback;
  if (!allowedPaths) fail('allowedPaths must be a non-empty array');
  if (typeof value.workflow !== 'string' || !WORKFLOW_FILE.test(value.workflow) || value.workflow.includes('..')) {
    fail('workflow must be a single .yml or .yaml filename');
  }
  if (typeof value.job !== 'string' || !value.job || value.job.length > 255 || value.job.trim() !== value.job || /[\x00-\x1f\x7f]/.test(value.job)) fail('job must be an exact Actions job display name');
  return Object.freeze({
    workflow: value.workflow,
    job: value.job,
    allowedPaths,
    ...(issueAdmission && {issueAdmission}),
    ...(Object.hasOwn(value, 'guardFloor') && {guardFloor: frozenJson(value.guardFloor)}),
  });
}

/** Return the default single-PR container config, including legacy flat profiles. */
export function singlePrContainerConfig(profile) {
  const flat = Object.fromEntries(SINGLE_PR_KEYS.filter(key => Object.hasOwn(profile, key)).map(key => [key, profile[key]]));
  if (profile.containers && Object.hasOwn(profile.containers, 'single-pr')) {
    if (Object.keys(flat).length) fail('configure single-pr at the root or in containers only once');
    return parseSinglePr(profile.containers['single-pr']);
  }
  return Object.keys(flat).length ? parseSinglePr(flat) : null;
}

/** Normalize the default single-PR container to the established flat compatibility view. */
export function parseProject(value) {
  checkFields(value, PROJECT_KEYS);
  if (!Object.hasOwn(value, 'repository') || !isValidRepository(value.repository)) {
    fail('repository must contain a valid owner and repository name');
  }
  if (!Object.hasOwn(value, 'baseBranch') || !isValidBranch(value.baseBranch)) fail('baseBranch is not a valid branch name');
  if (Object.hasOwn(value, 'containers') && !isRecord(value.containers)) fail('containers must be an object');
  const config = singlePrContainerConfig(value);
  const other = [];
  for (const type of Object.keys(value.containers ?? {}).sort()) {
    if (type === 'single-pr') continue;
    if (!type.trim() || type === 'single-pr-default' || !isRecord(value.containers[type])) fail('invalid named container');
    other.push([type, frozenJson(value.containers[type])]);
  }
  return Object.freeze({repository: value.repository, baseBranch: value.baseBranch, ...config,
    ...(other.length && {containers: Object.freeze(Object.fromEntries(other))})});
}

export function requireSinglePrProfile(value) {
  const profile = parseProject(value);
  if (!profile.workflow) fail('single-pr container configuration is required');
  return profile;
}

/** SHA-256 of the delivery binding. Issue admission is evaluated only when opening a new registration. */
export function projectDigest(project) {
  const {issueAdmission, ...binding} = parseProject(project);
  const canonical = JSON.stringify(binding);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function projectAllowsPaths(project, paths, validate) {
  let normalized;
  try {
    normalized = parseProject(project);
  } catch {
    return false;
  }
  if (!Array.isArray(paths) || paths.length === 0) return false;
  return paths.every(item => validate(item) && normalized.allowedPaths?.some(rule => matchesPath(rule, item)));
}

export const allowsChangedPaths = (project, paths) => projectAllowsPaths(project, paths, isValidPath);
export const allowsPathScope = (project, paths) => projectAllowsPaths(project, paths, isValidPathPattern);

/**
 * 项目路径白名单：每行一个仓内精确相对路径或以 / 结尾的目录前缀（或等价的字符串数组）。
 * 空行忽略，同一路径只保留一次，结果排序后冻结。任何无效路径都使整份名单被拒绝。
 */
export function parsePathAllowlist(value) {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split('\n') : null;
  if (!items) throw new TypeError('路径白名单须为每行一个路径的文本');
  const paths = [];
  for (const raw of items) {
    if (typeof raw !== 'string') throw new TypeError('路径白名单的每一项须为路径文本');
    const item = raw.trim();
    if (!item) continue;
    if (!isValidPathPattern(item)) {
      throw new TypeError('路径白名单含无效路径「' + item + '」：每行须为仓内精确相对路径或以单个 / 结尾的目录前缀，' +
        '路径不得含空段、.、..、.git、.github/workflows、冒号或反斜杠');
    }
    if (!paths.includes(item)) paths.push(item);
  }
  return Object.freeze(paths.sort());
}
