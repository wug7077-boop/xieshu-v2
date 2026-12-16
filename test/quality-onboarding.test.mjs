import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeSnapshot, readQualityRecords } from '@xieshu-v2/quality-center/records';
import { regressionPlan } from '@xieshu-v2/quality-center/impact';

const python = new URL('../examples/quality/python/', import.meta.url);
const cli = fileURLToPath(new URL('../scripts/quality/cli.mjs', import.meta.url));
const launcher = fileURLToPath(new URL('../bin/xieshu.mjs', import.meta.url));
const read = file => JSON.parse(readFileSync(file));
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'quality-cli-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const root = path.join(dir, 'temperature');
  cpSync(python, root, {recursive: true});
  const env = {PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1'};
  const git = (...args) => execFileSync('git', args, {cwd: root, env});
  writeFileSync(path.join(root, '.gitignore'), '.xieshu/\n');
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.email=trial@example.invalid', '-c', 'user.name=Trial', 'commit', '-qm', 'init');
  const run = (args, status = 0, entry = cli) => {
    const result = spawnSync(process.execPath, [entry, ...args], {cwd: root, env, encoding: 'utf8'});
    assert.equal(result.status, status, args.join(' ') + '\n' + result.stderr + result.stdout);
    return result.stdout;
  };
  return {root, dir, run, git};
}

test('quality 命令从调用仓初始化，配置与报告均不覆盖，拒绝默认目录符号链接、错仓和执行空目录', t => {
  const {root, dir, run, git} = fixture(t);
  assert.equal(JSON.parse(run(['quality','--version'], 0, launcher)).schemaVersion, 1);
  symlinkSync(dir, path.join(root, '.xieshu'));
  run(['init'], 2);
  rmSync(path.join(root, '.xieshu'));
  const result = JSON.parse(run(['quality','init'], 0, launcher));
  assert.equal(result.repository, 'local/temperature');
  assert.equal(result.file, path.join(root, '.xieshu/quality/project.json'));
  run(['init'], 2);
  assert.equal(JSON.parse(run(['doctor'], 1)).cases, 0);
  run(['collect'], 2);
  git('remote','add','origin','https://github.com/another/repo.git');
  run(['doctor'], 2);
  run(['publish','--root',dir], 2);
  run(['init','--adapter','shell','--catalog','other.json'], 2);
});

test('Python 实测、发布、回读、变更和复测建议端到端共用一份证据', {
  skip: spawnSync('python3',['--version']).status !== 0 && '需要 python3',
}, async t => {
  const {root, dir, run, git} = fixture(t);
  const old = path.join(dir, 'old.json'), next = path.join(dir, 'next.json');
  const store = path.join(dir, 'center');
  const discovered = JSON.parse(run(['discover']));
  assert.equal(discovered.tests.length, 3);
  assert.deepEqual(discovered.dependencies[0].componentIds, []);
  run(['init','--template','quality.json']);
  assert.equal(JSON.parse(run(['doctor'])).unmapped.length, 0);
  const first = JSON.parse(run(['collect','--output',old]));
  assert.equal(first.passed, 3);
  assert.equal(first.kind, 'development');
  assert.equal(read(old).round.kind, 'development');
  assert.equal(read(old).round.branch, git('branch','--show-current').toString().trim());
  for (const kind of ['experiment','pr']) {
    const trial = JSON.parse(run(['collect','--round',kind]));
    assert.equal(trial.round.kind,kind);
    assert.equal(trial.summary.kind,kind);
  }
  for (const kind of ['all','legacy','mainline','__proto__']) run(['collect','--round',kind],2);
  run(['collect','--output',old], 2);
  for (let n = 0; n < 2; n++) run(['publish','--directory',store,'--report',old,'--offline']);
  const data = await readQualityRecords(store);
  assert.equal(data.snapshots.length, 1);
  assert.deepEqual(data.issues, []);
  const current = data.snapshots[0];
  assert.equal(current.catalog.components[0].attributes.unit, '°C');
  assert.equal(current.dependencies[0].ecosystem, 'pypi');
  assert.match(current.runtime, /Python/);
  assert.equal(current.runId, first.runId);
  assert.equal(current.catalog.sourceSha, current.headSha);
  writeFileSync(path.join(root, 'requirements.txt'), 'ujson==5.11.0\n');
  git('add', '.');
  git('-c', 'user.email=trial@example.invalid', '-c', 'user.name=Trial', 'commit', '-qm', 'upgrade');
  run(['collect','--output',next]);
  const plan = JSON.parse(run(['impact','--directory',store,'--report',next]));
  assert.equal(plan.previousRunId, first.runId);
  assert.deepEqual(plan.componentIds, ['decoder','alarms']);
  assert.deepEqual(plan.caseIds, ['negative','invalid','threshold']);
  assert.deepEqual(plan.unknown, []);
  run(['impact','--report',next,'--dependency','npm/ujson'], 2);
  run(['impact','--report',next,'--component','unknown'], 2);
  assert.equal(read(next).dependencies[0].version, null);
  assert.equal(read(next).dependencies[0].declared, '==5.11.0');
  writeFileSync(path.join(root, 'requirements.txt'), '');
  git('add','.');
  git('-c', 'user.email=trial@example.invalid', '-c', 'user.name=Trial', 'commit', '-qm', 'remove');
  const removed = JSON.parse(run(['collect'], 1));
  assert.deepEqual(removed.dependencies, []);
  assert.deepEqual(removed.summary.unresolvedDependencies, ['ujson']);
  assert.equal(regressionPlan(removed, read(next)).caseIds.length, 3);
});

