import { createHash } from 'node:crypto';

const REQUIRED_KEYS = ['repository', 'baseBranch', 'workflow', 'job', 'allowedPaths'];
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

export function isValidPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('/') || value.includes('\\')) return false;
  if (/[\x00-\x1f\x7f:]/.test(value) || value.split('/').some((part) => part === '' || part === '.' || part === '..')) return false;
  const parts = value.split('/');
  if (parts.some((part) => part.toLowerCase() === '.git')) return false;
  if (parts[0].toLowerCase() === '.github' && parts[1]?.toLowerCase() === 'workflows') return false;
  return true;
}

/** Validate and normalize an untrusted project profile into a frozen value. */
export function parseProject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('expected an object');
  const keys = Object.keys(value).filter(key => key !== 'issueAdmission').sort();
  if (keys.length !== REQUIRED_KEYS.length || keys.some((key, i) => key !== [...REQUIRED_KEYS].sort()[i])) {
    fail(`expected exactly these fields: ${REQUIRED_KEYS.join(', ')}`);
  }

  if (!isValidRepository(value.repository)) {
    fail('repository must contain a valid owner and repository name');
  }
  if (!isValidBranch(value.baseBranch)) fail('baseBranch is not a valid branch name');
  if (typeof value.workflow !== 'string' || !WORKFLOW_FILE.test(value.workflow) || value.workflow.includes('..')) {
    fail('workflow must be a single .yml or .yaml filename');
  }
  if (typeof value.job !== 'string' || !value.job || value.job.length > 255 || value.job.trim() !== value.job || /[\x00-\x1f\x7f]/.test(value.job)) fail('job must be an exact Actions job display name');
  if (!Array.isArray(value.allowedPaths) || value.allowedPaths.length === 0) fail('allowedPaths must be a non-empty array');
  if (Object.hasOwn(value, 'issueAdmission') && value.issueAdmission !== 'required') {
    fail('issueAdmission must be required when supplied');
  }

  const allowedPaths = [];
  const seen = new Set();
  for (const item of value.allowedPaths) {
    if (!isValidPath(item)) fail(`invalid or forbidden path: ${String(item)}`);
    if (seen.has(item)) fail(`duplicate allowed path: ${item}`);
    seen.add(item);
    allowedPaths.push(item);
  }
  allowedPaths.sort();

  return Object.freeze({
    repository: value.repository,
    baseBranch: value.baseBranch,
    workflow: value.workflow,
    job: value.job,
    allowedPaths: Object.freeze(allowedPaths),
    ...(value.issueAdmission && {issueAdmission: value.issueAdmission}),
  });
}

/** SHA-256 of the delivery binding. Issue admission is evaluated only when opening a new registration. */
export function projectDigest(project) {
  const normalized = parseProject(project);
  const canonical = JSON.stringify({
    repository: normalized.repository,
    baseBranch: normalized.baseBranch,
    workflow: normalized.workflow,
    job: normalized.job,
    allowedPaths: normalized.allowedPaths,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Return true only when every non-empty changed path is explicitly allowlisted. */
export function allowsChangedPaths(project, paths) {
  let normalized;
  try {
    normalized = parseProject(project);
  } catch {
    return false;
  }
  if (!Array.isArray(paths) || paths.length === 0) return false;
  const allowed = new Set(normalized.allowedPaths);
  return paths.every((item) => isValidPath(item) && allowed.has(item));
}

/**
 * 项目路径白名单：每行一个仓库内的精确相对文件路径（或等价的字符串数组），可以列出尚不存在的文件。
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
    if (!isValidPath(item)) {
      throw new TypeError('路径白名单含无效路径「' + item + '」：每行须为仓库内的精确相对文件路径，不含 .git、' +
        '.github/workflows、..、冒号或反斜杠');
    }
    if (!paths.includes(item)) paths.push(item);
  }
  return Object.freeze(paths.sort());
}
