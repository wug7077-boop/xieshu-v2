import { readFile, writeFile } from 'node:fs/promises';

const rules = new URL('../docs/document-governance.md', import.meta.url);
const asset = new URL('../packages/document-governance/client/governance-overview.txt', import.meta.url);
const markdown = await readFile(rules, 'utf8');
const tree = /^## 固定目录\n(?:(?!^## )[\s\S])*?^```text\n([\s\S]+?)^```$/m.exec(markdown)?.[1];
if (!tree) throw new Error('文档治理规则缺少固定目录全景图');

if (process.argv.includes('--check')) {
  if (await readFile(asset, 'utf8') !== tree) {
    throw new Error('目录全景图已变更，请运行 node scripts/generate-governance-overview.mjs');
  }
} else {
  await writeFile(asset, tree);
}
