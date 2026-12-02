import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  FLOW_PLUGIN_CATALOG,
  GLOBAL_SCOPE,
  isIssueRevisionAdmissionEnabled,
  isFlowPluginEnabled,
  listFlowPlugins,
  setFlowPluginEnabled,
  setIssueReviewSettings,
  listIssueReviewModels,
  issueReviewSettings,
} from '../src/control/flow-plugins.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { resolveIssueWorktreePlan } from '../src/control/run-issue-task.mjs';
import { planIssueWorktree } from '../src/agents/issue-worktree.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const projectCli = path.join(root, 'bin/project.mjs');

test('flow plugin catalog defaults to enabled without creating a SQLite file on read', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');

  assert.equal(FLOW_PLUGIN_CATALOG.some(item => item.id === 'orca-issue-display-name'), true);
  assert.equal(FLOW_PLUGIN_CATALOG.some(item => item.id === 'delivery-verification'), true);
  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), true);
  const listed = await listFlowPlugins({ filename: statePath });
  assert.equal(listed.scope, GLOBAL_SCOPE);
  assert.equal(listed.plugins.length, 10);
  const verification = listed.plugins.find(item => item.id === 'delivery-verification');
  assert.equal(verification.enabled, true);
  assert.equal(verification.mandatory, true);
  assert.equal(verification.scope, 'repository');
  assert.match(verification.description, /每次修订后.*合并前/);
  await assert.rejects(setFlowPluginEnabled('delivery-verification', false, {
    filename: statePath,
    repository: 'acme/demo',
  }), /始终启用，不能停用/);
  assert.equal(await isFlowPluginEnabled('delivery-verification', {
    filename: statePath,
    repository: 'acme/demo',
  }), true);
  assert.equal(listed.plugins.find(item => item.id === 'issue-review')?.enabled, true);
  assert.equal(listed.plugins.find(item => item.id === 'dual-candidate')?.enabled, false);
  assert.equal(listed.plugins.find(item => item.id === 'workbench-control')?.enabled, true);
  const mechanisms = Object.fromEntries(listed.plugins.map(item => [item.id, item.mechanism]));
  assert.match(mechanisms['orca-issue-display-name'], /协枢流程内置钩子.*run-issue-task\.mjs/);
  assert.match(mechanisms['issue-revision-admission'], /协枢控制端准入门禁.*project-admission\.mjs/);
  assert.match(mechanisms['requirement-clarification'], /会话 Hook 自动注入 Agent.*Claude.*Codex.*Antigravity/);
  assert.match(mechanisms['project-git-hooks'], /协枢控制端项目级安装.*project-git-hooks\.mjs/);
  assert.match(mechanisms['agent-stop-guard'], /Stop Hook.*Claude Code.*Codex CLI.*Antigravity/);
  assert.match(mechanisms['agent-pretool-guard'], /PreToolUse Hook.*Claude Code.*Codex CLI/);
  assert.equal(listed.plugins.find(item => item.id === 'agent-pretool-guard')?.defaultEnabled, true);
  assert.deepEqual(
    {
      id: listed.plugins[0].id,
      name: listed.plugins[0].name,
      scope: listed.plugins[0].scope,
      defaultEnabled: listed.plugins[0].defaultEnabled,
      enabled: listed.plugins[0].enabled,
      updatedAt: listed.plugins[0].updatedAt,
    },
    {
      id: 'orca-issue-display-name',
      name: 'Orca 工作树中文显示名',
      scope: 'global',
      defaultEnabled: true,
      enabled: true,
      updatedAt: null,
    },
  );
  await assert.rejects(access(statePath), { code: 'ENOENT' });
});

