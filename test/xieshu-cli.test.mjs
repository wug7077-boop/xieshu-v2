import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { approveIssue } from '../src/control/issue-approval.mjs';
import { previewIssue } from '../src/control/issue-admission.mjs';
import { setSetting } from './fixtures/config-settings.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { structuredSessionFixture, workingChat } from './fixtures/structured-session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const launcher = path.join(root, 'bin/xieshu.mjs');
const repository = 'example/external';
const session = 'aaaabbbb-1111-4111-8111-111111111111';
const other = 'bbbbcccc-2222-4222-8222-222222222222';
const git = (cwd, ...args) => execFileSync('git', args, {cwd, stdio: 'pipe'});

function externalWorktree(t, orcaOptions) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'xieshu-cli-')));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const source = path.join(home, 'repo');
  const tree = path.join(home, 'linked');
  git(home, 'init', '-q', '-b', 'main', source);
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'init', '--allow-empty');
  git(source, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  git(source, 'worktree', 'add', '-qb', 'caller', tree);
  const filename = path.join(home, 'registry.sqlite');
  const store = openProjectStore(filename);
  try { store.put({profile: {repository}, state: 'active'}); } finally { store.close(); }
  const fixture = structuredSessionFixture(home, orcaOptions);
  fixture.setAgents([workingChat(tree, 'claude', session), workingChat(source, 'claude', other)]);
  const env = {...fixture.env, XIESHU_PROJECT_STATE: filename, ORCA_SHARED_TOOL_PROCESS_PROVIDER: 'claude'};
  const run = (args, {cwd = tree, environment = env, script = launcher} = {}) =>
    spawnSync(process.execPath, [script, ...args], {cwd, env: environment, encoding: 'utf8', timeout: 10_000});
  function json(args, options) {
    const result = run(args, options);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return {home, source, tree, filename, fixture, env, run, json};
}

test('xieshu clarification uses the calling linked worktree even when project.mjs runs in the control checkout', async t => {
  const {home, source, tree, fixture, env, filename, run, json} = externalWorktree(t, {runId: 'run_other'});
  await setSetting('clarification.enabled', true, {filename, repository});
  const nested = path.join(tree, 'nested');
  mkdirSync(nested);
  const foreign = path.join(home, 'foreign');
  git(home, 'init', '-q', foreign);
  git(foreign, 'remote', 'add', 'origin', 'https://github.com/example/foreign.git');
  fixture.setAgents([workingChat(tree, 'claude', session), workingChat(source, 'claude', other),
    workingChat(foreign, 'claude', 'ddddcccc-2222-4222-8222-222222222222')]);
  assert.equal(json(['clarification', 'start', 'origin-probe'], {
    cwd: nested, environment: {...env, INIT_CWD: foreign},
  }).sessionId, session);
  assert.equal(json(['clarification', 'start', 'origin-probe'], {cwd: source, environment: {...env, INIT_CWD: nested}}).sessionId, session);

  const input = path.join(home, 'preview.json');
  writeFileSync(input, '{}');
  const preview = run(['clarification', 'preview', 'origin-probe', input]);
  assert.equal(preview.status, 1);
  assert.match(preview.stderr, /本操作需要这些字段.*decisionId/);

  const threadId = issueTaskId(repository, 9);
  const decisionId = 'dispatch-probe';
  const store = openProjectStore(filename);
  try {
    store.putCommunicationThread({threadId, repository, issue: 9, task: null, sessionId: session,
      boundAt: '2026-11-28T00:00:00.000Z', readSequence: 0});
    store.putInvestigationDecision({decisionId, threadId, binding: {repository, topic: 'origin-probe', runId: 'run_original'},
      source: {type: 'operator-workbench'}, wake: {sessionId: session}});
  } finally { store.close(); }
  const dispatch = run(['clarification', 'dispatch', 'origin-probe', decisionId]);
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /原生 Run 与调查预览固定的原 Run 不符/);
  assert.deepEqual(fixture.lookups(), [nested, nested, tree, tree]);
});

test('xieshu issue-readback and issue-approve recognize the bound session from the caller worktree', async t => {
  const {filename, tree, fixture, json} = externalWorktree(t);
  const issue = 9;
  const threadId = issueTaskId(repository, issue);
  const store = openProjectStore(filename);
  try {
    store.putCommunicationThread({threadId, repository, issue, task: null, sessionId: session,
      boundAt: '2026-11-28T00:00:00.000Z', readSequence: 0});
  } finally { store.close(); }
  const request = async () => ({number: issue, state: 'open', title: 'Pass through the caller worktree',
    html_url: 'https://github.com/' + repository + '/issues/' + issue,
    body: '## 目标\n定位发起会话\n## 范围\n工作树透传\n## 验收条件\n- AC1 识别发起会话'});
  const {card} = await previewIssue(repository, issue, {request});
  const decisionId = 'fixture-issue-review';
  await approveIssue(repository, issue, card.revision, decisionId, {request, filename});
  const readback = () => json(['issue-readback', String(issue)]);
  assert.equal(readback().conversation?.threadId, threadId);
  const approved = json(['issue-approve', String(issue), card.revision, decisionId]);
  assert.equal(approved.conversation?.threadId, threadId);
  const confirmed = openProjectStore(filename, {readOnly: true});
  try { assert.equal(confirmed.communicationThread(threadId).finalization?.decisionId, decisionId); }
  finally { confirmed.close(); }
  assert.equal(readback().conversation?.threadId, threadId);
  assert.deepEqual(fixture.lookups(), [tree, tree, tree]);
});

