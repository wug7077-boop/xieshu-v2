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
