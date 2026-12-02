import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readOrcaClaudeModels } from '../src/agents/orca-model-catalog.mjs';

test('reads the verified Orca repository catalog and returns safe model choices', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-orca-model-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const filename = path.join(temp, 'runtime-client.cjs');
  const repository = 'acme/demo';
  const source = path.join(temp, 'source');
  await writeFile(filename, `
    const assert = require('node:assert/strict');
    exports.RuntimeClient = class {
      async call(method, params) {
        assert.equal(method, 'agentSession.modelCatalog');
        assert.deepEqual(params, {agent: 'claude', worktree: ${JSON.stringify('path:' + source)}, waitForListing: true});
        return {result: {origin: 'probe', models: [
          {id: 'group/router[1m]', label: 'Routing group', description: 'private settings'},
          {id: 'group/router[1m]', label: 'Duplicate'},
          {id: 'claude-fable-5-2', label: ' Fable 5.2 '},
          {id: '-flag', label: 'Invalid'},
          {id: 'with spaces', label: 'Invalid'}
        ]}};
      }
    };
  `);
  async function run(program, args, cwd) {
    if (program === 'git') {
      assert.equal(cwd, source);
      return 'https://github.com/acme/demo.git';
    }
    assert.deepEqual(args.slice(0, 2), ['repo', 'list']);
    return JSON.stringify({ok: true, result: {repos: [{
      id: 'repo-id', path: source, kind: 'git',
      gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/acme/demo'},
    }]}});
  }

  assert.deepEqual(await readOrcaClaudeModels(repository, { env: { XIESHU_ORCA_RUNTIME_CLIENT: filename }, run }), {
    source: 'orca',
    models: [{ id: 'group/router[1m]', label: 'Routing group' }, { id: 'claude-fable-5-2', label: 'Fable 5.2' }],
  });
  assert.deepEqual(await readOrcaClaudeModels('acme/other', { env: { XIESHU_ORCA_RUNTIME_CLIENT: filename }, run }), {
    source: 'unavailable', models: [],
  });
});

test('reads model catalogs for the selected Orca agent', async t => {
  const { readOrcaAgentModels } = await import('../src/agents/orca-model-catalog.mjs');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-orca-agent-model-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const filename = path.join(temp, 'runtime-client.cjs');
  const source = path.join(temp, 'source');
  const callsFile = path.join(temp, 'calls.json');
  await writeFile(filename, `
    const fs = require('node:fs');
    exports.RuntimeClient = class {
      async call(method, params) {
        const calls = fs.existsSync(${JSON.stringify(callsFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsFile)})) : [];
        calls.push({method, params}); fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
        return {result: {origin: 'probe', models: [{id: params.agent + '-model', label: params.agent}]}};
      }
    };
  `);
  async function run(program) {
    if (program === 'git') return 'https://github.com/acme/demo.git';
    return JSON.stringify({ok: true, result: {repos: [{id: 'repo-id', path: source, kind: 'git', gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/acme/demo'}}]}});
  }
  for (const agent of ['claude', 'codex', 'antigravity']) {
    assert.deepEqual(await readOrcaAgentModels('acme/demo', agent, {env: {XIESHU_ORCA_RUNTIME_CLIENT: filename}, run}),
      {source: 'orca', models: [{id: agent + '-model', label: agent}]});
  }
  const calls = JSON.parse(await (await import('node:fs/promises')).readFile(callsFile, 'utf8'));
  assert.deepEqual(calls.map(({method, params}) => [method, params.agent, params.worktree, params.waitForListing]), [
    ['agentSession.modelCatalog', 'claude', 'path:' + source, true],
    ['agentSession.modelCatalog', 'codex', 'path:' + source, true],
    ['agentSession.modelCatalog', 'antigravity', 'path:' + source, true],
  ]);
});