test('issue revision admission is disabled by default and configured per registered repository', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-repository-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');

  await assert.rejects(
    setFlowPluginEnabled('issue-revision-admission', true, {
      filename: statePath,
      repository: 'acme/one',
    }),
    /目标仓库必须已登记/,
  );
  assert.equal(await isFlowPluginEnabled('issue-revision-admission', {
    filename: statePath,
    repository: 'acme/one',
  }), false);

  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository: 'Acme/One' }, state: 'active' });
  } finally {
    store.close();
  }

  const enabled = await setFlowPluginEnabled('issue-revision-admission', true, {
    filename: statePath,
    repository: 'acme/one',
    now: () => '2026-11-26T03:00:00.000Z',
  });
  assert.equal(enabled.scope, 'repository:acme/one');
  assert.equal(enabled.enabled, true);
  assert.equal(await isFlowPluginEnabled('issue-revision-admission', {
    filename: statePath,
    repository: 'ACME/ONE',
  }), true);

  const registeredStore = openProjectStore(statePath, { readOnly: true });
  try {
    assert.equal(isIssueRevisionAdmissionEnabled(registeredStore, 'acme/one'), true);
    assert.equal(isIssueRevisionAdmissionEnabled(registeredStore, 'acme/two'), false);
  } finally {
    registeredStore.close();
  }
  assert.equal(await isFlowPluginEnabled('issue-revision-admission', {
    filename: statePath,
    repository: 'acme/two',
  }), false);

  const listed = await listFlowPlugins({ filename: statePath, repository: 'acme/one' });
  const plugin = listed.plugins.find(item => item.id === 'issue-revision-admission');
  assert.equal(plugin.scope, 'repository:acme/one');
  assert.equal(plugin.enabled, true);
});

test('requirement clarification is one disabled-by-default repository switch shared by A and A-to-B', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-clarification-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');

  const catalogEntry = FLOW_PLUGIN_CATALOG.find(item => item.id === 'requirement-clarification');
  assert.equal(catalogEntry.scope, 'repository');
  assert.equal(catalogEntry.defaultEnabled, false);
  assert.match(catalogEntry.stage, /A 与 A→B/);
  assert.equal(await isFlowPluginEnabled('requirement-clarification', {
    filename: statePath,
    repository: 'acme/one',
  }), false);
  await assert.rejects(
    setFlowPluginEnabled('requirement-clarification', true, {
      filename: statePath,
      repository: 'acme/one',
    }),
    /目标仓库必须已登记/,
  );

  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository: 'acme/one' }, state: 'active' });
    store.put({ profile: { repository: 'acme/two' }, state: 'active' });
  } finally {
    store.close();
  }

  const enabled = await setFlowPluginEnabled('requirement-clarification', true, {
    filename: statePath,
    repository: 'acme/one',
  });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.scope, 'repository:acme/one');
  // Both A and A→B consult this same plugin ID and therefore share this persisted state.
  assert.equal(await isFlowPluginEnabled('requirement-clarification', {
    filename: statePath,
    repository: 'acme/one',
  }), true);
  assert.equal(await isFlowPluginEnabled('requirement-clarification', {
    filename: statePath,
    repository: 'acme/two',
  }), false);
  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), true);

  const listed = await listFlowPlugins({ filename: statePath, repository: 'acme/one' });
  const cardData = listed.plugins.find(item => item.id === 'requirement-clarification');
  assert.equal(cardData.name, '需求澄清与调查放行');
  assert.equal(cardData.scope, 'repository:acme/one');
  assert.equal(cardData.enabled, true);
});

test('项目级 Git 钩子按仓库默认开启，启停都要求目标仓库已登记', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-hooks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');

  const catalogEntry = FLOW_PLUGIN_CATALOG.find(item => item.id === 'project-git-hooks');
  assert.equal(catalogEntry.scope, 'repository');
  assert.equal(catalogEntry.defaultEnabled, true);
  assert.match(catalogEntry.mechanism, /协枢控制端项目级安装.*project-git-hooks\.mjs/);
  assert.equal(await isFlowPluginEnabled('project-git-hooks', {
    filename: statePath,
    repository: 'acme/one',
  }), true);
  // 未登记的仓库既不能启用也不能停用：没有可切换的对象。
  await assert.rejects(
    setFlowPluginEnabled('project-git-hooks', true, { filename: statePath, repository: 'acme/one' }),
    /启用仓库级流程插件前，目标仓库必须已登记/,
  );
  await assert.rejects(
    setFlowPluginEnabled('project-git-hooks', false, { filename: statePath, repository: 'acme/one' }),
    /停用仓库级流程插件前，目标仓库必须已登记/,
  );
  assert.equal(await isFlowPluginEnabled('project-git-hooks', {
    filename: statePath,
    repository: 'acme/one',
  }), true);

  const store = openProjectStore(statePath);
  try {
    store.put({ profile: { repository: 'acme/one' }, state: 'active' });
  } finally {
    store.close();
  }
  const disabled = await setFlowPluginEnabled('project-git-hooks', false, {
    filename: statePath,
    repository: 'acme/one',
    now: () => '2026-11-26T03:00:00.000Z',
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.scope, 'repository:acme/one');
  assert.equal(await isFlowPluginEnabled('project-git-hooks', {
    filename: statePath,
    repository: 'ACME/ONE',
  }), false);
  // 停用只作用于所选仓库，其他仓库沿用默认开启。
  assert.equal(await isFlowPluginEnabled('project-git-hooks', {
    filename: statePath,
    repository: 'acme/two',
  }), true);
});

