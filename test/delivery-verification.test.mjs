import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectIntegration } from '../scripts/delivery-verification.mjs';

const script = fileURLToPath(new URL('../scripts/delivery-verification.mjs', import.meta.url));

test('验证选集按变更匹配，合并队列与重跑总是执行适用的完整集成', () => {
  const select = files => selectIntegration('pull_request', 1, files);
  assert.equal(select(['README.md', 'docs/history/a.md']).mode, 'docs');
  assert.deepEqual(select(['docs/other/work.md', 'src/control/issue-continuation-client.mjs']).suites,
    ['test/integration/idle-watch.mjs', 'test/integration/issue-continuation.mjs']);
  assert.deepEqual(select(['test/integration/idle-watch-control.ts', 'test/integration/idle-watch.mjs']).suites,
    ['test/integration/idle-watch.mjs']);
  assert.equal(select(['README.md', 'src/control/unknown.mjs']).mode, 'full');
  assert.equal(select(['docs/reference/dynamic-policy.json']).mode, 'full');
  assert.equal(select(['docs/agents/task-card.md']).mode, 'full');
  assert.equal(select([]).mode, 'full');
  assert.equal(selectIntegration('pull_request', 2, ['README.md']).mode, 'full');
  assert.equal(selectIntegration('merge_group', 1, ['README.md']).mode, 'full');
});

test('验证回执绑定实际 PR 合并快照及双亲，基线或检出版本不符即拒收', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'delivery-verification-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'feature');
  writeFileSync(path.join(dir, 'README.md'), 'documented\n');
  git('add', 'README.md');
  git('commit', '-m', 'docs');
  const head = git('rev-parse', 'HEAD');
  git('checkout', 'main');
  git('merge', '--no-ff', 'feature', '-m', 'test snapshot');
  const merged = git('rev-parse', 'HEAD');

  const eventFile = path.join(dir, 'event.json');
  const env = {
    ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventFile, GITHUB_SHA: merged,
    RUNNER_TEMP: dir, GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '17', GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'outputs'),
  };
  const check = (target, candidate, testedSha, eventSha = testedSha) => {
    writeFileSync(eventFile, JSON.stringify({ pull_request: { base: { sha: target }, head: { sha: candidate } } }));
    return execFileSync(process.execPath, [script], { cwd: dir, env: { ...env, GITHUB_SHA: eventSha, CHECKED_OUT_SHA: testedSha },
      stdio: ['ignore', 'pipe', 'pipe'] });
  };
  check(base, head, merged);
  const receipt = JSON.parse(readFileSync(path.join(dir, 'delivery-verification.json')));
  assert.deepEqual([receipt.baseSha, receipt.headSha, receipt.testedSha, receipt.mode, receipt.status],
    [base, head, merged, 'docs', 'passed']);
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), `artifact=delivery-verification-17-1-${head}-${base}-${merged}\n`);
  assert.throws(() => check(head, head, merged), /PR 合并快照/);
  assert.throws(() => check(base, base, merged), /PR 合并快照/);
  assert.throws(() => check(base, head, head), /实际检出/);

  // Replace only the external npm process: the real git identity and receipt code still run.
  const receiptPath = path.join(dir, 'delivery-verification.json');
  rmSync(receiptPath);
  rmSync(env.GITHUB_OUTPUT);
  writeFileSync(path.join(dir, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$COMMAND_LOG"\nif [ "$*" = "run test:integration" ]; then exit 1; fi\n', { mode: 0o755 });
  env.PATH = dir + path.delimiter + process.env.PATH;
  env.COMMAND_LOG = path.join(dir, 'commands');
  env.GITHUB_RUN_ATTEMPT = '2';
  assert.throws(() => check(base, head, merged), /test:integration 执行失败/);
  assert.equal(readFileSync(env.COMMAND_LOG, 'utf8'), 'run experiment:setup\nrun test:integration\n');
  assert.equal(existsSync(receiptPath), false);
  assert.equal(existsSync(env.GITHUB_OUTPUT), false);

  // Rerunning the original event after main advances tests the new merge ref with the same PR head.
  git('checkout', '-b', 'advanced-main', base);
  git('commit', '--allow-empty', '-m', 'concurrent change');
  const advanced = git('rev-parse', 'HEAD');
  git('merge', '--no-ff', 'feature', '-m', 'fresh snapshot');
  const fresh = git('rev-parse', 'HEAD');
  writeFileSync(path.join(dir, 'npm'), '#!/bin/sh\nexit 0\n');
  check(base, head, fresh, merged);
  const current = JSON.parse(readFileSync(receiptPath));
  assert.deepEqual([current.headSha, current.baseSha, current.testedSha, current.mode], [head, advanced, fresh, 'full']);
  assert.throws(() => check(base, advanced, fresh, merged), /PR 合并快照/);
});
