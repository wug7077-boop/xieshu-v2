import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startWorkspaceWriter } from '../src/agents/workspace-writer.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, bindWorktreeScope, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { governanceActivities } from '../src/control/governance-activities.mjs';
import { dispatchWorktreeHooks, projectWorktreeConfig } from '../src/control/project-precommit.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { precommitSmoke, smokeGit, smokeGitEnv } from '../src/control/precommit-smoke.mjs';
import { precommitGate } from '../src/control/precommit-gate.mjs';

const exec = promisify(execFile);
const repository = 'acme/demo';
const task = issueTaskId(repository, 87);
const otherTask = issueTaskId(repository, 88);
const release = { id: 'project.release', path: 'release/' };
const on = value => ({ intended: value, effective: value });
const enabled = on('enabled');
const disabled = on('disabled');
const uninstalled = on('uninstalled');
const scopeOf = binding => ({ role: 'delivery', workflowId: task, binding });
const sessionId = '19730531-22be-4b68-9740-61071c7271cc';
// 读取流程插件开关前先隔离项目登记，避免读到控制树自己的登记库。
let stateRoot;
before(async () => {
  stateRoot = await mkdtemp(path.join(await realpath(os.tmpdir()), 'xieshu-worktree-hooks-state-'));
  process.env.XIESHU_PROJECT_STATE = path.join(stateRoot, 'registry.sqlite');
});
after(() => rm(stateRoot, { recursive: true, force: true }));

function gitRunner(env = smokeGitEnv()) {
  return (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim(), text: result.stdout + result.stderr };
  };
}
const git = gitRunner();
const ok = result => {
  assert.equal(result.code, 0, result.text);
  return result.out;
};
const read = (tree, key) => git(tree, 'config', '--worktree', '--get', key).out;
const rules = status => status.rules;
const firstJson = result => JSON.parse(result.err.split('\n').find(line => line.startsWith('{')));

/** 源仓未开启 extensions.worktreeConfig 的主树与一棵 linked worktree。 */
async function plain(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'xieshu-worktree-hooks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = path.join(root, 'main');
  const target = path.join(root, 'target');
  ok(git(root, 'init', '--template=', '--quiet', '-b', 'main', main));
  ok(git(main, 'config', 'user.name', 'Xieshu Hooks'));
  ok(git(main, 'config', 'user.email', 'hooks@example.invalid'));
  ok(git(main, 'commit', '--allow-empty', '--quiet', '-m', 'Fixture baseline'));
  ok(git(main, 'worktree', 'add', '--quiet', '-b', 'target', target));
  return { root, main, expectedCommon: path.join(main, '.git'),
    target: { path: target, gitDir: path.join(main, '.git', 'worktrees', 'target') } };
}

/** 源仓已开启 extensions.worktreeConfig 的主树、目标树与兄弟树。 */
async function fixture(t) {
  const trees = await precommitSmoke('init');
  t.after(() => rm(trees.root, { recursive: true, force: true }));
  const expectedCommon = path.join(trees.main, '.git');
  const gateOf = worktree => (action, options) => precommitGate(action,
    { target: worktree.path, expectedCommon, ...options }, smokeGit);
  const target = { path: trees.target, gitDir: path.join(expectedCommon, 'worktrees', 'target') };
  const sibling = { path: trees.sibling, gitDir: path.join(expectedCommon, 'worktrees', 'sibling') };
  target.gate = gateOf(target);
  sibling.gate = gateOf(sibling);
  return { ...trees, expectedCommon, target, sibling };
}

/** 受管派工的装配入口：派工层只传身份与绑定快照。 */
const mount = (tree, scope, options) => dispatchWorktreeHooks({
  target: { tree: { path: tree.path }, resource: { repository, gitDir: tree.gitDir } }, ...scope,
}, { git: smokeGit, ...options });

async function stage(tree, name, text) {
  await mkdir(path.dirname(path.join(tree, name)), { recursive: true });
  await writeFile(path.join(tree, name), text);
  ok(git(tree, 'add', '--', name));
}

function blocked(tree, ...args) {
  const head = ok(git(tree, 'rev-parse', 'HEAD'));
  const index = ok(git(tree, 'write-tree'));
  const result = git(tree, ...args);
  assert.notEqual(result.code, 0, result.text);
  assert.equal(ok(git(tree, 'rev-parse', 'HEAD')), head);
  assert.equal(ok(git(tree, 'write-tree')), index);
  return result;
}

