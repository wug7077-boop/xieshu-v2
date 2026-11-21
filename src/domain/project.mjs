import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const REQUIRED_KEYS = ['repository', 'baseBranch', 'workflow', 'job', 'allowedPaths'];
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:yml|yaml)$/;
const FORBIDDEN_REF_CHARS = /[\x00-\x20\x7f~^:?*\\\[\]]/;

function fail(message) {
  throw new TypeError(`Invalid project: ${message}`);
}

export function isValidBranch(branch) {
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 255) return false;
  if (branch === '@' || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/')) return false;
  if (branch.includes('..') || branch.includes('@{') || FORBIDDEN_REF_CHARS.test(branch)) return false;
  if (branch.split('/').some((part) => part.length === 0 || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) return false;
  return true;
}

function isValidPath(value) {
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
  const keys = Object.keys(value).sort();
  if (keys.length !== REQUIRED_KEYS.length || keys.some((key, i) => key !== [...REQUIRED_KEYS].sort()[i])) {
    fail(`expected exactly these fields: ${REQUIRED_KEYS.join(', ')}`);
  }

  if (typeof value.repository !== 'string') fail('repository must be owner/repo');
  const repositoryParts = value.repository.split('/');
  if (repositoryParts.length !== 2 || !OWNER.test(repositoryParts[0]) || !REPOSITORY_NAME.test(repositoryParts[1]) ||
      repositoryParts[1].includes('..')) {
    fail('repository must contain a valid owner and repository name');
  }
  if (!isValidBranch(value.baseBranch)) fail('baseBranch is not a valid branch name');
  if (typeof value.workflow !== 'string' || !WORKFLOW_FILE.test(value.workflow) || value.workflow.includes('..')) {
    fail('workflow must be a single .yml or .yaml filename');
  }
  if (typeof value.job !== 'string' || !value.job || value.job.length > 255 || value.job.trim() !== value.job || /[\x00-\x1f\x7f]/.test(value.job)) fail('job must be an exact Actions job display name');
  if (!Array.isArray(value.allowedPaths) || value.allowedPaths.length === 0) fail('allowedPaths must be a non-empty array');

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
  });
}

/** SHA-256 of the canonical, validated profile representation. */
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

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * Read a JSON profile from outside the target worktree. Resolving both paths
 * before reading prevents a symlink inside the worktree from becoming a trust
 * source for the operation.
 */
export async function readProject(filename, { worktreePath } = {}) {
  if (typeof filename !== 'string' || filename.length === 0) fail('filename is required');
  if (typeof worktreePath !== 'string' || worktreePath.length === 0) fail('worktreePath is required');

  const [realFile, realWorktree] = await Promise.all([realpath(filename), realpath(worktreePath)]);
  if (isWithin(realWorktree, realFile)) fail('config file must be outside the target worktree');

  const source = await readFile(realFile, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new TypeError(`Invalid project: config is not valid JSON (${error.message})`);
  }
  return parseProject(parsed);
}
