import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateComparison } from '../scripts/quality/replay-fix.mjs';

const fixture = {
  file: 'test/drain.test.mjs', base: 'a'.repeat(40), fix: 'b'.repeat(40), testDigest: 'c'.repeat(64),
  cases: [
    {id: 'recover', name: 'resume original', failure: {status: 409, message: 'draining', duringReservation: true}},
    {id: 'reject', name: 'block new'},
  ],
};

function judge(change = () => {}) {
  const run = (runId, revision) => ({
    runId, revision, testSource: fixture.fix, testDigest: fixture.testDigest, installedLockDigest: 'd'.repeat(64),
    exitCode: 0, summary: {success: true}, events: ['resume original', 'block new'].map(name =>
      ({file: fixture.file, name, status: 'pass', kind: 'test', nesting: 0})),
  });
  const before = run('A', fixture.base);
  const after = run('B', fixture.fix);
  before.exitCode = 1;
  before.summary.success = false;
  before.events[0].status = 'fail';
  before.events[0].reason = {status: 409, message: 'draining', duringReservation: true};
  change(before, after);
  return evaluateComparison(fixture, before, after).map(row => row.verdict);
}

test('反例必须命中预期失败位置和原因，修复后通过，原有相邻保护必须持续通过', () => {
  assert.deepEqual(judge(), ['reproduced', 'preserved']);
  for (const reason of [{status: 400}, {message: 'wrong gate'}, {duringReservation: false}]) {
    assert.equal(judge(before => Object.assign(before.events[0].reason, reason))[0], 'wrong-reason');
  }
  assert.equal(judge(before => {
    before.events[0].status = 'pass';
    before.exitCode = 0;
    before.summary.success = true;
  })[0], 'not-reproduced');
  assert.deepEqual(judge(before => { before.events[1].status = 'fail'; }), ['reproduced', 'neighbor-failed']);
  assert.deepEqual(judge((before, after) => {
    after.events[0].status = 'fail';
    after.exitCode = 1;
    after.summary.success = false;
  }), ['fix-failed', 'preserved']);
});

test('运行中断、环境更换、缺依赖、缺事件、重名和跳过均不能作为复现证据', () => {
  assert.equal(judge(before => { before.exitCode = null; })[0], 'environment-error');
  assert.equal(judge(before => { before.installedLockDigest = 'other'; })[0], 'environment-error');
  assert.equal(judge(before => { before.events[0].reason = {code: 'ERR_MODULE_NOT_FOUND'}; })[0], 'environment-error');
  assert.equal(judge((before, after) => { after.events.shift(); })[0], 'unobserved');
  assert.equal(judge(before => { before.events[0].file = 'test/other.test.mjs'; })[0], 'unobserved');
  assert.equal(judge(before => { before.events.push(before.events[0]); })[0], 'ambiguous');
  assert.equal(judge((before, after) => { after.events[0].status = 'skip'; })[0], 'incomplete');
});

test('拒绝替换断言、错版本和将一轮结果复制到另一轮', () => {
  for (const change of [
    before => { before.testSource = fixture.base; },
    before => { before.revision = fixture.fix; },
    (before, after) => { after.testDigest = 'unreviewed'; },
    (before, after) => { before.testDigest = after.testDigest = 'unreviewed'; },
    (before, after) => { after.runId = before.runId; },
  ]) assert.deepEqual(judge(change), ['source-unavailable', 'source-unavailable']);
});

test('隧道多路反馈故障只认可指定停止命令断言，报错、接收成功或其他命令都不能替代',async()=>{
  const {tunnelComparison:group}=await import('../scripts/quality/replay-fix.mjs');
  assert.equal(group.defect,'5ba3141');
  assert.equal(group.fix,'5ba31418577c127dba9047e6bad72686634b522e');
  const expected={code:'ERR_ASSERTION',line:3932,operator:'strictEqual',actual:false,expected:true,command:'F / stop'};
  const record=(revision,exitCode)=>({runId:revision,revision,exitCode,summary:{success:!exitCode},
    installedLockDigest:'d'.repeat(64),testSource:group.fix,testDigest:group.testDigest,
    events:[{file:group.file,name:group.cases[0].name,kind:'test',nesting:0,status:exitCode?'fail':'pass',reason:expected}]});
  const before=record(group.base,1), after=record(group.fix,0);
  const check=()=>evaluateComparison(group,before,after)[0];
  assert.equal(check().id,'opcua.feedback-command');
  assert.equal(check().verdict,'reproduced');
  before.events[0].reason={...expected,command:'monitor / stop'};
  assert.equal(check().verdict,'wrong-reason');
  assert.equal(evaluateComparison(group,record(group.base,0),after)[0].verdict,'not-reproduced');
  before.environmentError='build-error';
  assert.equal(check().verdict,'environment-error');
});

test('历史回放从断言首行核对原始命令名，忽略运行器追加的差异正文',async()=>{
  const {default:reporter}=await import('../scripts/quality/replay-fix.mjs');
  for (const message of ['F / stop','F / stop now','G / stop']) {
    const cause=new assert.AssertionError({actual:false,expected:true,operator:'strictEqual',message});
    cause.stack+='\n    at command (/tmp/archive/test/device-runtime.test.js:3932:12)';
    const [raw]=await Array.fromAsync(reporter([{type:'test:fail',data:{file:'test/device-runtime.test.js',
      name:'check',details:{error:{cause},type:'test'}}}]));
    const {reason}=JSON.parse(raw).events[0];
    assert.equal(reason.command,message==='F / stop' ? message : 'other');
    assert.equal(reason.line,3932);
  }
});

test('历史归档仅借用显式同仓检出的外部依赖，工作区包始终指向被测历史版本', async t => {
  const {execFileSync} = await import('node:child_process');
  const {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {archiveModules,linkArchiveModules} = await import('../scripts/quality/archive-dependencies.mjs');
  const home = mkdtempSync(join(tmpdir(),'quality-archive-dependencies-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const source = join(home,'source');
  const installed = join(source,'node_modules');
  const archive = join(home,'archive');
  const git = (...args) => execFileSync('git',args,{cwd:source,stdio:'pipe',
    env:{PATH:process.env.PATH,HOME:home,GIT_CONFIG_NOSYSTEM:'1'}});
  mkdirSync(join(installed,'external'),{recursive:true});
  mkdirSync(join(installed,'@xieshu-v2','sample'),{recursive:true});
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','fixture');
  assert.throws(() => archiveModules(home,source),/可信的协枢仓库/);
  git('remote','add','origin','https://github.com/wug7077-boop/xieshu-v2.git');
  assert.equal(archiveModules(home,source),installed);
  assert.equal(archiveModules(home),join(home,'node_modules'));
  for (const [folder,name] of [['packages/sample','sample'],['src/domain','domain']]) {
    const dir = join(archive,folder);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'package.json'),JSON.stringify({name:'@xieshu-v2/'+name}));
  }
  linkArchiveModules(archive,installed);
  const modules = join(archive,'node_modules');
  assert.equal(realpathSync(join(modules,'external')),join(installed,'external'));
  assert.equal(realpathSync(join(modules,'@xieshu-v2','sample')),join(archive,'packages/sample'));
  assert.equal(realpathSync(join(modules,'@xieshu-v2','domain')),join(archive,'src/domain'));
  rmSync(installed,{recursive:true});
  symlinkSync(modules,installed,'dir');
  assert.throws(() => archiveModules(home,source),/软链接/);
});
