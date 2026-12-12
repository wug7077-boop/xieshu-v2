import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { publicationFixture, publicationProbe, readLedger, smokeGitEnv, standInDirectory } from '../src/control/gate-smoke.mjs';
import { authorizeProjectScopeExtensions } from '../src/control/project-scope-extensions.mjs';
import { projectGitHooks } from '../src/control/project-git-hooks.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import allowedPaths from '../src/control/gate-providers/allowed-paths.mjs';

const repository = 'wug7077-boop/xieshu-v2-fixture';
const taskId = issueTaskId(repository, 17);
const rules = parsePathPolicy(repository, {rules: [{id: 'project.private', path: 'private/'}]});
// 模式引入前的登记只固定敏感路径策略。
const policy = bindPathPolicy(repository, taskId, rules);
const pinned = allowlist => bindPathPolicy(repository, taskId, rules, allowlist);
const strict = pinned({mode: 'strict', paths: ['README.md']});
const open = pinned({mode: 'open'});
const ordinary = ['src/sum.mjs', 'test/sum.test.mjs'];

async function setup(t, bound = policy, clean = false, extra = []) {
  const state = await mkdtemp(path.join(await realpath(tmpdir()), 'gate-probe-'));
  const standIns = await standInDirectory();
  t.after(async () => {
    await rm(state, {recursive: true, force: true});
    await rm(standIns, {recursive: true, force: true});
  });
  return {standIns, ...await publicationFixture(state, bound, clean, false, extra)};
}

const pushed = (remote, branch) =>
  spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], {cwd: remote}).status === 0;

test('发布探针在任何推送之前阻断敏感候选', async t => {
  const prepared = await setup(t);
  const {error} = publicationProbe(policy, prepared, prepared.standIns);
  assert.equal(error.type, 'SensitivePathsBlocked');
  assert.ok(error.details.violations.some(item => item.rule === 'platform.github-workflows'));
  assert.equal(pushed(prepared.remote, prepared.branch), false);
  const records = await readLedger(prepared.ledger);
  assert.ok(records.some(row => row.program === 'git' && row.transport === 'fetch'));
  assert.ok(!records.some(row => row.transport === 'push'));
  // 阻断发生在读取 GitHub 之前：外部只出现一次 Orca 工作树身份读取。
  assert.deepEqual(records.filter(row => row.read).map(row => row.read), ['worktree']);
  assert.ok(!records.some(row => row.refused));
});

test('发布探针把干净候选推送到隔离的本地裸仓', async t => {
  const prepared = await setup(t, policy, true);
  const {error, result} = publicationProbe(policy, prepared, prepared.standIns);
  assert.equal(error, undefined, error?.message);
  assert.equal(result.head, prepared.sha);
  assert.equal(pushed(prepared.remote, prepared.branch), true);
  const records = await readLedger(prepared.ledger);
  assert.deepEqual(records.filter(row => row.transport === 'push').map(row => row.transport), ['push']);
  assert.deepEqual(records.filter(row => row.read).map(row => row.read), ['worktree', 'issue', 'pulls']);
  assert.ok(!records.some(row => row.refused));
});

test('关闭严格白名单的新工单可以发布清单外的普通改动和新增测试文件', async t => {
  const prepared = await setup(t, open, true, ordinary);
  const {error, result} = publicationProbe(open, prepared, prepared.standIns);
  assert.equal(error, undefined, error?.message);
  assert.equal(result.head, prepared.sha);
  assert.equal(pushed(prepared.remote, prepared.branch), true);
  assert.deepEqual((await readLedger(prepared.ledger)).filter(row => row.transport === 'push').map(row => row.transport),
    ['push']);
});

