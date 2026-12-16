import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeSnapshot } from '@xieshu-v2/quality-center/records';
import { collect, discover, registrationInventory, validateSelectors } from '../scripts/quality/adapters/index.mjs';

const python = {skip: spawnSync('python3', ['-I', '-B', '-V']).error?.code === 'ENOENT' && '需安装 python3'};
const fixture = t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'quality-adapters-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(path.join(root, 'tests'));
  return root;
};
const select = (file, names) => ({cases: names.map((name, i) => ({id: 'id-' + i, name, file, level: 'L1'}))});

test('静态发现 Node 顶层字面量、包和根依赖，跳过嵌套用例、软链接与本地依赖地址', async t => {
  const root = fixture(t);
  const file = 'tests/parse.test.mjs';
  writeFileSync(path.join(root, file), [
    "import test from 'node:test'",
    "throw new Error('never run while discovering')",
    "// test('fake')",
    "test('main', async t => { await t.test('nested', () => {}) })",
    "test.skip('pending')",
    "test('dynamic' + process.version, () => {})",
  ].join('\n'));
  symlinkSync(file, path.join(root, 'tests/link.test.js'));
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture', dependencies: {one: '^1.0.0', two: 'file:private/path'},
  }));
  writeFileSync(path.join(root, 'package-lock.json'), '{"packages":{"node_modules/one":{"version":"1.2.3"}}}');
  const result = await discover({root, adapter: 'node'});
  const scan = await registrationInventory({root,adapter:'node',catalog:{cases:[]},tests:[file]});
  assert.match(scan.inventory.files[0].dynamicDigest,/^[a-f0-9]{64}$/);
  for (const definition of ["['a','b'].forEach(n=>test(n,f))",
    "function add(n){test(n,f)}; add('x')", "describe('a',()=>{names.forEach(n=>it(n,f))})"]) {
    writeFileSync(path.join(root,file),"test('base',f);"+definition);
    const r=await registrationInventory({root,adapter:'node',catalog:{cases:[]},tests:[file]});
    assert.equal(r.inventory.files[0].count,1);
    assert.match(r.inventory.files[0].dynamicDigest,/^[a-f0-9]{64}$/);
  }
  assert.deepEqual(result.components, [{id: 'root', type: 'npm-package', title: 'fixture', paths: ['package.json']}]);
  assert.deepEqual(result.tests, [{file, name: 'main'}, {file, name: 'pending'}]);
  assert.deepEqual(result.dependencies.map(dep => [dep.name, dep.version, dep.declared, dep.componentIds]),
    [['one', '1.2.3', '^1.0.0', []], ['two', null, null, []]]);
});

test('受信 Node 文件只采集精确顶层事件，重名、跳过、输出和缺失不计为通过', t => {
  const root = fixture(t);
  const file = 'tests/node.test.cjs';
  writeFileSync(path.join(root, file), [
    "const test = require('node:test')",
    "console.log('do-not-forward'); console.error('do-not-forward')",
    "test('a+b', () => {})",
    "test('aab', () => { throw new Error('wrong test') })",
    "test('twice', () => {}); test('twice', () => {})",
    "test.skip('skip')",
  ].join('\n'));
  const catalog = select(file, ['a+b', 'twice', 'skip', 'none']);
  const {files,runtime} = runNode(root,catalog);
  assert.match(runtime, /^Node\.js v/);
  assert.equal(files[0].success, true);
  assert.equal(files[0].wholeFile,undefined);
  const full=runNode(root,select(file,['a+b']),true).files[0];
  assert.equal(full.results[0].status,'pass');
  assert.equal(full.success,false,'整文件模式不能漏掉未登记的失败测试');
  writeFileSync(path.join(root,file), "require('node:test')('a+b',()=>{})");
  const clean=runNode(root,select(file,['a+b']),true).files[0];
  assert.equal(clean.wholeFile,true);
  assert.equal(clean.success,true);
  assert.deepEqual(files[0].results.map(row => row.status), ['pass', 'ambiguous', 'skip', 'unobserved']);
});

