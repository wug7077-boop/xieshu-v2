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

test('ordinary issue brief stays the same size as the legacy project list grows to 188 entries', async () => {
  const config = parsePathPolicy(repository, {rules});
  const pin = bindPathPolicy(repository, taskId, config);
  const input = {repository, workflowId: taskId, issue: 17, baseBranch: 'main', issueTitle: 'Add a feature',
    pathPolicyDigest: pin.digest, issueCard: {revision: 'original', goal: 'Feature goal',
      scope: 'Both modules', acceptance: 'AC1: write and read the feature'}};
  const run = async (program, args) => {
    if (args[0] === 'repo') return JSON.stringify({ok: true, result: {repos: [{
      id: 'repo', kind: 'git', path: '/tmp/path-policy-brief', gitRemoteIdentity: {
        canonicalKey: 'github.com/' + repository, remoteName: 'origin',
      },
    }]}});
    assert.equal(program, 'git');
    return args[0] === 'remote' ? 'https://github.com/' + repository + '.git' : 'a'.repeat(40);
  };
  const short = await planIssueWorktree({...input, allowedPaths: ['old.mjs']}, {run});
  const long = await planIssueWorktree({...input, allowedPaths: Array.from({length: 188}, (_, i) => 'legacy/module-' + i)}, {run});
  assert.equal(short.prompt, long.prompt.replace(long.operationId, short.operationId));
  assert.equal(short.prompt.length, long.prompt.length);
  assert.doesNotMatch(long.prompt, /legacy\/module/);
  for (const part of [input.issueCard.goal, input.issueCard.acceptance, long.operationId,
    'XIESHU_CANDIDATE ' + taskId + ' <完整SHA>']) assert.ok(long.prompt.includes(part));
});
