import { execFileSync } from 'node:child_process';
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