function sample() {
  const catalog = read(new URL('quality.json', python));
  return normalizeSnapshot({schemaVersion: 1, mode: 'project-report', runId: 'first', headSha: 'a'.repeat(40),
    dirty: false, checkoutChanged: false, startedAt: '2026-12-12T01:00:00.000Z', node: 'v24', catalogDigest: 'b'.repeat(64),
    catalog, files: [{file: catalog.cases[0].file, success: true,
      results: catalog.cases.map(({id}) => ({id, status: 'pass'}))}]});
}

test('统一报告隔离非法路径、未知引用和对象属性，允许其他语言通过只读协议报告 L3', () => {
  for (const change of [
    c => c.components[0].dependsOn = ['missing'], c => c.components[0].dependsOn = ['decoder'],
    c => c.components[0].paths = ['../leak.py'], c => c.components[0].attributes = {config:{token:'private'}},
    c => c.cases[0].file = 'tests/../other.py', c => c.components[0].type = ['invalid'],
  ]) {
    const data = sample();
    change(data.catalog);
    assert.throws(() => normalizeSnapshot(data));
  }
  const data = sample();
  data.dependencies.push({...data.dependencies[0], version: '6.0.0'});
  assert.throws(() => normalizeSnapshot(data), /Duplicate dependency/);
  data.dependencies.pop();
  data.dependencies[0].componentIds = ['unknown'];
  assert.throws(() => normalizeSnapshot(data));
  data.dependencies = [];
  delete data.node;
  data.runtime = 'JVM';
  data.catalog.cases[0].file = 'src/test/java/Example.java';
  data.catalog.cases[0].level = 'L3';
  data.files = [];
  data.catalog.components[0].private = 'private';
  assert.equal(normalizeSnapshot(data).catalog.components[0].private, undefined);
});

test('循环关系、跨组件共用例、移除保护、声明无使用方和首次取证按不同原因处理', () => {
  const previous = sample(), current = sample();
  current.catalog.components[0].dependsOn = ['alarms'];
  current.catalog.cases[0].behaviorIds.push('alarm.threshold');
  current.catalog.cases.splice(1,1);
  current.dependencies[0].version = '2.0.0';
  current.dependencies.push({...current.dependencies[0], name:'unmapped', componentIds:[]});
  const plan = regressionPlan(current, previous);
  assert.equal(plan.componentIds.length, 2);
  assert.deepEqual(plan.caseIds, ['negative','threshold']);
  assert.deepEqual(plan.unmapped, ['decode.invalid']);
  assert.ok(plan.unknown.some(item => item.includes('unmapped')));
  assert.ok(plan.unknown.some(item => item.includes('invalid')));
  assert.ok(regressionPlan(previous).unknown.some(item => item.includes('首次')));
  assert.throws(() => regressionPlan(current,{...previous,catalog:{...previous.catalog,repository:'another/repo'}}));
});

