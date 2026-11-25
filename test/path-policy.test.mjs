import assert from 'node:assert/strict';
import test from 'node:test';
import { planIssueWorktree } from '../src/agents/issue-worktree.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, matchesPathPolicyBinding, parsePathPolicy, sensitivePaths } from '../src/domain/path-policy.mjs';

const repository = 'example/path-policy';
const taskId = issueTaskId(repository, 17);
const rules = [{id: 'project.release', path: 'release/'}, {id: 'project.config', path: '.github/'}];

test('path exceptions apply to one repository, task, rule version and exact path', () => {
  const {version} = parsePathPolicy(repository, {rules});
  const exception = {repository, taskId, rule: 'project.release', path: 'release/approved.yml', version};
  const configured = parsePathPolicy(repository, {rules, exceptions: [exception]});
  const ordinary = bindPathPolicy(repository, taskId, configured);
  assert.equal(matchesPathPolicyBinding(ordinary, repository, taskId, ordinary.digest), true);
  assert.equal(matchesPathPolicyBinding(ordinary, repository, taskId, '0'.repeat(64)), false);
  assert.equal(matchesPathPolicyBinding(ordinary, repository, issueTaskId(repository, 18), ordinary.digest), false);
  assert.notEqual(bindPathPolicy(repository, taskId, parsePathPolicy(repository, {rules})).digest, ordinary.digest);
  const paths = ['release/approved.yml', 'release/sibling.yml', 'release.json', '.GitHub/Workflows/pilot.yml'];
  assert.deepEqual(sensitivePaths(ordinary, paths), [
    {path: '.GitHub/Workflows/pilot.yml', rule: 'platform.github-workflows'},
    {path: 'release/sibling.yml', rule: 'project.release'},
  ]);
  const otherTask = bindPathPolicy(repository, issueTaskId(repository, 18), configured);
  assert.deepEqual(sensitivePaths(otherTask, [exception.path]), [{path: exception.path, rule: exception.rule}]);
  for (const change of [{repository: 'other/repo'}, {version: '0'.repeat(64)}, {path: 'unrelated.yml'},
    {rule: 'platform.github-workflows'}, {rule: 'project.config', path: '.github/workflows/pilot.yml'}]) {
    assert.throws(() => parsePathPolicy(repository, {rules, exceptions: [{...exception, ...change}]}), /例外须匹配/);
  }
});

test('a pinned allowlist mode fixes the exact paths of a task and keeps earlier pins unchanged', () => {
  const configured = parsePathPolicy(repository, {rules});
  // 模式引入前的登记：没有 mode，也没有清单。
  const earlier = bindPathPolicy(repository, taskId, configured);
  assert.equal('mode' in earlier, false);
  const open = bindPathPolicy(repository, taskId, configured, {mode: 'open'});
  const strict = bindPathPolicy(repository, taskId, configured,
    {mode: 'strict', paths: ['src/new.mjs', 'docs/guide.md', 'src/new.mjs']});
  assert.equal(open.mode, 'open');
  assert.equal('allowlist' in open, false);
  assert.deepEqual(strict.allowlist, ['docs/guide.md', 'src/new.mjs']);
  for (const pin of [earlier, open, strict]) {
    assert.equal(matchesPathPolicyBinding(JSON.parse(JSON.stringify(pin)), repository, taskId, pin.digest), true);
  }
  assert.equal(new Set([earlier.digest, open.digest, strict.digest]).size, 3);
  for (const [label, binding, pattern] of [
    ['missing paths', {mode: 'strict'}, /非空路径清单/],
    ['blank paths', {mode: 'strict', paths: [' ', '']}, /非空路径清单/],
    ['forbidden path', {mode: 'strict', paths: ['.github/workflows/ci.yml']}, /无效路径/],
    ['unknown mode', {mode: 'relaxed'}, /须为 open 或 strict/],
    ['no binding value', null, /须为 open 或 strict/],
  ]) assert.throws(() => bindPathPolicy(repository, taskId, configured, binding), pattern, label);
  // 清单或模式被改动后的快照通不过绑定校验。
  assert.equal(matchesPathPolicyBinding({...strict, allowlist: [...strict.allowlist, 'other.mjs']},
    repository, taskId, strict.digest), false);
  assert.equal(matchesPathPolicyBinding({...earlier, mode: 'open'}, repository, taskId, earlier.digest), false);
  assert.equal(matchesPathPolicyBinding({...strict, mode: 'open'}, repository, taskId, strict.digest), false);
});

