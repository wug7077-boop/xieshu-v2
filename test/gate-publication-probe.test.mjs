import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { publicationFixture, publicationProbe, readLedger, standInDirectory } from '../src/control/gate-smoke.mjs';

const repository = 'wug7077-boop/xieshu-v2-fixture';
const policy = bindPathPolicy(repository, issueTaskId(repository, 17),
  parsePathPolicy(repository, {rules: [{id: 'project.private', path: 'private/'}]}));

async function setup(t, clean) {
  const state = await mkdtemp(path.join(await realpath(tmpdir()), 'gate-probe-'));
  const standIns = await standInDirectory();
  t.after(async () => {
    await rm(state, {recursive: true, force: true});
    await rm(standIns, {recursive: true, force: true});
  });
  return {standIns, ...await publicationFixture(state, policy, clean)};
}

const pushed = (remote, branch) =>
  spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], {cwd: remote}).status === 0;

test('发布探针在任何推送之前阻断敏感候选', async t => {
  const prepared = await setup(t, false);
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
  const prepared = await setup(t, true);
  const {error, result} = publicationProbe(policy, prepared, prepared.standIns);
  assert.equal(error, undefined, error?.message);
  assert.equal(result.head, prepared.sha);
  assert.equal(pushed(prepared.remote, prepared.branch), true);
  const records = await readLedger(prepared.ledger);
  assert.deepEqual(records.filter(row => row.transport === 'push').map(row => row.transport), ['push']);
  assert.deepEqual(records.filter(row => row.read).map(row => row.read), ['worktree', 'issue', 'pulls']);
  assert.ok(!records.some(row => row.refused));
});

test('替身拒绝未声明的 Git、GitHub 与 Orca 调用，不触达真实服务', async t => {
  const prepared = await setup(t, true);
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