test('reads legacy project registries without a flow_plugins table as default enabled', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'legacy.sqlite');
  const db = new DatabaseSync(statePath);
  try {
    db.exec('CREATE TABLE projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);');
  } finally {
    db.close();
  }

  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), true);
  const listed = await listFlowPlugins({ filename: statePath });
  assert.equal(listed.plugins[0].enabled, true);
  assert.equal(listed.plugins[0].updatedAt, null);
});

test('persists toggle transitions with timestamps and rejects invalid inputs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-toggle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');

  const disabled = await setFlowPluginEnabled('orca-issue-display-name', false, {
    filename: statePath,
    now: () => '2026-11-26T01:00:00.000Z',
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.updatedAt, '2026-11-26T01:00:00.000Z');
  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), false);

  const reenabled = await setFlowPluginEnabled('orca-issue-display-name', true, {
    filename: statePath,
    now: () => '2026-11-26T02:00:00.000Z',
  });
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.updatedAt, '2026-11-26T02:00:00.000Z');
  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), true);

  await assert.rejects(isFlowPluginEnabled('unknown-plugin', { filename: statePath }), /未知流程插件/);
  await assert.rejects(setFlowPluginEnabled('unknown-plugin', false, { filename: statePath }), /未知流程插件/);
  await assert.rejects(setFlowPluginEnabled('orca-issue-display-name', 'false', { filename: statePath }), /布尔值/);
  await assert.rejects(
    listFlowPlugins({ filename: statePath, scope: 'repo:acme/demo' }),
    /全局作用域/,
  );
});

