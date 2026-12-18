import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { communicationService } from '../src/control/communication.mjs';
import { applyGlobalTrigger, globalTriggerItems, hookLauncherPath } from '../src/control/global-trigger.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "xieshu-global 'test-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const home = path.join(root, 'home');
  mkdirSync(home);
  const filename = path.join(root, 'registry.sqlite');
  const env = {...process.env, HOME: home, PATH: path.join(home, '.local/bin') + path.delimiter + '/usr/bin:/bin'};
  delete env.XIESHU_PROJECT_STATE;
  delete env.TEMPORAL_ADDRESS;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  return {root, home, filename, env};
}

const status = (options, id) => globalTriggerItems(options).find(entry => entry.id === id);

test('AC3 global entries install, refresh managed drift, and remove only owned files', t => {
  const options = fixture(t);
  const entries = globalTriggerItems(options);
  assert.deepEqual(entries.map(({id, status}) => [id, status]), [
    ['cli', 'missing'], ['hook-launcher', 'missing'],
    ['skill-claude', 'missing'], ['skill-codex', 'missing'], ['skill-antigravity', 'missing'],
    ['governance-skill-claude', 'missing'], ['governance-skill-codex', 'missing'], ['governance-skill-antigravity', 'missing'],
    ['quality-skill-claude', 'missing'], ['quality-skill-codex', 'missing'], ['quality-skill-antigravity', 'missing'],
  ]);
  assert.deepEqual(entries.map(entry => path.relative(options.home, entry.path)), [
    '.local/bin/xieshu', '.local/bin/xieshu-hook',
    '.claude/skills/xieshu-flow/SKILL.md', '.agents/skills/xieshu-flow/SKILL.md', '.gemini/config/skills/xieshu-flow/SKILL.md',
    '.claude/skills/xieshu-governance/SKILL.md', '.agents/skills/xieshu-governance/SKILL.md', '.gemini/config/skills/xieshu-governance/SKILL.md',
    '.claude/skills/xieshu-quality/SKILL.md', '.agents/skills/xieshu-quality/SKILL.md', '.gemini/config/skills/xieshu-quality/SKILL.md',
  ]);
  assert.ok(entries.every(entry => !existsSync(path.dirname(entry.path))));
  for (const entry of entries) {
    assert.deepEqual([applyGlobalTrigger(entry.id, 'install', options).changed, status(options, entry.id).status], [true, 'pass']);
    assert.equal(applyGlobalTrigger(entry.id, 'install', options).changed, false);
    if (entry.id.startsWith('governance-skill-')) {
      const governance = readFileSync(entry.path, 'utf8');
      assert.match(governance, /^---\nname: xieshu-governance\ndescription: .+\n---\n/);
      assert.match(governance, /xieshu governance apply-manifest/);
      assert.match(governance, /testFiles/);
      assert.match(governance, /verify --ci --report/);
      assert.doesNotMatch(governance, /[5五]\s*步规范/);
    } else if (entry.id.startsWith('quality-skill-')) {
      const quality = readFileSync(entry.path, 'utf8');
      assert.match(quality, /name: xieshu-quality/);
      assert.match(quality, /file:\/\/.*quality-center-spec.md/);
      assert.doesNotMatch(quality, /\]\(\.\.\//);
      assert.doesNotMatch(quality, /先用 `quality_projects`.*再用 `quality_plan`/);
    } else if (entry.id.startsWith('skill-')) {
      assert.match(readFileSync(entry.path, 'utf8'), /^---\nname: xieshu-flow\ndescription: .+\n---\n/);
      assert.match(readFileSync(entry.path, 'utf8'), /xieshu issue-preview/);
    }
  }
  chmodSync(entries[0].path, 0o644);
  assert.equal(status(options, 'cli').status, 'drifted');
  assert.equal(applyGlobalTrigger('cli', 'install', options).status, 'pass');
  assert.equal(status({...options, env: {...options.env, PATH: '/usr/bin:/bin'}}, 'cli').status, 'disabled');

  const unrelatedFile = path.join(path.dirname(status(options, 'skill-claude').path), 'user-notes.md');
  writeFileSync(unrelatedFile, 'private notes');
  for (const entry of entries) {
    assert.equal(applyGlobalTrigger(entry.id, 'uninstall', options).changed, true);
    assert.equal(existsSync(entry.path), false);
    assert.equal(applyGlobalTrigger(entry.id, 'uninstall', options).changed, false);
  }
  assert.equal(readFileSync(unrelatedFile, 'utf8'), 'private notes');
});

test('hook launcher execs only its four packaged scripts, preserving PID, stdin, arguments and registry across releases', t => {
  const options = fixture(t);
  const launcher = hookLauncherPath(options.home);
  const names = ['clarification', 'stop-guard', 'communication', 'pretool-guard'];
  const args = ['--agent', 'codex', '--scope', 'user', "literal ' argument", ''];
  const input = '{"cwd":"/work tree"}';
  const env = {HOME: options.home, PATH: '', XIESHU_PROJECT_STATE: 'inherited'};
  const run = (...argv) => spawnSync(launcher, argv, {env, input, encoding: 'utf8'});
  for (const [index, release] of ['first', 'second'].entries()) {
    const controlRoot = path.join(options.root, release);
    const filename = path.join(options.root, release + " 'registry");
    const settings = {...options, controlRoot, filename};
    mkdirSync(path.join(controlRoot, 'bin'), {recursive: true});
    for (const name of names) {
      writeFileSync(path.join(controlRoot, 'bin', name + '-hook.mjs'),
        "import {readFileSync} from 'node:fs';\n" +
        "console.log(JSON.stringify({script: process.argv[1], pid: process.pid, args: process.argv.slice(2), " +
        "state: process.env.XIESHU_PROJECT_STATE, input: readFileSync(0, 'utf8')}));\n");
    }
    assert.equal(status(settings, 'hook-launcher').status, index === 0 ? 'missing' : 'drifted');
    const previousMask = process.umask(0o077);
    try {
      assert.equal(applyGlobalTrigger('hook-launcher', 'install', settings).status, 'pass');
    } finally { process.umask(previousMask); }
    assert.equal(statSync(launcher).mode & 0o7777, 0o755);
    assert.equal(statSync(launcher).nlink, 1);
    for (const name of names) {
      const child = run(name, ...args);
      assert.equal(child.status, 0, child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), {
        script: path.join(controlRoot, 'bin', name + '-hook.mjs'), pid: child.pid, args, state: filename, input,
      });
    }
    assert.equal(applyGlobalTrigger('hook-launcher', 'install', settings).changed, false);
    chmodSync(launcher, 0o700);
    assert.equal(status(settings, 'hook-launcher').status, 'drifted');
    assert.equal(applyGlobalTrigger('hook-launcher', 'install', settings).status, 'pass');
  }
  for (const argv of [[], ['../bin/xieshu'], [process.execPath]]) {
    assert.equal(run(...argv).status, 64);
  }
  const inherited = {...options, controlRoot: path.join(options.root, 'second'), filename: undefined};
  assert.equal(applyGlobalTrigger('hook-launcher', 'install', inherited).status, 'pass');
  assert.equal(JSON.parse(run('communication').stdout).state, 'inherited');
  assert.equal(applyGlobalTrigger('hook-launcher', 'uninstall', inherited).status, 'missing');
});

