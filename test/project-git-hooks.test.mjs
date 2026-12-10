import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { readScopeExtensions, scopeExtensionLedger } from '../src/agents/path-scope-extensions.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { startWorkspaceWriter, writerWorkspace } from '../src/agents/workspace-writer.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, bindWorktreeScope, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { putSetting, setSetting } from './fixtures/config-settings.mjs';
import { governanceActivities } from '../src/control/governance-activities.mjs';
import { smokeFixture, smokeGitEnv } from '../src/control/gate-smoke.mjs';
import { projectGitHooks } from '../src/control/project-git-hooks.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const exec = promisify(execFile);
const repository = 'acme/demo';
const task = issueTaskId(repository, 87);
const release = { id: 'project.release', path: 'release/' };
const sessionId = '19730531-22be-4b68-9740-61071c7271cc';
const registration = { state: 'active', profile: { repository } };
const sources = ['src/agents/git-hook-check.mjs', 'src/agents/path-scope-extensions.mjs', 'src/domain/path-policy.mjs', 'src/domain/project.mjs',
  'src/domain/issue-task.mjs'];
const control = fileURLToPath(new URL('../', import.meta.url));
// 读取流程插件开关前先隔离项目登记，避免读到控制树自己的登记库。
let stateRoot;
before(async () => {
  stateRoot = await mkdtemp(path.join(await realpath(os.tmpdir()), 'xieshu-project-hooks-state-'));
  process.env.XIESHU_PROJECT_STATE = path.join(stateRoot, 'registry.sqlite');
  await register();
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
const absent = file => assert.rejects(stat(file), { code: 'ENOENT' });
const firstJson = result => JSON.parse(result.err.split('\n').find(line => line.startsWith('{')));
const mode = async file => (await stat(file)).mode & 0o777;

/** 源仓主树、目标树与兄弟树；Orca 登记替身把 acme/demo 解析到源仓。 */
async function fixture(t) {
  const trees = await smokeFixture();
  t.after(() => rm(trees.root, { recursive: true, force: true }));
  const { main } = trees;
  ok(git(main, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git'));
  const common = path.join(main, '.git');
  const repos = [{ id: 'repo-1', kind: 'git', path: main,
    gitRemoteIdentity: { canonicalKey: 'github.com/' + repository, remoteName: 'origin' } }];
  const run = async (program, args, cwd) => {
    if (program === 'git') return (await exec('git', args, { cwd, env: smokeGitEnv() })).stdout;
    return JSON.stringify({ ok: true, result: { repos } });
  };
  const target = { path: trees.target, gitDir: path.join(common, 'worktrees', 'target') };
  const sibling = { path: trees.sibling, gitDir: path.join(common, 'worktrees', 'sibling') };
  return { ...trees, common, repos, run, target, sibling,
    hooks: (action, options) => projectGitHooks(action, registration, { run, ...options }) };
}

/** 按派工口径登记一棵树的 confirmed claim：带 binding 时随首次登记另写任务绑定。 */
async function claim(tree, worktree, { workflowId = task, sliceId = 'delivery', binding } = {}) {
  const claims = await openWriterClaims(tree.main);
  try {
    const value = { repository, gitDir: worktree.gitDir, workspaceIdentity: 'wt2:' + path.basename(worktree.path),
      workflowId, sliceId, operationId: 'hook-' + path.basename(worktree.path), scopeDigest: 'a'.repeat(64),
      ...(binding && { binding }) };
    claims.acquire(value);
    claims.beginLaunch(value);
    claims.confirmLaunch(value, sessionId);
    return value;
  } finally {
    claims.close();
  }
}
const bindingOf = (pathPolicy, baseSha, role = 'delivery') => ({ role, baseSha, pathPolicy });
const head = worktree => ok(git(worktree.path, 'rev-parse', 'HEAD'));
const scope = (allowlist = ['src/sum.mjs']) => bindWorktreeScope(repository, task, allowlist);
const claimsFile = tree => path.join(tree.common, 'xieshu-v2', 'writer-claims.sqlite');

function bindings(tree) {
  const db = new DatabaseSync(claimsFile(tree), { readOnly: true });
  try {
    return db.prepare('SELECT operation_id AS operationId, role, base_sha AS baseSha FROM writer_bindings ORDER BY operation_id').all()
      .map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

async function register() {
  const store = openProjectStore(process.env.XIESHU_PROJECT_STATE);
  try { store.put(registration); } finally { store.close(); }
}

async function stage(tree, name, text) {
  await mkdir(path.dirname(path.join(tree, name)), { recursive: true });
  await writeFile(path.join(tree, name), text);
  ok(git(tree, 'add', '--', name));
}

/** 执行应被阻断的 Git 命令：非零退出，HEAD 与暂存区都不变。 */
function blocked(tree, ...args) {
  const before = ok(git(tree, 'rev-parse', 'HEAD'));
  const index = ok(git(tree, 'write-tree'));
  const result = git(tree, ...args);
  assert.equal(result.code, 1, result.text);
  assert.equal(ok(git(tree, 'rev-parse', 'HEAD')), before);
  assert.equal(ok(git(tree, 'write-tree')), index);
  return result;
}

test('项目级安装把自包含钩子与检查器写入源仓公共目录，hooksPath 为绝对路径', async t => {
  const { main, target, sibling, common, hooks } = await fixture(t);
  const configFile = path.join(common, 'config');
  const before = await readFile(configFile, 'utf8');
  const missing = await hooks('status');
  assert.deepEqual([missing.status, missing.hooksPathSetting, missing.installation], ['missing', null,
    { conflict: false, managed: false, current: false }]);
  assert.match(missing.reason, /尚未安装/);
  const installed = await hooks('install');
  assert.equal(installed.status, 'pass');
  const directory = path.join(common, 'xieshu-v2', 'git-hooks');
  assert.equal(installed.hooksPath, directory);
  assert.equal(installed.hooksPathSetting, directory);
  // 主检出与所有链接工作树解析到同一个绝对路径；链接工作树不另设 hooksPath。
  for (const checkout of [main, target.path, sibling.path]) {
    assert.equal(ok(git(checkout, 'config', '--get', 'core.hooksPath')), directory);
  }
  assert.deepEqual((await readdir(path.join(common, 'xieshu-v2'))).sort(), ['git-hooks', 'git-hooks-fingerprint.json']);
  assert.deepEqual((await readdir(directory)).sort(), ['pre-commit', 'pre-push', 'push-token', 'src']);
  assert.deepEqual(await Promise.all(['pre-commit', 'pre-push'].map(name => mode(path.join(directory, name)))), [0o700, 0o700]);
  const token = path.join(directory, 'push-token');
  assert.match(await readFile(token, 'utf8'), /^[a-f0-9]{64}\n$/);
  assert.equal(await mode(token), 0o600);
  // 检查器与它依赖的领域模块按原目录结构逐字节拷入：钩子不引用控制树。
  for (const name of sources) {
    assert.equal(await readFile(path.join(directory, name), 'utf8'), await readFile(path.join(control, name), 'utf8'), name);
    assert.equal(await mode(path.join(directory, name)), 0o600, name);
  }
  assert.deepEqual((await readdir(path.join(directory, 'src', 'agents'))).sort(), ['git-hook-check.mjs', 'path-scope-extensions.mjs']);
  assert.deepEqual(await Promise.all(['.', 'src', 'src/agents', 'src/domain'].map(name => mode(path.join(directory, name)))),
    [0o700, 0o700, 0o700, 0o700]);
  assert.equal(await mode(path.join(common, 'xieshu-v2')), 0o700);
  // 共享配置只多出 hooksPath；工作树私有目录、config.worktree 与任务快照都不再写入。
  const others = text => text.split('\n').filter(line => !line.includes('hooksPath'));
  assert.deepEqual(others(await readFile(configFile, 'utf8')), others(before));
  for (const worktree of [target, sibling]) {
    await absent(path.join(worktree.gitDir, 'xieshu-precommit'));
    await absent(path.join(worktree.gitDir, 'config.worktree'));
  }
  assert.equal(git(main, 'config', '--local', '--get', 'extensions.worktreeConfig').code, 1);
  // 再次安装幂等：内容回到当前版本，令牌沿用，在途的受控发布不受影响。
  const secret = await readFile(token, 'utf8');
  assert.equal((await hooks('install')).status, 'pass');
  assert.equal(await readFile(token, 'utf8'), secret);
  // 找不到 node 时钩子拒绝而不是静默放行。
  const noNode = spawnSync(path.join(directory, 'pre-commit'), ['pre-commit'], { encoding: 'utf8', env: { PATH: '/nonexistent' } });
  assert.deepEqual([noNode.status, noNode.stderr.split('\n')[0]], [1, '{"status":"blocked","rule":"staged-diff"}']);
  // 卸载恢复原状：协枢目录、hooksPath 一并移除；重复卸载无副作用。
  const removed = await hooks('uninstall');
  assert.equal(removed.status, 'missing');
  assert.equal(removed.hooksPathSetting, null);
  assert.equal(git(main, 'config', '--get', 'core.hooksPath').code, 1);
  await absent(path.join(common, 'xieshu-v2'));
  assert.equal(await readFile(configFile, 'utf8'), before);
  assert.equal((await hooks('uninstall')).status, 'missing');
});

test('源仓已有外部 hook 或外部 hooksPath 时拒绝安装并说明原因，原配置继续生效', async t => {
  const { main, target, common, hooks } = await fixture(t);
  const existing = path.join(common, 'hooks', 'commit-msg');
  const content = '#!/bin/sh\necho fixture-commit-msg >&2\nexit 1\n';
  const refusal = action => hooks(action).then(() => null, error => error);
  await mkdir(path.dirname(existing), { recursive: true });
  await writeFile(existing, content, { mode: 0o700 });
  const refused = await refusal('install');
  assert.equal(refused.reason, 'hook-conflict');
  assert.equal(refused.message, '检测到已有 hook 或 core.hooksPath，无法接管：源仓 .git/hooks 中已有非样例钩子（commit-msg）');
  assert.equal(await readFile(existing, 'utf8'), content);
  assert.equal(git(main, 'config', '--get', 'core.hooksPath').code, 1);
  await absent(path.join(common, 'xieshu-v2'));
  const status = await hooks('status');
  assert.deepEqual([status.status, status.existingHooks, status.installation], ['conflict', ['commit-msg'],
    { conflict: true, managed: false, current: false }]);
  await stage(target.path, 'clean.txt', 'clean\n');
  const committed = git(target.path, 'commit', '-m', 'External hook still runs');
  assert.equal(committed.code, 1);
  assert.match(committed.err, /fixture-commit-msg/);
  // 样例钩子不算外部 hook：移走外部 hook 后可以安装。
  await writeFile(path.join(common, 'hooks', 'pre-commit.sample'), '#!/bin/sh\n', { mode: 0o600 });
  await rm(existing);
  assert.deepEqual((await hooks('status')).existingHooks, []);
  assert.equal((await hooks('install')).status, 'pass');
  assert.equal((await hooks('uninstall')).status, 'missing');

  ok(git(main, 'config', '--local', 'core.hooksPath', '.fixture-hooks'));
  const external = await refusal('install');
  assert.equal(external.reason, 'hook-conflict');
  assert.equal(external.message, '检测到已有 hook 或 core.hooksPath，无法接管：源仓已配置外部 core.hooksPath（.fixture-hooks）');
  assert.equal(ok(git(main, 'config', '--get', 'core.hooksPath')), '.fixture-hooks');
  await absent(path.join(common, 'xieshu-v2'));
  // hooksPath 被清掉而协枢文件还在：钩子不生效，如实报告为需恢复。
  ok(git(main, 'config', '--local', '--unset-all', 'core.hooksPath'));
  assert.equal((await hooks('install')).status, 'pass');
  ok(git(main, 'config', '--local', '--unset-all', 'core.hooksPath'));
  const detached = await hooks('status');
  assert.deepEqual([detached.status, detached.reason, detached.installation.managed], ['drifted',
    'core.hooksPath 未指向协枢钩子目录，已写入的钩子文件不生效', true]);
  assert.equal((await hooks('install')).status, 'pass');
  // 卸载只移除协枢自己的值：源仓另有 hooksPath 时原样保留，协枢文件照常清掉，也不会再装回去。
  const directory = (await hooks('status')).hooksPath;
  ok(git(main, 'config', '--local', 'core.hooksPath', '.fixture-hooks'));
  assert.equal((await hooks('status')).status, 'conflict');
  assert.equal((await hooks('uninstall')).status, 'conflict');
  await absent(directory);
  assert.equal(ok(git(main, 'config', '--get-all', 'core.hooksPath')), '.fixture-hooks');
  assert.equal((await refusal('install')).reason, 'hook-conflict');
});

test('状态如实报告目录缺失、内容不符、令牌损坏与 hooksPath 漂移，重新安装恢复', async t => {
  const { main, hooks } = await fixture(t);
  await hooks('install');
  const directory = (await hooks('status')).hooksPath;
  const token = path.join(directory, 'push-token');
  const secret = await readFile(token, 'utf8');
  const state = async () => {
    const status = await hooks('status');
    return [status.status, status.reason];
  };
  // 推送阻断靠令牌放行受控发布：令牌缺失、为空或权限过宽都要报出。
  for (const [damage, reason] of [[() => writeFile(token, ' \n'), /令牌（push-token）缺失或为空/],
    [() => rm(token), /令牌（push-token）缺失或为空/], [() => chmod(token, 0o644), /令牌（push-token）须为 0600/]]) {
    await damage();
    const [status, detail] = await state();
    assert.deepEqual([status, reason.test(detail)], ['drifted', true]);
    await writeFile(token, secret);
    await chmod(token, 0o600);
  }
  assert.equal((await state())[0], 'pass');
  // 权限过宽时重新安装只收紧权限：令牌内容不变，在途的受控发布沿用同一个令牌。
  for (const loose of [0o644, 0o640, 0o604]) {
    await chmod(token, loose);
    assert.equal((await state())[0], 'drifted');
    assert.equal((await hooks('install')).status, 'pass');
    assert.deepEqual([await readFile(token, 'utf8'), await mode(token)], [secret, 0o600]);
  }
  // 文件缺失、内容被改或丢了执行位（Git 会忽略不可执行的钩子）：按不符报告并指明文件。
  const push = path.join(directory, 'pre-push');
  const file = async name => (await hooks('status')).files.find(entry => entry.path === name);
  await rm(push);
  assert.equal((await file('pre-push')).status, 'missing');
  assert.match((await state())[1], /协枢钩子内容与当前版本不符：pre-push/);
  await writeFile(push, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.equal((await file('pre-push')).status, 'drifted');
  await chmod(path.join(directory, 'pre-commit'), 0o600);
  assert.equal((await file('pre-commit')).status, 'drifted');
  assert.match((await state())[1], /协枢钩子内容与当前版本不符：pre-commit、pre-push/);
  assert.equal((await hooks('install')).status, 'pass');
  assert.notEqual(await readFile(push, 'utf8'), '#!/bin/sh\nexit 0\n');
  assert.equal(await mode(path.join(directory, 'pre-commit')), 0o700);
  // 检查器被改动同样报出：钩子目录里的检查器不引用控制树。
  const checker = path.join(directory, 'src', 'agents', 'git-hook-check.mjs');
  await writeFile(checker, 'process.exit(0);\n');
  assert.equal((await file('src/agents/git-hook-check.mjs')).status, 'drifted');
  assert.equal((await hooks('install')).status, 'pass');
  assert.equal(await readFile(checker, 'utf8'), await readFile(path.join(control, 'src/agents/git-hook-check.mjs'), 'utf8'));
  // 整个目录缺失时 Git 静默放行：必须报出，而不是算作未安装。
  await rm(directory, { recursive: true });
  assert.deepEqual(await state(), ['drifted', '协枢钩子目录或其中的文件缺失，Git 会静默放行所有提交与推送']);
  const repaired = await hooks('install');
  assert.equal(repaired.status, 'pass');
  assert.notEqual(await readFile(token, 'utf8'), secret);
  // 目录里出现非协枢文件：不再接管，也不覆盖它；卸载只清协枢文件。
  const foreign = path.join(directory, 'commit-msg');
  await writeFile(foreign, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.deepEqual(await state(), ['conflict', '检测到已有 hook 或 core.hooksPath，无法接管：协枢钩子目录中有非协枢文件（commit-msg）']);
  assert.equal((await hooks('install').then(() => null, error => error)).reason, 'hook-conflict');
  await hooks('uninstall');
  assert.equal(await readFile(foreign, 'utf8'), '#!/bin/sh\nexit 0\n');
  assert.equal(git(main, 'config', '--get', 'core.hooksPath').code, 1);
});

test('协枢钩子目录被替换成普通文件：状态照常报告，安装拒绝接管，卸载只收回 hooksPath', async t => {
  const { main, hooks } = await fixture(t);
  await hooks('install');
  const directory = (await hooks('status')).hooksPath;
  await rm(directory, { recursive: true });
  await writeFile(directory, 'occupied\n');
  // 占位后 Git 同样静默放行：状态不因 ENOTDIR 中断，按目录缺失报告。
  const replaced = await hooks('status');
  assert.deepEqual([replaced.status, replaced.reason],
    ['drifted', '协枢钩子目录或其中的文件缺失，Git 会静默放行所有提交与推送']);
  const refused = await hooks('install').then(() => null, error => error);
  assert.deepEqual([refused.reason, refused.message], ['hook-conflict', '协枢钩子目录已被替换']);
  // 卸载只移除协枢自己的 hooksPath，不接管占位的文件；移走它之后可以重新安装。
  assert.equal((await hooks('uninstall')).status, 'missing');
  assert.equal(git(main, 'config', '--get', 'core.hooksPath').code, 1);
  assert.equal(await readFile(directory, 'utf8'), 'occupied\n');
  assert.equal((await hooks('status')).status, 'missing');
  await rm(directory);
  assert.equal((await hooks('install')).status, 'pass');
});

test('锁目录已存在时拒绝操作并指出锁目录的完整路径，原有的锁保持不动', async t => {
  const { main, common, hooks } = await fixture(t);
  const lock = path.join(common, 'xieshu-v2', 'git-hooks.lock');
  await mkdir(lock, { recursive: true });
  const refused = await hooks('install').then(() => null, error => error);
  assert.equal(refused.message, '源仓正在执行另一项项目级 Git 钩子操作（锁目录 ' + lock + '）');
  assert.deepEqual([(await stat(lock)).isDirectory(), git(main, 'config', '--get', 'core.hooksPath').code], [true, 1]);
  await rm(lock, { recursive: true });
  assert.equal((await hooks('install')).status, 'pass');
});

test('显式恢复遇到活的独立 Git 钩子操作仍然拒绝', async t => {
  const { hooks, run } = await fixture(t);
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const active = hooks('install', { run: async (...args) => {
    if (args[1].includes('--replace-all')) {
      paused.resolve();
      await resume.promise;
    }
    return run(...args);
  } });
  try {
    await Promise.race([paused.promise, active]);
    await assert.rejects(hooks('install', { recoverStaleLock: true }), /另一项项目级 Git 钩子操作/);
  } finally { resume.resolve(); }
  assert.equal((await active).status, 'pass');
});

test('显式恢复清理锁中遗留的暂存文件，遇到未知内容时保留并报错', async t => {
  const { hooks, common } = await fixture(t);
  const lock = path.join(common, 'xieshu-v2', 'git-hooks.lock');
  await mkdir(lock, { recursive: true });
  const foreign = path.join(lock, 'unknown');
  await writeFile(foreign, 'preserve');
  await assert.rejects(hooks('install', { recoverStaleLock: true }), { code: 'ENOTEMPTY' });
  assert.equal(await readFile(foreign, 'utf8'), 'preserve');
  await rm(foreign);
  await writeFile(path.join(lock, 'file'), 'partial write');
  assert.equal((await hooks('install', { recoverStaleLock: true })).status, 'pass');
  await absent(lock);
});

test('检查器闭包清单内各模块的相对导入都落在清单内：装进源仓的检查器不依赖控制树', async t => {
  const { hooks } = await fixture(t);
  await hooks('install');
  const installed = await hooks('status');
  // 清单取自已安装目录的文件列表；清单内模块新增清单外的相对导入时，检查器在源仓里会缺模块。
  const files = installed.files.map(file => file.path).filter(name => name.endsWith('.mjs'));
  assert.deepEqual([...files].sort(), [...sources].sort());
  for (const name of files) {
    const text = await readFile(path.join(installed.hooksPath, name), 'utf8');
    const imports = [...text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)]
      .map(match => path.posix.normalize(path.posix.join(path.posix.dirname(name), match[1])));
    assert.deepEqual(imports.filter(target => !files.includes(target)), [], name + ' 相对导入了清单外的模块');
  }
});

test('受管交付树按范围与空白分级拦截，同仓其他检出保持原状', async t => {
  const tree = await fixture(t);
  const { main, target, sibling, hooks } = tree;
  const policy = scope();
  const base = head(target);
  await hooks('install');
  await claim(tree, target, { binding: bindingOf(policy, base) });
  assert.deepEqual(bindings(tree), [{ operationId: 'hook-target', role: 'delivery', baseSha: base }]);
  ok(git(target.path, 'commit', '--allow-empty', '-m', '空提交放行'));
  await stage(target.path, 'src/sum.mjs', 'export const sum = 1;\n');
  ok(git(target.path, 'commit', '-m', '范围内放行'));
  await stage(target.path, 'src/other.mjs', 'export const other = 1;\n');
  const outside = blocked(target.path, 'commit', '-m', '越界提交');
  assert.equal(outside.out, '');
  const {scopeExtension, ...originalFields} = firstJson(outside);
  assert.equal(scopeExtension, 'npm run project -- path-policy ' + repository + ' <扩窗配置.json>');
  assert.deepEqual(originalFields, { status: 'blocked', taskId: task, version: policy.version,
    violations: [], outside: ['src/other.mjs'] });
  assert.match(outside.err, /超出该任务的允许范围/);
  assert.match(outside.err, /不要用 --no-verify 绕过/);
  ok(git(target.path, 'rm', '--cached', '--quiet', '--', 'src/other.mjs'));
  await rm(path.join(target.path, 'src/other.mjs'));
  await stage(target.path, 'src/sum.mjs', 'export const sum = 2; \n');
  assert.match(blocked(target.path, 'commit', '-m', '尾随空白').text, /trailing whitespace/);
  await stage(target.path, 'src/sum.mjs', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> other\n');
  assert.match(blocked(target.path, 'commit', '-m', '冲突标记').text, /leftover conflict marker/);
  // 未暂存的问题留在工作区：钩子只看暂存内容。
  await stage(target.path, 'src/sum.mjs', 'export const sum = 2;\n');
  await writeFile(path.join(target.path, 'src/sum.mjs'), 'export const sum = 3; \n');
  ok(git(target.path, 'commit', '-m', '只提交暂存内容'));
  await writeFile(path.join(target.path, 'src/sum.mjs'), 'export const sum = 2;\n');
  // 部分提交（显式路径）核对的就是本次要提交的内容：未选中的暂存文件不参与检查，选中的文件有问题照拦。
  await stage(target.path, 'src/sum.mjs', 'export const sum = 4;\n');
  await stage(target.path, 'src/other.mjs', 'changed but not selected\n');
  assert.match(blocked(target.path, 'commit', '-m', 'whole tree includes an outside path').text, /超出该任务的允许范围/);
  ok(git(target.path, 'commit', '-m', 'clean explicit path', '--', 'src/sum.mjs'));
  assert.equal(ok(git(target.path, 'diff', '--cached', '--name-only')), 'src/other.mjs');
  await stage(target.path, 'src/sum.mjs', 'bad partial \n');
  assert.match(blocked(target.path, 'commit', '-m', 'bad partial', '--', 'src/sum.mjs').text,
    /src\/sum\.mjs:1: trailing whitespace/);
  // 显式 --no-verify 才能绕过本地阻断；越界候选在发布前仍被拒绝。
  await stage(target.path, 'src/other.mjs', 'export const other = 1;\n');
  ok(git(target.path, 'commit', '--no-verify', '-m', '显式绕过'));
  // 同仓的主检出与没有受管 claim 的兄弟树不受影响。
  await stage(sibling.path, 'bad', 'bad in sibling \n');
  ok(git(sibling.path, 'commit', '-m', 'Sibling still accepts bad staged diff'));
  await stage(main, 'bad', 'bad in main \n');
  ok(git(main, 'commit', '-m', 'Main still accepts bad staged diff'));
});

test('敏感路径只输出结构化警告并放行，全历史阻断留给发布前门禁', async t => {
  const tree = await fixture(t);
  const { target, hooks } = tree;
  const policy = bindPathPolicy(repository, task, parsePathPolicy(repository, { rules: [release] }));
  await hooks('install');
  await claim(tree, target, { binding: bindingOf(policy, head(target)) });
  await stage(target.path, 'release/sibling.yml', 'name: sibling\n');
  const projectRule = git(target.path, 'commit', '-m', 'project rule');
  assert.equal(projectRule.code, 0, projectRule.text);
  assert.deepEqual(firstJson(projectRule), { status: 'warning', taskId: task, version: policy.version,
    violations: [{ path: 'release/sibling.yml', rule: release.id }] });
  await stage(target.path, '.github/workflows/ci.yml', 'name: ci\n');
  const platformRule = git(target.path, 'commit', '-m', 'platform rule');
  assert.equal(platformRule.code, 0, platformRule.text);
  assert.deepEqual(firstJson(platformRule).violations, [{ path: '.github/workflows/ci.yml', rule: 'platform.github-workflows' }]);
  // 提示之外另有空白问题时仍然阻断：JSON 保持警告形态，阻断原因跟在后面。
  await stage(target.path, 'release/bad.yml', 'name: bad \n');
  const both = blocked(target.path, 'commit', '-m', 'warned and blocked');
  assert.equal(firstJson(both).status, 'warning');
  assert.match(both.text, /trailing whitespace/);
});

test('切片任务按切片自己的白名单绑定：清单外的文件提交被阻断', async t => {
  const tree = await fixture(t);
  const { target, hooks } = tree;
  const slice = task + '/slice-2';
  const base = head(target);
  await hooks('install');
  await claim(tree, target, { sliceId: 'slice-2', binding: bindingOf(bindWorktreeScope(repository, slice, ['src/A.mjs']), base, 'slice') });
  assert.deepEqual(bindings(tree), [{ operationId: 'hook-target', role: 'slice', baseSha: base }]);
  await stage(target.path, 'src/A.mjs', 'export const a = 1;\n');
  ok(git(target.path, 'commit', '-m', 'slice file'));
  await stage(target.path, 'src/B.mjs', 'export const b = 1;\n');
  assert.deepEqual(firstJson(blocked(target.path, 'commit', '-m', 'outside slice')).outside, ['src/B.mjs']);
});

test('installed hook evaluates directory prefixes against Git index entries', async t => {
  const tree = await fixture(t);
  const {target, hooks, root} = tree;
  const policy = bindWorktreeScope(repository, task, ['src/foo/']);
  await hooks('install');
  await claim(tree, target, {binding: bindingOf(policy, head(target))});

  const external = path.join(root, 'external');
  await mkdir(external);
  await writeFile(path.join(external, 'payload'), 'external content\n');
  await stage(target.path, 'src/foo/new.test.mjs', 'test content\n');
  await symlink(external, path.join(target.path, 'src/foo/link'));
  ok(git(target.path, 'add', 'src/foo/link'));
  // The index records the link itself. Git refuses to stage a path through it.
  assert.notEqual(git(target.path, 'add', 'src/foo/link/payload').code, 0);
  assert.deepEqual(ok(git(target.path, 'diff', '--cached', '--name-only')).split('\n'),
    ['src/foo/link', 'src/foo/new.test.mjs']);
  ok(git(target.path, 'commit', '-m', 'prefix descendants'));

  await stage(target.path, 'src/foobar/payload', 'outside prefix\n');
  // Git reports the canonical sibling path even when add receives a path with "..".
  ok(git(target.path, 'add', '--', 'src/foo/../foobar/payload'));
  assert.deepEqual(firstJson(blocked(target.path, 'commit', '-m', 'prefix lookalike')).outside, ['src/foobar/payload']);
});

test('operator CLI appends audited grants and the installed hook accepts the same staged changes only after authorization', async t => {
  const tree = await fixture(t);
  const {root, target, sibling, hooks, repos, common} = tree;
  const pin = scope();
  const id = task + '-intake';
  const registry = path.join(root, 'extensions-registry.sqlite');
  const store = openProjectStore(registry);
  t.after(() => store.close());
  store.put({...registration, profile: {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'check',
    allowedPaths: pin.allowlist}});
  const reserved = {repository, id, workflowId: id, state: 'reserved', type: 'issueTaskIntake', runId: sessionId,
    managed: {pathPolicy: pin}, intakeRequest: {repository, issue: 87, workflowId: task, pathMode: 'strict', pathPolicyDigest: pin.digest}};
  store.putOperation(repository, reserved);
  const original = JSON.stringify(store.operation(repository, id));
  const orca = path.join(root, 'orca');
  await writeFile(orca, '#!/usr/bin/env node\nconsole.log(process.env.TEST_REPOS)\n', {mode: 0o700});
  const env = {...smokeGitEnv(), XIESHU_PROJECT_STATE: registry, ORCA_CLI_COMMAND: orca,
    TEST_REPOS: JSON.stringify({ok: true, result: {repos}}), INIT_CWD: root};
  const cli = (...args) => spawnSync(process.execPath, [path.join(control, 'bin/project.mjs'), ...args],
    {cwd: control, env, encoding: 'utf8'});
  const policyCLI = (...args) => cli('path-policy', repository, ...args);
  const config = path.join(root, 'grants.json');
  const entry = {repository, taskId: task, version: pin.version, path: 'test/'};
  const write = (filename, scopeExtensions) => writeFile(filename, JSON.stringify({scopeExtensions}));
  const append = async (...entries) => {
    await write(config, entries);
    return policyCLI(config);
  };
  await hooks('install');
  await claim(tree, target, {binding: bindingOf(pin, head(target))});
  const otherTask = issueTaskId(repository, 88);
  await claim(tree, sibling, {workflowId: otherTask, binding: bindingOf(bindWorktreeScope(repository, otherTask, pin.allowlist), head(sibling))});
  const delegated = {path: path.join(root, 'delegated'), gitDir: path.join(common, 'worktrees', 'delegated')};
  ok(git(tree.main, 'worktree', 'add', '-b', 'delegated', delegated.path));
  await claim(tree, delegated, {sliceId: 'issue-delegation', binding: bindingOf(pin, head(delegated))});
  await stage(target.path, 'test/new.test.mjs', 'new test\n');
  assert.match(blocked(target.path, 'commit', '-m', 'new test').err, /由操作员.*追加扩窗/);
  assert.equal(JSON.parse(policyCLI().stdout).version, pin.version);

  const unregistered = await append({...entry, taskId: otherTask});
  assert.equal(unregistered.status, 1);
  assert.match(unregistered.stderr, /已登记且在途/);
  const unsafe = path.join(target.path, 'grant.json');
  await write(unsafe, [entry]);
  assert.match(policyCLI(unsafe).stderr, /任务工作树之外/);
  store.putOperation(repository, {...reserved, managed: {pathPolicy: scope(['other.mjs'])}});
  assert.match((await append(entry)).stderr, /已登记且在途/);
  store.putOperation(repository, reserved);

  const installed = await hooks('status');
  await rm(path.join(installed.hooksPath, 'src/agents/path-scope-extensions.mjs'));
  const oldFiles = installed.files.filter(file => file.path !== 'src/agents/path-scope-extensions.mjs')
    .map(file => [file.path, file.sha256]);
  const {createHash} = await import('node:crypto');
  await writeFile(path.join(common, 'xieshu-v2', 'git-hooks-fingerprint.json'), JSON.stringify({
    hooksPath: installed.hooksPath, manifestSha256: createHash('sha256').update(JSON.stringify(oldFiles)).digest('hex'),
  }));
  const allowlist = path.join(root, 'allowlist.txt');
  await writeFile(allowlist, 'src/\n');
  for (const refused of [cli('path-allowlist', repository, 'on', allowlist), await append({...entry, path: 'test/new.test.mjs'})]) {
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /先运行 .*git-hooks install.*重装/);
  }
  assert.equal(store.get(repository).pathAllowlist, undefined);
  const ledger = scopeExtensionLedger(common);
  await absent(ledger);
  await hooks('install');
  const configured = cli('path-allowlist', repository, 'on', allowlist);
  assert.equal(configured.status, 0, configured.stderr);
  assert.deepEqual(JSON.parse(configured.stdout).pathAllowlist.paths, ['src/']);

  // Lose the first writer after creating the schema but before committing it.
  const interrupted = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {closeSync, openSync} from 'node:fs';
    import {DatabaseSync} from 'node:sqlite';
    const file = process.argv[1];
    closeSync(openSync(file, 'wx', 0o600));
    const writer = new DatabaseSync(file);
    writer.exec('BEGIN IMMEDIATE; CREATE TABLE scope_extensions(path TEXT)');
    process.kill(process.pid, 'SIGKILL');
  `, ledger], {encoding: 'utf8'});
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr);
  assert.deepEqual(readScopeExtensions(common, repository, pin), []);
  const grant = await append(entry);
  assert.equal(grant.status, 0, grant.stderr);
  const [row] = JSON.parse(grant.stdout).scopeExtensions;
  assert.equal(row.path, 'test/');
  assert.equal(row.policyDigest, pin.digest);
  assert.ok(row.authorizedAt && row.authorizedBy);
  const disjoint = {...entry, path: 'docs/'};
  assert.match((await append(disjoint, entry)).stderr, /重复追加/);
  assert.deepEqual(JSON.parse(policyCLI().stdout).scopeExtensions, [row], 'duplicate rolled back the entire batch');
  assert.equal(await mode(path.join(common, 'xieshu-v2', 'scope-extensions.sqlite')), 0o600);
  assert.deepEqual(JSON.parse(cli('gate-context', repository).stdout).tasks[0].scopeExtensions, [row]);
  assert.equal(JSON.stringify(store.operation(repository, id)), original);
  const revised = parsePathPolicy(repository, {rules: [{id: 'project.private', path: 'private/'}]});
  store.put({...store.get(repository), pathPolicy: revised});
  assert.match((await append(disjoint)).stderr, /当前规则版本/);
  assert.match((await append({...disjoint, version: revised.version})).stderr, /原 strict 工单绑定不符/);
  assert.deepEqual(JSON.parse(policyCLI().stdout).scopeExtensions, [row]);
  ok(git(target.path, 'commit', '-m', 'new test'));
  await stage(sibling.path, 'test/new.test.mjs', 'other task\n');
  assert.deepEqual(firstJson(blocked(sibling.path, 'commit', '-m', 'not granted to sibling')).outside, ['test/new.test.mjs']);
  await stage(delegated.path, 'test/new.test.mjs', 'delegated worktree\n');
  const delegatedBlock = firstJson(blocked(delegated.path, 'commit', '-m', 'delegation retains its scope'));
  assert.deepEqual(delegatedBlock.outside, ['test/new.test.mjs']);
  assert.equal('scopeExtension' in delegatedBlock, false);

  await writeFile(path.join(common, 'xieshu-v2', 'scope-extensions.sqlite'), 'corrupt ledger');
  await stage(target.path, 'src/sum.mjs', 'inside original pin\n');
  const corrupt = blocked(target.path, 'commit', '-m', 'requires readable local ledger');
  assert.equal(corrupt.err.split('\n').find(line => line === '扩窗台账不可读'), '扩窗台账不可读');
  assert.doesNotMatch(corrupt.err, /writer claims/);
});

test('ledger readers see no grants before the first schema transaction commits or in a committed empty table', async t => {
  const {common} = await fixture(t);
  const pin = scope();
  const filename = scopeExtensionLedger(common);
  const assertNoGrants = () => {
    assert.deepEqual(readScopeExtensions(common, repository), []);
    assert.deepEqual(readScopeExtensions(common, repository, pin), []);
  };
  assertNoGrants();
  await absent(filename);
  await mkdir(path.dirname(filename), {mode: 0o700});
  await writeFile(filename, '', {mode: 0o600});
  assertNoGrants();
  const writer = new DatabaseSync(filename);
  try {
    writer.exec(`BEGIN IMMEDIATE; CREATE TABLE scope_extensions(
      repository TEXT, task_id TEXT, version TEXT, path TEXT, policy_digest TEXT, authorized_at TEXT, authorized_by TEXT)`);
    assertNoGrants();
    writer.exec('COMMIT');
    assertNoGrants();
    writer.exec('DROP TABLE scope_extensions; CREATE TABLE unrelated(id INTEGER)');
    assert.throws(() => readScopeExtensions(common, repository, pin), /扩窗台账不可读/);
  } finally { writer.close(); }
});

test('没有任务绑定的存量 claim 与已释放的 claim 不受管', async t => {
  const tree = await fixture(t);
  const { target, sibling, hooks } = tree;
  const legacy = await claim(tree, target);
  assert.deepEqual(bindings(tree), []);
  // 未写入绑定表的旧 claims 库：其中的工作树都不受管。
  const db = new DatabaseSync(claimsFile(tree));
  try { db.exec('DROP TABLE writer_bindings'); } finally { db.close(); }
  await hooks('install');
  await stage(target.path, 'bad', 'bad \n');
  ok(git(target.path, 'commit', '-m', 'Legacy claim without binding stays unmanaged'));
  await stage(sibling.path, 'bad', 'bad without claim \n');
  ok(git(sibling.path, 'commit', '-m', 'Checkout without claim stays unmanaged'));
  // 带绑定的 claim 在释放前受管，释放后不再受管。
  const active = await claim(tree, sibling, { binding: bindingOf(scope(), head(sibling)) });
  await stage(sibling.path, 'src/other.mjs', 'export const other = 1;\n');
  assert.equal(firstJson(blocked(sibling.path, 'commit', '-m', 'outside')).status, 'blocked');
  // 已登记的 claim 不补写绑定：同一操作再次登记时带上绑定也不生效。
  const claims = await openWriterClaims(tree.main);
  try {
    assert.equal(claims.acquire({ ...legacy, binding: bindingOf(scope(), head(target)) }).status, 'resumed');
    assert.equal(claims.release(active).status, 'released');
  } finally {
    claims.close();
  }
  assert.deepEqual(bindings(tree).map(row => row.operationId), ['hook-sibling']);
  await stage(target.path, 'worse', 'worse \n');
  ok(git(target.path, 'commit', '-m', 'Registered claim never gains a binding'));
  ok(git(sibling.path, 'commit', '-m', 'Released claim is no longer managed'));
});

test('受管任务树的直接推送被拒绝且远端零写入，平台凭令牌放行', async t => {
  const tree = await fixture(t);
  const { main, target, sibling, hooks } = tree;
  const remote = path.join(tree.root, 'remote.git');
  ok(git(tree.root, 'init', '--bare', '--template=', remote));
  ok(git(main, 'remote', 'add', 'publish', remote));
  await hooks('install');
  await claim(tree, target, { binding: bindingOf(scope(), head(target)) });
  const token = path.join(tree.common, 'xieshu-v2', 'git-hooks', 'push-token');
  const push = (checkout, secret) => {
    const env = smokeGitEnv();
    if (secret !== undefined) env.XIESHU_PUSH_TOKEN = secret;
    return gitRunner(env)(checkout, 'push', 'publish', 'HEAD:refs/heads/' + path.basename(checkout));
  };
  const refs = () => git(remote, 'for-each-ref', '--format=%(refname) %(objectname)').out;
  assert.equal(refs(), '');
  const direct = push(target.path);
  assert.equal(direct.code, 1, direct.text);
  assert.deepEqual([firstJson(direct), direct.err.includes('不接受直接 git push'), refs()], [
    { status: 'blocked', rule: 'block-direct-push' }, true, '']);
  // 令牌不符或令牌文件缺失时，受控推送同样被拒。
  const secret = (await readFile(token, 'utf8')).trim();
  const mismatch = push(target.path, '0'.repeat(64));
  assert.deepEqual([mismatch.code, firstJson(mismatch), refs()], [1, { status: 'blocked', rule: 'block-direct-push' }, '']);
  await rm(token);
  const lost = push(target.path, secret);
  assert.deepEqual([lost.code, firstJson(lost), refs()], [1, { status: 'blocked', rule: 'block-direct-push' }, '']);
  assert.equal((await hooks('install')).token, true);
  // 平台读取 0600 令牌注入环境变量后放行：推送命令行不变。
  const current = (await readFile(token, 'utf8')).trim();
  const pushed = push(target.path, current);
  assert.equal(pushed.code, 0, pushed.text);
  assert.equal(refs(), 'refs/heads/target ' + head(target));
  // 其他检出不受影响：没有令牌也能推送。
  assert.equal(push(sibling.path).code, 0);
  assert.equal(push(main).code, 0);
  assert.deepEqual(git(remote, 'for-each-ref', '--format=%(refname)').out.split('\n').sort(), ['refs/heads/main', 'refs/heads/sibling', 'refs/heads/target']);
});

test('writer claims 库读不到时拒绝并提示重试，短暂占用则等待后放行', async t => {
  const tree = await fixture(t);
  const { target, hooks } = tree;
  await hooks('install');
  await claim(tree, target, { binding: bindingOf(scope(), head(target)) });
  const holder = new DatabaseSync(claimsFile(tree));
  t.after(() => holder.close());
  // 另一个写入者正占用 claims 库：钩子等待，占用解除后继续核对并放行。
  await stage(target.path, 'src/sum.mjs', 'export const sum = 1;\n');
  holder.exec('BEGIN EXCLUSIVE');
  const waiting = exec('git', ['commit', '-m', 'waits for the claims lock'], { cwd: target.path, env: smokeGitEnv() });
  await new Promise(resolve => setTimeout(resolve, 1000));
  holder.exec('COMMIT');
  assert.match((await waiting).stdout, /waits for the claims lock/);
  // 库损坏读不到 claim：不放行，提示稍后重试。
  await stage(target.path, 'src/other.mjs', 'export const other = 1;\n');
  const saved = await readFile(claimsFile(tree));
  await writeFile(claimsFile(tree), 'not a sqlite database');
  const refused = blocked(target.path, 'commit', '-m', 'claims unreadable');
  assert.deepEqual(firstJson(refused), { status: 'blocked', rule: 'staged-diff' });
  assert.match(refused.err, /无法核对本工作树的 writer claims/);
  assert.match(refused.err, /请稍后重试/);
  await writeFile(claimsFile(tree), saved);
  assert.deepEqual(firstJson(blocked(target.path, 'commit', '-m', 'outside')).outside, ['src/other.mjs']);
});

test('开关停用或项目暂停时拒绝安装；停用不移除已安装的钩子', async t => {
  const tree = await fixture(t);
  const { target, hooks, run } = tree;
  await register();
  t.after(() => setSetting('gitHooks.installationRequested', true, { repository }));
  const toggle = enabled => setSetting('gitHooks.installationRequested', enabled, { repository });
  await toggle(false);
  const disabled = await hooks('install').then(() => null, error => error);
  assert.deepEqual([disabled.reason, disabled.message], ['plugin-disabled', '项目级 Git 钩子没有安装需求，请核对项目或可写容器的 gitHooks.installationRequested']);
  const status = await hooks('status');
  assert.deepEqual([status.status, status.enabled, status.reason], ['disabled', false, '项目级 Git 钩子开关已停用']);
  await toggle(true);
  const paused = { state: 'paused', profile: { repository } };
  await assert.rejects(projectGitHooks('install', paused, { run }), /项目已暂停，无法安装项目级 Git 钩子/);
  assert.equal((await projectGitHooks('status', paused, { run })).status, 'missing');
  await assert.rejects(projectGitHooks('install', null, { run }), /需要已验收的接入项目/);
  await assert.rejects(projectGitHooks('enable', registration, { run }), /未知项目级 Git 钩子操作/);
  // 已安装的钩子在开关停用后继续生效：停用只影响安装与新派工的任务绑定。
  assert.equal((await hooks('install')).status, 'pass');
  await toggle(false);
  const kept = await hooks('status');
  assert.deepEqual([kept.status, kept.enabled], ['pass', false]);
  const active = await claim(tree, target, { binding: bindingOf(scope(), head(target)) });
  await stage(target.path, 'bad', 'bad \n');
  assert.match(blocked(target.path, 'commit', '-m', 'still guarded').text, /trailing whitespace/);
  assert.equal((await projectGitHooks('uninstall', paused, { run })).status, 'retained');
  const claims = await openWriterClaims(tree.main);
  try { claims.release(active); } finally { claims.close(); }
  assert.equal((await projectGitHooks('uninstall', paused, { run })).status, 'disabled');
});

test('admission checks both final pin allowlists and slices check a prefix Floor even with an exact plan', async t => {
  const {hooks, run, root, target} = await fixture(t);
  const filename = path.join(root, 'admission.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'check', allowedPaths: ['src/sum.mjs']};
  const project = {...registration, profile};
  const {projectId} = store.put(project);
  const {admitProjectTask} = await import('../src/control/project-admission.mjs');
  const {sliceClaimBinding} = await import('../src/control/run-slices.mjs');
  const settings = {filename, run, health: async () => ({checks: []})};
  const admit = number => {
    const id = issueTaskId(repository, number) + '-intake';
    return admitProjectTask(profile, {id, workflowId: id, type: 'issueTaskIntake'}, settings);
  };
  const floor = {deny: ['.github/workflows/'], allow: ['src/']};
  const bindSlice = selected => sliceClaimBinding({repository, workflowId: 'slice-plan'}, {id: 'a', baseSha: head(target)},
    profile.allowedPaths, selected, filename, {run});
  const oldHook = {code: 'path-scope-hook-upgrade-required', message: /先运行 .*git-hooks install.*重装/};
  store.put({...project, pathAllowlist: {enabled: true, paths: ['src/']}});
  await setSetting('gitHooks.installationRequested', false, {repository, filename});
  assert.deepEqual((await admit(90)).pathPolicy.allowlist, ['src/']);
  assert.deepEqual((await bindSlice(floor)).pathPolicy.floor.allow, ['src/']);
  const installed = await hooks('install');
  const drift = () => writeFile(path.join(installed.hooksPath, sources[0]), '// old hook closure\n');

  await drift();
  await assert.rejects(admit(91), oldHook);
  assert.equal(store.operation(repository, issueTaskId(repository, 91) + '-intake'), null);
  await hooks('install');
  assert.deepEqual((await admit(91)).pathPolicy.allowlist, ['src/']);

  await drift();
  store.put({...project, pathAllowlist: {enabled: true, paths: profile.allowedPaths}});
  assert.deepEqual((await admit(92)).pathPolicy.allowlist, profile.allowedPaths);
  assert.deepEqual((await bindSlice({...floor, allow: profile.allowedPaths})).pathPolicy.allowlist, profile.allowedPaths);
  store.put({...project, pathAllowlist: {enabled: false, paths: profile.allowedPaths}});
  store.putContainerConfigOverride(projectId, 'single-pr-default', {set: {guardFloor: floor}}, {expectedRevision: 0});
  await assert.rejects(admit(93), oldHook);
  await assert.rejects(bindSlice(floor), oldHook);
  await hooks('install');
  const admitted = (await admit(93)).pathPolicy;
  assert.deepEqual([admitted.allowlist, admitted.floor.allow], [['src/'], ['src/']]);
  const sliced = (await bindSlice(floor)).pathPolicy;
  assert.deepEqual([sliced.allowlist, sliced.floor.allow], [profile.allowedPaths, ['src/']]);
});

test('派工把任务绑定交给写入者：治理派工带绑定，手工启动的写入者不带', async t => {
  const tree = await fixture(t);
  const { main, target, sibling, hooks } = tree;
  const identity = 'wt2:local:tree87';
  const base = ok(git(main, 'rev-parse', 'HEAD'));
  const id = 'governance-' + 'c'.repeat(12);
  const checkouts = { [identity]: target.path, 'wt2:local:tree88': sibling.path };
  const run = async (program, args, cwd) => {
    if (program === 'git') return (await exec('git', args, { cwd, env: smokeGitEnv() })).stdout;
    // Orca 替身：仓库列表、按 identity 回读工作树、工作树上没有附着会话。
    const key = args.find(arg => arg.startsWith('identity:'))?.slice('identity:'.length);
    const directory = key && path.basename(checkouts[key]);
    const result = args[0] === 'repo' ? { repos: tree.repos } : args[0] === 'worktree'
      ? { worktree: { id: 'repo-1:' + directory, repoId: 'repo-1', projectId: 'github:' + repository, path: checkouts[key],
        branch: 'refs/heads/' + directory, baseRef: 'refs/remotes/origin/main', comment: 'xieshu-governance ' + id, identity: { key } } }
      : { agents: [] };
    return JSON.stringify({ ok: true, result });
  };
  const governance = { id, repository, baseBranch: 'main', baseSha: base, branch: 'target', planId: 'plan-1', prompt: '治理简报' };
  const owners = [];
  const writer = async (_target, owner) => {
    owners.push(owner);
    return { status: 'confirmed', holder: { sessionId } };
  };
  const workspace = { identity, id: 'repo-1:target', path: target.path, branch: 'target' };
  const launched = await governanceActivities({ run, writer }).launchGovernanceClaude(governance, workspace);
  assert.deepEqual([launched, owners[0]], [{ status: 'ok', sessionId }, { workflowId: id, sliceId: 'governance', operationId: 'plan-1',
    binding: { role: 'governance', baseSha: base, pathPolicy: bindWorktreeScope(repository, id) } }]);
  // 开关停用时治理派工不带绑定：治理树与其他检出一致。
  await register();
  t.after(() => setSetting('gitHooks.installationRequested', true, { repository }));
  await setSetting('gitHooks.installationRequested', false, { repository });
  await governanceActivities({ run, writer }).launchGovernanceClaude(governance, workspace);
  assert.equal(owners[1].binding, undefined);
  await setSetting('gitHooks.installationRequested', true, { repository });
  // 注入了登记库时开关读那一份：治理 Worker 的登记库可以不是环境变量指向的默认登记。
  const filename = path.join(stateRoot, 'governance.sqlite');
  const other = openProjectStore(filename);
  try { other.put(registration); } finally { other.close(); }
  await setSetting('gitHooks.installationRequested', false, { repository, filename });
  const injected = openProjectStore(filename, { readOnly: true });
  t.after(() => injected.close());
  await governanceActivities({ run, writer, store: injected }).launchGovernanceClaude(governance, workspace);
  assert.equal(owners.at(-1).binding, undefined);
  await setSetting('gitHooks.installationRequested', true, { repository, filename });
  await governanceActivities({ run, writer, store: injected }).launchGovernanceClaude(governance, workspace);
  assert.deepEqual(owners.at(-1).binding, owners[0].binding);
  const governanceFloor = {deny: [], allow: ['docs/']};
  const launchWithFloor = () => governanceActivities({run, writer, store: injected})
    .launchGovernanceClaude({...governance, pathFloor: governanceFloor}, workspace);
  const installed = await hooks('install');
  const closure = path.join(installed.hooksPath, sources[0]);
  await writeFile(closure, '// old hook closure\n');
  const launchedCount = owners.length;
  const refused = await launchWithFloor();
  assert.equal(refused.status, 'pending');
  assert.match(refused.reason, /先运行 .*git-hooks install.*重装/);
  assert.equal(owners.length, launchedCount);
  await hooks('install');
  assert.deepEqual(await launchWithFloor(), {status: 'ok', sessionId});
  assert.deepEqual(owners.at(-1).binding.pathPolicy.floor.allow, ['docs/']);
  await writeFile(closure, '// old hook closure\n');
  const {admitProjectTask} = await import('../src/control/project-admission.mjs');
  const {sliceClaimBinding} = await import('../src/control/run-slices.mjs');
  const {evaluateCommitPaths} = await import('../src/domain/path-policy.mjs');
  const floor = {deny: ['.github/workflows/', 'private'], allow: ['docs/a', 'private']};
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks',
    allowedPaths: ['docs/a', 'docs/b', 'private']};
  const registry = openProjectStore(filename);
  const {projectId} = registry.put({...registration, profile});
  registry.putContainerConfigOverride(projectId, 'single-pr-default', {set: {guardFloor: floor}}, {expectedRevision: 0});
  registry.close();
  await setSetting('gitHooks.installationRequested', false, {repository, containerId: 'single-pr-default', filename});
  for (const type of ['documentGovernance', 'parallelSliceCollection']) {
    const request = {id: type, workflowId: type, type};
    const managed = await admitProjectTask(profile, request, {filename, health: async () => ({checks: []})});
    assert.deepEqual(managed.pathFloor, floor);
    const slice = {id: 'A', baseSha: base};
    let binding;
    if (type === 'documentGovernance') {
      await governanceActivities({run, writer, store: injected}).launchGovernanceClaude({...governance, pathFloor: managed.pathFloor}, workspace);
      binding = owners.at(-1).binding;
    } else {
      binding = await sliceClaimBinding({repository, workflowId: type}, slice, ['docs/a', 'docs/b', 'private'], managed.pathFloor, filename);
    }
    assert.deepEqual(binding.pathPolicy.floor, floor);
    assert.deepEqual(binding.pathPolicy.allowlist, ['docs/a', 'private']);
    assert.deepEqual(evaluateCommitPaths(['docs/a', 'private', 'docs/b'], binding.pathPolicy).outside, ['private', 'docs/b']);
  }
  // The exact bindings in the loop above can still launch with the older closure.
  await hooks('install');
  // 真实的写入者登记：绑定随 claim 首次写入；手工启动的写入者没有绑定。
  const project = { repository, baseBranch: 'main' };
  const launch = async () => sessionId;
  const governed = await startWorkspaceWriter(await writerWorkspace(project, identity, run), owners[0], governance.prompt, run, { launch });
  assert.equal(governed.status, 'confirmed');
  const manual = await startWorkspaceWriter(await writerWorkspace(project, 'wt2:local:tree88', run),
    { workflowId: task, sliceId: 'delivery', operationId: 'manual' }, '手工简报', run, { launch });
  assert.equal(manual.status, 'confirmed');
  await hooks('install');
  assert.deepEqual(bindings(tree), [{ operationId: 'plan-1', role: 'governance', baseSha: base }]);
  // 治理树不固定白名单：计划外的干净文档放行，空白与冲突标记照拦，敏感路径只提示。
  await stage(target.path, 'docs/unplanned.md', '计划外的文档\n');
  ok(git(target.path, 'commit', '-m', 'unplanned but clean'));
  await stage(target.path, 'docs/dirty.md', 'dirty \n');
  assert.match(blocked(target.path, 'commit', '-m', 'trailing whitespace').text, /trailing whitespace/);
  ok(git(target.path, 'rm', '--cached', '--quiet', '--', 'docs/dirty.md'));
  await rm(path.join(target.path, 'docs/dirty.md'));
  await stage(target.path, '.github/workflows/x.yml', 'name: x\n');
  const warned = git(target.path, 'commit', '-m', 'sensitive');
  assert.equal(warned.code, 0, warned.text);
  assert.equal(firstJson(warned).status, 'warning');
  await stage(sibling.path, 'bad', 'bad \n');
  ok(git(sibling.path, 'commit', '-m', 'Manual writer tree stays unmanaged'));
});

test('slice and governance candidate readback enforce the fixed Floor without Git hooks', async t => {
  const {asyncLocalStorage} = await import('@temporalio/activity');
  const {sliceActivities} = await import('../src/agents/slice-activities.mjs');
  const tree = await fixture(t);
  const {main, target} = tree;
  const baseSha = ok(git(main, 'rev-parse', 'HEAD'));
  const workspaceIdentity = 'wt2:local:floor';
  const floor = {deny: ['private', 'modules/hidden'], allow: ['tracked', 'private', 'modules/hidden']};
  const {path: worktree, gitDir} = target;
  const branch = 'target';
  const writerTarget = {tree: {id: 'tree', path: worktree, branch: 'refs/heads/' + branch},
    resource: {repository, workspaceIdentity, gitDir}};
  const workflowId = 'floor-slice';
  const runId = 'run';
  const slice = {id: 'left', operationId: 'floor-slice-left', workspaceIdentity, baseSha};
  const owner = {...writerTarget.resource, workflowId, sliceId: slice.id,
    operationId: slice.operationId, scopeDigest: 'a'.repeat(64)};
  const writers = await openWriterClaims(main, {registryFilename: path.join(tree.root, 'inactive.sqlite')});
  let gitDirKey;
  try {
    assert.equal(writers.acquire(owner).status, 'acquired');
    assert.equal(writers.beginLaunch(owner).status, 'launch');
    ({gitDirKey} = writers.confirmLaunch(owner, sessionId).holder);
  } finally { writers.close(); }
  const policyless = {request: {repository, workflowId, slices: [slice]}, runId,
    project: {repository, baseBranch: 'main', workflow: 'checks.yml', job: 'checks'},
    plans: new Map([[slice.id, {allowedPaths: ['tracked', 'private', 'modules/hidden']}]]),
    targets: new Map([[slice.id, writerTarget]])};
  const binding = {workspaceIdentity, branch, sessionId, gitDirKey};
  let sha;
  const dependencies = {readWorkspace: async () => writerTarget, observeReport: async () =>
    ({reportId: 'floor-test', reportFor: workflowId + '/' + slice.id, sha, head: sha})};
  const collect = (pathFloor, config = policyless) => asyncLocalStorage.run({info: {workflowExecution: {workflowId, runId}}},
    () => sliceActivities({...config, pathFloor}, dependencies).readSliceCandidate(slice, binding, []));
  const task = {id: 'governance-floor', repository, baseSha, pathFloor: floor};
  const governance = governanceActivities({observe: async () => ({done: true, head: sha, report: {reportFor: task.id, sha}}),
    readLocal: async () => ({report: {baseSha: sha, changes: []}})});
  const governanceCandidate = () => governance.readGovernanceCandidate({...task, allowedPaths: ['tracked', 'private']},
    {identity: workspaceIdentity, branch, path: worktree}, sessionId);
  await stage(worktree, 'private', 'outside the Floor\n');
  ok(git(worktree, 'commit', '-m', 'outside Floor'));
  sha = head(target);
  assert.equal((await collect()).status, 'accepted', 'the existing slice allowlist includes this file');
  assert.equal((await collect(floor)).reason, 'candidate-outside-allowed-paths');
  assert.match((await governanceCandidate()).reason, /路径 Floor.*private/);
  ok(git(worktree, 'rm', 'private'));
  await stage(worktree, 'tracked', 'within the Floor\n');
  ok(git(worktree, 'commit', '-m', 'restore the forbidden path'));
  sha = head(target);
  assert.equal((await collect(floor)).reason, 'candidate-outside-allowed-paths');
  assert.match((await governanceCandidate()).reason, /路径 Floor.*private/);
  ok(git(worktree, 'reset', '--hard', baseSha));
  await stage(worktree, 'tracked', 'only allowed change\n');
  ok(git(worktree, 'commit', '-m', 'inside Floor'));
  sha = head(target);
  assert.deepEqual((await collect(floor)).candidate?.allowedPaths, ['tracked']);
  assert.equal((await governanceCandidate()).status, 'ok');

  ok(git(worktree, 'config', 'diff.ignoreSubmodules', 'all'));
  ok(git(worktree, 'update-index', '--add', '--cacheinfo', '160000,' + baseSha + ',modules/hidden'));
  ok(git(worktree, 'commit', '-m', 'add an ignored gitlink'));
  sha = head(target);
  assert.equal((await collect(floor)).reason, 'candidate-outside-allowed-paths');
  assert.match((await governanceCandidate()).reason, /不支持文件类型/);
  ok(git(worktree, 'update-index', '--force-remove', 'modules/hidden'));
  ok(git(worktree, 'commit', '-m', 'remove the ignored gitlink'));
  sha = head(target);
  assert.equal((await collect(floor)).reason, 'candidate-outside-allowed-paths');
  assert.match((await governanceCandidate()).reason, /路径 Floor.*modules\/hidden/);

  ok(git(worktree, 'reset', '--hard', baseSha));
  const prefixConfig = {...policyless, plans: new Map([[slice.id, {allowedPaths: ['src/']}]])};
  const prefixFloor = {allow: ['src/slice/'], deny: ['src/slice/private/']};
  await stage(worktree, 'src/slice/new.mjs', 'inside narrowed prefix\n');
  ok(git(worktree, 'commit', '-m', 'inside narrowed prefix'));
  sha = head(target);
  assert.deepEqual((await collect(prefixFloor, prefixConfig)).candidate?.allowedPaths, ['src/slice/']);
  await stage(worktree, 'src/slice/private/a', 'denied descendant\n');
  ok(git(worktree, 'commit', '-m', 'touch denied descendant'));
  ok(git(worktree, 'rm', 'src/slice/private/a'));
  ok(git(worktree, 'commit', '-m', 'revert denied descendant'));
  sha = head(target);
  assert.equal((await collect(prefixFloor, prefixConfig)).reason, 'candidate-outside-allowed-paths');
});

test('slice dispatch explains a hook refusal before calling the writer and can retry after reinstall', async t => {
  const {asyncLocalStorage} = await import('@temporalio/activity');
  const {sliceActivities} = await import('../src/agents/slice-activities.mjs');
  const {sliceClaimBinding} = await import('../src/control/run-slices.mjs');
  const {main, target, hooks, run} = await fixture(t);
  const workflowId = 'prefix-slices';
  const runId = 'run';
  const slice = {id: 'a', operationId: 'prefix-a', workspaceIdentity: 'wt2:local:a', baseSha: head(target)};
  const request = {repository, workflowId, slices: [slice]};
  const plan = {allowedPaths: ['tracked'], brief: '原简报'};
  const floor = {deny: [], allow: ['src/', 'tracked']};
  const resource = {repository, workspaceIdentity: slice.workspaceIdentity, gitDir: target.gitDir};
  const workspace = {resource, tree: {id: 'tree', path: target.path, branch: 'refs/heads/target', head: slice.baseSha}, repo: {path: main}};
  const attempted = [];
  const activities = sliceActivities({request, project: {repository, baseBranch: 'main'}, runId, pathFloor: floor,
    plans: new Map([[slice.id, plan]]), targets: new Map([[slice.id, workspace]]),
    claimBinding: () => sliceClaimBinding(request, slice, plan.allowedPaths, floor, undefined, {run})},
  {readWorkspace: async () => workspace, writer: async (_target, owner) => {
    attempted.push(owner.operationId);
    return {status: 'confirmed', holder: {sessionId}};
  }});
  const dispatch = () => asyncLocalStorage.run({info: {workflowExecution: {workflowId, runId}}}, () => activities.dispatchSlice(slice));
  const {hooksPath} = await hooks('install');
  await writeFile(path.join(hooksPath, sources[0]), '// old hook closure\n');
  const refused = await dispatch();
  assert.equal(refused.status, 'pending');
  assert.match(refused.reason, /先运行 .*git-hooks install.*重装/);
  assert.deepEqual(attempted, []);
  await hooks('install');
  assert.equal((await dispatch()).status, 'confirmed');
  assert.deepEqual(attempted, [slice.operationId]);
});

test('slice dispatch resumes the 4.1 brief and continues to pass the fixed Floor to its writer', async t => {
  const {asyncLocalStorage} = await import('@temporalio/activity');
  const {createHash} = await import('node:crypto');
  const {sliceActivities} = await import('../src/agents/slice-activities.mjs');
  const {sliceClaimBinding} = await import('../src/control/run-slices.mjs');
  const {main, target, root} = await fixture(t);
  const baseSha = head(target);
  const workflowId = 'original-slices';
  const runId = 'run';
  const slice = {id: 'a', operationId: 'original-a', workspaceIdentity: 'wt2:local:a', baseSha};
  const plan = {allowedPaths: ['tracked', 'private'], brief: '原简报'};
  const floor = {deny: ['private'], allow: ['tracked']};
  const prompt = [
    '原简报', '允许变更路径：tracked、private', '协枢任务 original-slices，切片 a，启动标记 original-a',
    '只在此工作树提交，交付由协枢办理。最终回复末行写 XIESHU_CANDIDATE original-slices/a <完整SHA>。',
  ].join('\n');
  const resource = {repository, workspaceIdentity: slice.workspaceIdentity, gitDir: target.gitDir};
  const workspace = {resource, tree: {id: 'original-tree', path: target.path, branch: 'refs/heads/target'}, repo: {path: main}};
  const owner = {...resource, workflowId, sliceId: slice.id, operationId: slice.operationId,
    scopeDigest: createHash('sha256').update(prompt).digest('hex')};
  const request = {repository, workflowId, slices: [slice]};
  const binding = await sliceClaimBinding(request, slice, plan.allowedPaths, floor);
  const writers = await openWriterClaims(main);
  t.after(() => writers.close());
  assert.equal(writers.acquire({...owner, binding}).status, 'acquired');
  assert.equal(writers.beginLaunch(owner).status, 'launch');
  assert.equal(writers.confirmLaunch(owner, sessionId).status, 'confirmed');
  const orca = path.join(root, 'orca-fixture');
  await writeFile(orca, `#!/bin/sh
test "$1 $2" = 'agent list' || exit 1
printf '%s\\n' '{"ok":true,"result":{"agents":[{"orcaSessionId":"${sessionId}","worktreeId":"original-tree"}]}}'
`, {mode: 0o700});
  const previous = process.env.ORCA_CLI_COMMAND;
  process.env.ORCA_CLI_COMMAND = orca;
  t.after(() => {
    if (previous === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = previous;
  });
  const activities = sliceActivities({request, project: {repository, baseBranch: 'main'}, runId, pathFloor: floor,
    plans: new Map([[slice.id, plan]]), targets: new Map([[slice.id, workspace]]), claimBinding: () => binding},
  {readWorkspace: async () => workspace});
  const result = await asyncLocalStorage.run({info: {workflowExecution: {workflowId, runId}}}, () => activities.dispatchSlice(slice));
  assert.equal(result.status, 'confirmed', JSON.stringify(result));
  assert.deepEqual(binding.pathPolicy.allowlist, ['tracked']);
  assert.equal(writers.inspect(owner).holder.scopeDigest, owner.scopeDigest);
});
test('控制端 CLI 按仓库查询、安装与卸载项目级 Git 钩子，参数不符时不落到具体操作', async t => {
  const { main, root } = await fixture(t);
  await register();
  const binary = path.join(root, 'orca-fixture');
  await writeFile(binary, `#!/usr/bin/env node
const repo = ${JSON.stringify({id: 'repo-1', kind: 'git', path: main,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}})};
console.log(JSON.stringify(process.argv[2] === 'repo' ? {ok: true, result: {repos: [repo]}} : {ok: false}));
`, { mode: 0o700 });
  const cli = (...args) => spawnSync(process.execPath, [control + 'bin/project.mjs', 'git-hooks', ...args], {
    encoding: 'utf8', env: { ...process.env, ORCA_CLI_COMMAND: binary } });
  const report = (...args) => {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(report('status', repository).status, 'missing');
  assert.equal(report('install', repository).status, 'pass');
  assert.equal(report('status', repository).hooksPathSetting, path.join(main, '.git', 'xieshu-v2', 'git-hooks'));
  assert.equal(report('uninstall', repository).status, 'missing');
  assert.equal(git(main, 'config', '--get', 'core.hooksPath').code, 1);
  // 未知操作、多余参数或无效仓库名只打印用法；未登记的仓库说明原因。两种拒绝都不改动源仓。
  for (const args of [['enable', repository], ['status'], ['status', repository, 'extra'], ['status', 'not-a-repo']]) {
    const refused = cli(...args);
    assert.deepEqual([refused.status, refused.stdout, /git-hooks status\|install\|uninstall/.test(refused.stderr)], [1, '', true],
      args.join(' '));
  }
  const unknown = cli('install', 'acme/unknown');
  assert.deepEqual([unknown.status, unknown.stdout, unknown.stderr.trim()], [1, '', '需要已验收的接入项目']);
  await absent(path.join(main, '.git', 'xieshu-v2'));
});

test('卸载前以安装时 manifest 校验实际字节，保留被用户改写的文件', async t => {
  const {hooks, main, common} = await fixture(t);
  const install = await hooks('install');
  const user = path.join(common, 'hooks', 'post-commit');
  await mkdir(path.dirname(user), {recursive: true});
  await writeFile(user, 'original user hook');
  const managed = path.join(install.hooksPath, 'pre-push');
  const original = await readFile(managed);
  await writeFile(managed, 'customized');
  assert.equal((await hooks('uninstall')).status, 'conflict');
  assert.equal(await readFile(managed, 'utf8'), 'customized');
  assert.equal(ok(git(main, 'config', '--get', 'core.hooksPath')), install.hooksPath);
  await writeFile(managed, original);
  await hooks('uninstall');
  await absent(managed);
  assert.equal(await readFile(user, 'utf8'), 'original user hook');
});

test('不同登记仓库解析到同一 Git 公共目录时共用钩子，停用后仍等在途实例结束', async t => {
  const tree = await fixture(t);
  const alias = 'acme/linked';
  const filename = path.join(tree.root, 'shared.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put({state: 'active', profile: {repository: alias}});
  store.put(registration);
  store.putContainer({projectId, containerId: 'audit', name: 'audit', businessType: 'single-pr'});
  const scope = {projectId, containerId: 'audit', instanceId: 'one'};
  store.putInstance(scope);
  // Two linked checkouts with distinct worktree-local origins.
  ok(git(tree.main, 'config', 'extensions.worktreeConfig', 'true'));
  ok(git(tree.main, 'config', '--local', '--unset-all', 'remote.origin.url'));
  ok(git(tree.main, 'config', '--worktree', 'remote.origin.url', 'https://github.com/' + repository));
  ok(git(tree.sibling.path, 'config', '--worktree', 'remote.origin.url', 'https://github.com/' + alias));
  tree.repos.push({id: 'linked', kind: 'git', path: tree.sibling.path,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + alias}});
  const hooks = action => tree.hooks(action, {filename});
  const installed = await hooks('install');
  const retained = await hooks('uninstall');
  assert.equal(retained.status, 'retained');
  assert.deepEqual(retained.demanders, [{repository: alias, containerId: 'audit'}]);
  putSetting(store, 'gitHooks.installationRequested', false, {repository: alias});
  assert.deepEqual((await hooks('uninstall')).blockers, [alias + ' 仍有在途实例']);
  store.putInstance({...scope, state: 'closed'});
  assert.equal((await hooks('uninstall')).status, 'missing');
  await absent(installed.hooksPath);
});

test('删除同仓一个活跃容器后继续保留钩子，最后一个停用后才收回', async t => {
  const tree = await fixture(t);
  const filename = path.join(tree.root, 'containers.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put(registration);
  for (const id of ['a', 'b']) store.putContainer({projectId, containerId: id, businessType: 'single-pr', name: id});
  const hooks = action => tree.hooks(action, {filename});
  const installed = await hooks('install');
  store.deleteContainer(projectId, 'a');
  assert.deepEqual((await hooks('uninstall')).demanders, [{repository, containerId: 'b'}]);
  assert.equal(ok(git(tree.main, 'config', '--get', 'core.hooksPath')), installed.hooksPath);
  store.putContainer({projectId, containerId: 'b', state: 'paused'});
  assert.equal((await hooks('uninstall')).status, 'disabled');
});

test('最后一个需求退出时，新 writer 不能抢入已核对的卸载窗口', async t => {
  const tree = await fixture(t);
  await tree.hooks('install');
  const writers = await openWriterClaims(tree.main);
  t.after(() => writers.close());
  const claim = {repository, workspaceIdentity: 'wt2:uninstall', gitDir: tree.target.gitDir,
    workflowId: task, sliceId: 'delivery', operationId: 'racing', scopeDigest: 'a'.repeat(64)};
  let observed;
  const run = async (program, args, cwd) => {
    if (args.includes('--unset-all')) observed = writers.acquire(claim);
    return tree.run(program, args, cwd);
  };
  const result = await tree.hooks('uninstall', {run});
  assert.equal(result.status, 'missing');
  assert.deepEqual([observed.status, observed.reason], ['busy', 'git-hooks-uninstall']);
  assert.equal(writers.acquire(claim).status, 'acquired');
});

test('只读身份与损坏策略在已安装 Git 钩子和 PreTool 入口失效关闭，旧未绑定树继续放行', async t => {
  const {createHash} = await import('node:crypto');
  const tree = await fixture(t);
  const filename = path.join(tree.root, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put(registration);
  const scope = {projectId, containerId: 'accept', instanceId: 'review'};
  store.putContainer({projectId, containerId: 'writer', businessType: 'standalone-task', name: 'writer'});
  store.putContainer({...scope, businessType: 'acceptance', name: 'review'});
  store.putInstance(scope);
  const bindingId = 'review';
  store.reserveReadonlyWorkspace({...scope, bindingId, operationKey: bindingId, workspaceIdentity: 'accept', gitDir: tree.target.gitDir});
  const {hooksPath} = await tree.hooks('install', {filename});
  const token = (await readFile(path.join(hooksPath, 'push-token'), 'utf8')).trim();
  const hook = name => spawnSync(path.join(hooksPath, name), [], {cwd: tree.target.path, encoding: 'utf8',
    env: {...smokeGitEnv(), XIESHU_PUSH_TOKEN: token}});
  const pretool = (tool_name, tool_input) => {
    const child = spawnSync(process.execPath, [path.join(control, 'bin/pretool-guard-hook.mjs'), '--agent', 'claude'], {
      cwd: tree.target.path, encoding: 'utf8', env: {...process.env, XIESHU_PROJECT_STATE: filename},
      input: JSON.stringify({hook_event_name: 'PreToolUse', cwd: tree.target.path, tool_name, tool_input})});
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout).hookSpecificOutput?.permissionDecision;
  };
  const denied = () => {
    for (const name of ['pre-commit', 'pre-push']) assert.equal(hook(name).status, 1, name);
    assert.equal(pretool('Write', {file_path: path.join(tree.target.path, 'tracked'), content: 'change'}), 'deny');
  };
  denied();
  assert.equal(pretool('Bash', {command: 'git status --short'}), undefined);
  assert.equal(pretool('Bash', {command: 'git diff --output=tracked'}), 'deny');
  assert.equal(pretool('Bash', {command: 'git commit -m update'}), 'deny');
  const writers = await openWriterClaims(tree.main, {registryFilename: path.join(tree.root, 'independent.sqlite')});
  try {
    assert.throws(() => writers.acquire({repository, workspaceIdentity: 'other', gitDir: tree.target.gitDir, workflowId: task,
      sliceId: 'delivery', operationId: 'write', scopeDigest: 'a'.repeat(64)}), {status: 422, code: 'guard-floor-violation'});
  } finally { writers.close(); }
  store.releaseReadonlyWorkspace(bindingId);
  const policy = bindWorktreeScope(repository, task, ['tracked'], {deny: ['private/'], allow: ['tracked']});
  const owner = await claim(tree, tree.target, {binding: bindingOf(policy, head(tree.target))});
  assert.throws(() => store.reserveReadonlyWorkspace({...scope, bindingId: 'second', operationKey: 'second',
    workspaceIdentity: 'other', gitDir: tree.target.gitDir}), /活跃 writer/);
  const db = new DatabaseSync(claimsFile(tree));
  t.after(() => db.close());
  const {digest, ...snapshot} = policy;
  const corrupt = {...snapshot, floor: {deny: [], allow: []}};
  const damaged = {...corrupt, digest: createHash('sha256').update(JSON.stringify(corrupt)).digest('hex')};
  for (const value of ['', 'null', '{', JSON.stringify({...policy, digest: '0'.repeat(64)}), JSON.stringify(damaged)]) {
    db.prepare('UPDATE writer_bindings SET path_policy=? WHERE operation_id=?').run(value, owner.operationId);
    denied();
  }
  db.prepare('DELETE FROM writer_bindings WHERE operation_id=?').run(owner.operationId);
  for (const name of ['pre-commit', 'pre-push']) assert.equal(hook(name).status, 0);
  assert.equal(pretool('Write', {file_path: path.join(tree.target.path, 'tracked')}), undefined);
});

test('卸载最近一次需求扫描后到撤销配置之间，仓级和容器级启用均发生租约冲突', async t => {
  const tree = await fixture(t);
  const filename = path.join(tree.root, 'race.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put(registration);
  const alias = 'acme/shared-alias';
  store.put({state: 'active', profile: {repository: alias}});
  store.putContainer({projectId, containerId: 'audit', name: 'audit', businessType: 'single-pr'});
  await tree.hooks('install', {filename});
  for (const repo of [repository, alias]) await setSetting('gitHooks.installationRequested', false, {filename, repository: repo});
  let interleavings = 0;
  const run = async (program, args, cwd) => {
    if (args.includes('--unset-all')) {
      for (const scope of [{repository}, {repository: alias}, {repository, containerId: 'audit'}]) {
        await assert.rejects(setSetting('gitHooks.installationRequested', true, {filename, ...scope}), {status: 409, code: 'uninstall-active'});
        interleavings++;
      }
    }
    return tree.run(program, args, cwd);
  };
  await tree.hooks('uninstall', {filename, run});
  assert.equal(interleavings, 3);
  await setSetting('gitHooks.installationRequested', true, {filename, repository, containerId: 'audit'});
  const restored = await tree.hooks('install', {filename});
  assert.equal(restored.status, 'pass');
  await rm(path.join(restored.hooksPath, 'pre-commit'));
  assert.equal((await tree.hooks('install', {filename})).status, 'pass');
  assert.equal(store.projectConfig(projectId).document.gitHooks.installationRequested, false);
});

test('Git Hook installation in new authority follows writer declarations and preserves busy acceptance', async t => {
  const tree = await fixture(t);
  const filename = path.join(tree.root, 'authority.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.save(registration);
  const add = (containerId, businessType, config = {}) =>
    store.putContainer({projectId, containerId, name: containerId, businessType, config});
  const migration = phase => store.putConfigMigration({migrationKey: 'container-config-v1', phase});
  const demand = options => store.gitHookDemand(repository, options).demanders.map(row => row.containerId);
  const hooks = (action, options) => tree.hooks(action, {filename, ...options});
  store.putProjectConfig(projectId, {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
  add('acceptance', 'acceptance');
  add('writer-a', 'single-pr', {gitHooks: {installationRequested: true}});
  add('writer-b', 'standalone-task');
  store.putContainerConfigOverride(projectId, 'writer-b', {set: {'gitHooks.installationRequested': true}}, {expectedRevision: 0});
  migration('cutover-frozen');
  assert.deepEqual(demand(), ['writer-a', 'writer-b']);
  assert.deepEqual(demand({withdrawProject: true}), ['writer-a', 'writer-b']);
  assert.equal((await hooks('install')).status, 'pass');
  store.putContainerConfigOverride(projectId, 'writer-b', {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 1});
  const retained = await hooks('uninstall');
  assert.equal(retained.status, 'retained');
  assert.deepEqual(retained.demanders, [{repository, containerId: 'writer-a'}]);
  migration('retired');
  const db = new DatabaseSync(filename);
  try { db.exec('DROP TABLE IF EXISTS flow_plugins'); } finally { db.close(); }
  store.putContainerConfigOverride(projectId, 'writer-a', {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
  store.putInstance({projectId, containerId: 'acceptance', instanceId: 'accepting'});
  assert.deepEqual(demand(), []);
  assert.equal(store.gitHookDemand(repository).busy, true);
  const acceptance = await hooks('uninstall');
  assert.equal(acceptance.status, 'retained');
  assert.match(acceptance.blockers.join(), /在途实例/);
  store.putInstance({projectId, containerId: 'acceptance', instanceId: 'accepting', state: 'closed'});
  const writer = await claim(tree, tree.target);
  const claimed = await hooks('uninstall');
  assert.equal(claimed.status, 'retained');
  assert.match(claimed.blockers.join(), /writer claim/);
  const claims = await openWriterClaims(tree.main);
  try {
    assert.equal(claims.release(writer, {...writer, sessionId, launchState: 'confirmed'}).status, 'released');
  } finally { claims.close(); }
  assert.equal((await hooks('uninstall')).changed, true);
  assert.equal((await hooks('status')).status, 'disabled');
});

test('Git Hook CLI refusal points to the authoritative installation setting after legacy table removal', async t => {
  const tree = await fixture(t);
  const filename = path.join(tree.root, 'authority.sqlite');
  const store = openProjectStore(filename);
  const {projectId} = store.save(registration);
  store.putProjectConfig(projectId, {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
  store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
  store.close();
  const db = new DatabaseSync(filename);
  try { db.exec('DROP TABLE IF EXISTS flow_plugins'); } finally { db.close(); }

  const cli = spawnSync(process.execPath, ['bin/project.mjs', 'git-hooks', 'install', repository], {
    cwd: control, env: {...smokeGitEnv(), XIESHU_PROJECT_STATE: filename}, encoding: 'utf8',
  });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /gitHooks\.installationRequested/);
  assert.doesNotMatch(cli.stderr, /先启用 project-git-hooks/);
});

test('Git Hook CLI reports active acceptance instances as retained before idle disablement', async t => {
  const tree = await fixture(t);
  const filename = path.join(tree.root, 'authority.sqlite');
  const store = openProjectStore(filename);
  const {projectId} = store.save(registration);
  store.putContainer({projectId, containerId: 'acceptance', name: 'acceptance', businessType: 'acceptance'});
  store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
  store.putInstance({projectId, containerId: 'acceptance', instanceId: 'accepting'});
  store.close();

  const binary = path.join(tree.root, 'orca-fixture');
  await writeFile(binary, `#!/usr/bin/env node
const repo = ${JSON.stringify(tree.repos[0])};
console.log(JSON.stringify(process.argv[2] === 'repo' ? {ok: true, result: {repos: [repo]}} : {ok: false}));
`, {mode: 0o700});
  const cli = () => spawnSync(process.execPath, [control + 'bin/project.mjs', 'git-hooks', 'uninstall', repository], {
    cwd: control,
    env: {...smokeGitEnv(), ORCA_CLI_COMMAND: binary, XIESHU_PROJECT_STATE: filename},
    encoding: 'utf8',
  });
  const retained = cli();
  assert.equal(retained.status, 0, retained.stdout + retained.stderr);
  const retainedReport = JSON.parse(retained.stdout);
  assert.equal(retainedReport.status, 'retained');
  assert.match(retainedReport.reason, /在途实例/);
  assert.match(retainedReport.blockers.join(), /在途实例/);

  const closed = openProjectStore(filename);
  try { closed.putInstance({projectId, containerId: 'acceptance', instanceId: 'accepting', state: 'closed'}); }
  finally { closed.close(); }
  const idle = cli();
  assert.equal(idle.status, 0, idle.stdout + idle.stderr);
  const idleReport = JSON.parse(idle.stdout);
  assert.equal(idleReport.status, 'disabled');
  assert.doesNotMatch(idleReport.reason, /在途实例/);
  await absent(path.join(tree.common, 'xieshu-v2'));
});