test('resolveIssueWorktreePlan reads live flow plugin state for new runs without mutating earlier plans', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-intake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const previousState = process.env.XIESHU_PROJECT_STATE;
  process.env.XIESHU_PROJECT_STATE = statePath;
  t.after(() => {
    if (previousState === undefined) delete process.env.XIESHU_PROJECT_STATE;
    else process.env.XIESHU_PROJECT_STATE = previousState;
  });

  const repo = {
    id: 'repo-1',
    kind: 'git',
    path: '/sources/demo',
    gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' },
  };
  const baseSha = '1'.repeat(40);
  const run = async (executable, args, cwd) => {
    const [group, action] = args;
    if (executable === 'git' && group === 'remote' && cwd === repo.path) return 'git@github.com:acme/demo.git';
    if (executable === 'git' && group === 'rev-parse' && cwd === repo.path) return baseSha;
    if (group === 'repo' && action === 'list') return JSON.stringify({ ok: true, result: { repos: [repo] } });
    throw new Error('unexpected command ' + executable + ' ' + args.join(' '));
  };
  const request = {
    repository: 'acme/demo',
    issue: 14,
    workflowId: 'issue-14',
    baseBranch: 'main',
    issueTitle: '中文标题',
  };
  const project = { repository: 'acme/demo', baseBranch: 'main', allowedPaths: ['src/sum.mjs'] };
  const deps = {
    readTitle: async () => '中文标题',
    planWorktree: input => planIssueWorktree(input, { run }),
  };

  // Default enabled: new run freezes displayName into its plan.
  const firstPlan = await resolveIssueWorktreePlan(request, project, undefined, deps);
  assert.equal(firstPlan.displayName, '#14 中文标题');

  // Disabling takes effect immediately for the next new run, without altering firstPlan.
  await setFlowPluginEnabled('orca-issue-display-name', false, { filename: statePath });
  const disabledPlan = await resolveIssueWorktreePlan(request, project, undefined, deps);
  assert.equal(disabledPlan.displayName, undefined);
  assert.match(disabledPlan.prompt, /中文标题/);
  assert.equal(firstPlan.displayName, '#14 中文标题');

  // Re-enabling restores displayName for subsequent new runs.
  await setFlowPluginEnabled('orca-issue-display-name', true, { filename: statePath });
  const thirdPlan = await resolveIssueWorktreePlan(request, project, undefined, deps);
  assert.equal(thirdPlan.displayName, '#14 中文标题');

  // 项目级 Git 钩子开关同样固定在建树计划里：按仓库停用后，之后登记的工单不写任务绑定，先前计划不变。
  assert.equal(firstPlan.enableGitHooks, true);
  const registry = openProjectStore(statePath);
  try {
    registry.put({ profile: { repository: 'acme/demo' }, state: 'active' });
  } finally {
    registry.close();
  }
  await setFlowPluginEnabled('project-git-hooks', false, { filename: statePath, repository: 'acme/demo' });
  assert.equal((await resolveIssueWorktreePlan(request, project, undefined, deps)).enableGitHooks, false);
  assert.equal(firstPlan.enableGitHooks, true);
  await setFlowPluginEnabled('project-git-hooks', true, { filename: statePath, repository: 'acme/demo' });
  assert.equal((await resolveIssueWorktreePlan(request, project, undefined, deps)).enableGitHooks, true);
});

test('project CLI flow-plugins subcommand lists and toggles persisted plugin state', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const env = { ...process.env, XIESHU_PROJECT_STATE: statePath };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [projectCli, ...args], { cwd: root, env })).stdout);

  const initial = await cli('flow-plugins', 'list');
  assert.equal(initial.plugins[0].id, 'orca-issue-display-name');
  assert.equal(initial.plugins[0].enabled, true);
  assert.equal(initial.plugins[0].updatedAt, null);

  const stopped = await cli('flow-plugins', 'disable', 'orca-issue-display-name');
  assert.equal(stopped.enabled, false);
  assert.ok(stopped.updatedAt);

  const reread = await cli('flow-plugins', 'list');
  assert.equal(reread.plugins[0].enabled, false);
  assert.equal(reread.plugins[0].updatedAt, stopped.updatedAt);

  const started = await cli('flow-plugins', 'enable', 'orca-issue-display-name');
  assert.equal(started.enabled, true);

  await assert.rejects(
    exec(process.execPath, [projectCli, 'flow-plugins', 'disable', 'does-not-exist'], { cwd: root, env }),
    /未知流程插件/,
  );
});