test('受管派工写入任务身份并启用两条规则，提交按范围与空白分级阻断', async t => {
  const tree = await fixture(t);
  const { target, sibling, main } = tree;
  const commonConfig = await readFile(path.join(main, '.git/config'), 'utf8');
  const binding = bindWorktreeScope(repository, task, ['src/sum.mjs']);
  const mounted = await mount(target, scopeOf(binding));
  assert.equal(mounted.status, 'mounted');
  const { hook } = mounted;
  assert.equal(hook.identity.role, 'delivery');
  assert.equal(hook.identity.workflowId, task);
  assert.deepEqual(hook.rules, { 'staged-diff': enabled, 'block-direct-push': enabled });
  assert.deepEqual(hook.pathPolicy, { version: binding.version, taskId: task });
  assert.equal(hook.canEnable, true);
  const directory = hook.hooksPath;
  assert.equal(directory, path.join(target.gitDir, 'xieshu-precommit'));
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(directory)).sort(), ['path-policy.json', 'pre-commit', 'pre-push', 'push-token']);
  for (const name of ['pre-commit', 'pre-push']) {
    assert.equal((await stat(path.join(directory, name))).mode & 0o777, 0o700, name);
  }
  for (const name of ['path-policy.json', 'push-token']) {
    assert.equal((await stat(path.join(directory, name))).mode & 0o777, 0o600, name);
  }
  assert.equal(JSON.parse(await readFile(path.join(directory, 'path-policy.json'), 'utf8')).digest, binding.digest);
  assert.match(await readFile(path.join(directory, 'push-token'), 'utf8'), /^[a-f0-9]{64}\n$/);
  assert.deepEqual([read(target.path, 'xieshu.role'), read(target.path, 'xieshu.workflowId')],
    ['delivery', task]);
  assert.equal(git(target.path, 'config', '--worktree', '--get', 'xieshu.sliceId').code, 1);
  // 源仓共享配置、主树与兄弟树都不受影响。
  assert.equal(await readFile(path.join(main, '.git/config'), 'utf8'), commonConfig);
  for (const other of [main, sibling.path]) assert.equal(git(other, 'config', '--get', 'core.hooksPath').code, 1);

  ok(git(target.path, 'commit', '--allow-empty', '-m', '空提交放行'));
  await stage(target.path, 'src/sum.mjs', 'export const sum = 1;\n');
  ok(git(target.path, 'commit', '-m', '范围内放行'));
  await stage(target.path, 'src/other.mjs', 'export const other = 1;\n');
  const outside = blocked(target.path, 'commit', '-m', '越界提交');
  assert.deepEqual(firstJson(outside), { status: 'blocked', taskId: task, version: binding.version,
    violations: [], outside: ['src/other.mjs'] });
  assert.match(outside.err, /超出该任务的允许范围/);
  assert.match(outside.err, /不要用 --no-verify 绕过/);
  ok(git(target.path, 'rm', '--cached', '--quiet', '--', 'src/other.mjs'));
  await stage(target.path, 'src/sum.mjs', 'export const sum = 2; \n');
  assert.match(blocked(target.path, 'commit', '-m', '尾随空白').text, /trailing whitespace/);
  await stage(target.path, 'src/sum.mjs', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> other\n');
  assert.match(blocked(target.path, 'commit', '-m', '冲突标记').text, /leftover conflict marker/);
  // 显式 --no-verify 才能绕过本地阻断，越界候选留给发布门禁拒绝。
  ok(git(target.path, 'commit', '--no-verify', '-m', '显式绕过'));
  await stage(sibling.path, 'bad', 'bad in sibling \n');
  ok(git(sibling.path, 'commit', '-m', 'Sibling still accepts bad staged diff'));
  await stage(main, 'bad', 'bad in main \n');
  ok(git(main, 'commit', '-m', 'Main still accepts bad staged diff'));
  assert.equal(await readFile(path.join(main, '.git/config'), 'utf8'), commonConfig);
});

test('敏感路径只输出结构化警告并放行，发布前的全历史阻断留给平台', async t => {
  const { target } = await fixture(t);
  const binding = bindPathPolicy(repository, task, parsePathPolicy(repository, { rules: [release] }), { mode: 'open' });
  assert.equal((await mount(target, scopeOf(binding))).status, 'mounted');
  await stage(target.path, 'release/sibling.yml', 'name: sibling\n');
  const projectRule = git(target.path, 'commit', '-m', 'project rule');
  assert.equal(projectRule.code, 0, projectRule.text);
  assert.deepEqual(firstJson(projectRule), { status: 'warning', taskId: task, version: binding.version,
    violations: [{ path: 'release/sibling.yml', rule: release.id }] });
  await stage(target.path, '.github/workflows/ci.yml', 'name: ci\n');
  const platformRule = git(target.path, 'commit', '-m', 'platform rule');
  assert.equal(platformRule.code, 0, platformRule.text);
  assert.deepEqual(firstJson(platformRule).violations,
    [{ path: '.github/workflows/ci.yml', rule: 'platform.github-workflows' }]);
});