test('hook launcher preserves unmanaged files, symlinks and multiply linked managed files', t => {
  const options = fixture(t);
  const launcher = hookLauncherPath(options.home);
  const other = path.join(options.root, 'other');
  mkdirSync(path.dirname(launcher), {recursive: true});
  const conflict = () => {
    for (const action of ['install', 'uninstall']) {
      const {status, changed} = applyGlobalTrigger('hook-launcher', action, options);
      assert.deepEqual([status, changed], ['conflict', false]);
    }
  };
  writeFileSync(other, 'owned by user');
  symlinkSync(other, launcher);
  conflict();
  assert.equal(readFileSync(launcher, 'utf8'), 'owned by user');
  rmSync(launcher);
  writeFileSync(launcher, 'custom program', {mode: 0o755});
  conflict();
  assert.equal(readFileSync(launcher, 'utf8'), 'custom program');
  rmSync(launcher);
  assert.equal(applyGlobalTrigger('hook-launcher', 'install', options).status, 'pass');
  const before = readFileSync(launcher);
  linkSync(launcher, path.join(options.root, 'another-name'));
  conflict();
  assert.equal(statSync(launcher).nlink, 2);
  assert.deepEqual(readFileSync(launcher), before);
});

test('AC3 conflicting named files and symlinks are visible and preserved', t => {
  const options = fixture(t);
  const cli = status(options, 'cli').path;
  const skill = status(options, 'skill-claude').path;
  const target = path.join(options.root, 'user-file');
  writeFileSync(target, 'user data');
  mkdirSync(path.dirname(cli), {recursive: true});
  mkdirSync(path.dirname(skill), {recursive: true});
  symlinkSync(target, cli);
  writeFileSync(skill, 'user skill');
  for (const action of ['install', 'uninstall']) {
    for (const id of ['cli', 'skill-claude']) {
      const result = applyGlobalTrigger(id, action, options);
      assert.deepEqual([result.status, result.changed], ['conflict', false]);
    }
  }
  assert.equal(readFileSync(cli, 'utf8'), 'user data');
  assert.equal(readFileSync(skill, 'utf8'), 'user skill');

  const managed = applyGlobalTrigger('skill-codex', 'install', options);
  const contents = readFileSync(managed.path);
  applyGlobalTrigger('skill-codex', 'uninstall', options);
  rmSync(path.dirname(managed.path), {recursive: true, force: true});
  const library = path.join(options.home, '.config/magpie/library/skills/xieshu-flow');
  const linked = path.join(options.home, '.codex/skills/xieshu-flow');
  mkdirSync(library, {recursive: true, mode: 0o700});
  mkdirSync(path.dirname(linked), {recursive: true});
  const file = path.join(library, 'SKILL.md');
  writeFileSync(file, contents, {mode: 0o600});
  symlinkSync(library, linked);
  for (const action of ['install', 'uninstall']) {
    const result = applyGlobalTrigger('skill-codex', action, options);
    assert.deepEqual([result.status, result.managed, result.changed], ['pass', false, false]);
    assert.deepEqual(readFileSync(path.join(linked, 'SKILL.md')), contents);
  }
  const account = path.join(options.home, '.config/orca/account');
  mkdirSync(account, {recursive: true});
  const alias = path.join(account, 'skills');
  const scoped = {...options, env: {...options.env, CODEX_HOME: account}};
  symlinkSync(path.dirname(linked), alias);
  assert.equal(status(scoped, 'skill-codex').reason, 'externally-managed');
  rmSync(alias);
  const foreign = path.join(options.home, 'other-skills');
  mkdirSync(foreign);
  symlinkSync(library, path.join(foreign, 'xieshu-flow'));
  symlinkSync(foreign, alias);
  assert.equal(status(scoped, 'skill-codex').status, 'conflict');
  chmodSync(file, 0o666);
  assert.equal(status(options, 'skill-codex').status, 'conflict');
  chmodSync(file, 0o600);
  writeFileSync(file, 'changed');
  assert.equal(status(options, 'skill-codex').status, 'conflict');
  assert.equal(applyGlobalTrigger('skill-codex', 'install', options).changed, false);

  const alternateSkill = path.join(options.home, '.gemini/antigravity/skills/xieshu-flow/SKILL.md');
  mkdirSync(path.dirname(alternateSkill), {recursive: true});
  writeFileSync(alternateSkill, 'user antigravity skill');
  assert.equal(status(options, 'skill-antigravity').conflictPath, alternateSkill);
  assert.equal(applyGlobalTrigger('skill-antigravity', 'install', options).changed, false);
  assert.equal(readFileSync(alternateSkill, 'utf8'), 'user antigravity skill');
});