test('拒绝未支持的选择器和适配器，文件缺失和软链接均不能取证', async t => {
  const root = fixture(t);
  assert.throws(() => validateSelectors('toString', {cases: []}), /适配器/);
  assert.throws(() => validateSelectors('python', select('tests/test_example.py', ['test_function'])), /test_function/);
  assert.throws(() => validateSelectors('node', select('test/../external.test.js', ['a'])), /external/);
  assert.throws(() => validateSelectors('node', select('tests/one.test.js', ['a', 'a'])), /重复/);
  const unsupported = select('tests/abc.test.js', ['a']);
  unsupported.cases[0].level = 'L3';
  assert.throws(() => validateSelectors('node', unsupported), /L3/);
  const outside = path.join(root, 'helper.py');
  writeFileSync(outside, 'open("executed", "w").close()');
  symlinkSync(outside, path.join(root, 'tests/test_link.py'));
  const catalog = {cases: [
    {id: 'bad', file: 'tests/test_link.py', name: 'A.test_bad', level: 'L1'},
    {id: 'missing', file: 'tests/test_missing.py', name: 'A.test_bad', level: 'L1'},
  ]};
  const {files} = await collect({root, catalog, adapter: 'python'});
  assert.deepEqual(files.map(row => [row.success, row.results[0].status]), [[false, 'unobserved'], [false, 'unobserved']]);
  assert.equal(existsSync(path.join(root, 'executed')), false);
});

test('Python 静态读取 class 方法与普通依赖，发现期间不导入项目、执行语句或泄漏私有索引', python, async t => {
  const root = fixture(t);
  const file = 'tests/test_example.py';
  writeFileSync(path.join(root, file), [
    'open("executed", "w").close()',
    'import unittest',
    'class T(unittest.TestCase):',
    '    def test_example(self): pass',
  ].join('\n'));
  writeFileSync(path.join(root, 'requirements.txt'), [
    '--index-url https://private.invalid/simple/', '--index-url=private', 'secret @ https://private.invalid/a',
    'Sample_Project==1.2.0 # pinned', '-r private.txt', 'anyio>=4', 'requests',
  ].join('\n'));
  const data = await discover({root, adapter: 'python'});
  assert.equal(existsSync(path.join(root, 'executed')), false);
  assert.deepEqual(data.tests, [{file, name: 'T.test_example'}]);
  assert.deepEqual(data.dependencies.map(d => [d.ecosystem, d.name, d.declared]),
    [['pypi', 'sample-project', '==1.2.0'], ['pypi', 'anyio', '>=4'], ['pypi', 'requests', null]]);
});

test('真实 unittest 运行区分通过、失败、跳过、预期失败、子例不完整、重复与无事件', python, async t => {
  const root = fixture(t);
  const file = 'tests/test_example.py';
  writeFileSync(path.join(root, file), [
    'import unittest, sys',
    'print("do-not-forward"); print("do-not-forward", file=sys.stderr)',
    'class T(unittest.TestCase):',
    '    def test_ok(self): pass',
    '    def test_error(self): raise RuntimeError("do-not-forward")',
    '    @unittest.skip("do-not-forward")',
    '    def test_skip(self): pass',
    '    @unittest.expectedFailure',
    '    def test_expected(self): self.fail()',
    '    def test_duplicates(self): self.fail()',
    '    def test_duplicates(self): pass',
    '    def test_partial(self):',
    '        with self.subTest(x=1): self.skipTest("do-not-forward")',
    '    def test_fail(self):',
    '        with self.subTest(x=1): self.fail()',
    '    def test_other(self): open("not-selected", "w").close()',
  ].join('\n'));
  const names = ['ok', 'error', 'skip', 'expected', 'duplicates', 'partial', 'fail', 'missing'];
  const catalog = select(file, names.map(item => 'T.test_' + item));
  const data = await collect({root, adapter: 'python', catalog});
  assert.doesNotMatch(JSON.stringify(data), /do-not-forward/);
  assert.equal(existsSync(path.join(root, 'not-selected')), false);
  assert.equal(data.files[0].success, false);
  assert.deepEqual(data.files[0].results.map(row => row.status),
    ['pass', 'fail', 'skip', 'todo', 'ambiguous', 'incomplete', 'fail', 'unobserved']);
  const subset=select(file,['T.test_ok']);
  const partial=await collect({root,adapter:'python',catalog:subset});
  assert.equal(partial.files[0].success,true);
  assert.equal(partial.files[0].wholeFile,undefined);
  assert.equal(existsSync(path.join(root,'not-selected')),false);
  const full=await collect({root,adapter:'python',catalog:subset,wholeFiles:true});
  assert.equal(full.files[0].success,false);
  assert.equal(full.files[0].results[0].status,'pass');
  assert.equal(existsSync(path.join(root,'not-selected')),true);
  writeFileSync(path.join(root, file), 'raise RuntimeError("do-not-forward")');
  const unavailable = await collect({root, adapter: 'python', catalog});
  assert.equal(unavailable.files[0].success, false);
  assert.ok(unavailable.files[0].results.every(row => row.status === 'unobserved'));
});

