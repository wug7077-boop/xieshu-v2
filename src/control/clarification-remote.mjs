import { posix } from 'node:path';
import { marked, Renderer } from 'marked';
import { api } from '../github/api.mjs';
import { githubStatus } from '../github/project-remote.mjs';

const sha = /^[0-9a-f]{40}$/;
const encodePath = path => path.split('/').map(encodeURIComponent).join('/');

class ObservationIssue extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
  }
}

function requireFact(condition, reason = 'incomplete-remote-evidence') {
  if (!condition) throw new ObservationIssue('unverified', reason);
}

function match(actual, expected, reason) {
  requireFact(actual !== undefined && actual !== null);
  if (actual !== expected) throw new ObservationIssue('blocked', reason);
}

function failure(error) {
  if (error instanceof ObservationIssue) return {status: error.status, reason: error.message};
  const http = githubStatus(error);
  return {status: 'unverified', reason: http ? 'remote-http-' + http : 'remote-read-failed'};
}

async function readPull(read, repository, destination, observation) {
  const pull = await read('pulls/' + destination.pr);
  observation.pull = {number: pull?.number, baseRepository: pull?.base?.repo?.full_name,
    headRepository: pull?.head?.repo?.full_name, base: pull?.base?.ref, head: pull?.head?.sha,
    state: pull?.state, merged: pull?.merged};
  match(pull?.number, destination.pr, 'pull-request-number-mismatch');
  match(pull.base?.repo?.full_name?.toLowerCase(), repository.toLowerCase(), 'base-repository-mismatch');
  match(pull.base?.ref, destination.base, 'base-branch-mismatch');
  requireFact(sha.test(pull.head?.sha));
  match(pull.head.sha, destination.reviewedHead, 'reviewed-head-mismatch');
  if (pull.state === 'open' && pull.merged === false) throw new ObservationIssue('pending-merge', 'pull-request-open');
  if (pull.state === 'closed' && pull.merged === false) throw new ObservationIssue('blocked', 'pull-request-closed-without-merge');
  requireFact(pull.state === 'closed' && pull.merged === true && sha.test(pull.merge_commit_sha), 'incomplete-merge-receipt');
  observation.mergeSha = pull.merge_commit_sha;
}

async function readCommitRef(read, ref, observation) {
  observation.ref = ref;
  const refs = await read('git/matching-refs/' + encodePath(ref.slice('refs/'.length)));
  requireFact(Array.isArray(refs) && refs.every(row => typeof row?.ref === 'string'));
  const exact = refs.find(row => row.ref === ref);
  if (!exact) throw new ObservationIssue('blocked', 'remote-ref-missing');
  let object = exact.object;
  requireFact(sha.test(object?.sha));
  observation.refObject = {sha: object.sha, type: object.type};
  const seen = new Set();
  while (object?.type === 'tag') {
    requireFact(sha.test(object.sha) && !seen.has(object.sha));
    seen.add(object.sha);
    const tag = await read('git/tags/' + object.sha);
    requireFact(tag?.sha === object.sha);
    object = tag.object;
  }
  requireFact(object?.type === 'commit' && sha.test(object.sha));
  observation.tip = object.sha;
}

async function readTip(read, destination, observation) {
  const ref = destination.kind === 'fixed-ref' ? destination.ref : 'refs/heads/' + destination.base;
  await readCommitRef(read, ref, observation);
  const {tip} = observation;
  if (destination.kind === 'fixed-ref') {
    match(tip, destination.commit, 'fixed-ref-commit-changed');
  } else {
    // Squash/rebase can rewrite the reviewed commit. Compare the PR merge result.
    if (!(await containsCommit(read, tip, observation.mergeSha))) {
      throw new ObservationIssue('blocked', 'merge-not-reachable');
    }
  }
}

async function containsCommit(read, tip, commit) {
  if (tip === commit) return true;
  requireFact(sha.test(commit));
  const comparison = await read('compare/' + commit + '...' + tip + '?per_page=1');
  requireFact(comparison?.base_commit?.sha === commit &&
    sha.test(comparison?.merge_base_commit?.sha) && ['ahead', 'behind', 'diverged'].includes(comparison.status));
  return comparison.status === 'ahead' && comparison.merge_base_commit.sha === commit;
}

async function readRepository(read, repository, repositoryId) {
  const repo = await read('');
  match(repo?.full_name?.toLowerCase(), repository.toLowerCase(), 'repository-mismatch');
  if (repositoryId != null) match(repo?.id, repositoryId, 'repository-id-mismatch');
  return repo;
}

export async function recheckArchiveRef(repository, {repositoryId, ref, tip}, head, request = api) {
  const read = endpoint => request(repository, endpoint);
  try {
    await readRepository(read, repository, repositoryId);
    const observation = {};
    await readCommitRef(read, ref, observation);
    match(observation.tip, tip, 'archive-ref-commit-changed');
  } catch {
    return null;
  }
  // The hosted tip may not be in the topic's local object database yet.
  const containsHead = await containsCommit(read, tip, head).catch(() => false);
  return {ref, tip, provenHead: containsHead ? head : null};
}

