import assert from 'node:assert/strict';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

test('workbench browser assets contain no control-page or daemon-client imports or machine credential access', () => {
  const clients = globSync('packages/*/client', { cwd: root });
  assert.ok(clients.length > 0);
  for (const client of clients) {
    const assets = readdirSync(join(root, client), { recursive: true, withFileTypes: true });
    for (const asset of assets.filter(entry => entry.isFile())) {
      const path = join(asset.parentPath, asset.name);
      const source = readFileSync(path, 'utf8');
      const file = relative(root, path);
      assert.doesNotMatch(source, /['"`][^'"\s`]*(?:daemon-client|control-page)(?:[/'"`]|\.m?js)/, file);
      assert.doesNotMatch(source, /['"`](?:node:)?fs(?:\/promises)?['"`]|\breadFile(?:Sync)?\s*\(/, file);
      assert.doesNotMatch(source, /XIESHU_(?:WORKBENCH_CREDENTIAL|COMMUNICATION_HOME)|\bcredential(?:File|Path)\b/, file);
    }
  }
});
