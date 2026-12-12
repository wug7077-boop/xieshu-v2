import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { communicationSession } from '../src/agents/communication-session.mjs';
import { command } from '../src/agents/native-orca.mjs';

const antigravity = 'aaaaaaaa-1111-4111-8111-111111111111';
const claude = 'bbbbbbbb-2222-4222-8222-222222222222';
const env = {ORCA_STRUCTURED_SESSION: '1'};
const reply = (agents, extra) => JSON.stringify({ok: true, result: {agents, ...extra}});

test('structured sessions resolve the caller worktree and prefer the environment provider over the hook hint', async t => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'xieshu-session-')));
  t.after(() => rmSync(temp, {recursive: true, force: true}));
  const tree = path.join(temp, 'worktree::with trailing space ');
  const cwd = path.join(tree, 'subdir');
  const alias = path.join(temp, 'symlink');
  mkdirSync(cwd, {recursive: true});
  execFileSync('git', ['init', '-q', tree]);
  mkdirSync(path.join(temp, 'other'));
  symlinkSync(tree, alias, 'junction');
  const row = {kind: 'chat', state: 'working', agent: 'antigravity',
    worktreeId: 'checkout::' + alias, orcaSessionId: antigravity.toUpperCase()};
  const rows = [
    row,
    {...row, agent: 'claude', orcaSessionId: claude, hostId: 'local'},
    {...row, agent: 'fixture-provider', orcaSessionId: 'cccccccc-3333-4333-8333-333333333333'},
    {...row, hostId: 'remote'},
    {...row, hostId: null},
    {...row, kind: 'terminal'},
    {...row, state: 'done'},
    {...row, worktreeId: 'folder:58abc0fe-6915-48c7-aaf3-4515c61c7d28'},
    {...row, worktreeId: 'checkout::relative'},
    {...row, worktreeId: 'checkout::' + path.join(temp, 'other')},
  ];
  async function lookup({environment = env, agent = 'antigravity', agents = rows, extra, response, directory = cwd} = {}) {
    const calls = [];
    const session = await communicationSession(environment, async (bin, args, at, options) => {
      calls.push([args, at, options.timeout]);
      if (bin === 'git') return command(bin, args, at, options);
      return response ?? reply(agents, extra);
    }, {cwd: directory, agent});
    const gitCall = [['rev-parse', '--show-toplevel'], directory, 2200];
    assert.deepEqual(calls, directory === cwd
      ? [gitCall, [['agent', 'list', '--json', '--environment', 'local'], directory, 2200]]
      : [gitCall]);
    return session;
  }

  assert.equal(await lookup(), antigravity);
  assert.equal(await lookup({agent: ' claude ', environment: {...env, ORCA_SHARED_TOOL_PROCESS_PROVIDER: '  '}}), claude);
  assert.equal(await lookup({environment: {...env, ORCA_SHARED_TOOL_PROCESS_PROVIDER: ' claude '}}), claude);
  assert.equal(await lookup({agent: 'fixture-provider'}), 'cccccccc-3333-4333-8333-333333333333');
  assert.equal(await lookup({environment: {...env, ORCA_WORKTREE_ID: row.worktreeId}}), antigravity);
  assert.equal(await lookup({agent: '', agents: [row]}), antigravity);
  assert.equal(await lookup({agent: ''}), undefined);
  assert.equal(await lookup({agents: [...rows, {...row, orcaSessionId: claude}]}), undefined);
  assert.equal(await lookup({agents: [...rows, {...row, orcaSessionId: 'invalid'}]}), undefined);
  const file = path.join(temp, 'file');
  writeFileSync(file, '');
  const staleRows = [path.join(temp, 'missing'), path.join(file, 'not-a-directory')]
    .map(root => ({...row, worktreeId: 'checkout::' + root}));
  assert.equal(await lookup({agents: [...staleRows, ...rows]}), antigravity);
  assert.equal(await lookup({agents: staleRows}), undefined);
  assert.equal(await lookup({agents: [...staleRows, row, {...row, orcaSessionId: claude}]}), undefined);
  assert.equal(await lookup({agents: [{...row, orcaSessionId: 'invalid'}]}), undefined);
  assert.equal(await lookup({agents: []}), undefined);
  assert.equal(await lookup({agents: null}), undefined);
  assert.equal(await lookup({extra: {truncated: true}}), undefined);
  assert.equal(await lookup({response: 'invalid JSON'}), undefined);
  assert.equal(await lookup({directory: temp}), undefined);
});

test('structured session lookup closes on a command failure or timeout', async () => {
  const calls = [];
  const run = async (bin, args) => {
    calls.push(args);
    if (bin === 'git') return process.cwd() + '\r\n';
    throw new Error('Orca command timed out');
  };
  assert.equal(await communicationSession(env, run), undefined);
  assert.deepEqual(calls, [['rev-parse', '--show-toplevel'], ['agent', 'list', '--json', '--environment', 'local']]);
});