test('xieshu non-Linux launcher forwards the caller cwd to run-task.mjs', t => {
  const {home, tree, env, json} = externalWorktree(t);
  const control = path.join(home, 'control');
  const bin = path.join(control, 'bin');
  const profile = path.join(control, 'profile.json');
  const preload = path.join(control, 'non-linux.cjs');
  mkdirSync(bin, {recursive: true});
  copyFileSync(launcher, path.join(bin, 'xieshu.mjs'));
  symlinkSync(path.join(root, 'src'), path.join(control, 'src'), 'junction');
  writeFileSync(preload, "Object.defineProperty(process, 'platform', {value: 'darwin'});\n");
  writeFileSync(path.join(bin, 'project.mjs'), `console.log(${JSON.stringify(profile)});\n`);
  writeFileSync(path.join(bin, 'run-task.mjs'), `console.log(JSON.stringify({
    args: process.argv.slice(2), cwd: process.cwd(), caller: process.env.INIT_CWD,
  }));\n`);
  const task = json(['task', '9'], {
    script: path.join(bin, 'xieshu.mjs'),
    environment: {...env, TEMPORAL_ADDRESS: '127.0.0.1:7233', NODE_OPTIONS: '--require=' + JSON.stringify(preload)},
  });
  assert.deepEqual(task, {args: ['--issue', '9', profile], cwd: control, caller: tree});
});

test('issue continuation starter resolves from INIT_CWD or an explicitly supplied checkout', t => {
  const {home, tree, source, env, fixture} = externalWorktree(t);
  const activity = new URL('../src/control/issue-continuation-activities.mjs', import.meta.url).href;
  const script = `
    import {resolveIssueContinuationStarter} from ${JSON.stringify(activity)};
    const orca = {locate: async (repository, session) => ({state: 'busy', workspaceIdentity: repository + ':' + session})};
    console.log(JSON.stringify([
      await resolveIssueContinuationStarter(${JSON.stringify(repository)}, orca),
      await resolveIssueContinuationStarter(${JSON.stringify(repository)}, orca, {cwd: process.argv[1]}),
    ]));
  `;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', script, source],
    {cwd: home, env: {...env, INIT_CWD: tree}, encoding: 'utf8', timeout: 10_000});
  assert.deepEqual(JSON.parse(result), [session, other].map(sessionId => ({
    sessionId, workspaceIdentity: repository + ':' + sessionId,
  })));
  assert.deepEqual(fixture.lookups(), [tree, source]);
});

test('bin/xieshu.mjs exits 1 with clear diagnostics for non-git, non-GitHub origin, unregistered, and removed repos', t => {
  const xieshuCli = fileURLToPath(new URL('../bin/xieshu.mjs', import.meta.url));
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'xieshu-cli-errors-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'registry.sqlite');
  const run = (args, cwd) => spawnSync(process.execPath, [xieshuCli, ...args], {
    cwd,
    env: { ...process.env, XIESHU_PROJECT_STATE: registry },
    encoding: 'utf8',
    timeout: 10_000,
  });

  const nonGit = run(['status'], dir);
  assert.equal(nonGit.status, 1);
  assert.match(nonGit.stderr, /没有可读的 Git origin/);

  const nonGithubRepo = path.join(dir, 'non-github');
  execFileSync('git', ['init', '-q', '-b', 'main', nonGithubRepo]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://gitlab.example.invalid/org/repo.git'], { cwd: nonGithubRepo });
  const nonGithub = run(['status'], nonGithubRepo);
  assert.equal(nonGithub.status, 1);
  assert.match(nonGithub.stderr, /须指向 GitHub 仓库/);

  const unregisteredRepo = path.join(dir, 'unregistered');
  execFileSync('git', ['init', '-q', '-b', 'main', unregisteredRepo]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/unregistered.git'], { cwd: unregisteredRepo });
  const unregistered = run(['status'], unregisteredRepo);
  assert.equal(unregistered.status, 1);
  assert.match(unregistered.stderr, /当前仓库尚未登记/);

  const store = openProjectStore(registry);
  try {
    store.put({ profile: { repository: 'example/unregistered' }, state: 'removed' });
  } finally {
    store.close();
  }
  const removed = run(['status'], unregisteredRepo);
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /当前仓库已退出协枢/);
});
