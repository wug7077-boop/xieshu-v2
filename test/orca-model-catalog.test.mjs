import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { readOrcaModelCatalog } from '../src/agents/agent-catalog.mjs';

const exec = promisify(execFile);

test('reads the verified Orca repository catalog and returns safe model choices', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-orca-model-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repository = 'acme/demo';
  const source = path.join(temp, 'source');
  let origin = 'probe';
  let modelQueries = 0;

  async function run(program, args, cwd) {
    if (program === 'git') {
      assert.equal(cwd, source);
      return 'https://github.com/acme/demo.git';
    }
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          repos: [{
            id: 'repo-id', path: source, kind: 'git',
            gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' },
          }],
        },
      });
    }
    assert.deepEqual(args, [
      'agent', 'models', '--agent', 'claude', '--worktree', 'path:' + source, '--json', '--environment', 'local',
    ]);
    modelQueries++;
    return JSON.stringify({
      ok: true,
      result: {
        agent: 'claude',
        origin,
        models: [
          { id: 'group/router[1m]', label: 'Routing group', description: 'private settings' },
          { id: 'group/router[1m]', label: 'Duplicate' },
          { id: 'claude-fable-5-2', label: ' Fable 5.2 ' },
          { id: '-flag', label: 'Invalid' },
          { id: 'with spaces', label: 'Invalid' },
        ],
      },
    });
  }

  assert.partialDeepStrictEqual(await readOrcaModelCatalog(repository, 'claude', { run }), {
    source: 'orca',
    models: [{ id: 'group/router[1m]', label: 'Routing group' }, { id: 'claude-fable-5-2', label: 'Fable 5.2' }],
  });
  assert.equal(modelQueries, 1);

  assert.partialDeepStrictEqual(await readOrcaModelCatalog('acme/other', 'claude', { run }), {
    source: 'unavailable', models: [],
  });
  assert.equal(modelQueries, 1);

  origin = 'saved-only';
  assert.partialDeepStrictEqual(await readOrcaModelCatalog(repository, 'claude', { run }), {
    source: 'unavailable', models: [],
  });
  assert.equal(modelQueries, 2);
});

test('reads model catalogs for the selected Orca agent through ORCA_CLI_COMMAND', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-orca-agent-model-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, 'source');
  await exec('git', ['init', '--quiet', source]);
  await exec('git', ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], { cwd: source });

  const callsFile = path.join(temp, 'calls.json');
  const fakeOrca = path.join(temp, 'orca.cjs');
  await writeFile(fakeOrca, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
if (args[0] === 'repo' && args[1] === 'list') {
  console.log(JSON.stringify({
    ok: true,
    result: {
      repos: [{
        id: 'repo-id', path: ${JSON.stringify(source)}, kind: 'git',
        gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' },
      }],
    },
  }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'models') {
  const calls = fs.existsSync(${JSON.stringify(callsFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8')) : [];
  calls.push(args);
  fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
  const worktree = flag('--worktree');
  if (worktree === 'path:/missing' || worktree === 'identity:wt2:local:missing') {
    console.log(JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } }));
    process.exit(1);
  }
  const agent = flag('--agent');
  const suffix = worktree === 'identity:wt2:local:demo' ? '-id-model' : '-model';
  console.log(JSON.stringify({
    ok: true,
    result: { agent, origin: agent === 'antigravity' ? 'live-session' : 'probe', models: [{ id: agent + suffix, label: agent }] },
  }));
  process.exit(0);
}
process.stderr.write('Unknown subcommand: ' + args.join(' ') + '\\n');
process.exit(2);
`, { mode: 0o700 });

  const env = { ...process.env, ORCA_CLI_COMMAND: fakeOrca };
  for (const agent of ['claude', 'codex', 'antigravity']) {
    assert.partialDeepStrictEqual(await readOrcaModelCatalog('acme/demo', agent, { env }), {
      source: 'orca',
      models: [{ id: agent + '-model', label: agent }],
    });
  }
  // Standalone worktreeIdentity forwards identity:<key> and returns unavailable when missing.
  assert.partialDeepStrictEqual(await readOrcaModelCatalog(undefined, 'codex', { env, worktreeIdentity: 'wt2:local:demo' }), {
    source: 'orca',
    models: [{ id: 'codex-id-model', label: 'codex' }],
  });
  assert.partialDeepStrictEqual(await readOrcaModelCatalog(undefined, 'codex', { env, worktreeIdentity: 'wt2:local:missing' }), {
    source: 'unavailable',
    models: [],
  });
  // Combining repository (registered or unregistered) with worktreeIdentity, or using another repo's worktreePath, returns unavailable without calling agent models.
  assert.partialDeepStrictEqual(await readOrcaModelCatalog('acme/demo', 'codex', { env, worktreeIdentity: 'wt2:local:demo' }), {
    source: 'unavailable',
    models: [],
  });
  assert.partialDeepStrictEqual(await readOrcaModelCatalog('acme/unregistered', 'codex', { env, worktreeIdentity: 'wt2:local:demo' }), {
    source: 'unavailable',
    models: [],
  });
  assert.partialDeepStrictEqual(await readOrcaModelCatalog('acme/unregistered', 'codex', { env, worktreePath: source }), {
    source: 'unavailable',
    models: [],
  });
  // A foreign worktreePath belonging to another repository is rejected even when the requested repository is registered.
  const foreignSource = path.join(temp, 'foreign');
  await exec('git', ['init', '--quiet', foreignSource]);
  await exec('git', ['remote', 'add', 'origin', 'https://github.com/acme/foreign.git'], { cwd: foreignSource });
  assert.partialDeepStrictEqual(await readOrcaModelCatalog('acme/demo', 'codex', { env, worktreePath: foreignSource }), {
    source: 'unavailable',
    models: [],
  });
  assert.partialDeepStrictEqual(await readOrcaModelCatalog(undefined, 'claude', { env, worktreePath: '/missing' }), {
    source: 'unavailable',
    models: [],
  });

  const calls = JSON.parse(await readFile(callsFile, 'utf8'));
  assert.deepEqual(calls, [
    ['agent', 'models', '--agent', 'claude', '--worktree', 'path:' + source, '--json', '--environment', 'local'],
    ['agent', 'models', '--agent', 'codex', '--worktree', 'path:' + source, '--json', '--environment', 'local'],
    ['agent', 'models', '--agent', 'antigravity', '--worktree', 'path:' + source, '--json', '--environment', 'local'],
    ['agent', 'models', '--agent', 'codex', '--worktree', 'identity:wt2:local:demo', '--json', '--environment', 'local'],
    ['agent', 'models', '--agent', 'codex', '--worktree', 'identity:wt2:local:missing', '--json', '--environment', 'local'],
    ['agent', 'models', '--agent', 'claude', '--worktree', 'path:/missing', '--json', '--environment', 'local'],
  ]);
});
