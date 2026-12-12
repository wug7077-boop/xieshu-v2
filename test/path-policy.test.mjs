import assert from 'node:assert/strict';
import test from 'node:test';
import { planIssueWorktree } from '../src/agents/issue-worktree.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, bindWorktreeScope, evaluateCommitPaths, matchesPathPolicyBinding, parsePathPolicy,
  parseScopeExtensions, sensitivePaths, validateScopeExtension } from '../src/domain/path-policy.mjs';
import { allowsChangedPaths, parsePathAllowlist, parseProject, projectDigest } from '../src/domain/project.mjs';

const repository = 'example/path-policy';
const taskId = issueTaskId(repository, 17);
const rules = [{id: 'project.release', path: 'release/'}, {id: 'project.config', path: '.github/'}];

test('ordinary strict scope extensions are separate from the original SHA-256 pin', () => {
  const repo = 'acme/demo';
  const task = issueTaskId(repo, 87);
  const policy = bindWorktreeScope(repo, task, ['src/sum.mjs']);
  const digest = '0fb7e6c9c344cedc367c67c65cd9a4aab521f2640c7476487f42f2f4e164826b';
  assert.equal(policy.digest, digest);
  const before = JSON.stringify(policy);
  const paths = ['test/new.test.mjs'];
  const outside = {status: 'blocked', sensitive: [], outside: paths};
  assert.deepEqual(evaluateCommitPaths(paths, policy), outside);
  assert.deepEqual(evaluateCommitPaths(paths, policy, []), outside);
  const grant = {repository: repo, taskId: task, version: policy.version, path: 'test/'};
  const entries = parseScopeExtensions(repo, policy.version, {scopeExtensions: [grant]});
  validateScopeExtension(policy, entries[0]);
  assert.deepEqual(evaluateCommitPaths(paths, policy, entries), {status: 'allowed', sensitive: [], outside: []});
  assert.equal(JSON.stringify(policy), before);
  assert.equal(matchesPathPolicyBinding(policy, repo, task, digest), true);
  assert.equal(matchesPathPolicyBinding({...policy, allowlist: [...policy.allowlist, grant.path]}, repo, task, digest), false);
});

test('scope extensions require the exact binding and may never overlap forbidden paths', () => {
  const policy = bindPathPolicy(repository, taskId, {rules, exceptions: [],
    floor: {deny: ['src/private/', 'src/exact'], allow: ['src/', '.github/']}},
    {mode: 'strict', paths: ['src/initial']});
  const entry = {repository, taskId, version: policy.version, path: 'src/new/'};
  const parse = (...scopeExtensions) => parseScopeExtensions(repository, policy.version, {scopeExtensions});
  assert.deepEqual(parse(entry), [entry]);
  assert.throws(() => parse(entry, entry), /重复/);
  assert.throws(() => parseScopeExtensions(repository, policy.version, {rules: [], scopeExtensions: [entry]}), /单独/);
  for (const changes of [{version: 'f'.repeat(64)}, {repository: 'other/repo'}, {taskId: taskId + '-intake'},
    {path: 'src/../other/'}, {path: 'src/./new/'}, {path: 'src/new//'}, {path: 'src/.git/'},
    {path: '.GitHub/Workflows/'}, {path: 'src\\new/'}]) {
    assert.throws(() => parse({...entry, ...changes}), /须匹配/);
  }
  const other = parse({...entry, taskId: issueTaskId(repository, 18)})[0];
  assert.throws(() => validateScopeExtension(policy, other), /绑定不符/);
  for (const path of ['src/', 'src/private/sub/', 'src/exact/', 'docs/new/', '.GitHub/']) {
    assert.throws(() => validateScopeExtension(policy, {...entry, path}), {code: 'guard-floor-violation'});
  }
  assert.throws(() => validateScopeExtension(policy, entry, {allow: ['src/initial'], deny: []}), {code: 'guard-floor-violation'});
  assert.throws(() => validateScopeExtension(bindPathPolicy(repository, taskId, {rules, exceptions: []},
    {mode: 'strict', paths: ['src/initial']}), {...entry, path: 'release/notes/'}), /敏感路径/);
});

test('exact-only project and strict Floor pins retain the baseline bytes and digests', () => {
  const repository = 'example/target';
  const paths = ['src/z', 'README.md', 'src/a'];
  const policy = bindPathPolicy(repository, 'legacy-task',
    {rules: [], exceptions: [], floor: {allow: ['src/a', 'README.md', 'src/b'], deny: ['src/b']}},
    {mode: 'strict', paths});
  assert.equal(JSON.stringify(policy),
    '{"repository":"example/target","taskId":"legacy-task","version":"942ac4c00b5033f17f52f5a889dd8400c7c0ec88baf8ab0d5daba297533801b7",' +
    '"rules":[],"exceptions":[],"floor":{"deny":["src/b"],"allow":["README.md","src/a","src/b"]},"mode":"strict",' +
    '"allowlist":["README.md","src/a"],"digest":"629bc1cc6bcddc7763ebe5615b4b3d83aa7cf0ba20926352cc1648f584dc9bbc"}');
  assert.equal(projectDigest({repository, baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: paths}),
    'f62a4965ec5d02c843af9c2c2a6436e03f9a8a97f9f40ae275cf17e07e504e92');
});

