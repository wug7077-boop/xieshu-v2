import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { allowsChangedPaths, projectDigest } from '../domain/project.mjs';
import { command, orca } from './native-orca.mjs';
import { openWriterClaims } from './writer-claims.mjs';

const exec = promisify(execFile);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][\w.-]{0,127}$/.test(value);
const blocked = (reason, details = {}) => ({status: 'blocked', reason, ...details});

async function ancestor(git, before, after) {
  try {
    await git('merge-base', '--is-ancestor', before, after);
    return true;
  } catch (error) {
    if (error.code === 1) return false;
    throw error;
  }
}

async function mergeTree(git, left, right) {
  try {
    const [tree] = (await git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', left, right)).split('\0');
    if (!sha(tree)) throw new Error('Git 未返回完整的整合树 SHA');
    return {tree};
  } catch (error) {
    const [tree, ...paths] = typeof error.stdout === 'string' ? error.stdout.split('\0') : [];
    if (error.code !== 1 || !sha(tree)) throw error;
    return blocked('integration-conflict', {paths: [...new Set(paths.filter(Boolean))].sort()});
  }
}

async function commitTree(cwd, tree, parents, time, message) {
  const env = {...process.env};
  for (const variable of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE']) {
    delete env[variable];
  }
  const identity = 'Xieshu V2';
  const email = 'integration@xieshu.invalid';
  const date = '@' + time + ' +0000';
  Object.assign(env, {
    GIT_AUTHOR_NAME: identity,
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: identity,
    GIT_COMMITTER_EMAIL: email,
    GIT_COMMITTER_DATE: date,
  });
  const {stdout} = await exec('git', ['-c', 'commit.gpgSign=false', 'commit-tree', tree,
    ...parents.flatMap(parent => ['-p', parent]), '-m', message], {cwd, env, encoding: 'utf8', timeout: 30_000});
  const result = stdout.trim();
  if (!sha(result)) throw new Error('Git 未返回完整的整合提交 SHA');
  return result;
}

async function assemble({project, target, slices, baseSha, operationId, workflowId}, git) {
  const parents = [baseSha, ...slices.map(slice => slice.sha)];
  if (!parents.every(sha) || new Set(parents).size !== parents.length) {
    return blocked('invalid-integration-heads');
  }
  for (const slice of slices) {
    if (!sha(slice.baseSha) || slice.sha === slice.baseSha ||
        !await ancestor(git, slice.baseSha, slice.sha) || !await ancestor(git, slice.baseSha, baseSha) ||
        await ancestor(git, slice.sha, baseSha)) {
      return blocked('integration-ancestry-mismatch', {sliceId: slice.id});
    }
  }

  const [left, right] = slices;
  const first = await mergeTree(git, baseSha, left.sha);
  if (first.status === 'blocked') return {...first, sliceId: left.id};
  const times = await Promise.all(parents.map(parent => git('show', '-s', '--format=%ct', parent)));
  if (!times.every(value => /^\d+$/.test(value.trim()))) throw new Error('缺少整合父提交的时间');
  const time = Math.max(...times.map(Number));
  const interim = await commitTree(target.tree.path, first.tree, [baseSha, left.sha], time, 'Prepare slice integration tree');
  const combined = await mergeTree(git, interim, right.sha);
  if (combined.status === 'blocked') return {...combined, sliceId: right.id};

  const changed = (await git('diff', '--no-renames', '--name-only', '-z', baseSha, combined.tree)).split('\0');
  changed.pop();
  if (!allowsChangedPaths(project, changed)) return blocked('integration-outside-allowed-paths');

  const message = ['Integrate two accepted slice candidates', '', 'Xieshu-Workflow: ' + workflowId,
    'Xieshu-Integration: ' + operationId, 'Xieshu-Base: ' + baseSha,
    ...slices.map(slice => 'Xieshu-Slice: ' + slice.id + ' ' + slice.sha)].join('\n');
  const candidate = await commitTree(target.tree.path, combined.tree, parents, time, message);
  return {status: 'assembled', sha: candidate};
}

async function workingOperation(gitDir) {
  const names = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock'];
  for (const name of names) {
    try {
      await stat(path.join(gitDir, name));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

async function readCheckout(target, git) {
  const head = (await git('rev-parse', 'HEAD')).trim();
  const branch = (await git('symbolic-ref', '--quiet', 'HEAD').catch(error => {
    if (error.code === 1) return '';
    throw error;
  })).trim();
  const dirty = await git('status', '--porcelain=v1', '-z');
  return {head, clean: !dirty && !await workingOperation(target.resource.gitDir), branch};
}

async function noAttachedAgent(target, run) {
  const {result} = await orca(run, ['agent', 'list', '--worktree', 'identity:' + target.resource.workspaceIdentity], target.repo.path);
  if (result.truncated || !Array.isArray(result.agents)) {
    throw new Error('未能完整回读整合工作树的 Orca 会话');
  }
  return result.agents.length === 0;
}

/** A retry may recompute Git objects. Only the active resource holder may advance the checkout. */
export async function prepareIntegrationCandidate(input, {run = command} = {}) {
  const {project, target, slices, baseSha, operationId, workflowId} = input;
  if (!identifier(workflowId) || !identifier(operationId) || !Array.isArray(slices) ||
      slices.length !== 2 || slices.some(slice => !identifier(slice?.id))) {
    return blocked('invalid-integration-plan');
  }
  if (target.resource.repository !== project.repository ||
      slices.some(slice => slice.workspaceIdentity === target.resource.workspaceIdentity ||
        'refs/heads/' + slice.branch === target.tree.branch)) {
    return blocked('integration-workspace-not-independent');
  }

  // A per-checkout transaction serializes the same operation on restarts and concurrent Workers.
  // The writer ledger below also fences tasks targeting the same physical checkout through another identity.
  const lock = new DatabaseSync(path.join(target.resource.gitDir, 'xieshu-v2-integration.sqlite'));
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error.errcode === 5) return {status: 'pending', reason: 'integration-in-progress'};
      throw error;
    }

    const git = (...args) => run('git', args, target.tree.path);
    const before = await readCheckout(target, git);
    if (before.branch !== target.tree.branch) return blocked('integration-branch-changed');
    if (!before.clean) return blocked('integration-worktree-dirty');
    if (!await noAttachedAgent(target, run)) return blocked('integration-session-attached');

    const assembled = await assemble(input, git);
    if (assembled.status === 'blocked') return assembled;
    const expected = assembled.sha;
    if (before.head !== baseSha && before.head !== expected) return blocked('integration-head-changed');
    const receipt = {status: 'prepared', sha: expected};
    const claim = {...target.resource, workflowId, sliceId: 'integration', operationId,
      scopeDigest: createHash('sha256').update(JSON.stringify([projectDigest(project), target.tree.branch, baseSha,
        ...slices.map(slice => [slice.id, slice.workspaceIdentity, slice.branch, slice.baseSha, slice.sha])])).digest('hex')};
    const store = await openWriterClaims(target.repo.path);
    try {
      const acquired = store.acquire(claim);
      if (acquired.status === 'stale' && acquired.reason === 'operation-released' && before.head === expected && !acquired.holder) {
        return receipt;
      }
      if (!['acquired', 'resumed'].includes(acquired.status) || acquired.holder?.launchState !== 'reserved') {
        return blocked(acquired.reason ?? 'integration-writer-unavailable', {writerEventId: acquired.eventId});
      }

      if (!await noAttachedAgent(target, run)) return blocked('integration-session-attached', {writerEventId: acquired.eventId});
      const current = await readCheckout(target, git);
      if (current.branch !== before.branch || !current.clean || current.head !== before.head) {
        return blocked('integration-worktree-changed', {writerEventId: acquired.eventId});
      }
      if (current.head === baseSha) {
        // Keep the branch/index/worktree synchronized and refuse to overwrite ignored files.
        await git('-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', expected);
      }
      const confirmed = await readCheckout(target, git);
      if (confirmed.branch !== before.branch || confirmed.head !== expected || !confirmed.clean) {
        return blocked('integration-checkout-unconfirmed', {writerEventId: acquired.eventId});
      }
      const released = store.release(claim, acquired.holder);
      if (released.status !== 'released') {
        return blocked('integration-writer-release-unconfirmed', {writerEventId: released.eventId});
      }
      return receipt;
    } finally {
      store.close();
    }
  } finally {
    lock.close();
  }
}
