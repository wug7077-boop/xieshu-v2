import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { previewIssue, readIssueForIntake } from '../src/control/issue-admission.mjs';
import { reserveIssueIntake } from '../src/control/project-admission.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueCard, issueCardBrief, issueTemplateField, reviewAcceptanceIds } from '../src/domain/issue-card.mjs';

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

test('工单保留围栏内样例、反例和嵌套禁区，不把样例当成段落或验收编号', () => {
  const example = ['~~~~markdown', '## 目标', '~~~', 'AC8: 演示', '~~~~'].join('\n');
  const counterexample = ['```text', '## 范围', 'AC3: 仅作示例', '- AC9: 不得新增', '<!--', '```'].join('\n');
  const card = issueCard(repository, number, {title: '实例', body: [
    '## 目标', '保持行为', example,
    '## 范围', '### 纳入', 'src/', '### 排除', '```', 'src/private/**', '```',
    '## 验收条件', '- AC3: 正常输入有效', counterexample, '<!--', 'AC8: 注释', '-->AC7：错误输入可见',
  ].join('\n')});
  assert.ok(card.goal.includes(example));
  assert.ok(card.scope.includes('### 排除\n```\nsrc/private/**\n```'));
  assert.ok(card.acceptance.includes(counterexample));
  assert.deepEqual(card.acceptanceItems, {AC3: '正常输入有效', AC7: '错误输入可见'});
  assert.deepEqual(reviewAcceptanceIds(card), ['AC3', 'AC7']);
  assert.ok(issueCardBrief(card).join('\n').includes(counterexample));
  assert.throws(() => issueCard(repository, number, {title: '缺少条件',
    body: '## 目标\n修复\n## 范围\nsrc/\n## 验收条件\n' + counterexample}), /缺少：验收条件/);
});

test('无编号验收正文整体以 AC1 核对，保留原卡片字段及历史运行语义', () => {
  const card = issueCard(repository, number, {title: '无编号',
    body: '## 目标\n修复\n## 范围\nsrc/\n## 验收条件\n导出文件应有表头\n~~~text\nAC99: 示例\n~~~'});
  assert.deepEqual(card.acceptanceItems, {});
  assert.deepEqual(reviewAcceptanceIds(card), ['AC1']);
  assert.deepEqual(reviewAcceptanceIds(undefined), []);
});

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
  const filename = join(root, 'registry.sqlite');
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'ci', allowedPaths: ['src/export.mjs']};
  const store = openProjectStore(filename);
  let db;
  t.after(async () => {
    db?.close();
    store.close();
    await rm(root, {recursive: true, force: true});
  });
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
  db = new DatabaseSync(filename);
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