const briefRun = async (program, args) => {
  if (args[0] === 'repo') return JSON.stringify({ok: true, result: {repos: [{
    id: 'repo', kind: 'git', path: '/tmp/path-policy-brief', gitRemoteIdentity: {
      canonicalKey: 'github.com/' + repository, remoteName: 'origin',
    },
  }]}});
  assert.equal(program, 'git');
  return args[0] === 'remote' ? 'https://github.com/' + repository + '.git' : 'a'.repeat(40);
};

test('ordinary issue brief stays the same size as the legacy project list grows to 188 entries', async () => {
  const config = parsePathPolicy(repository, {rules});
  const pin = bindPathPolicy(repository, taskId, config, {mode: 'open'});
  const input = {repository, workflowId: taskId, issue: 17, baseBranch: 'main', issueTitle: 'Add a feature',
    pathPolicyDigest: pin.digest, pathMode: 'open', issueCard: {revision: 'original', goal: 'Feature goal',
      scope: 'Both modules', acceptance: 'AC1: write and read the feature'}};
  const short = await planIssueWorktree({...input, allowedPaths: ['old.mjs']}, {run: briefRun});
  const long = await planIssueWorktree({...input, allowedPaths: Array.from({length: 188}, (_, i) => 'legacy/module-' + i)},
    {run: briefRun});
  assert.equal(short.prompt, long.prompt.replace(long.operationId, short.operationId));
  assert.equal(short.prompt.length, long.prompt.length);
  assert.doesNotMatch(long.prompt, /legacy\/module/);
  assert.match(long.prompt, /提交前提示敏感路径，发布门禁会拦截敏感历史。/);
  for (const part of [input.issueCard.goal, input.issueCard.acceptance, long.operationId,
    'XIESHU_CANDIDATE ' + taskId + ' <完整SHA>']) assert.ok(long.prompt.includes(part));
});

test('the issue brief lists the pinned allowlist only for a task registered in strict mode', async () => {
  const config = parsePathPolicy(repository, {rules});
  const strict = bindPathPolicy(repository, taskId, config, {mode: 'strict', paths: ['src/new.mjs']});
  const input = {repository, workflowId: taskId, issue: 17, baseBranch: 'main', issueTitle: 'Add a feature',
    issueCard: {revision: 'original', goal: 'Feature goal'}};
  const pinned = await planIssueWorktree({...input, pathPolicyDigest: strict.digest, pathMode: 'strict',
    allowedPaths: strict.allowlist}, {run: briefRun});
  assert.match(pinned.prompt, /只在当前工作树的允许路径内实施：src\/new\.mjs。超出范围的改动会在发布前被拒绝。/);
  assert.match(pinned.prompt, /提交前提示敏感路径，发布门禁会拦截敏感历史。/);
  // 既有 Run 的简报沿用原判断：未固定路径模式的工单仍按项目清单提示。
  const {issueCard, ...unpinned} = input;
  const legacy = await planIssueWorktree({...unpinned, allowedPaths: ['old.mjs']}, {run: briefRun});
  assert.match(legacy.prompt, /请先阅读该工单需求，只在当前工作树的允许路径内实施：old\.mjs。/);
  assert.match((await planIssueWorktree({...input, allowedPaths: ['old.mjs']}, {run: briefRun})).prompt,
    /只在当前工作树的允许路径内实施：old\.mjs。/);
  assert.doesNotMatch(legacy.prompt, /敏感路径/);
});
