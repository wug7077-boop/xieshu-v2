import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {inspectClosure, recordFinding} from '../src/control/clarification-evidence.mjs';

function repository(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'clarification-evidence-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const git = (...args) => {
    const result = spawnSync('git', args, {
      cwd: root, encoding: 'utf8', env: {
        ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-b', 'main');
  writeFileSync(path.join(root, 'tracked.txt'), 'baseline\n');
  git('add', 'tracked.txt');
  git('commit', '-m', 'baseline');
  return {root, git};
}

function findingInput(overrides = {}) {
  return {
    baseline: {decisionId: 'decision-1', dispatchId: 'dispatch-1', reportedSha: 'a'.repeat(40)},
    affectedItems: ['AC5', {path: 'src/control/clarification-evidence.mjs', reason: 'closure evidence'}],
    conclusion: '归档已包含唯一提交版本。',
    boundaryImpact: 'same-scope',
    evidence: {text: 'git status --porcelain\n(empty)', location: 'run-1 output line 42'},
    ...overrides,
  };
}

const decision = () => ({decisionId: 'decision-1', intent: {mayChange: true}, signature: 'secret', binding: {
  repository: 'wug7077-boop/xieshu-v2', topic: 'issue-78', codeBase: 'a'.repeat(40),
  draft: {commit: 'b'.repeat(40), path: '.scratch/issue-78/spec.md', blob: 'c'.repeat(40)},
}});
const dispatch = () => ({runId: 'run-1', taskId: 'task-1', dispatchId: 'dispatch-1', intent: 'future', signature: 'secret'});

test('recordFinding writes decision and dispatch bound evidence and retries identical content idempotently', t => {
  const {root} = repository(t);
  const first = recordFinding(root, 'issue-78', decision(), dispatch(), findingInput());
  const second = recordFinding(root, 'issue-78', decision(), dispatch(), findingInput());
  assert.match(first.path, /^\.scratch\/issue-78\/research\/finding-initial-[a-f0-9]{64}\.md$/);
  assert.deepEqual(first, {path: first.path, returnToA: false, idempotent: false});
  assert.deepEqual(second, {...first, idempotent: true});
  const record = readFileSync(path.join(root, first.path), 'utf8');
  assert.match(record, /原决定：decision-1/);
  assert.match(record, /run-1 \/ task-1 \/ dispatch-1/);
  assert.match(record, /git status --porcelain/);
  assert.match(record, /run-1 output line 42/);
  assert.match(record, /冻结代码基准："aaaaaaaa/);
  assert.doesNotMatch(record, /secret|future|mayChange/);
});

test('recordFinding appends a separate follow-up fact under the same decision and dispatch', t => {
  const {root} = repository(t);
  const first = recordFinding(root, 'issue-78', decision(), dispatch(), findingInput());
  const followup = recordFinding(root, 'issue-78', decision(), dispatch(), findingInput({
    findingId: 'followup-1', conclusion: '补充事实已核实。',
  }));
  assert.notEqual(followup.path, first.path);
  assert.match(followup.path, /finding-followup-1-[a-f0-9]{64}\.md$/);
  assert.equal(followup.returnToA, false);
});

test('recordFinding rejects a conflicting retry for the same decision and dispatch key', t => {
  const {root} = repository(t);
  recordFinding(root, 'issue-78', decision(), dispatch(), findingInput());
  assert.throws(() => recordFinding(root, 'issue-78', decision(), dispatch(), findingInput({conclusion: '不同结论'})), /拒绝覆盖/);
});

test('recordFinding returns to A when boundary impact requires a scope decision and rejects untrusted path inputs', t => {
  const {root} = repository(t);
  const result = recordFinding(root, 'issue-78', decision(), dispatch(), findingInput({
    boundaryImpact: 'boundary-changed',
  }));
  assert.equal(result.returnToA, true);
  assert.throws(() => recordFinding(root, '../outside', decision(), dispatch(), findingInput()), /topic 格式无效/);
  assert.throws(() => recordFinding(root, 'issue-78', decision(), dispatch(), findingInput({
    baseline: {decisionId: 'other', dispatchId: 'dispatch-1', reportedSha: 'b'.repeat(40)},
  })), /不匹配/);
  assert.throws(() => recordFinding(root, 'issue-78', decision(), dispatch(), findingInput({
    baseline: {decisionId: 'decision-1', dispatchId: 'dispatch-1', reportedSha: 'b'.repeat(40)},
  })), /必须匹配/);
  assert.throws(() => recordFinding(root, 'issue-78', decision(), dispatch(), findingInput({boundaryImpact: 'unknown'})), /boundaryImpact/);
  assert.throws(() => recordFinding(root, 'issue-78', decision(), dispatch(), findingInput({
    affectedItems: [{id: 'AC5', signature: 'unvalidated'}],
  })), /不支持的字段/);
});

test('recordFinding follows only the safe topic file API and rejects symlinked research parents', t => {
  const {root} = repository(t);
  const outside = mkdtempSync(path.join(os.tmpdir(), 'clarification-outside-'));
  t.after(() => rmSync(outside, {recursive: true, force: true}));
  mkdirSync(path.join(root, '.scratch'));
  symlinkSync(outside, path.join(root, '.scratch', 'issue-78'), 'dir');
  assert.throws(() => recordFinding(root, 'issue-78', decision(), dispatch(), findingInput()));
  assert.deepEqual(readdirSync(outside), []);
});

test('inspectClosure reports a clean HEAD retained until an independent archive ref contains it', t => {
  const {root, git} = repository(t);
  const head = git('rev-parse', 'HEAD');
  const before = inspectClosure(root, 'issue-78', {owner: 'main-agent', destination: 'topic-index'});
  assert.equal(before.head, head);
  assert.equal(before.archived, false);
  assert.equal(before.mustRetainTree, true);
  assert.match(before.reasons.join(' '), /未提供独立固定归档/);

  git('update-ref', 'refs/remotes/archive/topic-78', head);
  const after = inspectClosure(root, 'issue-78', {
    owner: 'main-agent', destination: 'topic-index', archiveRef: 'refs/remotes/archive/topic-78',
  });
  assert.equal(after.archived, true);
  assert.equal(after.mustRetainTree, false);
  assert.equal(after.archiveSha, head);
  assert.deepEqual(after.dirty, []);
});

test('closure retains a sole working copy hidden by Git index flags', t => {
  const {root, git} = repository(t);
  const relative = '.scratch/check/spec.md';
  mkdirSync(path.join(root, '.scratch/check'), {recursive: true});
  writeFileSync(path.join(root, relative), 'archived');
  git('add', relative);
  git('commit', '-m', 'archive');
  git('tag', 'copy');
  git('update-index', '--assume-unchanged', relative);
  writeFileSync(path.join(root, relative), 'only copy');
  const close = inspectClosure(root, 'check', {owner: 'lead', destination: 'copy', archiveRef: 'refs/tags/copy'});
  assert.equal(close.mustRetainTree, true);
  assert.deepEqual(close.hidden, [relative]);
});

test('inspectClosure retains a dirty tree even when its HEAD is archived and never removes it', t => {
  const {root, git} = repository(t);
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/archive/topic-78', head);
  writeFileSync(path.join(root, 'untracked.txt'), 'pending evidence\n');
  const result = inspectClosure(root, 'issue-78', {
    owner: 'main-agent', destination: 'topic-index', archiveRef: 'refs/remotes/archive/topic-78',
  });
  assert.equal(result.archived, true);
  assert.equal(result.mustRetainTree, true);
  assert.deepEqual(result.dirty, [{code: '??', path: 'untracked.txt'}]);
  assert.equal(readFileSync(path.join(root, 'untracked.txt'), 'utf8'), 'pending evidence\n');
});

test('inspectClosure checks ignored topic copies and requires retaining the tree', t => {
  const {root, git} = repository(t);
  writeFileSync(path.join(root, '.gitignore'), '.scratch/issue-78/private-copy.md\n');
  git('add', '.gitignore');
  git('commit', '-m', 'ignore private topic evidence');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/archive/topic-78', head);
  mkdirSync(path.join(root, '.scratch', 'issue-78'), {recursive: true});
  writeFileSync(path.join(root, '.scratch', 'issue-78', 'private-copy.md'), 'only local copy\n');
  const result = inspectClosure(root, 'issue-78', {
    owner: 'main-agent', destination: 'topic-index', archiveRef: 'refs/remotes/archive/topic-78',
  });
  assert.deepEqual(result.dirty, []);
  assert.deepEqual(result.ignored, [{code: '!!', path: '.scratch/issue-78/private-copy.md'}]);
  assert.equal(result.mustRetainTree, true);
  assert.match(result.reasons.join(' '), /可能是唯一副本/);
});

test('inspectClosure rejects missing closure identifiers and unsafe archive refs', t => {
  const {root} = repository(t);
  assert.throws(() => inspectClosure(root, 'issue-78', {destination: 'topic-index'}), /owner/);
  assert.throws(() => inspectClosure(root, 'issue-78', {
    owner: 'main-agent', destination: 'topic-index', archiveRef: '--upload-pack=bad',
  }), /archiveRef/);
});
