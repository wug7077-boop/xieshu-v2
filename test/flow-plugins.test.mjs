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
  isFlowPluginEnabled,
  listFlowPlugins,
  setFlowPluginEnabled,
} from '../src/control/flow-plugins.mjs';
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
  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), true);
  const listed = await listFlowPlugins({ filename: statePath });
  assert.equal(listed.scope, GLOBAL_SCOPE);
  assert.equal(listed.plugins.length, 1);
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