test('双切片树按 allowedPaths 阻断越界并写入切片身份，事后启停不丢绑定快照', async t => {
  const { target } = await fixture(t);
  const binding = bindWorktreeScope(repository, 'slices-trial/A', ['A.mjs']);
  const mounted = await mount(target, { role: 'slice', workflowId: 'slices-trial', sliceId: 'A', binding });
  assert.equal(mounted.status, 'mounted');
  assert.deepEqual(mounted.hook.identity, { role: 'slice', workflowId: 'slices-trial', sliceId: 'A' });
  assert.deepEqual(mounted.hook.pathPolicy, { version: binding.version, taskId: 'slices-trial/A' });
  assert.deepEqual([read(target.path, 'xieshu.role'), read(target.path, 'xieshu.workflowId'),
    read(target.path, 'xieshu.sliceId')], ['slice', 'slices-trial', 'A']);
  await stage(target.path, 'B.mjs', 'export const slice = "B";\n');
  assert.deepEqual(firstJson(blocked(target.path, 'commit', '-m', 'A touched a path of B')).outside, ['B.mjs']);
  ok(git(target.path, 'rm', '--cached', '--quiet', '--', 'B.mjs'));
  await stage(target.path, 'A.mjs', 'export const slice = "A";\n');
  ok(git(target.path, 'commit', '-m', 'A.mjs belongs to slice A'));
  // 切片的允许路径不在项目登记里：CLI 不带快照启停时沿用工作树里的存量快照。
  const snapshot = path.join(mounted.hook.hooksPath, 'path-policy.json');
  const before = await readFile(snapshot, 'utf8');
  assert.equal((await target.gate('disable')).effective, 'disabled');
  assert.equal((await target.gate('enable')).effective, 'enabled');
  assert.equal(await readFile(snapshot, 'utf8'), before);
  await stage(target.path, 'outside.mjs', 'export const outside = 1;\n');
  assert.deepEqual(firstJson(blocked(target.path, 'commit', '-m', 'still blocked after re-enable')).outside, ['outside.mjs']);
});

