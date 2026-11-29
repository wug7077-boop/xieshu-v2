import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { communicationService } from '../src/control/communication.mjs';
import { applyGlobalTrigger, globalTriggerItems } from '../src/control/global-trigger.mjs';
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
    ['cli', 'missing'], ['skill-claude', 'missing'], ['skill-codex', 'missing'], ['skill-antigravity', 'missing'],
  ]);
  assert.deepEqual(entries.map(entry => path.relative(options.home, entry.path)), [
    '.local/bin/xieshu', '.claude/skills/xieshu-flow/SKILL.md', '.agents/skills/xieshu-flow/SKILL.md',
    '.gemini/config/skills/xieshu-flow/SKILL.md',
  ]);
  assert.deepEqual(entries.map(entry => existsSync(path.dirname(entry.path))), [false, false, false, false]);
  for (const entry of entries) {
    assert.deepEqual([applyGlobalTrigger(entry.id, 'install', options).changed, status(options, entry.id).status], [true, 'pass']);
    assert.equal(applyGlobalTrigger(entry.id, 'install', options).changed, false);
    if (entry.id.startsWith('skill-')) {
      assert.match(readFileSync(entry.path, 'utf8'), /^---\nname: xieshu-flow\ndescription: .+\n---\n/);
      assert.match(readFileSync(entry.path, 'utf8'), /xieshu issue-preview/);
    }
  }
  chmodSync(entries[0].path, 0o644);
  assert.equal(status(options, 'cli').status, 'drifted');
  assert.equal(applyGlobalTrigger('cli', 'install', options).status, 'pass');
  assert.equal(status({...options, env: {...options.env, PATH: '/usr/bin:/bin'}}, 'cli').status, 'disabled');

  const unrelatedFile = path.join(path.dirname(entries[1].path), 'user-notes.md');
  writeFileSync(unrelatedFile, 'private notes');
  for (const entry of entries) {
    assert.equal(applyGlobalTrigger(entry.id, 'uninstall', options).changed, true);
    assert.equal(existsSync(entry.path), false);
    assert.equal(applyGlobalTrigger(entry.id, 'uninstall', options).changed, false);
  }
  assert.equal(readFileSync(unrelatedFile, 'utf8'), 'private notes');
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

  store.putFlowPlugin({id: 'requirement-clarification', scope: 'repository:example/target', enabled: true});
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
  // E 沿启动器入口在绑定的原会话里定稿：回执经核对后事项入口切到工作台，返回直达链接；
  // 识别不出原生会话的命令行回读照常办理，不涉及任务对话。
  const {threadId} = communicationService(store).bind({repository: 'Example/Target', issue: 97, session: SESSION});
  const {card: {revision}} = JSON.parse(preview.stdout);
  const approved = inSession('issue-approve', '97', revision, 'route-approve-97');
  assert.equal(approved.status, 0, approved.stderr);
  const receipt = JSON.parse(approved.stdout);
  assert.equal(receipt.decisionId, 'route-approve-97');
  const conversation = {threadId, entry: 'workbench',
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
  assert.match(task.stderr, /TEMPORAL_ADDRESS/);

  store.put({profile, state: 'removed'});
  const removed = run('status');
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /已退出/);
});
