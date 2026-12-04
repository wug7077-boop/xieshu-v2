import assert from 'node:assert/strict';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cruise } from 'dependency-cruiser';
import config from '../.dependency-cruiser.cjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('workbench browser assets and their imports have no server or machine credential access', async () => {
  const clients = globSync('packages/*/client', { cwd: root });
  assert.ok(clients.length > 0);
  const boundary = config.forbidden.find(rule => rule.name === 'browser-client-boundary');
  assert.ok(boundary);
  const { doNotFollow, ...browserOptions } = config.options;
  const { output } = await cruise(clients, {
    ...browserOptions,
    baseDir: root,
    ruleSet: { forbidden: [boundary] },
    validate: true,
    outputType: 'json',
  });
  const { modules, summary } = JSON.parse(output);
  assert.deepEqual(summary.violations, []);

  // Include inline assets as well as the JS helpers reachable outside client/.
  const files = new Set(modules.filter(mod => !mod.coreModule && !mod.couldNotResolve)
    .map(mod => mod.source));
  for (const client of clients) {
    const assets = readdirSync(join(root, client), { recursive: true, withFileTypes: true });
    for (const asset of assets.filter(entry => entry.isFile())) {
      files.add(relative(root, join(asset.parentPath, asset.name)));
    }
  }
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /['"`][^'"\s`]*(?:daemon-client|control-page)(?:[/'"`]|\.m?js)/, file);
    assert.doesNotMatch(source, /['"`](?:node:)?fs(?:\/promises)?['"`]|\breadFile(?:Sync)?\s*\(/, file);
    assert.doesNotMatch(source, /XIESHU_(?:WORKBENCH_CREDENTIAL|COMMUNICATION_HOME)|\bcredential(?:File|Path)\b/, file);
  }
});
