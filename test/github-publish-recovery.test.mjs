import assert from 'node:assert/strict';
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const execFile = promisify(execFileCallback);
const modulePath = fileURLToPath(new URL('../src/github/activities.mjs', import.meta.url));
const repository = 'wug7077-boop/xieshu-v2-pilot';
const workflowId = 'publish-recovery-test';
const branch = 'pilot/publish-recovery-test';
const marker = `<!-- xieshu-v2-pilot ${workflowId} -->`;

async function git(cwd, ...args) {
  return (await execFile('git', args, { cwd })).stdout.trim();
}

async function makeFixture({ remoteAtCandidate = false, responses }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-publish-recovery-'));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const bin = path.join(root, 'bin');
  await mkdir(repo);
  await mkdir(bin);
  await execFile('git', ['init', '--bare', remote]);
  await execFile('git', ['init', '-b', 'main', repo]);
  await git(repo, 'config', 'user.name', 'Xieshu Test');
  await git(repo, 'config', 'user.email', 'xieshu-test@example.invalid');
  await writeFile(path.join(repo, 'sum.mjs'), 'export const sum = () => 0;\n');
  await git(repo, 'add', 'sum.mjs');
  await git(repo, 'commit', '-m', 'base');
  const baseSha = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'remote', 'add', 'origin', remote);
  await git(repo, 'push', 'origin', 'main');
  await git(repo, 'checkout', '-b', branch);
  await writeFile(path.join(repo, 'sum.mjs'), 'export const sum = () => 1;\n');
  await git(repo, 'commit', '-am', 'failed candidate');
  const previousSha = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'push', 'origin', `${previousSha}:refs/heads/${branch}`);
  await writeFile(path.join(repo, 'sum.mjs'), 'export const sum = () => 2;\n');
  await git(repo, 'commit', '-am', 'repaired candidate');
  const candidateSha = await git(repo, 'rev-parse', 'HEAD');
  if (remoteAtCandidate) await git(repo, 'push', 'origin', `${candidateSha}:refs/heads/${branch}`);

  const realGit = (await execFile('which', ['git'])).stdout.trim();
  const gitShim = `#!/bin/sh
if [ "$1" = "remote" ] && [ "$2" = "get-url" ] && [ "$3" = "origin" ]; then
  printf '%s\\n' 'https://github.com/${repository}.git'
  exit 0
fi
if [ "$1" = "fetch" ] && [ "$2" = 'https://github.com/${repository}.git' ]; then
  shift 2
  exec "$REAL_GIT" fetch origin "$@"
fi
if [ "$1" = "ls-remote" ] && [ "$2" = "--refs" ] && [ "$3" = 'https://github.com/${repository}.git' ]; then
  shift 3
  exec "$REAL_GIT" ls-remote --refs origin "$@"
fi
if [ "$1" = "push" ] && [ "$2" = 'https://github.com/${repository}.git' ]; then
  printf 'push\\n' >> "$GIT_CALLS"
  shift 2
  exec "$REAL_GIT" push origin "$@"
fi
exec "$REAL_GIT" "$@"
`;
  await writeFile(path.join(bin, 'git'), gitShim, { mode: 0o755 });

  const ghShim = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GH_CALLS, args.join(' ') + '\\n');
