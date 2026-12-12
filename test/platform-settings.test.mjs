import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { readHookRegistry } from '../src/control/hook-registry-read.mjs';
import { operatorInteractionChannel } from '../src/control/config-read.mjs';
import { resolveGlobalConfig } from '../src/platform/contracts/platform-settings.mjs';

test('旧 SQLite 登记库保留原偏好与修订号，CLI、Hook 和控制端统一使用并行策略', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'parallel-config-'));
  const filename = path.join(dir, 'registry.sqlite');
  const repository = 'acme/demo';
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const seed = openProjectStore(filename);
  seed.put({profile: {repository}, state: 'active'});
  assert.equal(operatorInteractionChannel(seed), 'parallel');
  seed.close();
  for (const value of ['workbench', 'main-agent', 'parallel']) {
    const writer = openProjectStore(filename);
    writer.putGlobalConfig({set: {'interaction.operatorChannel': value}}, {expectedRevision: writer.globalConfig().revision});
    const saved = writer.globalConfig();
    assert.equal(saved.document.interaction.operatorChannel, value);
    writer.close();
    const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['bin/project.mjs', 'config', ...args, '--state', filename]));
    assert.equal(cli('inspect').status, 'ok');
    assert.equal(cli('show', '--global', '--json').effective.interaction.operatorChannel, 'parallel');
    assert.equal(readHookRegistry(filename, repository, 'requirement-clarification').value.interactionChannel, 'parallel');
    const reader = openProjectStore(filename, {readOnly: true});
    try {
      assert.equal(operatorInteractionChannel(reader), 'parallel');
      assert.deepEqual(reader.globalConfig(), saved);
    } finally { reader.close(); }
  }
  assert.throws(() => resolveGlobalConfig({schemaVersion: 1, interaction: {operatorChannel: 'unknown'}}),
    {code: 'invalid-global-config'});
});
