import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, readFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function cli(...args) {
  return spawnSync(process.execPath, [project, 'precommit-smoke', ...args], {
    encoding: 'utf8',
  });
}

function json(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function git(cwd, ...args) {
  return spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

async function fixture(t) {
  const trees = json(cli('init'));
  t.after(() => rm(trees.root, { recursive: true, force: true }));
  return { ...trees, run: action => json(cli(action, trees.root)) };
}

async function stage(tree, name, text) {
  await writeFile(path.join(tree, name), text);
  ok(git(tree, 'add', '--', name));
}

function state(report, intended, effective = intended) {
  assert.equal(report.check, 'staged-diff');
  assert.equal(report.intended, intended);
  assert.equal(report.effective, effective);
}

function blocked(tree, diagnostic) {
  const head = ok(git(tree, 'rev-parse', 'HEAD'));
  const index = ok(git(tree, 'write-tree'));
  const commit = git(tree, 'commit', '-m', 'must be blocked');
  assert.equal(commit.status, 1, commit.stderr || commit.stdout);
  assert.match(commit.stdout + commit.stderr, diagnostic);
  assert.equal(ok(git(tree, 'rev-parse', 'HEAD')), head);
  assert.equal(ok(git(tree, 'write-tree')), index);
}

test('project CLI toggles real staged-diff checks in one linked worktree', async t => {
  const { main, target, sibling, run } = await fixture(t);
  const commonConfig = path.join(main, '.git/config');
  const configBefore = await readFile(commonConfig, 'utf8');
  state(run('status'), 'uninstalled');
  ok(git(target, 'config', '--worktree', 'user.name', 'Target author'));

  const enabled = run('enable');
  state(enabled, 'enabled');
  state(run('enable'), 'enabled');
  assert.match(enabled.hooksPathSetting, /^worktree\t/);
  assert.match(enabled.configFile, /config\.worktree$/);

  await stage(target, 'clean', 'clean\n');
  ok(git(target, 'commit', '-m', 'Clean staged diff'));

  await stage(target, 'whitespace', 'bad \n');
  blocked(target, /trailing whitespace/);
  await stage(target, 'whitespace', 'fixed\n');
  await stage(target, 'conflict', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> other\n');
  blocked(target, /leftover conflict marker/);

  await stage(target, 'conflict', 'resolved\n');
  await writeFile(path.join(target, 'conflict'), 'bad but unstaged \n');
  ok(git(target, 'commit', '-m', 'Only unstaged content is bad'));
  assert.equal(ok(git(target, 'show', 'HEAD:conflict')), 'resolved');
  assert.equal(await readFile(path.join(target, 'conflict'), 'utf8'), 'bad but unstaged \n');

  await stage(sibling, 'bad', 'bad in sibling \n');
  ok(git(sibling, 'commit', '-m', 'Sibling still accepts bad staged diff'));
  await stage(main, 'bad', 'bad in main \n');
  ok(git(main, 'commit', '-m', 'Main still accepts bad staged diff'));

  await stage(target, 'toggle', 'bad while toggling \n');
  blocked(target, /trailing whitespace/);
  state(run('disable'), 'disabled');
  ok(git(target, 'commit', '-m', 'Disable applies to next commit'));
  state(run('enable'), 'enabled');
  await stage(target, 'toggle', 'new bad line \n');
  blocked(target, /trailing whitespace/);

  const uninstalled = run('uninstall');
  state(uninstalled, 'uninstalled');
  assert.equal(uninstalled.hooksPathSetting, null);
  await assert.rejects(stat(enabled.hooksPath), { code: 'ENOENT' });
  state(run('uninstall'), 'uninstalled');
  ok(git(target, 'commit', '-m', 'Uninstall restores default behavior'));
  assert.equal(ok(git(target, 'config', '--worktree', 'user.name')), 'Target author');
  assert.equal(await readFile(commonConfig, 'utf8'), configBefore);
});

test('existing default hooks and preconfigured hooksPath retain their behavior', async t => {
  const { root, main, target, run } = await fixture(t);
  const hooks = path.join(main, '.git/hooks');
  await mkdir(hooks, { recursive: true });
  const existing = path.join(hooks, 'commit-msg');
  const content = '#!/bin/sh\necho fixture-commit-msg >&2\nexit 1\n';
  await writeFile(existing, content, { mode: 0o700 });

  const attempt = cli('enable', root);
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /已有 hook/);
  assert.equal(await readFile(existing, 'utf8'), content);
  const commit = git(target, 'commit', '--allow-empty', '-m', 'Existing hook should run');
  assert.equal(commit.status, 1);
  assert.match(commit.stderr, /fixture-commit-msg/);
  await rm(existing);

  ok(git(main, 'config', '--local', 'core.hooksPath', '.fixture-hooks'));
  const configured = cli('enable', root);
  assert.equal(configured.status, 1);
  state(run('uninstall'), 'uninstalled');
  assert.equal(ok(git(target, 'config', 'core.hooksPath')), '.fixture-hooks');
});

test('status reports installation drift and CLI refuses directories outside fixtures', async t => {
  const { main, target, run } = await fixture(t);
  assert.equal(cli('enable', path.dirname(project)).status, 1);
  const installed = run('enable');
  await chmod(path.join(installed.hooksPath, 'pre-commit'), 0o600);
  state(run('status'), 'enabled', 'unavailable');
  state(run('enable'), 'enabled');

  const alternatePath = path.join(main, '.git/hooks');
  ok(git(target, 'config', '--worktree', '--add', 'core.hooksPath', alternatePath));
  state(run('status'), 'enabled', 'unavailable');
  state(run('uninstall'), 'uninstalled');
  assert.equal(ok(git(target, 'config', '--worktree', 'core.hooksPath')), alternatePath);
});
