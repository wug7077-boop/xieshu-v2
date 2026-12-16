import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { scanProject } from '../scripts/quality/scan.mjs';

function project(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), 'quality-scan-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    writeFileSync(path.join(root, file), body);
  }
  execFileSync('git', ['init', '-q'], {cwd: root});
  execFileSync('git', ['add', '.'], {cwd: root});
  return root;
}

test('静态发现入口及作用域注入，解析相对导入的契约常量，区分提供方和装配包名', t => {
  const root = project(t, {
    'src/contract.ts': "export const service = 'tunnelDataSources' as const",
    'src/device-driver-opcua-plugin.ts': `
      import { service as key } from './contract.js'
      export const name = 'opcua'
      export const inject = ['webServer']
      throw Error('禁止执行项目代码')
      // ctx.provide('not-a-provider', true)
      async function apply(ctx) { await ctx
        .inject([key], async scope => scope.get(key)) }
    `,
    'src/data-sources-plugin.ts': `
      import { service } from './contract.js'
      export const name = 'sources'
      function apply(ctx) { ctx.provide(service, {}); ctx.provide('drivers', {}) }
    `,
    'test/plugin.test.mjs': "ctx.inject(['testOnly'], fn)",
    'cordis.patch.yml': '- insert:\n    - id: tunnel-sources\n      name: tunnel/data-sources\n',
  });
  const scan = scanProject(root, 'node');
  assert.deepEqual(scan.components, [
    {id: 'sources', path: 'src/data-sources-plugin.ts', provides: ['drivers', 'tunnelDataSources'], consumes: []},
    {id: 'opcua', path: 'src/device-driver-opcua-plugin.ts', provides: [], consumes: ['tunnelDataSources', 'webServer']},
  ]);
  assert.deepEqual(scan.assemblies, [{path: 'cordis.patch.yml', plugins: ['tunnel/data-sources']}]);
  assert.deepEqual(scan.tests, ['test/plugin.test.mjs']);
  assert.equal(scan.truncated, false);
  for (const template of ['node', 'plugin', 'driver']) assert.ok(scan.templates.includes(template));
});

test('普通 Python 项目只汇总跟踪的源码和测试，不要求插件模板', t => {
  const root = project(t, {
    'src/reader.py': 'raise Exception("不应执行")',
    'src/reader_test.py': '',
    'tests/test_reader.py': '',
    'docs/guide.md': '',
    'venv/lib/example.py': '',
  });
  writeFileSync(path.join(root, 'untracked.py'), '');
  assert.deepEqual(scanProject(root, 'python'), {
    templates: ['python', 'module'], sources: ['src/reader.py'],
    tests: ['src/reader_test.py', 'tests/test_reader.py'], components: [], assemblies: [], truncated: false,
  });
});

test('按项目结构组合工具、页面、API、工作流模板，忽略测试目录内的同名线索', t => {
  const root = project(t, {
    'bin/run.mjs': '',
    'frontend/src/main.tsx': '',
    'src/api/index.js': '',
    'src/workflows/launch.mjs': '',
    'test/device-driver.test.js': '',
  });
  const {templates} = scanProject(root, 'node');
  assert.deepEqual(templates.sort(), ['api', 'cli', 'module', 'node', 'web', 'workflow']);
});

test('跳过换成链接的文件和越界的导入，超大源码、损坏装配须标为扫描不完整', t => {
  const root = project(t, {
    'src/contract.ts': '',
    'src/test-plugin.ts': "import {key} from './contract.js'; ctx.inject([key], fn)",
    'large.js': "ctx.provide('large', true);" + ' '.repeat(512 * 1024),
    'cordis.patch.yml': '- insert: [',
  });
  writeFileSync(path.join(root, 'secret.ts'), "export const key = 'privateService'");
  rmSync(path.join(root, 'src/contract.ts'));
  symlinkSync('../secret.ts', path.join(root, 'src/contract.ts'));
  const scan = scanProject(root, 'node');
  assert.equal(scan.truncated, true);
  assert.deepEqual(scan.components, []);
  assert.deepEqual(scan.assemblies, []);
  assert.ok(!scan.sources.includes('src/contract.ts'));
});

test('协枢 Cordis Service 子类通过 super 声明服务，普通父类和无依赖插件不会伪造服务', t => {
  const root = project(t, {
    'packages/records/src/index.mjs': `
      import { Service as CordisService } from '@deepseek-ai/cordis'
      export const name = 'records'
      export default class Records extends CordisService {
        constructor(ctx) { super(ctx, 'experimentRecords') }
      }
      class Unrelated extends Error { constructor(ctx) { super(ctx, 'private') } }
    `,
    'src/plain.js': "export const name = 'plain'; export function apply(ctx) {}",
  });
  assert.deepEqual(scanProject(root, 'node').components, [
    {id: 'records', path: 'packages/records/src/index.mjs', provides: ['experimentRecords'], consumes: []},
    {id: 'plain', path: 'src/plain.js', provides: [], consumes: []},
  ]);
});

test('装配只保留有效包名，不披露配置中的路径或私有地址', t => {
  const root = project(t, {
    'cordis.patch.yml': `- insert:
    - name: '@xieshu-v2/quality-center'
    - name: '../private'
    - name: 'https://example.invalid/internal'
`,
  });
  const scan = scanProject(root, 'node');
  assert.deepEqual(scan.assemblies, [{path: 'cordis.patch.yml', plugins: ['@xieshu-v2/quality-center']}]);
  assert.equal(scan.truncated, true);
});
