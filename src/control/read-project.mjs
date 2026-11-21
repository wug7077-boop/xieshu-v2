import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseProject } from '../domain/project.mjs';

function fail(message) {
  throw new TypeError(`Invalid project: ${message}`);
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