async function snapshotFiles(read, tip) {
  const commit = await read('git/commits/' + tip);
  requireFact(commit?.sha === tip && sha.test(commit.tree?.sha));
  const trees = new Map();
  return async path => {
    let entry = {type: 'tree', sha: commit.tree.sha};
    for (const name of path.split('/')) {
      if (entry?.type !== 'tree') return null;
      if (!trees.has(entry.sha)) trees.set(entry.sha, read('git/trees/' + entry.sha));
      const tree = await trees.get(entry.sha);
      requireFact(tree?.sha === entry.sha && Array.isArray(tree.tree));
      entry = tree.tree.find(row => row.path === name);
      // A 404 or truncated directory cannot attest that a material is missing.
      if (!entry) {
        requireFact(tree.truncated === false, 'incomplete-remote-tree');
        return null;
      }
      requireFact(sha.test(entry.sha));
    }
    return entry;
  };
}

function resolveLink(readerPath, href) {
  if (/^(?:[a-z][\w+.-]*:|\/\/)|[\\\x00-\x1f]/i.test(href)) return null;
  const relative = href.split(/[?#]/, 1)[0];
  if (!relative) return null;
  let decoded;
  try { decoded = decodeURIComponent(relative); } catch { return null; }
  // GitHub resolves root-relative Markdown links from the repository root.
  const target = decoded.startsWith('/') ? posix.normalize(decoded).slice(1) :
    posix.normalize(posix.join(posix.dirname(readerPath), decoded));
  return target && !target.startsWith('../') ? target : null;
}

function linkedPaths(text, readerPath) {
  const links = new Map();
  const renderer = new Renderer();
  // Collect the links Markdown actually renders. Code, images and image alt text
  // can contain link syntax without giving the reader a navigable document.
  renderer.link = ({href}) => {
    const target = resolveLink(readerPath, href);
    if (target) links.set(target, href);
    return '';
  };
  marked.parse(text, {renderer, async: false});
  return links;
}

const regularFile = entry => entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode);

async function readerLinks(read, locate, readerPath, observation) {
  const entry = await locate(readerPath);
  if (!entry) throw new ObservationIssue('blocked', 'reader-file-missing');
  if (!regularFile(entry)) throw new ObservationIssue('blocked', 'reader-not-file');
  observation.readerBlob = entry.sha;
  if (!/\.(?:md|mdown|markdown)$/i.test(readerPath)) throw new ObservationIssue('blocked', 'reader-not-markdown');
  const blob = await read('git/blobs/' + entry.sha);
  requireFact(blob?.sha === entry.sha && blob.encoding === 'base64' && typeof blob.content === 'string');
  return linkedPaths(Buffer.from(blob.content, 'base64').toString('utf8'), readerPath);
}

async function inspectFiles(read, group, observation) {
  const locate = await snapshotFiles(read, observation.tip);
  const needsLinks = group.readerPath && group.files.some(file => file.targetPath !== group.readerPath);
  let links, readerFailure;
  if (needsLinks) {
    try { links = await readerLinks(read, locate, group.readerPath, observation); }
    catch (error) { readerFailure = failure(error); }
  }
  for (const file of group.files) {
    const item = {path: file.path, targetPath: file.targetPath, blobSha: file.blobSha};
    observation.items.push(item);
    try {
      const entry = await locate(file.targetPath);
      if (!entry) throw new ObservationIssue('blocked', 'file-missing');
      if (!regularFile(entry)) throw new ObservationIssue('blocked', 'target-not-file');
      item.observedBlob = entry.sha;
      match(entry.sha, file.blobSha, 'file-version-mismatch');
      if (group.readerPath && group.readerPath !== file.targetPath) {
        if (readerFailure) { Object.assign(item, readerFailure); continue; }
        item.href = links.get(file.targetPath);
        if (!item.href) throw new ObservationIssue('blocked', 'reader-link-missing');
      }
      item.status = 'delivered';
    } catch (error) { Object.assign(item, failure(error)); }
  }
  const failed = observation.items.find(item => item.status === 'unverified') ??
    observation.items.find(item => item.status !== 'delivered');
  return failed ? {status: failed.status, reason: failed.reason} : {status: 'delivered'};
}

/** Collect one normalized agreement group's evidence without a database or remote write. */
export async function observeDeliveryGroup(repository, group, {request = api, repositoryId} = {}) {
  const {destination} = group;
  const read = endpoint => request(repository, endpoint);
  const observation = {repository, destination, readerPath: group.readerPath, items: []};
  try {
    requireFact(group.files.length > 0 && ['target-branch', 'fixed-ref'].includes(destination.kind));
    const repo = await readRepository(read, repository, repositoryId);
    observation.repositoryId = repo.id;
    if (destination.kind === 'target-branch') await readPull(read, repository, destination, observation);
    await readTip(read, destination, observation);
    const outcome = await inspectFiles(read, group, observation);
    return {...observation, ...outcome};
  } catch (error) {
    const outcome = failure(error);
    observation.items = group.files.map(({path, targetPath, blobSha}) => ({path, targetPath, blobSha, ...outcome}));
    return {...observation, ...outcome};
  }
}
