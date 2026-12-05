import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateClarificationScope } from '../src/domain/guard-floor.mjs';
import { commitTopicFile } from '../src/control/clarification-files.mjs';

test('主题提交入口在 Git I/O 前拒绝跨主题、目录穿越与非主题路径', () => {
  assert.equal(evaluateClarificationScope('one', ['.scratch/one/spec.md', '.scratch/one/notes/a']).status, 'allowed');
  for (const file of ['README.md', '.scratch/one', '.scratch/one-more/spec.md', '.scratch/one/../two/spec.md']) {
    assert.throws(() => commitTopicFile('/missing', 'one', file, 'save'), {status: 422, code: 'guard-floor-violation'});
  }
});

test('草稿提交核验外部钩子实际暂存的文件，保留原分支与用户暂存区', async t => {
  const {mkdtemp, mkdir, rm, writeFile} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {topicGit} = await import('../src/control/clarification-files.mjs');
  const root = await mkdtemp(join(tmpdir(), 'topic-floor-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const git = (...args) => topicGit(root, args).trim();
  git('init', '--quiet', '--template=');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.test');
  git('commit', '--allow-empty', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  const file = '.scratch/one/spec.md';
  await mkdir(join(root, '.scratch/one'), {recursive: true});
  await writeFile(join(root, file), 'Draft\n');
  await writeFile(join(root, 'staged'), 'user change\n');
  git('add', 'staged');
  const originalIndex = git('write-tree');
  const hooks = join(root, 'external-hooks');
  await mkdir(hooks);
  git('config', 'core.hooksPath', hooks);
  await writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\necho generated > report\ngit add report\n', {mode: 0o755});
  assert.throws(() => commitTopicFile(root, 'one', file, 'save'), {status: 422, code: 'guard-floor-violation'});
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), originalIndex);
  await rm(join(hooks, 'pre-commit'));
  const commit = commitTopicFile(root, 'one', file, 'save');
  assert.equal(git('diff-tree', '--no-commit-id', '-r', '--name-only', commit), file);
  assert.equal(git('diff', '--cached', '--name-only'), 'staged');
});
