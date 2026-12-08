import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { previewIssue, readIssueForIntake } from '../src/control/issue-admission.mjs';
import { reserveIssueIntake } from '../src/control/project-admission.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repository = 'example/target';
const number = 17;
const commit = 'a'.repeat(40);
const blob = 'b'.repeat(40);
const path = 'docs/work plan.md';
const url = `https://github.com/${repository}/blob/${commit}/docs/work%20plan.md`;

function issueRequest(t, {state = 'open', documentError, documentPath = path} = {}) {
  const encodedPath = documentPath.split('/').map(encodeURIComponent).join('/');
  return t.mock.fn(async (repo, endpoint) => {
    assert.equal(repo, repository);
    if (endpoint === `issues/${number}`) return {
      number, state, title: 'Fixed plan', html_url: `https://github.com/${repository}/issues/${number}`,
      body: `## 目标\n修复导出\n## 范围\n导出模块\n## 验收条件\n- AC1: 导出保留标题\n## 方案文档\n[方案](https://github.com/${repository}/blob/${commit}/${encodedPath})`,
    };
    assert.equal(endpoint, `contents/${encodedPath}?ref=${commit}`);
    if (documentError) throw documentError;
    return {type: 'file', encoding: 'base64', sha: blob, content: Buffer.from('Keep the title').toString('base64')};
  });
}

function intake(request) {
  return readIssueForIntake({repository}, number, {mode: 'required', request});
}

test('Issue preview and required intake share the task card contract', async t => {
  await t.test('both read and pin the same independent plan', async t => {
    const request = issueRequest(t);
    const preview = await previewIssue(repository, number, {request});
    const {card} = await intake(request);

    assert.deepEqual(preview, {repository, issue: number, state: 'open', status: 'ready', card});
    assert.deepEqual(card.document, {commit, path, url, blob});
    assert.deepEqual(card.acceptanceItems, {AC1: '导出保留标题'});
    const expectedReads = [[repository, `issues/${number}`], [repository, `contents/docs/work%20plan.md?ref=${commit}`]];
    assert.deepEqual(request.mock.calls.map(call => call.arguments), [...expectedReads, ...expectedReads]);
  });

  await t.test('a failed plan read reports the same reason in both paths', async t => {
    const documentError = new Error('Forbidden');
    const request = issueRequest(t, {documentError});
    const preview = await previewIssue(repository, number, {request});

    assert.equal(preview.status, 'needs-attention');
    assert.equal(preview.reason, '无法读取独立方案：' + path);
    assert.equal(preview.fields.document.path, path);
    assert.equal(preview.fields.document.blob, undefined);
    assert.match(preview.revision, /^[0-9a-f]{64}$/);
    await assert.rejects(intake(request), {message: preview.reason, cause: documentError});
  });

  await t.test('a committed topic spec in .scratch can be pinned', async t => {
    const documentPath = '.scratch/export/spec.md';
    const {card} = await intake(issueRequest(t, {documentPath}));
    assert.deepEqual(card.document, {commit, path: documentPath, blob,
      url: `https://github.com/${repository}/blob/${commit}/${documentPath}`});
  });

  await t.test('a closed Issue can still preview its card but cannot start', async t => {
    const request = issueRequest(t, {state: 'closed'});
    const preview = await previewIssue(repository, number, {request});

    assert.equal(preview.state, 'closed');
    assert.equal(preview.status, 'ready');
    await assert.rejects(intake(request), {message: '关联目标不是 open issue'});
    assert.equal(request.mock.callCount(), 3);
  });
});

test('authoritative Issue admission uses the container override before readback and rechecks it at reservation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xieshu-authoritative-admission-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const filename = join(root, 'registry.sqlite');
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'ci', allowedPaths: ['src/export.mjs']};
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.save({profile, state: 'active', onboardPlan: 'admission-fixture', workflowBlob: blob});
  const containerId = 'single-pr-default';
  const requireApproval = enabled => store.putContainerConfigOverride(projectId, containerId,
    {set: {'admission.requireApprovedRevision': enabled}},
    {expectedRevision: store.containerConfigOverride(projectId, containerId).revision});
  const phase = phase => store.putConfigMigration({migrationKey: 'container-config-v1', phase});
  const request = issueRequest(t);
  const reserve = (id, readIssue = (project, issue, options) => readIssueForIntake(project, issue, {...options, request})) =>
    reserveIssueIntake(profile, {workflowId: id, issue: number, repository}, {
      filename, readIssue, health: async () => ({checks: []}),
    });

  requireApproval(true);
  phase('cutover-frozen');
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
    INSERT INTO flow_plugins VALUES('issue-revision-admission', 'repository:${repository}', '{"enabled":false}');`);
  await assert.rejects(reserve('authoritative-admission'), /缺少批准/);
  assert.equal(store.operation(repository, 'authoritative-admission-intake'), null);

  await assert.rejects(reserve('authoritative-admission', async (project, issue, options) => {
    const observation = await readIssueForIntake(project, issue, {...options, request});
    requireApproval(false);
    return observation;
  }), /工单定稿核对设置已变化/);
  assert.equal(store.operation(repository, 'authoritative-admission-intake'), null);
  phase('retired');
  db.exec('DROP TABLE flow_plugins');
  assert.equal((await reserve('authoritative-admission')).request.issueTitle, 'Fixed plan');
  assert.equal(store.operation(repository, 'authoritative-admission-intake').state, 'reserved');
});
