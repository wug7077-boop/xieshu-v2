import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { precommitGate } from './precommit-gate.mjs';

const exec = promisify(execFile);
const prefix = 'xieshu-precommit-';
const marker = 'xieshu-precommit-smoke-v2\n';
// Keep fixture commands away from ambient Git directories, templates and user config.
export function smokeGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  return env;
}

export async function smokeGit(cwd, args, { missing = false } = {}) {
  try {
    const { stdout } = await exec('git', args, { cwd, env: smokeGitEnv() });
    return stdout.replace(/\n$/, '');
  } catch (error) {
    if (missing && error.code === 1 && !error.stderr) return undefined;
    throw new Error(`Git fixture: ${error.stderr?.trim() || error.message}`);
  }
}
async function ifPresent(read) {
  try { return await read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function init() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), prefix));
  const main = path.join(root, 'main');
  const target = path.join(root, 'target');
  const sibling = path.join(root, 'sibling');
  try {
    await smokeGit(root, ['init', '--template=', '-b', 'main', main]);
    await smokeGit(main, ['config', '--local', 'extensions.worktreeConfig', 'true']);
    await smokeGit(main, ['config', '--local', 'user.name', 'Xieshu Smoke']);
    await smokeGit(main, ['config', '--local', 'user.email', 'smoke@example.invalid']);
    await smokeGit(main, ['commit', '--allow-empty', '-m', 'Fixture baseline']);
    await smokeGit(main, ['worktree', 'add', '-b', 'target', target]);
    await smokeGit(main, ['worktree', 'add', '-b', 'sibling', sibling]);
    await writeFile(path.join(root, '.xieshu-smoke'), marker, { flag: 'wx' });
    return { root, main, target, sibling };
  } catch (error) {
    await rm(root, { recursive: true });
    throw error;
  }
}

export async function openFixture(root) {
  const temp = await realpath(tmpdir());
  if (path.dirname(root) !== temp || !path.basename(root).startsWith(prefix) ||
      await ifPresent(() => realpath(root)) !== root ||
      await ifPresent(() => readFile(path.join(root, '.xieshu-smoke'), 'utf8')) !== marker) {
    throw new Error('请使用 precommit-smoke init 返回的临时 fixture 路径');
  }
  const target = path.join(root, 'target');
  const common = path.join(root, 'main', '.git');
  return { target, expectedCommon: common };
}

export async function precommitSmoke(action, root) {
  if (action === 'init' && root === undefined) return init();
  if (!['status', 'enable', 'disable', 'uninstall'].includes(action) || !root) {
    throw new Error('用法: node bin/project.mjs precommit-smoke init | status|enable|disable|uninstall <fixture 绝对路径>');
  }
  return precommitGate(action, await openFixture(root), smokeGit);
}
