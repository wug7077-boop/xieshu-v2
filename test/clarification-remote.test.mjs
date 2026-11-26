import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeDeliveryGroup } from '../src/control/clarification-remote.mjs';

const repository = 'owner/project';
const reader = 'docs/other/progress.md';
const material = '.scratch/topic/draft.md';
const finding = '.scratch/topic/finding.md';
const index = '[方案](../../.scratch/topic/draft.md) · [结论][f]\n\n[f]: ../../.scratch/topic/finding.md\n';

// Real Git commits and objects, with only GitHub's GET responses simulated.
function history(t, mergeMethod = 'squash') {
  const dir = mkdtempSync(join(tmpdir(), 'clarification-history-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'}).trimEnd();
  const write = (path, body) => writeFileSync(join(dir, path), body);
  const commit = message => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'docs/other'), {recursive: true});
  mkdirSync(join(dir, '.scratch/topic'), {recursive: true});
  write(reader, '# Progress\n');
  commit('base');
  git('checkout', '-qb', 'review');
  write(material, 'draft\n'); write(finding, 'finding\n'); write(reader, index);
  const reviewedHead = commit('reviewed document');
  git('checkout', '-q', 'main');
  write('another-file', 'landed before docs\n'); commit('intervening change');
  if (mergeMethod === 'squash') {
    git('merge', '--squash', 'review'); commit('squashed documents');
  } else {
    git('rebase', '--quiet', 'main', 'review');
    git('checkout', '-q', 'main'); git('merge', '--ff-only', 'review');
  }
  const merge = git('rev-parse', 'HEAD');
  write(reader, index + '\nAnother milestone.\n'); commit('append milestone');
  assert.notEqual(git('merge-base', reviewedHead, 'main'), reviewedHead);
  const group = {owner: 'maintainer', readerPath: reader, destination: {kind:'target-branch', base:'main', pr:80, reviewedHead},
    files: [material, finding].map(path => ({path, targetPath: path, commit: reviewedHead, blobSha: git('rev-parse', reviewedHead + ':' + path)}))};
  const pull = {number:80, base:{repo:{full_name:repository}, ref:'main'}, head:{repo:{full_name:repository}, sha:reviewedHead},
    merged:true, state:'closed', merge_commit_sha:merge};
  const calls = [];
  async function request(repo, endpoint, ...args) {
    assert.equal(repo, repository);
    assert.deepEqual(args, []); // gh api with a path alone is GET.
    calls.push(endpoint);
    if (!endpoint) return {id: 718, full_name: repository};
    if (endpoint === 'pulls/80') return pull;
    if (endpoint.startsWith('git/matching-refs/')) {
      const ref = 'refs/' + endpoint.slice('git/matching-refs/'.length);
      return git('for-each-ref', '--format=%(refname) %(objectname) %(objecttype)', ref).split('\n').filter(Boolean).map(line => {
        const [ref, sha, type] = line.split(' '); return {ref, object:{type, sha}};
      });
    }
    if (endpoint.startsWith('compare/')) {
      const [base, head] = endpoint.slice(8).split('?')[0].split('...');
      const ancestor = git('merge-base', base, head);
      return {base_commit:{sha:base}, merge_base_commit:{sha:ancestor}, status:ancestor === base ? 'ahead' : 'diverged'};
    }
    const [, kind, sha] = endpoint.split('/');
    if (kind === 'commits') return {sha, tree:{sha:git('rev-parse', sha + '^{tree}')}};
    if (kind === 'trees') return {sha, truncated:false, tree:git('ls-tree', sha).split('\n').filter(Boolean).map(line => {
      const [attrs, path] = line.split('\t');
      const [mode, type, sha] = attrs.split(' ');
      return {path, mode, type, sha};
    })};
    if (kind === 'blobs') return {sha, encoding:'base64', content:execFileSync('git', ['cat-file','blob',sha], {cwd:dir}).toString('base64')};
    if (kind === 'tags') {
      const [tagged, type] = git('cat-file', '-p', sha).split('\n');
      return {sha, object:{sha:tagged.slice(7), type:type.slice(5)}};
    }
    throw Error('Unexpected read ' + endpoint);
  }
  const check = (agreement = group, read = request) => observeDeliveryGroup(repository, agreement, {request:read, repositoryId:718});
  return {dir, git, write, commit, group, check, pull, request, calls, merge};
}