test('the publish preflight rechecks the original pin and accepts the same candidate after an audited grant', async t => {
  const prepared = await setup(t, strict, true, ordinary);
  const publish = pin => publicationProbe(pin, prepared, prepared.standIns);
  assert.match(publish(strict).error.message, /超出开工时固定的路径白名单/);
  assert.equal(pushed(prepared.remote, prepared.branch), false);
  const root = path.dirname(prepared.field);
  const filename = path.join(root, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const profile = prepared.profile;
  const registration = {state: 'active', profile, pathPolicy: rules, onboardPlan: 'scope-extensions'};
  store.put(registration);
  const id = taskId + '-intake';
  const operation = {id, workflowId: id, type: 'issueTaskIntake', runId: '11111111-1111-1111-1111-111111111111',
    onboardPlan: registration.onboardPlan, state: 'reserved', managed: {pathPolicy: strict},
    intakeRequest: {repository, issue: 17, workflowId: taskId, pathMode: 'strict', pathPolicyDigest: strict.digest}};
  store.putOperation(repository, operation);
  const file = path.join(root, 'grant.json');
  const config = {scopeExtensions: ['src/sum.mjs', 'test/'].map(path => ({repository, taskId, path, version: strict.version}))};
  await writeFile(file, JSON.stringify(config));
  const run = async (program, args, cwd) => {
    if (program !== 'git') return JSON.stringify({ok: true, result: {repos: [{id: 'repo', path: prepared.field, kind: 'git',
      gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}}]}});
    const result = spawnSync('git', args, {cwd, env: smokeGitEnv(), encoding: 'utf8'});
    if (result.status !== 0) throw Object.assign(new Error(result.stderr), {code: result.status, stderr: result.stderr});
    return result.stdout;
  };
  assert.equal((await projectGitHooks('install', registration, {run, filename})).status, 'pass');
  const {scopeExtensions} = await authorizeProjectScopeExtensions(store, repository, config, {filename: file, cwd: root, run});
  const diagnostic = await allowedPaths.health({registration, run,
    tree: {linkedIssue: 17, branch: 'refs/heads/' + prepared.branch, path: prepared.field}, readOperation: () => operation});
  assert.deepEqual(diagnostic.evidence.scopeExtensions.map(entry => ({...entry})), scopeExtensions);
  assert.match(diagnostic.detail, /已授权扩窗 2 条/);
  assert.match(publish({...strict, allowlist: [...strict.allowlist, ...ordinary]}).error.message, /与原登记版本不符/);
  assert.equal(pushed(prepared.remote, prepared.branch), false);
  const {error, result} = publish(strict);
  assert.equal(error, undefined, error?.message);
  assert.equal(result.head, prepared.sha);
  assert.equal(pushed(prepared.remote, prepared.branch), true);
  assert.equal((await readLedger(prepared.ledger)).filter(row => row.transport === 'push').length, 1);
});

test('initial push reports an unreadable scope extension ledger before any write', async t => {
  const prepared = await setup(t, strict, true);
  const state = path.join(prepared.field, '.git', 'xieshu-v2');
  await mkdir(state, {mode: 0o700});
  await writeFile(path.join(state, 'scope-extensions.sqlite'), 'corrupt ledger', {mode: 0o600});
  const {error} = publicationProbe(strict, prepared, prepared.standIns);
  assert.equal(error.message, '扩窗台账不可读');
  assert.equal(pushed(prepared.remote, prepared.branch), false);
  assert.ok(!(await readLedger(prepared.ledger)).some(row => row.transport === 'push'));
});

test('模式引入前固定了敏感路径策略的登记沿用原判断，不核对路径清单', async t => {
  const prepared = await setup(t, policy, true, ordinary);
  const {error, result} = publicationProbe(policy, prepared, prepared.standIns);
  assert.equal(error, undefined, error?.message);
  assert.equal(result.head, prepared.sha);
  assert.equal(pushed(prepared.remote, prepared.branch), true);
});