test('AC3 launcher routes from a nested Git directory to the pinned registration', t => {
  const options = fixture(t);
  const {root, filename, env} = options;
  const repo = path.join(root, 'consumer');
  const cwd = path.join(repo, 'nested', 'deep');
  mkdirSync(cwd, {recursive: true});
  const git = (...args) => execFileSync('git', args, {cwd: repo, env, stdio: 'pipe'});
  const profile = {repository: 'Example/Target', baseBranch: 'main', workflow: 'ci.yml', job: 'required', allowedPaths: ['src/main.mjs']};
  const run = (...args) => spawnSync('xieshu', args, {cwd, env, encoding: 'utf8'});
  git('init');
  git('remote', 'add', 'origin', 'git@github.com:example/target.git');
  assert.equal(applyGlobalTrigger('cli', 'install', options).status, 'pass');

  const missing = run('status');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /尚未登记/);
  assert.equal(existsSync(filename), false);

  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({profile, state: 'active', onboardPlan: 'test-plan'});
  const active = run('status');
  assert.equal(active.status, 0, active.stderr);
  assert.deepEqual(JSON.parse(active.stdout).map(row => row.project.profile.repository), [profile.repository]);

  putSetting(store, 'clarification.enabled', true, {repository: 'example/target'});
  // A 显式启动沿启动器入口：识别出运行时的 Orca 会话并关联主题，返回角色与当前主题。
  const SESSION = '11111111-1111-4111-8111-111111111111';
  const inSession = (...args) => spawnSync('xieshu', args, {cwd, env: {...env, ORCA_AGENT_SESSION_ID: SESSION}, encoding: 'utf8'});
  const started = inSession('clarification', 'start', 'test-topic');
  assert.equal(started.status, 0, started.stderr);
  const {topic, role, sessionId, resumed} = JSON.parse(started.stdout);
  assert.deepEqual({topic, role, sessionId, resumed}, {topic: 'test-topic', role: '协枢主 Agent · 需求澄清', sessionId: SESSION, resumed: false});
  const clarified = run('clarification', 'open', 'test-topic');
  assert.equal(clarified.status, 0, clarified.stderr);
  assert.equal(JSON.parse(clarified.stdout).topic, 'test-topic');

  const issue = {number: 97, state: 'open', title: 'Example', html_url: 'https://github.com/example/target/issues/97',
    body: '## 目标\n实现导出\n## 范围\n导出模块\n## 验收条件\n- AC1: 导出保留标题'};
  writeFileSync(path.join(options.home, '.local/bin/gh'), `#!/bin/sh\n[ "$4" = 'repos/Example/Target/issues/97' ] || exit 1\ncat <<'ISSUE'\n${JSON.stringify(issue)}\nISSUE\n`, {mode: 0o755});
  const preview = run('issue-preview', '97');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).issue, 97);
  // 原会话定稿和回读都保留并行入口与工作台直达链接。
  // 识别不出原生会话的命令行回读照常办理，不涉及任务对话。
  const {threadId} = communicationService(store).bind({repository: 'Example/Target', issue: 97, session: SESSION});
  const {card: {revision}} = JSON.parse(preview.stdout);
  const approved = inSession('issue-approve', '97', revision, 'route-approve-97');
  assert.equal(approved.status, 0, approved.stderr);
  const receipt = JSON.parse(approved.stdout);
  assert.equal(receipt.decisionId, 'route-approve-97');
  const conversation = {threadId, entry: 'parallel',
    workbench: 'http://127.0.0.1:4328/xieshu/communication/?repository=example%2Ftarget&thread=' + threadId};
  assert.deepEqual(receipt.conversation, conversation);
  const readback = inSession('issue-readback', '97');
  assert.equal(readback.status, 0, readback.stderr);
  assert.deepEqual([JSON.parse(readback.stdout).revision, JSON.parse(readback.stdout).conversation], [revision, conversation]);
  const anonymous = run('issue-readback', '97');
  assert.equal(anonymous.status, 0, anonymous.stderr);
  assert.equal('conversation' in JSON.parse(anonymous.stdout), false);

  const task = run('task', '97');
  assert.equal(task.status, 1);
  assert.match(task.stderr, /operator 机器凭据|xieshu-daemon/);

  store.put({profile, state: 'removed'});
  const removed = run('status');
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /已退出/);
});