test('#392 AC1: issueCard parses optional excluded headings and keeps legacy card keys unchanged when absent', async t => {
  const baseBody = '## 目标\n修复解析\n## 范围\n只改解析模块\n## 验收条件\n- AC1: 保留排除段落';
  const legacyCard = issueCard(repository, number, {title: 'Legacy issue', body: baseBody});
  assert.deepEqual(Object.keys(legacyCard), ['url', 'title', 'revision', 'goal', 'scope', 'acceptance', 'acceptanceItems']);
  assert.equal(Object.hasOwn(legacyCard, 'excluded'), false);
  assert.equal(issueCardBrief(legacyCard).some(part => part.startsWith('排除\n')), false);

  for (const heading of ['排除', '排除（非目标，严禁顺带修改）', '排除 (Non-Goals)', '非目标', 'Out of Scope', 'Excluded']) {
    assert.equal(issueTemplateField(heading), 'excluded', heading);
    const body = `${baseBody}\n## ${heading}\n- 严禁修改 src/engine/\n- 不改数据库表结构`;
    const card = issueCard(repository, number, {title: 'With excluded', body});
    assert.equal(card.excluded, '- 严禁修改 src/engine/\n- 不改数据库表结构', heading);
    const brief = issueCardBrief(card).join('\n');
    assert.ok(brief.includes('范围\n只改解析模块'), heading);
    assert.ok(brief.includes('排除\n- 严禁修改 src/engine/\n- 不改数据库表结构'), heading);
    const slicedBrief = issueCardBrief(card, ['AC1']).join('\n');
    assert.ok(slicedBrief.includes('排除\n- 严禁修改 src/engine/\n- 不改数据库表结构'), heading);
  }

  // Empty or placeholder excluded sections (including empty fences) must not add an `excluded` key.
  for (const blank of ['', '   ', '_No response_', '- [ ] ', '~~~text\n~~~', '```text\n   \n```', '```\n_No response_\n```']) {
    const card = issueCard(repository, number, {title: 'Blank excluded', body: `${baseBody}\n## 排除\n${blank}`});
    assert.equal(Object.hasOwn(card, 'excluded'), false);
  }

  // Fenced code blocks inside excluded sections retain their paths/content while ignoring pseudo-headings inside the fence.
  const fencedExcluded = '~~~text\nsrc/engine/**\n~~~';
  const fencedOnly = issueCard(repository, number, {title: 'Fenced excluded', body: `${baseBody}\n## Out of Scope\n${fencedExcluded}`});
  assert.equal(fencedOnly.excluded, fencedExcluded);
  assert.ok(issueCardBrief(fencedOnly).join('\n').includes('排除\n' + fencedExcluded));

  const proseAndFence = '以下路径严禁修改：\n```markdown\n## 目标\n## Out of Scope\nsrc/engine/**\n```';
  const fencedWithProse = issueCard(repository, number, {title: 'Fenced prose', body: `${baseBody}\n## 排除\n${proseAndFence}`});
  assert.equal(fencedWithProse.excluded, proseAndFence);

  const inlineBackticks = issueCard(repository, number, {
    title: 'Inline backtick span',
    body: '## 目标\n修复解析\n## 范围\n只改解析模块\n## 排除\n```src/engine/``` 不可修改\n## 验收条件\n- AC1: 保留排除段落',
  });
  assert.equal(inlineBackticks.excluded, '```src/engine/``` 不可修改');
  assert.equal(inlineBackticks.acceptance, '- AC1: 保留排除段落');

  // Unrelated headings that merely start with 排除 without a delimiter must not be misclassified.
  assert.equal(issueTemplateField('排除故障'), undefined);
  const troubleshooting = issueCard(repository, number, {title: 'Troubleshooting', body: `${baseBody}\n## 排除故障\n- 检查日志`});
  assert.equal(Object.hasOwn(troubleshooting, 'excluded'), false);

  // Nested ### 排除 under ## 范围 stays inside scope for backward compatibility and never collides with top-level ## 排除.
  const nestedBody = [
    '## 目标', '保持兼容',
    '## 范围', '### 纳入（允许路径）', '- src/a.mjs', '### 排除（禁碰边界）', '- 不碰 src/engine/',
    '## 验收条件', '- AC1: 兼容子标题',
  ].join('\n');
  const nestedCard = issueCard(repository, number, {title: 'Nested scope', body: nestedBody});
  assert.equal(Object.hasOwn(nestedCard, 'excluded'), false);
  assert.match(nestedCard.scope, /### 排除（禁碰边界）\n- 不碰 src\/engine\//);

  // Deeper subheadings inside ## 排除 (even when matching known field names like ### 方案 / ### 范围 / ### 方案文档) stay in excluded.
  const nestedInExcluded = issueCard(repository, number, {
    title: 'Nested subheadings under excluded',
    body: [
      baseBody,
      '## 排除',
      '### 方案',
      '迁移数据库',
      '### 范围',
      '不改引擎',
      '### 方案文档',
      'https://example.invalid/not-a-plan',
    ].join('\n'),
  });
  assert.equal(Object.hasOwn(nestedInExcluded, 'solution'), false);
  assert.equal(Object.hasOwn(nestedInExcluded, 'document'), false);
  assert.equal(nestedInExcluded.excluded, '### 方案\n迁移数据库\n### 范围\n不改引擎\n### 方案文档\nhttps://example.invalid/not-a-plan');
  const nestedInExcludedBrief = issueCardBrief(nestedInExcluded).join('\n');
  assert.ok(nestedInExcludedBrief.includes('排除\n### 方案\n迁移数据库'));
  assert.equal(nestedInExcludedBrief.includes('\n方案\n迁移数据库'), false);

  // A sibling-level ## 方案 after ## 排除 still starts the real solution section.
  const excludedThenSolution = issueCard(repository, number, {
    title: 'Excluded then sibling solution',
    body: `${baseBody}\n## 排除\n### 方案\n迁移数据库\n## 方案\n只改解析器`,
  });
  assert.equal(excludedThenSolution.excluded, '### 方案\n迁移数据库');
  assert.equal(excludedThenSolution.solution, '只改解析器');

  assert.throws(
    () => issueCard(repository, number, {title: 'Duplicate excluded', body: `${baseBody}\n## 排除\n- A\n## Out of Scope\n- B`}),
    /工单包含重复的段落/,
  );

  // End-to-end admission preview + intake pins excluded identically.
  const excludedBody = `${baseBody}\n## 排除（非目标，严禁顺带修改）\n- 严禁修改 src/engine/`;
  const request = t.mock.fn(async (repo, endpoint) => {
    assert.equal(repo, repository);
    assert.equal(endpoint, `issues/${number}`);
    return {number, state: 'open', title: 'Excluded intake', html_url: `https://github.com/${repository}/issues/${number}`, body: excludedBody};
  });
  const preview = await previewIssue(repository, number, {request});
  const {card} = await intake(request);
  assert.equal(preview.status, 'ready');
  assert.deepEqual(preview.card, card);
  assert.equal(card.excluded, '- 严禁修改 src/engine/');
});
