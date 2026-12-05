import { evaluateClarificationScope } from '../domain/guard-floor.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isValidPath } from '../domain/project.mjs';

export const sha = /^[0-9a-f]{40}$/;
export const draftPath = topic => `.scratch/${topic}/spec.md`;
export const textVersion = text => text === null ? null : createHash('sha256').update(text).digest('hex');

function topicFile(root, relative, create) {
  if (!relative.startsWith('.scratch/') || !isValidPath(relative) || realpathSync(root) !== root) {
    throw new Error('主题资料须在已核对的工作树内');
  }
  const parts = relative.split('/');
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    let stat = lstatSync(directory, {throwIfNoEntry: false});
    if (!stat && create) {
      mkdirSync(directory);
      stat = lstatSync(directory);
    }
    if (!stat) return null;
    if (!stat.isDirectory()) throw new Error('主题资料的父目录被替换，请核对原树');
  }
  const filename = path.join(directory, parts.at(-1));
  const stat = lstatSync(filename, {throwIfNoEntry: false});
  if (stat && !stat.isFile()) throw new Error('主题资料须为普通文件，请恢复原树中的文件');
  return filename;
}

export function readTopicFile(root, relative, encoding = 'utf8') {
  const filename = topicFile(root, relative, false);
  if (!filename) return null;
  let fd;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error('主题资料须为普通文件');
    return readFileSync(fd, encoding);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeTopicFile(root, relative, text) {
  const filename = topicFile(root, relative, true);
  const temporary = path.join(path.dirname(filename), '.' + randomUUID());
  try {
    writeFileSync(temporary, text, {flag: 'wx', mode: 0o600});
    renameSync(temporary, filename);
  } finally {
    if (lstatSync(temporary, {throwIfNoEntry: false})) unlinkSync(temporary);
  }
}

// Short local Git operations can run inside the same SQLite write transaction as the version check.
export function topicGit(root, args) {
  const env = {...process.env};
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
  return execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
    cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
  });
}

export function pinnedDraft(root, commit, relative, markdown) {
  if (!sha.test(commit) || topicGit(root, ['cat-file', '-t', commit]).trim() !== 'commit') {
    throw new Error('需要原草稿的完整提交');
  }
  const object = commit + ':' + relative;
  const blob = topicGit(root, ['rev-parse', '--verify', object]).trim();
  if (!sha.test(blob) || topicGit(root, ['cat-file', '-t', blob]).trim() !== 'blob' ||
      topicGit(root, ['cat-file', 'blob', blob]) !== markdown) {
    throw new Error('固定草稿与回读内容不符，请在原树重新保存并核对整版');
  }
  return {commit, path: relative, blob};
}

// 只提交这一个路径，不夹带协调者在主题树暂存的其他文件；磁盘内容与 HEAD 相同（含重入）时不产生提交。
export function commitTopicFile(root, topic, relative, message) {
  evaluateClarificationScope(topic, [relative]);
  const blob = topicGit(root, ['hash-object', '--no-filters', '--', relative]).trim();
  const entry = topicGit(root, ['ls-tree', 'HEAD', '--', relative]);
  if (!entry.startsWith('100644 blob ' + blob + '\t') && !entry.startsWith('100755 blob ' + blob + '\t')) {
    const [head, privateDir, common] = topicGit(root, ['rev-parse', '--path-format=absolute', 'HEAD',
      '--absolute-git-dir', '--git-common-dir']).trimEnd().split('\n');
    // Run normal commit hooks against a detached candidate and its own index.
    // Only publish the verified tree if the real branch still has its original tip.
    const candidate = mkdtempSync(path.join(privateDir, 'clarification-commit-'));
    try {
      writeFileSync(path.join(candidate, 'commondir'), common + '\n');
      writeFileSync(path.join(candidate, 'HEAD'), head + '\n');
      const git = args => topicGit(root, ['--git-dir=' + candidate, '--work-tree=' + root, ...args]);
      git(['read-tree', head]);
      git(['add', '--force', '--', relative]);
      git(['commit', '-m', message]);
      const commit = git(['rev-parse', 'HEAD']).trim();
      const changes = git(['diff-tree', '--no-renames', '--name-only', '-r', '-z', head, commit, '--']);
      evaluateClarificationScope(topic, changes.split('\0').filter(Boolean));
      topicGit(root, ['update-ref', '-m', message, 'HEAD', commit, head]);
      topicGit(root, ['reset', '-q', commit, '--', relative]);
    } finally { rmSync(candidate, {recursive: true, force: true}); }
  }
  return topicGit(root, ['rev-parse', '--verify', 'HEAD']).trim();
}

export function freezeDraft(root, topic, relative, markdown) {
  const commit = commitTopicFile(root, topic, relative, '固定调查草稿 ' + relative);
  return pinnedDraft(root, commit, relative, markdown);
}
