import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export class ApplicationFailure extends Error {
  constructor(message, type, nonRetryable = false, details = []) {
    super(message);
    this.name = 'ApplicationFailure';
    this.type = type;
    this.nonRetryable = nonRetryable;
    this.details = details;
  }
  static create({ message, type, details = [], nonRetryable = false }) {
    return new ApplicationFailure(message, type, nonRetryable, details);
  }
}

const execFile = promisify(execFileCallback);
const activityModule = new URL('../../src/github/activities.mjs', import.meta.url).href;
const repository = 'wug7077-boop/xieshu-v2-pilot';
const branch = 'pilot/publish-recovery-test';
const gitEnv = {
  ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

// Fixed inputs keep commit IDs comparable across control and candidate runs.
export function gitResult(cwd, ...args) {
  return execFile('git', args, { cwd, env: gitEnv });
}

export async function git(cwd, ...args) {
  return (await gitResult(cwd, ...args)).stdout.trim();
}

// Redirect every transport to the temporary local remote, preserving production's expected URL.
const gitShim = `#!/bin/sh
if [ -n "$INITIAL_TRANSPORT_LOG" ]; then
  case "$1" in fetch|push|ls-remote)
    node -e 'require("node:fs").appendFileSync(process.env.INITIAL_TRANSPORT_LOG, JSON.stringify({command:"git",args:process.argv.slice(1)})+"\\n")' -- "$@" ;;
  esac
fi
case "$1" in
  remote)
    if [ "$2" = "get-url" ] && [ "$3" = "origin" ]; then printf '%s\\n' "$FIXTURE_URL"; exit 0; fi ;;
  fetch|push)
    if [ "$2" = "$FIXTURE_URL" ]; then
      cmd=$1; shift 2
      if [ "$cmd" = "fetch" ] && [ -f "$HOLD_INITIAL_FETCH" ]; then
        echo 'fixture temporarily cannot fetch the target branch' >&2
        exit 1
      fi
      if [ "$cmd" = "push" ]; then
        # Product puts its optional lease before the single SHA:ref refspec.
        for argument in "$@"; do refspec="$argument"; done
        printf 'push %s\\n' "$refspec" >> "$GIT_CALLS"
        if [ -n "$LOSE_INITIAL_PUSH_REPLY" ] || [ "$refspec" = "$LOSE_PUSH_REPLY_SHA:refs/heads/$PILOT_BRANCH" ]; then
          "$REAL_GIT" push origin "$@" || exit $?
          echo 'fixture lost the git push reply after applying the ref' >&2
          exit 1
        fi
      fi
      exec "$REAL_GIT" "$cmd" origin "$@"
    fi ;;
  ls-remote)
    if [ "$2" = "--refs" ] && [ "$3" = "$FIXTURE_URL" ]; then
      shift 3
      if { [ -f "$HOLD_INITIAL_REF_READ" ] ||
        { [ -f "$HOLD_PUSH_READBACK" ] && [ -s "$GIT_CALLS" ]; }; } && [ "$1" = "refs/heads/$PILOT_BRANCH" ]; then
        echo 'fixture temporarily cannot read the pushed ref' >&2
        exit 1
      fi
      exec "$REAL_GIT" ls-remote --refs "$FIXTURE_BARE_REPO" "$@"
    fi ;;
esac
exec "$REAL_GIT" "$@"
`;

const ghShim = `#!/usr/bin/env node
const fs = require('node:fs');
const env = process.env;
const args = process.argv.slice(2);
const endpoint = args.find(value => value.startsWith('repos/'));
fs.appendFileSync(env.GH_CALLS, args.join(' ') + '\\n');
const fixture = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
const base = { ref: 'main', repo: { full_name: env.TEST_REPO } };
const marker = '<!-- xieshu-v2-pilot ' + env.PILOT_WORKFLOW_ID + ' -->';
function pull(r) {
  return { number: r.number ?? fixture.pr, state: r.state ?? 'open',
    head: { sha: r.sha, ref: r.branch ?? env.PILOT_BRANCH, repo: { full_name: r.headRepository ?? env.TEST_REPO } },
    base, body: r.body ?? marker };
}
if (endpoint?.startsWith('repos/' + env.TEST_REPO + '/pulls?')) {
  // Ordinary publication fixtures start with an existing PR at the prior candidate.
  process.stdout.write(JSON.stringify([pull({ sha: env.PREVIOUS_SHA })]));
} else if (endpoint === 'repos/' + env.TEST_REPO + '/pulls/' + fixture.pr && !args.includes('--method')) {
  const response = fixture.responses[Math.min(fixture.reads.length, fixture.responses.length - 1)];
  const pr = pull(response);
  fixture.reads.push({ pr: pr.number, head: pr.head.sha, state: pr.state, method: 'GET',
    afterPush: fs.readFileSync(env.GIT_CALLS, 'utf8').includes('push'), available: !response.unavailable });
  fs.writeFileSync(env.GH_FIXTURE, JSON.stringify(fixture));
  if (response.unavailable) { process.stderr.write('fixture transport unavailable'); process.exit(1); }
  process.stdout.write(JSON.stringify(pr));
} else {
  process.stderr.write('unexpected GitHub API endpoint: ' + endpoint); process.exit(3);
}
`;

const orcaShim = `#!/usr/bin/env node
const e = process.env;
const args = process.argv.slice(2);
if (args[0] === 'repo' && args[1] === 'list') {
  // 项目级 Git 钩子按登记解析源仓；origin 由 git 替身报成生产地址。
  process.stdout.write(JSON.stringify({ ok: true, result: { repos: [{ id: 'fixture', kind: 'git', path: e.PILOT_SOURCE_REPO,
    gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + e.TEST_REPO } }] } }));
} else if (args[0] === 'worktree' && args[1] === 'show') {
  process.stdout.write(JSON.stringify({ ok: true, result: { worktree: {
    identity: { key: e.PILOT_WORKSPACE_ID }, projectId: 'github:' + e.TEST_REPO,
    path: e.PILOT_WORKTREE, branch: 'refs/heads/' + e.PILOT_BRANCH } } }));
} else process.exit(3);
`;

export async function createPublicationFixture({
  workflowId = 'publish-recovery-test', pr = 5, remoteAtPrevious = true, remoteAtCandidate = false, responses = [], candidatePath = 'sum.mjs', configureTransport,
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-publish-recovery-'));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await git(root, 'init', '--bare', remote);
  await git(root, 'init', '-b', 'main', repo);
  await git(repo, 'config', 'user.name', 'Xieshu Test');
  await git(repo, 'config', 'user.email', 'xieshu-test@example.invalid');
  async function commit(value, message, file = 'sum.mjs') {
    await writeFile(path.join(repo, file), 'export const sum = () => ' + value + ';\n');
    await git(repo, 'add', file);
    await git(repo, 'commit', '-m', message);
    return git(repo, 'rev-parse', 'HEAD');
  }
  const baseSha = await commit(0, 'base');
  await git(repo, 'remote', 'add', 'origin', remote);
  await git(repo, 'push', 'origin', 'main');
  await git(repo, 'checkout', '-b', branch);
  const previousSha = await commit(1, 'failed candidate');
  if (remoteAtPrevious) await git(repo, 'push', 'origin', branch);
  const candidateSha = await commit(2, 'repaired candidate', candidatePath);
  if (remoteAtCandidate) await git(repo, 'push', 'origin', branch);

  const ghFixture = path.join(root, 'responses.json');
  const ghCalls = path.join(root, 'gh.log');
  const gitCalls = path.join(root, 'git.log');
  const heads = { previous: previousSha, candidate: candidateSha, third: 'c'.repeat(40) };
  const expanded = responses.map(item => {
    const response = typeof item === 'string' ? { sha: item } : item;
    return { ...response, sha: heads[response.sha] };
  });
  await Promise.all([
    writeFile(path.join(bin, 'git'), gitShim, { mode: 0o755 }),
    writeFile(path.join(bin, 'gh'), ghShim, { mode: 0o755 }),
    writeFile(path.join(bin, 'orca'), orcaShim, { mode: 0o755 }),
    writeFile(ghFixture, JSON.stringify({ pr, reads: [], responses: expanded })),
    writeFile(ghCalls, ''), writeFile(gitCalls, ''),
  ]);
  const input = { repository, baseBranch: 'main', branch, workflowId,
    workspaceIdentity: 'wt2:test:publish-recovery', sessionId: '00000000-0000-4000-8000-000000000011', baseSha };
  const env = { ...gitEnv, PATH: bin + path.delimiter + process.env.PATH,
    REAL_GIT: (await execFile('which', ['git'])).stdout.trim(), ORCA_CLI_COMMAND: 'orca',
    FIXTURE_URL: 'https://github.com/' + repository + '.git', TEST_REPO: repository,
    FIXTURE_BARE_REPO: remote,
    GH_FIXTURE: ghFixture, GH_CALLS: ghCalls, GIT_CALLS: gitCalls, PREVIOUS_SHA: previousSha,
    PILOT_WORKTREE: repo, PILOT_WORKFLOW_ID: workflowId, PILOT_WORKSPACE_ID: input.workspaceIdentity,
    PILOT_SESSION_ID: input.sessionId, PILOT_BRANCH: branch };
  delete env.XIESHU_PROJECT_SNAPSHOT;
  if (configureTransport) await configureTransport({ root, bin, env, input, candidateSha, pr });
  const script = `import * as activities from ${JSON.stringify(activityModule)};
    const [method, ...args] = JSON.parse(process.argv[1]);
    try { console.log(JSON.stringify({ result: await activities[method](...args) })); }
    catch (error) { console.log(JSON.stringify({ error: error.message, type: error.type ?? error.constructor.name,
      ...(Array.isArray(error.details) ? { details: error.details } : {}),
      ...(error.nonRetryable ? { nonRetryable: true } : {}) })); }`;
  async function lines(file) { return (await readFile(file, 'utf8')).split('\n').filter(Boolean); }
  return {
    repo, input, previousSha, candidateSha, pr,
    async remoteHead() { return git(remote, 'rev-parse', '--verify', 'refs/heads/' + branch); },
    async invoke(activity, ...args) {
      if (!args.length) args = [input, candidateSha, { pr, previousSha }];
      const { stdout } = await execFile(process.execPath,
        ['--input-type=module', '-e', script, JSON.stringify([activity, ...args])],
        { cwd: env.TEST_ACTIVITY_CWD || repo, env, timeout: 20_000 });
      const reply = JSON.parse(stdout);
      if (Object.hasOwn(reply, 'error')) {
        throw ApplicationFailure.create({
          message: reply.error, type: reply.type,
          ...(reply.details ? { details: reply.details } : {}),
          ...(reply.nonRetryable ? { nonRetryable: true } : {}),
        });
      }
      return reply.result;
    },
    async calls() {
      const { reads } = JSON.parse(await readFile(ghFixture, 'utf8'));
      return { github: await lines(ghCalls), git: await lines(gitCalls), reads };
    },
    async cleanup() { await rm(root, { recursive: true, force: true }); },
  };
}

// 受管任务树：候选分支改由另一棵 linked worktree 检出，按普通工单派工的口径登记带任务绑定的 writer claim，
// 并在源仓公共目录安装项目级 Git 钩子；发布活动改从这里推送。
export async function managedWorktree({ bin, env, input, candidateSha }) {
  // 试验会把这份夹具覆盖到基线快照，基线没有这些模块；受管树只在候选侧使用，按需加载。
  const [{ projectGitHooks }, { openProjectStore }, { openWriterClaims }, { bindWorktreeScope }] = await Promise.all([
    import('../../src/control/project-git-hooks.mjs'), import('../../src/control/project-store.mjs'),
    import('../../src/agents/writer-claims.mjs'),
    import('../../src/domain/path-policy.mjs')]);
  const repo = await realpath(env.PILOT_WORKTREE);
  const tree = path.join(path.dirname(repo), 'managed');
  const gitDir = path.join(repo, '.git', 'worktrees', 'managed');
  await git(repo, 'checkout', '--quiet', '--detach', candidateSha);
  await git(repo, 'worktree', 'add', '--quiet', tree, env.PILOT_BRANCH);
  env.PILOT_WORKTREE = tree;
  env.PILOT_SOURCE_REPO = repo;
  const { repository, workflowId } = input;
  const claim = { repository, gitDir, workspaceIdentity: input.workspaceIdentity, workflowId, sliceId: 'delivery',
    operationId: 'fixture-managed-tree', scopeDigest: 'a'.repeat(64),
    binding: { role: 'delivery', baseSha: input.baseSha, pathPolicy: bindWorktreeScope(repository, workflowId, ['sum.mjs']) } };
  const claims = await openWriterClaims(repo);
  try {
    claims.acquire(claim);
    claims.beginLaunch(claim);
    claims.confirmLaunch(claim, input.sessionId);
  } finally { claims.close(); }
  // 产品按会话的 ORCA_CLI_COMMAND 调用 Orca：这里把 Orca 调用一律改走夹具替身的绝对路径，
  // 不接触真实 Orca 与真实源仓；Git 调用经 PATH 上的 git 替身。
  const run = async (program, args, cwd) =>
    (await execFile(program === 'git' ? 'git' : path.join(bin, 'orca'), args, { cwd, env })).stdout;
  const filename = path.join(path.dirname(repo), 'hooks-registry.sqlite');
  const registration = {state: 'active', profile: {repository}};
  const store = openProjectStore(filename);
  try { store.put(registration); } finally { store.close(); }
  const install = async () => {
    const status = await projectGitHooks('install', registration, {filename, run});
    if (!status.hooksPath.startsWith(repo + path.sep)) throw new Error('夹具把钩子装到了临时源仓之外：' + status.hooksPath);
    return status;
  };
  await install();
  return { tree, token: path.join(repo, '.git', 'xieshu-v2', 'git-hooks', 'push-token'), mount: install };
}