const endpoint = args.find(value => value.startsWith('repos/'));
if (endpoint === 'repos/${repository}/pulls?state=all&head=wug7077-boop%3Apilot%2Fpublish-recovery-test&base=main') {
  process.stdout.write(JSON.stringify([{
    number: 5, state: 'open', head: { sha: process.env.PREVIOUS_SHA, ref: '${branch}', repo: { full_name: '${repository}' } },
    base: { ref: 'main', repo: { full_name: '${repository}' } }, body: '${marker}'
  }]));
  process.exit(0);
}
if (endpoint !== 'repos/${repository}/pulls/5') {
  process.stderr.write('unexpected GitHub API endpoint: ' + endpoint);
  process.exit(3);
}
const fixture = JSON.parse(fs.readFileSync(process.env.GH_FIXTURE, 'utf8'));
const index = fixture.calls++;
fs.writeFileSync(process.env.GH_FIXTURE, JSON.stringify(fixture));
const response = fixture.responses[Math.min(index, fixture.responses.length - 1)];
const pull = {
  number: response.number ?? 5,
  state: response.state ?? 'open',
  head: { sha: response.sha, ref: response.branch ?? '${branch}', repo: { full_name: response.headRepository ?? '${repository}' } },
  base: { ref: 'main', repo: { full_name: '${repository}' } },
  body: response.body ?? '${marker}',
};
process.stdout.write(JSON.stringify(pull));
`;
  await writeFile(path.join(bin, 'gh'), ghShim, { mode: 0o755 });
  const orcaShim = `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ ok: true, result: { worktree: {
  identity: { key: process.env.PILOT_WORKSPACE_ID }, projectId: 'github:${repository}',
  path: process.env.PILOT_WORKTREE, branch: 'refs/heads/${branch}'
} } }));
`;
  await writeFile(path.join(bin, 'orca'), orcaShim, { mode: 0o755 });

  const ghFixture = path.join(root, 'gh-fixture.json');
  const ghCalls = path.join(root, 'gh-calls.log');
  const gitCalls = path.join(root, 'git-calls.log');
  const resolveHead = value => value === 'previous' ? previousSha : value === 'candidate' ? candidateSha : value === 'third' ? 'c'.repeat(40) : value;
  const resolvedResponses = responses.map(response => typeof response === 'string'
    ? { sha: resolveHead(response) }
    : { ...response, ...(response.sha === undefined ? {} : { sha: resolveHead(response.sha) }) });
  await writeFile(ghFixture, JSON.stringify({ calls: 0, responses: resolvedResponses }));
  await writeFile(ghCalls, '');
  await writeFile(gitCalls, '');
  const input = {
    repository, baseBranch: 'main', branch, workflowId,
    workspaceIdentity: 'wt2:test:publish-recovery', baseSha,
  };
  const childProgram = `import { publishCandidate } from ${JSON.stringify(modulePath)};
