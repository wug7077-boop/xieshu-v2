import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkNoTestOnly, scanSourceForTestOnly } from '../scripts/check-no-test-only.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = path.join(repoRoot, 'scripts', 'check-no-test-only.mjs');

function createFixtureDir(t, files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-no-test-only-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('干净测试集与注释/字符串/正则/readonly:true 均通过禁 .only 检查', (t) => {
  const dir = createFixtureDir(t, {
    'test/clean.test.mjs': [
      "import test, { describe, it } from 'node:test';",
      "import assert from 'node:assert/strict';",
      '// test.only("commented out", () => {});',
      '/* it.only("block comment", () => {}); { only: true } */',
      'const doc = "test.only it.only describe.only { only: true }";',
      'const tpl = `test.only and { only: true }`;',
      'const re = /test\\.only|only\\s*:\\s*true/;',
      'const opts = { readonly: true, only: false };',
      "test('clean test', () => assert.ok(doc && tpl && re && opts.readonly));",
      "describe('suite', () => { it('works', () => assert.equal(1 + 1, 2)); });",
      '',
    ].join('\n'),
  });

  const apiResult = checkNoTestOnly({ rootDir: dir, targets: ['test'] });
  assert.equal(apiResult.ok, true);
  assert.equal(apiResult.checkedFiles, 1);
  assert.deepEqual(apiResult.violations, []);

  const cli = spawnSync(process.execPath, [cliPath, 'test'], { cwd: dir, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /通过/);
});

test('AC2: 合成含 test.only / it.only / { only: true } 的反例夹具准确失败并定位行列号', (t) => {
  const dir = createFixtureDir(t, {
    'test/bad-test-only.test.mjs': [
      "import test from 'node:test';",
      "test.only('focused case', () => {});",
      '',
    ].join('\n'),
    'test/bad-it-only.test.mjs': [
      "import { describe, it } from 'node:test';",
      "describe('group', () => {",
      "  it.only('focused it', () => {});",
      '});',
      '',
    ].join('\n'),
    'test/bad-option-only.test.mjs': [
      "import test from 'node:test';",
      "test('focused option', {",
      '  timeout: 1000,',
      '  only: true,',
      '}, () => {});',
      '',
    ].join('\n'),
    'test/bad-bracket-only.test.mjs': [
      "import test from 'node:test';",
      "test['only']('focused bracket', () => {});",
      '',
    ].join('\n'),
    'test/bad-template-expr.test.mjs': [
      "import test from 'node:test';",
      'const msg = `result=${test.only("in template expr", () => {})}`;',
      '',
    ].join('\n'),
  });

  const result = checkNoTestOnly({ rootDir: dir, targets: ['test'] });
  assert.equal(result.ok, false);
  assert.equal(result.checkedFiles, 5);
  assert.equal(result.violations.length, 5);

  const byFile = new Map(result.violations.map(v => [v.file, v]));
  assert.equal(byFile.get('test/bad-test-only.test.mjs')?.line, 2);
  assert.equal(byFile.get('test/bad-test-only.test.mjs')?.kind, 'member-only');
  assert.equal(byFile.get('test/bad-it-only.test.mjs')?.line, 3);
  assert.equal(byFile.get('test/bad-it-only.test.mjs')?.kind, 'member-only');
  assert.equal(byFile.get('test/bad-option-only.test.mjs')?.line, 4);
  assert.equal(byFile.get('test/bad-option-only.test.mjs')?.kind, 'option-only');
  assert.equal(byFile.get('test/bad-bracket-only.test.mjs')?.line, 2);
  assert.equal(byFile.get('test/bad-bracket-only.test.mjs')?.kind, 'bracket-only');
  assert.equal(byFile.get('test/bad-template-expr.test.mjs')?.line, 2);
  assert.equal(byFile.get('test/bad-template-expr.test.mjs')?.kind, 'member-only');

  const cli = spawnSync(process.execPath, [cliPath, 'test'], { cwd: dir, encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /bad-test-only\.test\.mjs:2:/);
  assert.match(cli.stderr, /bad-it-only\.test\.mjs:3:/);
  assert.match(cli.stderr, /bad-option-only\.test\.mjs:4:/);
});

test('scanSourceForTestOnly 准确区分除法运算符与正则字面量及多行 describe.only', () => {
  const source = [
    'const ratio = 10 / 2 / 5;',
    'const another = a / b;',
    'describe',
    '  .only("multiline", () => {});',
  ].join('\n');
  const hits = scanSourceForTestOnly(source, 'sample.test.mjs');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 3);
  assert.equal(hits[0].kind, 'member-only');
});

test('本仓真实 test/ 目录无遗留 .only / { only: true } 标记', () => {
  const result = checkNoTestOnly({ rootDir: repoRoot, targets: ['test'] });
  assert.equal(result.ok, true, result.violations.map(v => v.message).join('\n'));
  assert.ok(result.checkedFiles >= 50);
});