test('strict prefixes cover their root and descendants, with Git and project checks using the same boundaries', () => {
  const policy = bindWorktreeScope(repository, taskId, ['src/foo/', '.github/', 'README.md']);
  const project = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: policy.allowlist};
  assert.ok(matchesPathPolicyBinding(JSON.parse(JSON.stringify(policy)), repository, taskId, policy.digest));
  const inScope = ['src/foo', 'src/foo/new.test.mjs', 'src/foo/nested/a', '.github/ISSUE_TEMPLATE/a', 'README.md'];
  const outOfScope = ['src/foobar/a', 'src/foo/', 'src/foo/../foobar/a', 'src/foo/./a', 'src/foo//a', 'src/foo/a\\b',
    'src/foo/.git/a', '.github/Workflows/ci.yml', 'README.md/child'];
  assert.deepEqual(evaluateCommitPaths([...inScope, ...outOfScope], policy).outside, outOfScope);
  assert.equal(allowsChangedPaths(project, inScope), true);
  for (const path of outOfScope) assert.equal(allowsChangedPaths(project, [path]), false, path);
  for (const path of ['/', '/src/foo/', '../src/', 'src/../foo/', 'src/./foo/', 'src//foo/', 'src/foo//',
    'src\\foo/', 'src/.GiT/', '.github/workflows/', '.GitHub/Workflows/ci/']) {
    assert.throws(() => parsePathAllowlist([path]), /无效路径/, path);
    assert.throws(() => parseProject({...project, allowedPaths: [path]}), /invalid or forbidden path/, path);
  }
});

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

test('提交前路径判定：敏感路径只告警，strict 白名单之外阻断，空暂存放行', () => {
  const configured = parsePathPolicy(repository, {rules});
  const open = bindPathPolicy(repository, taskId, configured, {mode: 'open'});
  const strict = bindPathPolicy(repository, taskId, configured,
    {mode: 'strict', paths: ['release/approved.yml', 'src/new.mjs']});
  assert.deepEqual(evaluateCommitPaths([], strict), {status: 'allowed', sensitive: [], outside: []});
  // open：敏感路径进入告警，其余路径不拦。
  assert.deepEqual(evaluateCommitPaths(['docs/guide.md', 'release/sibling.yml', '.github/workflows/ci.yml', 'release/sibling.yml'], open), {
    status: 'allowed', outside: [],
    sensitive: [{path: '.github/workflows/ci.yml', rule: 'platform.github-workflows'},
      {path: 'release/sibling.yml', rule: 'project.release'}],
  });
  // strict：白名单之外的路径提交即阻断，同时命中的敏感路径一并报告。
  assert.deepEqual(evaluateCommitPaths(['release/sibling.yml', 'src/new.mjs', 'docs/guide.md', 'release/approved.yml'], strict), {
    status: 'blocked', outside: ['release/sibling.yml', 'docs/guide.md'],
    sensitive: [{path: 'release/approved.yml', rule: 'project.release'}, {path: 'release/sibling.yml', rule: 'project.release'}],
  });
  // 在白名单内但命中敏感规则的路径只告警，不阻断。
  assert.deepEqual(evaluateCommitPaths(['src/new.mjs', 'release/approved.yml'], strict), {
    status: 'allowed', outside: [], sensitive: [{path: 'release/approved.yml', rule: 'project.release'}],
  });
  assert.deepEqual(evaluateCommitPaths(['src/new.mjs', 'src/new.mjs'], strict),
    {status: 'allowed', sensitive: [], outside: []});
  assert.throws(() => evaluateCommitPaths('src/new.mjs', strict), TypeError);

  // 双切片、文档治理与未固定路径模式的工单没有项目敏感路径规则，绑定只带平台规则。
  const slice = bindWorktreeScope(repository, taskId + '/A', ['A.mjs']);
  assert.deepEqual(evaluateCommitPaths(['A.mjs', '.github/workflows/ci.yml'], slice), {
    status: 'blocked', outside: ['.github/workflows/ci.yml'],
    sensitive: [{path: '.github/workflows/ci.yml', rule: 'platform.github-workflows'}],
  });
  assert.equal(matchesPathPolicyBinding(JSON.parse(JSON.stringify(slice)), repository, taskId + '/A', slice.digest), true);
  const governance = bindWorktreeScope(repository, taskId);
  assert.equal('allowlist' in governance, false);
  assert.deepEqual(evaluateCommitPaths(['docs/unplanned.md', '.github/workflows/ci.yml'], governance), {
    status: 'allowed', outside: [], sensitive: [{path: '.github/workflows/ci.yml', rule: 'platform.github-workflows'}],
  });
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

test('read-only acceptance brief forbids writes and candidate markers', async () => {
  const input = {repository, workflowId: taskId, issue: 25, baseBranch: 'main', issueTitle: 'Acceptance only',
    allowedPaths: ['src/app.mjs'], communicationControlRoot: '/opt/xieshu',
    issueCard: {revision: 'original', goal: 'Verify the acceptance items', acceptance: 'AC1: read-only check'}};
  const readOnly = await planIssueWorktree({...input, acceptance: 'read-only'}, {run: briefRun});
  assert.match(readOnly.prompt, /本次是只读验收：只读取与核对，不修改工作树文件、不提交、不推送、不创建 PR。/);
  assert.match(readOnly.prompt, /这条消息就是结束回执/);
  assert.match(readOnly.prompt, /不要提交、推送或创建 PR。结论以任务对话消息为准。/);
  assert.match(readOnly.prompt, /本次不产生候选：最终回复末行不要写 XIESHU_CANDIDATE。/);
  assert.doesNotMatch(readOnly.prompt, /XIESHU_CANDIDATE /);
  assert.ok(readOnly.prompt.includes('AC1: read-only check'));
  const ordinary = await planIssueWorktree(input, {run: briefRun});
  assert.match(ordinary.prompt, /候选交卷须具备验收所需的验证结果和本地提交/);
  assert.match(ordinary.prompt, /回报的完整 SHA 与工作树 HEAD 一致/);
  assert.ok(ordinary.prompt.includes('XIESHU_CANDIDATE ' + taskId + ' <完整SHA>'));
  assert.doesNotMatch(ordinary.prompt, /只读验收/);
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