test('the registry ignores old Git stores and accepts only absolute overrides', async t => {
  const {registryPath} = await import('../src/agents/registry-location.mjs');
  const {home, root} = fixture(t);
  const old = path.join(root, '.git/xieshu-v2/projects/registry.sqlite');
  const target = path.join(home, '.local/state/xieshu/projects/registry.sqlite');
  mkdirSync(path.dirname(old), {recursive: true});
  writeFileSync(old, 'old');
  assert.equal(registryPath(undefined, {HOME: home}), target);
  assert.equal(existsSync(target), false);
  assert.equal(registryPath(undefined, {XIESHU_PROJECT_STATE: old}), old);
  assert.throws(() => registryPath(undefined, {XIESHU_PROJECT_STATE: 'local.sqlite'}), /绝对路径/);
  assert.throws(() => registryPath('local.sqlite'), /绝对路径/);
});

test('governance and quality accept a single verified Magpie source without modifying it', t => {
  const options = fixture(t);
  for (const kind of ['governance', 'quality']) {
    const id = kind + '-skill-codex';
    const {path: file} = applyGlobalTrigger(id, 'install', options);
    const library = path.join(options.home, '.config/magpie/library/skills/xieshu-' + kind);
    mkdirSync(library, {recursive: true, mode: 0o700});
    const contents = readFileSync(file);
    const source = path.join(library, 'SKILL.md');
    writeFileSync(source, contents, {mode: 0o600});
    rmSync(path.dirname(file), {recursive: true});
    symlinkSync(library, path.dirname(file));
    assert.equal(status(options, id).reason, 'externally-managed');
    assert.equal(applyGlobalTrigger(id, 'uninstall', options).changed, false);
    writeFileSync(source, 'different version');
    assert.equal(applyGlobalTrigger(id, 'install', options).status, 'conflict');
    assert.equal(readFileSync(source, 'utf8'), 'different version');
  }
});