test('Python 温度样例无需安装第三方包，能发现并运行依赖组件和告警规则的三条测试', python, async () => {
  const root = fileURLToPath(new URL('../examples/quality/python/', import.meta.url));
  const catalog = JSON.parse(readFileSync(path.join(root, 'quality.json')));
  const {components, tests} = await discover({root, adapter: 'python'});
  assert.deepEqual(components.map(row => row.paths[0]), ['alarms.py', 'decoder.py']);
  assert.deepEqual(tests, catalog.cases.map(({file, name}) => ({file, name})));
  const {files, runtime} = await collect({root, adapter: 'python', catalog});
  assert.match(runtime, /^Python 3\./);
  const full=await collect({root,adapter:'python',catalog,wholeFiles:true});
  const report={schemaVersion:1,mode:'project-report',catalog,headSha:catalog.sourceSha,runId:'temperature',
    startedAt:new Date().toISOString(),catalogDigest:'a'.repeat(64),dirty:false,checkoutChanged:false,...full};
  assert.equal(normalizeSnapshot(report).files[0].wholeFile,true);
  full.files[0].wholeFile='true';
  assert.throws(()=>normalizeSnapshot(report));
  full.files[0].wholeFile=true;
  full.files[0].results.pop();
  assert.throws(()=>normalizeSnapshot(report),'整文件回执不能漏掉同文件登记用例');
  assert.equal(files[0].success, true);
  assert.deepEqual(files[0].results.map(row => [row.id, row.status]),
    [['negative', 'pass'], ['invalid', 'pass'], ['threshold', 'pass']]);
});

test('套件按完整名称逐例取证，不能把父测试的同名子例当成套件用例', async t => {
  const root = fixture(t), file = 'tests/suite.test.mjs';
  writeFileSync(path.join(root,file),[
    "import {describe,test} from 'node:test'",
    "describe('alpha',()=>{test('one',()=>{});test.skip('two',()=>{})})",
    "test('beta',async t=>{await t.test('one',()=>{})})",
    "describe('mixed',()=>{test('ok',()=>{});test.skip('later',()=>{});test('bad',()=>{throw Error('bad')})})",
  ].join('\n'));
  const {tests} = await discover({root,adapter:'node'});
  assert.deepEqual(tests.map(x=>x.name),['alpha one','alpha two','beta','mixed ok','mixed later','mixed bad']);
  const catalog = select(file,['alpha one','alpha two','beta','beta one','mixed ok','mixed later','mixed bad']);
  const {files} = runNode(root,catalog);
  assert.equal(files[0].success,false);
  assert.deepEqual(files[0].results.map(x=>x.status),['pass','skip','pass','unobserved','pass','skip','fail']);
});

function runNode(root,catalog,wholeFiles=false) {
  const module = new URL('../scripts/quality/adapters/index.mjs', import.meta.url).href;
  const request = JSON.stringify({root, adapter: 'node', catalog, wholeFiles});
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['-'], {
    input: "import {collect} from " + JSON.stringify(module) + "; console.log(JSON.stringify(await collect(" + request + ")))",
    encoding: 'utf8', env,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