try {
  const result = await publishCandidate(JSON.parse(process.env.PUBLISH_INPUT), process.env.PUBLISH_SHA,
    { pr: 5, previousSha: process.env.PREVIOUS_SHA });
  process.stdout.write(JSON.stringify({ result }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
}`;
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    REAL_GIT: realGit,
    GIT_CALLS: gitCalls,
    GIT_CONFIG_GLOBAL: path.join(root, 'empty-gitconfig'),
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GH_FIXTURE: ghFixture,
    GH_CALLS: ghCalls,
    ORCA_CLI_COMMAND: 'orca',
    PILOT_WORKTREE: repo,
    PILOT_WORKFLOW_ID: workflowId,
    PILOT_WORKSPACE_ID: input.workspaceIdentity,
    PILOT_BRANCH: branch,
    PUBLISH_INPUT: JSON.stringify(input),
    PUBLISH_SHA: candidateSha,
    PREVIOUS_SHA: previousSha,
  };
  return {
    root, repo, previousSha, candidateSha, env, childProgram,
    run() {
      return spawnSync(process.execPath, ['--input-type=module', '-e', childProgram], {
        cwd: repo, env, encoding: 'utf8', timeout: 15_000,
      });
    },
    async calls() {
      return {
        github: (await readFile(ghCalls, 'utf8')).trim().split('\n').filter(Boolean),
        git: (await readFile(gitCalls, 'utf8')).trim().split('\n').filter(Boolean),
      };
    },
    async setResponses(nextResponses) {
      const resolveHead = value => value === 'previous' ? previousSha : value === 'candidate' ? candidateSha : value === 'third' ? 'c'.repeat(40) : value;
      const resolvedResponses = nextResponses.map(response => typeof response === 'string'
        ? { sha: resolveHead(response) }
        : { ...response, ...(response.sha === undefined ? {} : { sha: resolveHead(response.sha) }) });
      await writeFile(ghFixture, JSON.stringify({ calls: 0, responses: resolvedResponses }));
    },
    async cleanup() { await rm(root, { recursive: true, force: true }); },
  };
}

test('reads an already-published candidate from its bound PR without pushing or creating', async t => {
  const fixture = await makeFixture({
    remoteAtCandidate: true,
    responses: ['candidate'],
  });
  t.after(fixture.cleanup);
  fixture.env.PREVIOUS_SHA = fixture.previousSha;
  const result = fixture.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(fixture.candidateSha));
  const calls = await fixture.calls();
  assert.equal(calls.git.length, 0);
  assert.equal(calls.github.length, 1);
  assert.match(calls.github[0], /pulls\/5$/);
});

test('reads an already-published candidate and waits for PR #5 to catch up', async t => {
  const fixture = await makeFixture({
    remoteAtCandidate: true,
    responses: ['previous', 'previous', 'candidate'],
  });
  t.after(fixture.cleanup);
  fixture.env.PREVIOUS_SHA = fixture.previousSha;
  const result = fixture.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(fixture.candidateSha));
  const calls = await fixture.calls();
  assert.equal(calls.git.length, 0);
  assert.equal(calls.github.length, 3);
  assert.ok(calls.github.every(call => /pulls\/5$/.test(call)));
});

test('pushes H2 once after verifying PR #5 still points at H1, then waits for readback', async t => {
  const fixture = await makeFixture({
    responses: ['previous', 'previous', 'candidate'],
  });
  t.after(fixture.cleanup);
  fixture.env.PREVIOUS_SHA = fixture.previousSha;

  const result = fixture.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(fixture.candidateSha));
  const calls = await fixture.calls();
  assert.equal(calls.git.length, 1);
  assert.equal(calls.github.length, 3);
  assert.ok(calls.github.every(call => /pulls\/5$/.test(call)));
  assert.equal(await git(fixture.repo, 'ls-remote', 'origin', `refs/heads/${branch}`).then(line => line.split('\t')[0]), fixture.candidateSha);
});

test('rejects a misbound PR, an unrecognized head, and a closed PR before pushing', async t => {
  for (const invalid of [
    { number: 6, sha: 'previous' },
    { sha: 'third' },
    { state: 'closed', sha: 'previous' },
    { branch: 'pilot/someone-elses-branch', sha: 'previous' },
  ]) {
    const fixture = await makeFixture({ responses: [invalid] });
    t.after(fixture.cleanup);
    fixture.env.PREVIOUS_SHA = fixture.previousSha;
    const result = fixture.run();
    assert.equal(result.status, 1, JSON.stringify(invalid));
    assert.equal((await fixture.calls()).git.length, 0, JSON.stringify(invalid));
  }
});

test('rejects when the remote branch disappeared instead of recreating it', async t => {
  const fixture = await makeFixture({ responses: ['previous'] });
  t.after(fixture.cleanup);
  fixture.env.PREVIOUS_SHA = fixture.previousSha;
  await git(fixture.repo, 'push', 'origin', '--delete', branch);

  const result = fixture.run();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /远端分支与原 PR 候选不符/);
  assert.equal((await fixture.calls()).git.length, 0);
});

test('fails after five stale readbacks and does not repeat the push', async t => {
  const fixture = await makeFixture({ responses: Array.from({ length: 6 }, () => 'previous') });
  t.after(fixture.cleanup);
  fixture.env.PREVIOUS_SHA = fixture.previousSha;

  const result = fixture.run();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /未能回读原 PR 和候选/);
  const calls = await fixture.calls();
  assert.equal(calls.git.length, 1);
  assert.equal(calls.github.length, 6);
});