test('文档治理派工在会话启动前挂载钩子：计划外文档放行，只拦空白并提示敏感路径', async t => {
  const { target, main } = await fixture(t);
  const identity = 'wt2:local:tree87';
  const id = 'governance-' + 'a'.repeat(12);
  ok(git(main, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git'));
  const native = { id: 'repo-1::' + target.path, repoId: 'repo-1', projectId: 'github:' + repository,
    path: target.path, branch: 'refs/heads/target', baseRef: 'refs/remotes/origin/main',
    comment: 'xieshu-governance ' + id, identity: { key: identity } };
  const run = async (program, args, cwd) => {
    if (program !== 'git') {
      return JSON.stringify({ ok: true, result: args[0] === 'repo' ? { repos: [{ id: 'repo-1', kind: 'git', path: main,
        gitRemoteIdentity: { canonicalKey: 'github.com/' + repository, remoteName: 'origin' } }] } : { worktree: native } });
    }
    return (await exec('git', args, { cwd, env: smokeGitEnv() })).stdout;
  };
  const order = [];
  const writer = async () => {
    order.push('writer');
    return { status: 'confirmed', holder: { sessionId } };
  };
  const governance = { id, repository, baseBranch: 'main', baseSha: ok(git(main, 'rev-parse', 'HEAD')),
    branch: 'target', planId: 'plan-1', prompt: '治理简报' };
  const launched = await governanceActivities({ run, writer }).launchGovernanceClaude(governance,
    { identity, id: native.id, path: target.path, branch: 'target' });
  assert.equal(launched.status, 'ok');
  assert.equal(launched.sessionId, sessionId);
  // 会话启动前已挂载：默认开启的仓级开关生效，身份与两条规则写入工作树。
  assert.deepEqual(order, ['writer']);
  assert.deepEqual([read(target.path, 'xieshu.role'), read(target.path, 'xieshu.workflowId'),
    read(target.path, 'xieshu.stagedDiff'), read(target.path, 'xieshu.blockPush')],
    ['governance', id, 'enabled', 'enabled']);
  await stage(target.path, 'docs/unplanned.md', '# 计划外文档\n');
  ok(git(target.path, 'commit', '-m', '计划外普通文档放行'));
  await stage(target.path, 'docs/bad.md', 'bad \n');
  assert.match(blocked(target.path, 'commit', '-m', '尾随空白').text, /trailing whitespace/);
  await stage(target.path, 'docs/bad.md', 'fine\n');
  await stage(target.path, '.github/workflows/extra.yml', 'name: extra\n');
  const warned = git(target.path, 'commit', '-m', '敏感路径提示');
  assert.equal(warned.code, 0, warned.text);
  assert.deepEqual(firstJson(warned).violations,
    [{ path: '.github/workflows/extra.yml', rule: 'platform.github-workflows' }]);
});

test('受管树内直接 git push 被 pre-push 阻断且远端零写入，令牌经环境变量放行', async t => {
  const { root, target } = await fixture(t);
  const mounted = await mount(target, scopeOf(bindWorktreeScope(repository, task, ['src/sum.mjs'])));
  await stage(target.path, 'src/sum.mjs', 'export const sum = 1;\n');
  ok(git(target.path, 'commit', '-m', 'candidate'));
  const head = ok(git(target.path, 'rev-parse', 'HEAD'));
  const remote = path.join(root, 'remote.git');
  ok(git(root, 'init', '--bare', '--quiet', remote));
  ok(git(target.path, 'remote', 'add', 'origin', remote));
  const ref = 'refs/heads/xieshu/' + task;
  const refs = () => ok(git(remote, 'for-each-ref', '--format=%(refname)'));
  const direct = git(target.path, 'push', 'origin', head + ':' + ref);
  assert.equal(direct.code, 1);
  assert.deepEqual(firstJson(direct), { status: 'blocked', rule: 'block-direct-push' });
  assert.match(direct.err, /不接受直接 git push/);
  assert.equal(refs(), '');
  // 令牌只存在于工作树私有目录；比对经环境变量进行，不进入命令行。
  const token = (await readFile(path.join(mounted.hook.hooksPath, 'push-token'), 'utf8')).trim();
  const push = (name, env) => gitRunner({ ...smokeGitEnv(), ...env })(target.path, 'push', 'origin', head + ':' + name);
  assert.equal(push('refs/heads/wrong-token', { XIESHU_PUSH_TOKEN: '0'.repeat(64) }).code, 1);
  assert.equal(push(ref, { XIESHU_PUSH_TOKEN: token }).code, 0);
  assert.equal(ok(git(remote, 'rev-parse', ref)), head);
  assert.deepEqual(refs().split('\n'), [ref]);
  // 只停用推送阻断后，直接推送恢复；提交前检查不受影响。
  assert.deepEqual(rules(await target.gate('disable', { rules: ['block-direct-push'] })),
    { 'staged-diff': enabled, 'block-direct-push': disabled });
  assert.equal(push('refs/heads/after-disable', {}).code, 0);
  await stage(target.path, 'bad', 'bad \n');
  assert.match(blocked(target.path, 'commit', '-m', 'bad').text, /trailing whitespace/);
});

test('只启用推送阻断时提交前检查按未安装报告，放行令牌缺失时推送阻断按不可用报告', async t => {
  const { root, target } = await fixture(t);
  await target.gate('enable', { rules: ['block-direct-push'] });
  // 两条规则共用 hooksPath：staged-diff 未设置就是未安装，不报配置不一致，与反向只启用 staged-diff 对称。
  const onlyPush = await target.gate('status');
  assert.deepEqual([onlyPush.intended, onlyPush.effective, onlyPush.reason], ['uninstalled', 'uninstalled', null]);
  assert.deepEqual(rules(onlyPush), { 'staged-diff': uninstalled, 'block-direct-push': enabled });
  await stage(target.path, 'bad', 'bad \n');
  ok(git(target.path, 'commit', '-m', 'staged-diff is not installed'));

  // 启用中的推送阻断靠令牌放行受控发布：令牌缺失或为空时受控推送同样被拦，如实报告不可用并说明原因。
  const remote = path.join(root, 'remote.git');
  ok(git(root, 'init', '--bare', '--quiet', remote));
  ok(git(target.path, 'remote', 'add', 'origin', remote));
  const head = ok(git(target.path, 'rev-parse', 'HEAD'));
  const push = token => gitRunner({ ...smokeGitEnv(), XIESHU_PUSH_TOKEN: token })(
    target.path, 'push', 'origin', head + ':refs/heads/controlled');
  const token = path.join(onlyPush.hooksPath, 'push-token');
  for (const [name, damage] of [['缺失', () => rm(token)], ['为空', () => writeFile(token, ' \n')]]) {
    await damage();
    const broken = await target.gate('status');
    assert.deepEqual(broken.rules['block-direct-push'], { intended: 'enabled', effective: 'unavailable' }, name);
    assert.match(broken.reason, /push-token.*缺失或为空/);
    assert.equal(push('0'.repeat(64)).code, 1, name);
    assert.equal(ok(git(remote, 'for-each-ref', '--format=%(refname)')), '', name);
  }
  // 停用后不依赖令牌；再次启用补回令牌，受控推送恢复。
  await rm(token);
  const off = await target.gate('disable', { rules: ['block-direct-push'] });
  assert.deepEqual([rules(off)['block-direct-push'], off.reason], [disabled, null]);
  const repaired = await target.gate('enable', { rules: ['block-direct-push'] });
  assert.deepEqual([rules(repaired)['block-direct-push'], repaired.reason], [enabled, null]);
  assert.equal(push((await readFile(token, 'utf8')).trim()).code, 0);
  assert.equal(ok(git(remote, 'rev-parse', 'refs/heads/controlled')), head);
});

test('派工重入保留操作员切换的规则状态，只补上尚未设置的规则', async t => {
  const { target, sibling } = await fixture(t);
  const scope = scopeOf(bindWorktreeScope(repository, task, ['src/sum.mjs']));
  const first = await mount(target, scope);
  const token = path.join(first.hook.hooksPath, 'push-token');
  const original = await readFile(token, 'utf8');
  // 操作员只停用了提交前检查。
  await target.gate('disable', { rules: ['staged-diff'] });
  const reentered = await mount(target, scope);
  assert.equal(reentered.status, 'mounted');
  assert.deepEqual(reentered.hook.rules, { 'staged-diff': disabled, 'block-direct-push': enabled });
  assert.equal(await readFile(token, 'utf8'), original);
  // 操作员把两条规则都停用后重入：保持停用，坏暂存可以直接提交。
  await target.gate('disable', { rules: ['staged-diff', 'block-direct-push'] });
  assert.deepEqual((await mount(target, scope)).hook.rules, { 'staged-diff': disabled, 'block-direct-push': disabled });
  await stage(target.path, 'bad', 'bad \n');
  ok(git(target.path, 'commit', '-m', 'operator disabled both rules'));
  // 操作员只开过推送阻断的树：重入时补上尚未设置的提交前检查，推送阻断保持启用。
  await sibling.gate('enable', { rules: ['block-direct-push'] });
  const mounted = await mount(sibling, { role: 'slice', workflowId: 'slices-trial', sliceId: 'B',
    binding: bindWorktreeScope(repository, 'slices-trial/B', ['B.mjs']) });
  assert.deepEqual(mounted.hook.rules, { 'staged-diff': enabled, 'block-direct-push': enabled });
  await stage(sibling.path, 'bad', 'bad \n');
  assert.match(blocked(sibling.path, 'commit', '-m', 'bad').text, /trailing whitespace/);
});

test('已绑定其他任务的工作树拒绝再次挂载，现有钩子与身份保持不变', async t => {
  const { target, sibling } = await fixture(t);
  assert.equal((await mount(target, scopeOf(bindWorktreeScope(repository, task, ['src/sum.mjs'])))).status, 'mounted');
  const configBefore = ok(git(target.path, 'config', '--worktree', '--list'));
  const other = { role: 'delivery', workflowId: otherTask, binding: bindWorktreeScope(repository, otherTask, ['docs/other.md']) };
  const refused = await mount(target, other);
  assert.equal(refused.status, 'skipped');
  assert.equal(refused.reason, 'bound-to-other-task');
  assert.match(refused.detail, new RegExp('已绑定其他任务（' + task + '）'));
  assert.equal(ok(git(target.path, 'config', '--worktree', '--list')), configBefore);
  const status = await target.gate('status', { identity: { role: 'delivery', workflowId: otherTask }, policy: other.binding });
  assert.equal(status.canEnable, false);
  assert.match(status.reason, /已绑定其他任务/);
  // 同一父任务下的另一棵切片同样视为其他任务。
  const slice = name => ({ role: 'slice', workflowId: 'slices-trial', sliceId: name,
    binding: bindWorktreeScope(repository, 'slices-trial/' + name, [name + '.mjs']) });
  assert.equal((await mount(sibling, slice('A'))).status, 'mounted');
  assert.equal((await mount(sibling, slice('B'))).reason, 'bound-to-other-task');
  assert.equal(read(sibling.path, 'xieshu.sliceId'), 'A');
  // 身份与绑定快照的任务 ID 不一致时直接拒绝，不改动工作树。
  const policy = bindWorktreeScope(repository, task, ['src/sum.mjs']);
  await assert.rejects(target.gate('status', { identity: { role: 'delivery', workflowId: otherTask }, policy }),
    /工作树身份须为/);
  await assert.rejects(target.gate('enable', { identity: { role: 'slice', workflowId: task, sliceId: 'A' }, policy }),
    /工作树身份须为/);
});

test('源仓未开启工作树配置或已有外部 hook 时跳过挂载并保持原状，派工照常进行', async t => {
  const scope = scopeOf(bindWorktreeScope(repository, task, ['src/a.mjs']));
  // 源仓没有开启 extensions.worktreeConfig：不代为开启，也不留下任何文件。
  const unmanaged = await plain(t);
  const configBefore = await readFile(path.join(unmanaged.main, '.git/config'), 'utf8');
  const skipped = await mount(unmanaged.target, scope);
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, 'worktree-config-disabled');
  assert.equal(await readFile(path.join(unmanaged.main, '.git/config'), 'utf8'), configBefore);
  assert.equal(git(unmanaged.main, 'config', '--local', '--get', 'extensions.worktreeConfig').code, 1);
  await assert.rejects(stat(path.join(unmanaged.target.gitDir, 'xieshu-precommit')), { code: 'ENOENT' });

  const { root, main, target, sibling } = await fixture(t);
  const existing = path.join(main, '.git/hooks/commit-msg');
  await mkdir(path.dirname(existing), { recursive: true });
  await writeFile(existing, '#!/bin/sh\necho fixture-commit-msg >&2\nexit 1\n', { mode: 0o700 });
  const conflict = await mount(target, scope);
  assert.equal(conflict.status, 'skipped');
  assert.equal(conflict.reason, 'hook-conflict');
  await assert.rejects(stat(path.join(target.gitDir, 'xieshu-precommit')), { code: 'ENOENT' });
  assert.equal(git(target.path, 'config', '--get', 'core.hooksPath').code, 1);
  await stage(target.path, 'a.mjs', 'a\n');
  const committed = git(target.path, 'commit', '-m', 'external hook still runs');
  assert.equal(committed.code, 1);
  assert.match(committed.err, /fixture-commit-msg/);
  await rm(existing);

  // 外部 core.hooksPath（无论写在工作树私有配置还是共享配置）同样保留。
  const external = path.join(root, 'external-hooks');
  await mkdir(external);
  ok(git(sibling.path, 'config', '--worktree', 'core.hooksPath', external));
  assert.equal((await mount(sibling, scope)).reason, 'hook-conflict');
  assert.equal(read(sibling.path, 'core.hooksPath'), external);
  assert.equal((await sibling.gate('status')).canEnable, false);
  ok(git(main, 'config', '--local', 'core.hooksPath', '.fixture-hooks'));
  assert.equal((await mount(target, scope)).reason, 'hook-conflict');
  assert.equal(ok(git(target.path, 'config', '--get', 'core.hooksPath')), '.fixture-hooks');
});

test('受管目录里出现外部文件或规则状态被改坏时如实报告，重入不覆盖', async t => {
  const { target } = await fixture(t);
  const scope = scopeOf(bindWorktreeScope(repository, task, ['src/sum.mjs']));
  const mounted = await mount(target, scope);
  // 操作员在受管目录里放了自己的 hook：不再接管，原有两条规则保持启用。
  const added = path.join(mounted.hook.hooksPath, 'commit-msg');
  await writeFile(added, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.equal((await target.gate('status')).canEnable, false);
  assert.equal((await mount(target, scope)).reason, 'hook-conflict');
  assert.equal(await readFile(added, 'utf8'), '#!/bin/sh\nexit 0\n');
  assert.deepEqual(rules(await target.gate('status')), { 'staged-diff': enabled, 'block-direct-push': enabled });
  await rm(added);
  // 规则状态被改成非法值时拒绝放行，而不是按未设置处理。
  ok(git(target.path, 'config', '--worktree', 'xieshu.stagedDiff', 'paused'));
  const invalid = rules(await target.gate('status'));
  assert.equal(invalid['staged-diff'].intended, 'invalid');
  assert.equal(invalid['staged-diff'].effective, 'unavailable');
  await stage(target.path, 'clean.txt', 'clean\n');
  const refused = git(target.path, 'commit', '-m', 'invalid state fails closed');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /invalid rule state/);
  // 受管脚本被改动后视为外部 hook，重入不覆盖。
  ok(git(target.path, 'config', '--worktree', 'xieshu.stagedDiff', 'enabled'));
  const tampered = path.join(mounted.hook.hooksPath, 'pre-push');
  await writeFile(tampered, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.equal((await mount(target, scope)).reason, 'hook-conflict');
  assert.equal(await readFile(tampered, 'utf8'), '#!/bin/sh\nexit 0\n');
});

test('流程插件停用后新派工不再挂载；前提不满足时以结构化告警记录跳过原因', async t => {
  const { target, sibling, main } = await fixture(t);
  const warnings = [];
  const scope = scopeOf(bindWorktreeScope(repository, task, ['src/sum.mjs']));
  const store = openProjectStore(process.env.XIESHU_PROJECT_STATE);
  try {
    store.put({ profile: { repository }, state: 'active' });
  } finally {
    store.close();
  }
  t.after(() => setFlowPluginEnabled('worktree-git-hooks', true, { repository }));
  // 开关关闭是操作员的明确选择：不挂载，也不告警。
  await setFlowPluginEnabled('worktree-git-hooks', false, { repository });
  const disabled = await mount(target, scope, { warn: line => warnings.push(line) });
  assert.deepEqual(disabled, { role: 'delivery', workflowId: task, repository, status: 'skipped', reason: 'plugin-disabled' });
  await assert.rejects(stat(path.join(target.gitDir, 'xieshu-precommit')), { code: 'ENOENT' });
  // 单工单把建树计划里固定的开关结果传进来，不再读库。
  assert.equal((await mount(target, scope, { enabled: async () => false })).reason, 'plugin-disabled');
  await setFlowPluginEnabled('worktree-git-hooks', true, { repository });
  assert.equal((await mount(target, scope)).status, 'mounted');
  assert.equal(warnings.length, 0);
  // 开关开启而前提不满足：保留原状、照常派工，并把原因写进日志。
  const existing = path.join(main, '.git/hooks/commit-msg');
  await mkdir(path.dirname(existing), { recursive: true });
  await writeFile(existing, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const skipped = await mount(sibling, scope, { warn: line => warnings.push(line) });
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, 'hook-conflict');
  assert.equal(warnings.length, 1);
  assert.deepEqual(JSON.parse(warnings[0]), { worktreeHooks: skipped });
  // 读取开关或装配本身出错同样不中断派工。
  const failed = await mount(sibling, scope, { enabled: async () => { throw new Error('登记库暂时不可读'); },
    warn: line => warnings.push(line) });
  assert.equal(failed.reason, 'mount-failed');
  assert.equal(failed.detail, '登记库暂时不可读');
  assert.equal(warnings.length, 2);
});

test('升级前挂载的脚本仍被识别为协枢所有，再次启用时换成当前脚本', async t => {
  const { target, sibling } = await fixture(t);
  const checker = fileURLToPath(new URL('../src/control/check-staged-paths.mjs', import.meta.url));
  // 引入两条规则之前的脚本：只装 pre-commit，只认 staged-diff。
  const legacy = `#!/bin/sh
state=$(git config --worktree --get xieshu.stagedDiff) || exit 1
case "$state" in
  enabled) exec git diff --cached --check --no-ext-diff --no-textconv -- ;;
  disabled) exit 0 ;;
esac
echo 'xieshu staged-diff: invalid rule state' >&2
exit 1
`;
  const directory = path.join(target.gitDir, 'xieshu-precommit');
  await mkdir(directory, { mode: 0o700 });
  await writeFile(path.join(directory, 'pre-commit'), legacy, { mode: 0o700 });
  ok(git(target.path, 'config', '--worktree', 'xieshu.stagedDiff', 'enabled'));
  ok(git(target.path, 'config', '--worktree', 'core.hooksPath', directory));
  const before = await target.gate('status');
  assert.equal(before.intended, 'enabled');
  assert.equal(before.effective, 'enabled');
  assert.equal(before.canEnable, true);
  assert.equal(before.identity, null);
  assert.deepEqual(rules(before), { 'staged-diff': enabled, 'block-direct-push': uninstalled });
  const upgraded = await target.gate('enable');
  assert.notEqual(await readFile(path.join(directory, 'pre-commit'), 'utf8'), legacy);
  assert.deepEqual(rules(upgraded), { 'staged-diff': enabled, 'block-direct-push': uninstalled });
  await stage(target.path, 'bad', 'bad \n');
  assert.match(blocked(target.path, 'commit', '-m', 'still guarded').text, /trailing whitespace/);

  // 控制端升级后 node 路径变化：嵌入旧路径的路径检查脚本照样认得出并刷新。
  const policy = bindPathPolicy(repository, task, parsePathPolicy(repository, { rules: [release] }));
  const drifted = legacy.replace('enabled) exec', 'enabled) \'/opt/moved/node\' \'' + checker +
    '\' "${0%/*}/path-policy.json" || exit 1\n    exec');
  const siblingDirectory = path.join(sibling.gitDir, 'xieshu-precommit');
  await mkdir(siblingDirectory, { mode: 0o700 });
  await writeFile(path.join(siblingDirectory, 'pre-commit'), drifted, { mode: 0o700 });
  await writeFile(path.join(siblingDirectory, 'path-policy.json'), JSON.stringify(policy), { mode: 0o600 });
  ok(git(sibling.path, 'config', '--worktree', 'xieshu.stagedDiff', 'enabled'));
  ok(git(sibling.path, 'config', '--worktree', 'core.hooksPath', siblingDirectory));
  const stale = await sibling.gate('status', { policy });
  assert.equal(stale.effective, 'enabled');
  assert.equal(stale.canEnable, true);
  assert.deepEqual(stale.pathPolicy, { version: policy.version, taskId: task });
  assert.deepEqual(rules(await sibling.gate('enable', { policy })),
    { 'staged-diff': enabled, 'block-direct-push': uninstalled });
  assert.notEqual(await readFile(path.join(siblingDirectory, 'pre-commit'), 'utf8'), drifted);
  await stage(sibling.path, 'release/sibling.yml', 'name: sibling\n');
  const warned = git(sibling.path, 'commit', '-m', 'sensitive after upgrade');
  assert.equal(warned.code, 0, warned.text);
  assert.deepEqual(firstJson(warned).violations, [{ path: 'release/sibling.yml', rule: release.id }]);
  await stage(sibling.path, 'release/sibling.yml', 'bad \n');
  assert.match(blocked(sibling.path, 'commit', '-m', 'whitespace after upgrade').text, /trailing whitespace/);
  assert.equal((await sibling.gate('uninstall', { policy })).intended, 'uninstalled');
  await assert.rejects(stat(siblingDirectory), { code: 'ENOENT' });
});

test('CLI 沿用只切换提交前检查的用法，规则参数按条启停且互不影响，卸载不留残留', async t => {
  const { main, target } = await fixture(t);
  const commonConfig = await readFile(path.join(main, '.git/config'), 'utf8');
  const before = await target.gate('status');
  assert.equal(before.identity, null);
  assert.deepEqual(rules(before), { 'staged-diff': uninstalled, 'block-direct-push': uninstalled });
  ok(git(target.path, 'config', '--worktree', 'user.name', 'Target author'));
  // 不带规则参数：只启用 staged-diff，pre-push 未设置即放行。
  assert.deepEqual(rules(await target.gate('enable')), { 'staged-diff': enabled, 'block-direct-push': uninstalled });
  await stage(target.path, 'bad', 'bad \n');
  assert.match(blocked(target.path, 'commit', '-m', 'bad').text, /trailing whitespace/);
  // 只切换推送阻断：提交前检查保持原值，两条规则互不影响。
  assert.deepEqual(rules(await target.gate('enable', { rules: ['block-direct-push'] })),
    { 'staged-diff': enabled, 'block-direct-push': enabled });
  assert.deepEqual(rules(await target.gate('disable', { rules: ['block-direct-push'] })),
    { 'staged-diff': enabled, 'block-direct-push': disabled });
  assert.deepEqual(rules(await target.gate('disable', { rules: ['staged-diff'] })),
    { 'staged-diff': disabled, 'block-direct-push': disabled });
  ok(git(target.path, 'commit', '-m', 'Allowed while staged-diff is disabled'));
  assert.deepEqual(rules(await target.gate('enable', { rules: ['staged-diff'] })),
    { 'staged-diff': enabled, 'block-direct-push': disabled });
  for (const [action, options] of [['status', { rules: ['staged-diff'] }], ['uninstall', { rules: ['block-direct-push'] }],
    ['enable', { rules: ['unknown-rule'] }], ['enable', { rules: ['staged-diff', 'staged-diff'] }],
    ['enable', { rules: 'staged-diff' }]]) {
    await assert.rejects(target.gate(action, options), /规则参数仅用于 enable 或 disable/);
  }
  // 整树卸载：协枢写入的路径值、规则状态、脚本与令牌一并移除，操作员自己的工作树配置保留。
  const directory = (await target.gate('status')).hooksPath;
  const removed = await target.gate('uninstall');
  assert.equal(removed.intended, 'uninstalled');
  assert.equal(removed.hooksPathSetting, null);
  assert.equal(git(target.path, 'config', '--get', 'core.hooksPath').code, 1);
  assert.equal(ok(git(target.path, 'config', '--worktree', '--list')), 'user.name=Target author');
  await assert.rejects(stat(directory), { code: 'ENOENT' });
  assert.deepEqual(rules(await target.gate('uninstall')), { 'staged-diff': uninstalled, 'block-direct-push': uninstalled });
  ok(git(target.path, 'commit', '--allow-empty', '-m', 'Uninstall restores default behavior'));
  assert.equal(await readFile(path.join(main, '.git/config'), 'utf8'), commonConfig);
});

test('worktree-config 只在显式要求时开启源仓的工作树配置', async t => {
  const tree = await plain(t);
  ok(git(tree.main, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git'));
  const registration = { state: 'active', profile: { repository } };
  const run = async (program, args, cwd) => {
    if (program !== 'git') return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-1', kind: 'git', path: tree.main,
      gitRemoteIdentity: { canonicalKey: 'github.com/' + repository, remoteName: 'origin' } }] } });
    return (await exec('git', args, { cwd, env: smokeGitEnv() })).stdout;
  };
  assert.deepEqual(await projectWorktreeConfig(registration, false, run),
    { repository, sourceRepo: tree.main, worktreeConfig: false });
  assert.equal(git(tree.main, 'config', '--local', '--get', 'extensions.worktreeConfig').code, 1);
  assert.deepEqual(await projectWorktreeConfig(registration, true, run),
    { repository, sourceRepo: tree.main, worktreeConfig: true, changed: true });
  assert.deepEqual(await projectWorktreeConfig(registration, true, run),
    { repository, sourceRepo: tree.main, worktreeConfig: true, changed: false });
  await assert.rejects(projectWorktreeConfig({ ...registration, state: 'paused' }, true, run), /项目已暂停/);
  await assert.rejects(projectWorktreeConfig(null, false, run), /已验收的接入项目/);
  // 开启之后，同一次派工即可挂载。
  assert.equal((await mount(tree.target, scopeOf(bindWorktreeScope(repository, task, ['src/a.mjs'])))).status, 'mounted');
});

test('手动启动工作树写入者不改动工作树钩子', async t => {
  const { main, target } = await fixture(t);
  const run = async (_executable, args) => {
    const [group, action] = args;
    if (group === 'agent' && action === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    if (group === 'agent' && action === 'launch') return JSON.stringify({ ok: true, result: {
      worktreeId: 'tree', outcome: { kind: 'structured', sessionId }, prompt: { outcome: 'journaled' } } });
    throw new Error('unexpected command ' + args.join(' '));
  };
  const workspace = { repo: { path: main }, tree: { id: 'tree', identity: { key: 'wt2:local:tree87' } },
    resource: { repository, workspaceIdentity: 'wt2:local:tree87', gitDir: target.gitDir } };
  const writer = await startWorkspaceWriter(workspace, { workflowId: task, sliceId: 'delivery', operationId: 'manual' },
    '手工简报', run);
  assert.equal(writer.status, 'confirmed');
  assert.equal(git(target.path, 'config', '--get', 'core.hooksPath').code, 1);
  await assert.rejects(stat(path.join(target.gitDir, 'xieshu-precommit')), { code: 'ENOENT' });
});