test('project CLI scopes repository plugins by a valid registered repository and rejects ambiguous toggles', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-cli-repository-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(statePath);
  store.put({ profile: { repository: 'acme/one' }, state: 'active' });
  store.put({ profile: { repository: 'acme/two' }, state: 'active' });
  store.close();
  const env = { ...process.env, XIESHU_PROJECT_STATE: statePath };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [projectCli, ...args], { cwd: root, env })).stdout);

  const listed = await cli('flow-plugins', 'list', '--repository', 'acme/one');
  assert.equal(listed.plugins.find(item => item.id === 'issue-revision-admission').enabled, false);
  const enabled = await cli('flow-plugins', 'enable', 'issue-revision-admission', '--repository', 'acme/one');
  assert.equal(enabled.scope, 'repository:acme/one');
  assert.equal(enabled.enabled, true);
  const disabled = await cli('flow-plugins', 'disable', 'issue-revision-admission', '--repository', 'acme/one');
  assert.equal(disabled.enabled, false);
  const dual = await cli('flow-plugins', 'enable', 'dual-candidate', '--repository', 'acme/one');
  assert.equal(dual.scope, 'repository:acme/one');
  assert.equal(dual.enabled, true);
  const configured = await cli('flow-plugins', 'configure', 'issue-review', '--repository', 'acme/one', '--agent', 'antigravity', '--model', 'ag-model');
  assert.deepEqual(configured.settings, { agent: 'antigravity', model: 'ag-model' });
  const changedAgent = await cli('flow-plugins', 'configure', 'issue-review', '--repository', 'acme/one', '--agent', 'codex');
  assert.deepEqual(changedAgent.settings, { agent: 'codex', model: null });
  await assert.rejects(exec(process.execPath, [projectCli, 'flow-plugins', 'configure', 'issue-review', '--repository', 'acme/one', '--agent', 'bogus'], { cwd: root, env }), /审查 Agent/);
  await assert.rejects(exec(process.execPath, [projectCli, 'flow-plugins', 'configure', 'issue-review', '--repository', 'acme/one'], { cwd: root, env }), /项目管理/);
  await assert.rejects(exec(process.execPath, [projectCli, 'flow-plugins', 'models', 'issue-review', '--repository', 'acme/one', '--model', 'unexpected'], { cwd: root, env }), /项目管理/);
  const other = await cli('flow-plugins', 'list', '--repository', 'acme/two');
  assert.equal(other.plugins.find(item => item.id === 'dual-candidate').enabled, false);

  await assert.rejects(
    exec(process.execPath, [projectCli, 'flow-plugins', 'disable', 'issue-revision-admission'], { cwd: root, env }),
    /需要指定已登记仓库/,
  );
  await assert.rejects(
    exec(process.execPath, [projectCli, 'flow-plugins', 'enable', 'orca-issue-display-name', '--repository', 'acme/one'], { cwd: root, env }),
    /全局流程插件不能带仓库参数切换/,
  );
  await assert.rejects(
    exec(process.execPath, [projectCli, 'flow-plugins', 'list', '--repository', 'invalid'], { cwd: root, env }),
    /有效的 owner\/repo/,
  );

  const reread = openProjectStore(statePath, { readOnly: true });
  try {
    assert.equal(reread.flowPlugin('issue-revision-admission', 'repository'), null);
    assert.equal(reread.flowPlugin('issue-revision-admission', 'repository:acme/one').enabled, false);
  } finally {
    reread.close();
  }
});


test('issue-review settings default legacy records, validate agents and models, and clear models on agent switch', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-review-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(statePath);
  store.put({ profile: { repository: 'acme/one' }, state: 'active' });
  store.putFlowPlugin({ id: 'issue-review', scope: 'repository:acme/one', enabled: true, model: 'legacy-model' });
  assert.deepEqual(issueReviewSettings(store, 'acme/one'), { agent: 'claude', model: 'legacy-model' });
  store.close();

  await assert.rejects(setIssueReviewSettings({}, { filename: statePath, repository: 'acme/one' }), /至少设置/);
  await assert.rejects(setIssueReviewSettings({ agent: 'gemini' }, { filename: statePath, repository: 'acme/one' }), /审查 Agent/);
  await assert.rejects(setIssueReviewSettings({ model: false }, { filename: statePath, repository: 'acme/one' }), /模型/);
  await assert.rejects(listIssueReviewModels({ filename: statePath, repository: 'acme/one', agent: 'gemini' }), /审查 Agent/);

  const switched = await setIssueReviewSettings({ agent: 'codex' }, { filename: statePath, repository: 'acme/one' });
  assert.deepEqual(switched.settings, { agent: 'codex', model: null });
  const configured = await setIssueReviewSettings({ model: 'codex-fast' }, { filename: statePath, repository: 'acme/one' });
  assert.deepEqual(configured.settings, { agent: 'codex', model: 'codex-fast' });
  const retained = await setIssueReviewSettings({ agent: 'codex' }, { filename: statePath, repository: 'acme/one' });
  assert.deepEqual(retained.settings, { agent: 'codex', model: 'codex-fast' });
  const switchedAgain = await setIssueReviewSettings({ agent: 'antigravity' }, { filename: statePath, repository: 'acme/one' });
  assert.deepEqual(switchedAgain.settings, { agent: 'antigravity', model: null });
});
