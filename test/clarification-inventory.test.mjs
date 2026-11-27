import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectInventory, normalizeAgreement } from '../src/control/clarification-inventory.mjs';

const spec = '.scratch/alpha/spec.md';
const diagram = '.scratch/alpha/diagram.png';
const finding = '.scratch/alpha/research/finding-1.md';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'clarification-inventory-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const write = (relative, bytes) => writeFileSync(path.join(root, relative), bytes);
  git('init', '-b', 'main');
  for (const relative of ['.scratch/alpha/research', '.scratch/alpha-extra']) mkdirSync(path.join(root, relative), {recursive: true});
  write(spec, '# spec');
  write(diagram, Buffer.from([0xff, 0x00, 0x61]));
  write('.scratch/alpha-extra/other.md', '# separate topic');
  git('add', '.scratch');
  git('commit', '-m', 'topic materials');
  const head = git('rev-parse', 'HEAD');
  write(finding, '# finding\n\n## 原始证据\n\n来源："quoted example"\n\n```text\nexample\n```\n' +
    '\n## 原始证据\n\n来源："original logs"\n\n```text\nraw\n```\n');
  const record = {repository: 'owner/docs', tree: {path: root}, topic: 'alpha', version: 'v1', findings: [{path: finding}]};
  return {record, git, head, write};
}

function publication(head, ...files) {
  return {owner: '资料负责人', destination: {kind: 'target-branch', repository: 'owner/docs', pr: 80, base: 'main', reviewedHead: head},
    readerPath: 'docs/other/progress.md', files: files.map(path => ({path}))};
}

test('inventory combines topic tracked files, index additions and registered findings before commit; omissions name the path', t => {
  const {record, git, head, write} = fixture(t);
  let inventory = collectInventory(record);
  assert.deepEqual(inventory.map(item => item.path), [diagram, finding, spec]);
  assert.deepEqual(inventory[1], {path: finding, commit: null, blobSha: null, workingBlobSha: git('hash-object', finding),
    finding: true, evidenceLocation: 'original logs'});
  assert.equal(inventory[0].workingBlobSha, git('rev-parse', head + ':' + diagram));
  const publish = publication(head, spec, diagram);
  assert.throws(() => normalizeAgreement(record, inventory, {groups: [publish]}), err => err.message.includes(finding));
  assert.throws(() => normalizeAgreement(record, inventory, {groups: [publication(head, spec, diagram, finding)]}), /须先固定/);
  write('.scratch/alpha/next.md', 'index only');
  git('add', '.scratch/alpha/next.md');
  inventory = collectInventory(record);
  assert.ok(inventory.some(item => item.path === '.scratch/alpha/next.md' && !item.commit));
  git('add', finding);
  git('commit', '-m', 'research and next draft');
  const nextHead = git('rev-parse', 'HEAD');
  const groups = normalizeAgreement(record, collectInventory(record), {groups: [
    publish,
    {owner: '归档人', destination: {kind: 'fixed-ref', ref: 'refs/tags/v1', commit: nextHead},
      files: [{path: finding, commit: nextHead}, {path: '.scratch/alpha/next.md', targetPath: 'draft.md'}]},
  ]});
  assert.equal(groups[0].files[1].commit, head);
  assert.equal(groups[0].files[1].blobSha, git('rev-parse', head + ':' + diagram));
  assert.equal(groups[1].files[0].commit, nextHead);
  assert.equal(groups[1].files[1].targetPath, 'draft.md');
});

test('pinned source must name the same bytes and path, even for assume-unchanged entries', t => {
  const {record, git, head, write} = fixture(t);
  record.findings = [];
  git('update-index', '--assume-unchanged', spec);
  write(spec, 'changed bytes');
  const group = publication(head, spec, diagram);
  assert.throws(() => normalizeAgreement(record, collectInventory(record), {groups: [group]}), /须先固定.*spec.md/);
  write(spec, '# spec');
  const inventory = collectInventory(record);
  const validCommit = git('commit-tree', head + '^{tree}', '-p', head, '-m', 'alternate source');
  group.files[0].commit = validCommit;
  assert.equal(normalizeAgreement(record, inventory, {groups: [group]})[0].files[0].commit, validCommit);
  const emptyTree = git('mktree');
  group.files[0].commit = git('commit-tree', emptyTree, '-m', 'incorrect source');
  assert.throws(() => normalizeAgreement(record, inventory, {groups: [group]}), /不匹配.*spec.md/);
  delete group.files[0].commit;
  group.destination.repository = 'unrelated/docs';
  assert.throws(() => normalizeAgreement(record, inventory, {groups: [group]}), /原登记仓库/);
  group.destination = {kind: 'fixed-ref', ref: 'refs/remotes/origin/v1', commit: head};
  assert.throws(() => normalizeAgreement(record, inventory, {groups: [group]}), /远端完整/);
  group.destination = {kind: 'waived', reason: '草稿不再采用'};
  group.readerPath = null;
  assert.equal(normalizeAgreement(record, inventory, {groups: [group]})[0].destination.reason, '草稿不再采用');
});