test('组合模板从扫描建议到显式登记，巡检、采集、接口复测和项目总览共用本地回执', t => {
  const {root,dir,run,git} = fixture(t);
  const plan = JSON.parse(run(['discover']));
  assert.ok(plan.plan.templates.includes('python'));
  assert.ok(plan.plan.sources.includes('decoder.py'));
  run(['init','--templates','module,misspelled'],2);
  run(['init','--template','quality.json','--templates','python,module,api']);
  const file = path.join(root,'.xieshu/quality/project.json');
  const data = read(file);
  assert.deepEqual(data.quality.templates,['python','module','api']);
  const doctor = JSON.parse(run(['doctor'],1));
  assert.ok(doctor.audit.findings.some(row => row.id === 'empty.contracts'));
  Object.assign(data.quality,{rules:['quality.json'],baseline:'quality.json',framework:'unittest',runtime:'Python 3'});
  for (const c of data.components) c.responsibility = c.title;
  data.contracts = [{id:'wire',paths:['decoder.py'],providerId:'decoder',consumers:[{componentId:'alarms'}]}];
  data.behaviors[0].interfaces.push('wire');
  data.behaviors[2].interfaces.push('wire');
  data.assemblies = [{id:'fixture',host:'test',profile:'dev',componentIds:['alarms','decoder'],paths:['alarms.py']}];
  writeFileSync(file,JSON.stringify(data));
  const receipt = path.join(dir,'host.json');
  const proof = {assemblyId:'fixture',host:'test',profile:'dev',componentId:'alarms',status:'loaded',
    repository:data.repository,headSha:git('rev-parse','HEAD').toString().trim(),evidence:'receipt.json',observedAt:new Date().toISOString()};
  writeFileSync(receipt,JSON.stringify([proof,{...proof,componentId:'decoder'}]));
  const output = path.join(dir,'run.json'), directory = path.join(dir,'reports');
  const args = ['collect','--observations',receipt,'--output',output];
  assert.equal(JSON.parse(run(args)).passed,3);
  assert.ok(read(output).governance.tracked.find(row => row.path === 'decoder.py'));
  const impact = JSON.parse(run(['impact','--report',output,'--contract','wire','--directory',directory]));
  assert.deepEqual(impact.caseIds,['negative','invalid','threshold']);
  run(['publish','--report',output,'--directory',directory,'--offline']);
  const primary = JSON.parse(run(['overview','--directory',directory]));
  assert.equal(primary.kind,'mainline');
  assert.deepEqual(primary.projects,[]);
  assert.equal(primary.missing[0].status,'local');
  const result = JSON.parse(run(['overview','--kind','development','--directory',directory]));
  assert.equal(result.projects[0].repository,data.repository);
  assert.equal(result.projects[0].audit.assemblies[0].members[0].status,'loaded');
  assert.equal(result.projects[0].audit.findings.length,0);
  assert.doesNotMatch(readFileSync(path.join(directory,'index.html'),'utf8'), /from '\.\//);
  writeFileSync(receipt,JSON.stringify([{...proof,headSha:'0'.repeat(40)}]));
  run(['collect','--observations',receipt],2);
});

test('混合层级只本地执行 L0 和 L1，L2 与 L3 单独待取证，CI 分片拒绝不完整计划', {
  skip: spawnSync('python3',['--version']).status !== 0 && '需要 python3',
}, t => {
  const {root,run,git,dir} = fixture(t);
  const catalog = read(path.join(root,'quality.json'));
  catalog.cases[0].level = 'L0';
  const event = path.join(dir,'external-ran');
  writeFileSync(path.join(root,'tests/test_external.py'),
    "from pathlib import Path\nPath("+JSON.stringify(event)+").touch()\n");
  catalog.cases.push({...catalog.cases[0],id:'packed',level:'L2',file:'tests/test_external.py',name:'Network.test_remote'},
    {...catalog.cases[2],id:'hardware',level:'L3',file:'tests/test_external.py',name:'Hardware.test_live'});
  writeFileSync(path.join(root,'quality.json'),JSON.stringify(catalog));
  git('add','.');
  git('-c','user.email=trial@example.invalid','-c','user.name=Trial','commit','-qm','mixed');
  run(['init','--template','quality.json','--templates','python']);
  const expected = {localIds:['negative','invalid','threshold'], externalIds:['packed','hardware'],
    byLevel:{L0:['negative'],L1:['invalid','threshold'],L2:['packed'],L3:['hardware']}};
  const doctor = JSON.parse(run(['doctor'],1));
  assert.deepEqual(doctor.execution,expected);
  assert.deepEqual(doctor.missing,[]);
  const report = JSON.parse(run(['collect'],1));
  assert.deepEqual(report.summary.execution,expected);
  assert.equal(report.summary.requested,5);
  assert.equal(report.summary.passed,3);
  assert.equal(report.summary.needsReview,true);
  assert.deepEqual(normalizeSnapshot(report).catalog.cases,catalog.cases);
  assert.deepEqual(report.files.flatMap(f => f.results.map(r=>r.id)),expected.localIds);
  assert.throws(()=>readFileSync(event),{code:'ENOENT'});
  run(['ci-plan','--catalog','quality.json','--repository','local/temperature','--head',report.headSha,
    '--trigger','pull_request','--run','trial','--runtime',report.runtime],2);
  const file=path.join(dir,'edit.json');
  const check = cases => writeFileSync(file,JSON.stringify({...catalog,cases}));
  check(catalog.cases.slice(-2));
  const external = JSON.parse(run(['collect','--catalog',file],1));
  assert.deepEqual(external.files,[]);
  assert.equal(external.summary.passed,0);
  assert.throws(()=>readFileSync(event),{code:'ENOENT'});
  for (const patch of [{file:'../outside.py'}, {level:'L4'}, {level:'L1',name:'not-a-valid-python-test'}]) {
    check([...catalog.cases.slice(0,-1),{...catalog.cases.at(-1),...patch}]);
    run(['collect','--catalog',file],2);
  }
});