for (const method of ['squash', 'rebase']) {
  test(method + ' checks the merge receipt and actual files/links at the later tip', async t => {
    const h = history(t, method);
    const result = await h.check();
    assert.equal(result.status, 'delivered');
    assert.equal(result.mergeSha, h.merge);
    assert.equal(result.tip, h.git('rev-parse', 'main'));
    assert.notEqual(result.readerBlob, h.git('rev-parse', h.merge + ':' + reader));
    assert.deepEqual(result.items.map(i => [i.targetPath,i.observedBlob,i.href]), h.group.files.map(f => [f.path, f.blobSha, '../../' + f.path]));
    assert.ok(h.calls.includes('compare/' + h.merge + '...' + result.tip + '?per_page=1'));
  });
}

test('publishing diagnostics distinguish exact PR, candidate, target and merge history', async t => {
  const h = history(t);
  for (const [change, status, reason] of [
    [{state:'open',merged:false}, 'pending-merge', 'pull-request-open'],
    [{state:'closed',merged:false}, 'blocked', 'pull-request-closed-without-merge'],
    [{number:81}, 'blocked', 'pull-request-number-mismatch'],
    [{base:{...h.pull.base,repo:{full_name:'elsewhere/project'}}}, 'blocked', 'base-repository-mismatch'],
    [{base:{...h.pull.base,ref:'next'}}, 'blocked', 'base-branch-mismatch'],
    [{head:{...h.pull.head,sha:h.merge}}, 'blocked', 'reviewed-head-mismatch'],
    [{merge_commit_sha:h.group.destination.reviewedHead}, 'blocked', 'merge-not-reachable'],
    [{merged:null}, 'unverified', 'incomplete-merge-receipt'],
  ]) {
    const r = await h.check(h.group, (repo, path) => path === 'pulls/80' ? {...h.pull, ...change} : h.request(repo,path));
    assert.deepEqual([r.status, r.reason], [status, reason]);
    assert.ok(r.items.every(i => i.reason === reason));
  }
  const replaced = await h.check(h.group, (_, path) => { assert.equal(path, ''); return {id:111, full_name:repository}; });
  assert.equal(replaced.reason, 'repository-id-mismatch');
});

test('a missing link, changed blob and missing file name the affected individual material', async t => {
  const h = history(t);
  h.write(reader, index.replace('../../' + material, '../' + material) +
    '\n`[fake](../../.scratch/topic/draft.md)`\n\n<!-- [fake](../../.scratch/topic/draft.md) -->\n\n![[alt](../../.scratch/topic/draft.md)](image.png)\n');
  h.commit('wrong relative link');
  assert.deepEqual((await h.check()).items.map(i => [i.path,i.reason]), [[material,'reader-link-missing'], [finding,undefined]]);
  h.write(material, 'edited after review'); h.git('rm', '-q', finding); h.commit('amend materials');
  assert.deepEqual((await h.check()).items.map(i => i.reason), ['file-version-mismatch','file-missing']);
});

test('archive refs peel annotated tags, report deletion and rewrite, and never read PRs', async t => {
  const h = history(t);
  const archived = h.group.destination.reviewedHead;
  h.git('tag', 'light', archived);
  h.git('tag', '-a', 'annotated', '-m', 'release docs', archived);
  for (const name of ['light','annotated']) {
    const ref = 'refs/tags/' + name;
    const agreement = {...h.group, readerPath:null, destination:{kind:'fixed-ref', ref, commit:archived}};
    const ok = await h.check(agreement);
    assert.equal(ok.status, 'delivered');
    assert.equal(ok.ref, ref);
    assert.equal(ok.refObject.sha, h.git('rev-parse', ref));
    assert.equal(ok.tip, archived);
    h.git('tag', '-f', name, 'main');
    assert.equal((await h.check(agreement)).reason, 'fixed-ref-commit-changed');
    h.git('tag', '-d', name);
    assert.equal((await h.check(agreement)).reason, 'remote-ref-missing');
  }
  assert.ok(h.calls.every(c => !c.startsWith('pulls/')));
});

test('a denied, hidden or offline remote stays unverified until retry on the same binding', async t => {
  const h = history(t);
  for (const stderr of ['gh: Forbidden (HTTP 403)', 'gh: Not Found (HTTP 404)', 'network unavailable']) {
    const result = await h.check(h.group, (repo, path) => {
      if (path.startsWith('git/matching-refs/')) throw Object.assign(Error('read failed'), {stderr});
      return h.request(repo,path);
    });
    assert.equal(result.status, 'unverified');
    assert.equal(result.destination.pr, 80);
    assert.equal(result.ref, 'refs/heads/main');
  }
  assert.equal((await h.check()).status, 'delivered');
});
