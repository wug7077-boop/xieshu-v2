import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';

function git(root, ...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull, GIT_LITERAL_PATHSPECS: '1'},
  });
}

export function checkoutRepository(root) {
  if (git(root, 'rev-parse', '--show-toplevel').trim() !== root) throw new Error('请指定 Git 仓库根目录');
  const origin = git(root, 'remote').split('\n').includes('origin')
    ? git(root, 'config', '--get', 'remote.origin.url').trim().replace(/\.git$/, '') : '';
  const match = origin.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/);
  if (origin && (!match || match[1].startsWith('local/'))) throw new Error('无法核对 GitHub origin，local/ 只供无远端本地样例');
  const repository = match ? match[1] : 'local/' + path.basename(root);
  return repository;
}

export function checkout(root) {
  return {repository:checkoutRepository(root), headSha: git(root, 'rev-parse', '--verify', 'HEAD^{commit}').trim(),
    dirty: !!git(root, 'status', '--porcelain').trim()};
}

function gitReadOnly(root, ...args) {
  return execFileSync('git', ['--no-optional-locks', '--no-replace-objects', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull, GIT_LITERAL_PATHSPECS: '1'},
  });
}

// Read-only local mainline inspection. Never fetch, pull, checkout, or acquire optional index locks.
// Linked worktrees and non-default branches never impersonate the local mainline.
export function inspectLocalMainline(root, {repository, defaultBranch = null, remoteHeadSha = null} = {}) {
  const observedAt = new Date().toISOString();
  const base = {
    repository, defaultBranch: defaultBranch ?? null, branch: null, headSha: null,
    dirty: null, dirtyCount: null, isLinkedWorktree: false,
    checkoutRole: 'unavailable', syncStatus: 'unknown',
    ahead: null, behind: null, remoteHeadSha: remoteHeadSha ?? null,
    reason: null, observedAt,
  };
  let resolved;
  try {
    resolved = realpathSync(root);
    const actualRepo = checkoutRepository(resolved);
    if (repository && actualRepo !== repository) {
      return {...base, reason: '本地检出仓库与配置不符'};
    }
    base.repository = repository ?? actualRepo;
  } catch {
    return {...base, reason: '本地检出路径不可达或不是有效 Git 仓库'};
  }
  try {
    const gitDir = realpathSync(path.resolve(resolved, gitReadOnly(resolved, 'rev-parse', '--git-dir').trim()));
    const commonDir = realpathSync(path.resolve(resolved, gitReadOnly(resolved, 'rev-parse', '--git-common-dir').trim()));
    const isLinkedWorktree = gitDir !== commonDir;
    const branch = gitReadOnly(resolved, 'branch', '--show-current').trim() || null;
    const headSha = gitReadOnly(resolved, 'rev-parse', '--verify', 'HEAD^{commit}').trim();
    const porcelain = gitReadOnly(resolved, 'status', '--porcelain').trim();
    const dirtyCount = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
    const dirty = dirtyCount > 0;
    const common = {...base, branch, headSha, dirty, dirtyCount, isLinkedWorktree};
    if (isLinkedWorktree) {
      return {...common, checkoutRole: 'task-worktree', syncStatus: 'unknown',
        reason: '检测到独立任务工作树，不作为本地主线'};
    }
    if (!defaultBranch) {
      return {...common, checkoutRole: 'unknown', syncStatus: 'unknown',
        reason: '缺少项目默认分支依据，无法确认本地主线'};
    }
    if (branch !== defaultBranch) {
      return {...common, checkoutRole: 'other-branch', syncStatus: 'unknown',
        reason: branch ? `当前检出位于 ${branch}，非默认分支 ${defaultBranch}` : `当前处于分离头，非默认分支 ${defaultBranch}`};
    }
    if (!remoteHeadSha) {
      return {...common, checkoutRole: 'mainline-checkout', syncStatus: 'unknown',
        reason: '远程主线尚未核对，无法比较同步状态'};
    }
    try {
      gitReadOnly(resolved, 'cat-file', '-e', `${remoteHeadSha}^{commit}`);
    } catch {
      return {...common, checkoutRole: 'mainline-checkout', syncStatus: 'unknown',
        reason: '本地对象库不含远程主线提交（未自动拉取）'};
    }
    const counts = gitReadOnly(resolved, 'rev-list', '--left-right', '--count', `${remoteHeadSha}...${headSha}`).trim();
    const match = /^(\d+)\s+(\d+)$/.exec(counts);
    if (!match) {
      return {...common, checkoutRole: 'mainline-checkout', syncStatus: 'unknown',
        reason: '无法解析本地与远程主线的提交差异'};
    }
    const behind = Number(match[1]);
    const ahead = Number(match[2]);
    const syncStatus = ahead === 0 && behind === 0 ? 'synced'
      : ahead > 0 && behind === 0 ? 'ahead'
      : ahead === 0 && behind > 0 ? 'behind'
      : 'diverged';
    return {...common, checkoutRole: 'mainline-checkout', syncStatus, ahead, behind, reason: null};
  } catch {
    return {...base, reason: '读取本地主线检出状态失败'};
  }
}

export function architecture(root, repository, headSha, components = []) {
  const model = repository === 'wug7077-boop/xieshu-v2'
    ? JSON.parse(git(root, 'show', headSha + ':docs/explanation/design/architecture-model.json'))
    : {nodes: [], edges: []};
  const nodes = new Map(model.nodes.map(row => [row.id, row]));
  for (const {id, title, paths = []} of components) {
    const current = nodes.get(id);
    nodes.set(id, {id, title, codePaths: [...new Set([...(current?.codePaths ?? []), ...paths])]});
  }
  const paths = new Set([...nodes.values()].flatMap(node => node.codePaths));
  const blobs = trackedFiles(root, headSha, paths);
  return {repository, headSha, edges: model.edges.map(({from, to}) => ({from, to})),
    nodes: [...nodes.values()].map(({id, title, codePaths}) => ({id, title,
      paths: blobs.filter(({path:file}) => codePaths.some(p => file === p || file.startsWith(p + '/')))}))};
}

export function trackedFiles(root, headSha, paths) {
  const blobs = new Map();
  if (paths.size) {
    for (const entry of git(root, 'ls-tree', '-rz', headSha, '--', ...paths).split('\0')) {
      const match = entry.match(/^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/);
      if (match) blobs.set(match[2], match[1]);
    }
  }
  return [...blobs].map(([path,blob]) => ({path,blob}));
}