test('关闭严格白名单时敏感路径仍在第一次外部推送前阻断', async t => {
  for (const extra of [[], ordinary]) {
    const prepared = await setup(t, open, false, extra);
    const {error} = publicationProbe(open, prepared, prepared.standIns);
    assert.equal(error.type, 'SensitivePathsBlocked', error.message);
    assert.ok(error.details.violations.some(item => item.rule === 'platform.github-workflows'));
    assert.equal(pushed(prepared.remote, prepared.branch), false);
    assert.deepEqual((await readLedger(prepared.ledger)).filter(row => row.read).map(row => row.read), ['worktree']);
  }
});

test('严格白名单在推送前拒绝清单外的普通改动，清单内的改动和敏感阻断照旧', async t => {
  const outside = await setup(t, strict, true, ordinary);
  const refused = publicationProbe(strict, outside, outside.standIns);
  assert.match(refused.error.message, /超出开工时固定的路径白名单/);
  assert.equal(refused.error.type, null);
  assert.equal(pushed(outside.remote, outside.branch), false);
  assert.deepEqual((await readLedger(outside.ledger)).filter(row => row.read).map(row => row.read), ['worktree']);

  const inside = await setup(t, strict, true);
  const allowed = publicationProbe(strict, inside, inside.standIns);
  assert.equal(allowed.error, undefined, allowed.error?.message);
  assert.equal(allowed.result.head, inside.sha);
  assert.equal(pushed(inside.remote, inside.branch), true);

  // 同一候选同时命中敏感路径和清单外文件时，仍按敏感路径阻断并走原会话反馈。
  const sensitive = await setup(t, strict, false, ordinary);
  const {error} = publicationProbe(strict, sensitive, sensitive.standIns);
  assert.equal(error.type, 'SensitivePathsBlocked', error.message);
  assert.equal(pushed(sensitive.remote, sensitive.branch), false);
  assert.deepEqual((await readLedger(sensitive.ledger)).filter(row => row.transport === 'push'), []);
});

test('回报的路径模式与开工登记不符时在推送前拒绝', async t => {
  const prepared = await setup(t, strict, true);
  prepared.input.pathMode = 'open';
  const {error} = publicationProbe(strict, prepared, prepared.standIns);
  assert.match(error.message, /路径白名单模式与原登记不符/);
  assert.equal(pushed(prepared.remote, prepared.branch), false);
});

test('替身拒绝未声明的 Git、GitHub 与 Orca 调用，不触达真实服务', async t => {
  const prepared = await setup(t, policy, true);
  const env = {...process.env, GATE_SMOKE_LEDGER: prepared.ledger, GATE_SMOKE_URL: prepared.url,
    GATE_SMOKE_REMOTE: prepared.remote, GATE_SMOKE_REPOSITORY: repository, GATE_SMOKE_ISSUE: '17',
    PILOT_WORKTREE: prepared.field};
  const calls = [
    ['git', ['clone', prepared.url]],
    ['git', ['push', 'https://github.com/other/repo.git', 'main']],
    ['git', ['commit', '-m', 'x']],
    ['gh', ['api', '--hostname', 'github.com', 'repos/' + repository + '/issues/17', '--method', 'POST', '-f', 'body=x']],
    ['gh', ['api', '--hostname', 'github.com', 'repos/' + repository + '/pulls', '--method', 'POST', '-f', 'head=x']],
    ['gh', ['api', '--method', 'POST', 'repos/' + repository + '/issues/17/comments']],
    ['gh', ['api', 'user']],
    ['orca', ['worktree', 'remove', '--worktree', 'path:' + prepared.field]],
  ];
  for (const [program, args] of calls) {
    const result = spawnSync(path.join(prepared.standIns, program), args, {encoding: 'utf8', env});
    assert.equal(result.status, 3, args.join(' '));
    assert.match(result.stderr, /冒烟替身拒绝/);
  }
  assert.equal((await readLedger(prepared.ledger)).length, calls.length);
  assert.equal(pushed(prepared.remote, prepared.branch), false);
  assert.throws(() => publicationProbe(policy, prepared), /替身目录/);
});
