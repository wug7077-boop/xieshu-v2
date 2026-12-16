import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {normalizeSnapshot, normalizeVerification} from '@xieshu-v2/quality-center/records';
import {assessBusinessCheck, businessEvent} from '../scripts/quality/business-experiment.mjs';

const baseline = name => JSON.parse(readFileSync(new URL('../scripts/quality/pilots/' + name + '-business.json',import.meta.url)));
const xieshu = baseline('xieshu'), tunnelBaseline = baseline('tunnel');
const verdict = trial => assessBusinessCheck(trial.caseId === 'preset.concurrent-save' ? tunnelBaseline : xieshu,trial).verdict;

function wake() {
  const row = (runId,status,exitCode,hits,source,test = 'a') => ({
    runId,status,exitCode,hits,testDigest:test.repeat(64),implementationDigest:source.repeat(64),
  });
  return {
    caseId:'wake.disconnect',behaviorId:'sender.reconnect',componentId:'wakegw',
    file:'test/communication-message-wake.test.mjs',
    name:'#309 a mid-cycle terminal loss clears health and defers delivery until recovery',
    control:row('before','passed',0,0,'b'),
    trigger:{...row('duplicate-send','detected',1,1,'c'),
      difference:{actual:['term_replacement','term_replacement'],expected:['term_replacement']}},
    weak:row('weaker-assertion','survived',0,1,'c','d'),
    restored:row('after','passed',0,0,'b'),
  };
}

test('断线恢复的重复投递必须触发原业务断言，放宽断言后才允许变异存活，原样恢复再复跑', () => {
  const {diagnostic,verdict:result} = assessBusinessCheck(xieshu,wake());
  assert.equal(result,'reproduced');
  assert.equal(diagnostic.risk,'high');
  assert.equal(diagnostic.assertionEscaped,true);
  assert.ok(diagnostic.retestIds.includes('wake.disconnect'));
  for (const patch of [
    c => { c.trigger.difference.actual = ['wrong']; },
    c => { c.trigger.status = 'unavailable'; },
    c => { c.trigger.hits = 0; },
    c => { c.trigger.implementationDigest = c.control.implementationDigest; },
    c => { c.weak.implementationDigest = c.control.implementationDigest; },
    c => { c.weak.testDigest = c.control.testDigest; },
    c => { c.restored.testDigest = c.weak.testDigest; },
    c => { c.restored.runId = c.trigger.runId; },
    c => { c.restored.exitCode = 1; },
    c => { delete c.componentId; },
    c => { c.behaviorId = 'sender.expiry'; },
    c => { c.caseId = 'unrelated'; },
    c => { delete c.control; },
  ]) {
    const trial = wake();
    patch(trial);
    assert.notEqual(verdict(trial),'reproduced');
  }
});

test('任务恢复和隧道并发冲突分别核对实际差异，不能互换用例或把未触达当成检出', () => {
  const drain = wake();
  Object.assign(drain,{caseId:'drain.recover.container.contract',behaviorId:'drain.recover.container',
    componentId:'dbMain',file:'test/lifecycle-drain.test.mjs',
    name:'draining container recovers the original intake reservation and rejects a new operation key'});
  drain.trigger.difference = {actual:'Issue 307',expected:'Issue 306'};
  delete drain.weak;
  assert.equal(verdict(drain),'reproduced');
  const tunnel = wake();
  Object.assign(tunnel,{caseId:'preset.concurrent-save',behaviorId:'preset.concurrent',componentId:'environment',
    file:'test/environment-editor.test.js',name:'预设编辑保持源快照，连续保存和复制按修订约束'});
  assert.notEqual(verdict(tunnel),'reproduced');
  tunnel.trigger.difference = {actual:400,expected:409};
  assert.equal(verdict(tunnel),'reproduced');
  // The same test also verifies persistence. A conflict-code mutation says
  // nothing about restart behavior even though both requirements list it.
  const unrelated = assessBusinessCheck(tunnelBaseline,{...tunnel,behaviorId:'preset.persist'});
  assert.notEqual(unrelated.verdict,'reproduced');
  assert.equal(unrelated.diagnostic.risk,'unknown');
  tunnel.weak.hits = 0;
  assert.equal(verdict(tunnel),'mismatch');
  tunnel.weak.status = 'unavailable';
  assert.equal(verdict(tunnel),'unavailable');
});

test('运行器退出 1 只有唯一目标事件给出精确断言差异才是命中，基础设施错误不得算成业务检出', () => {
  const event = {
    name:'#309 a mid-cycle terminal loss clears health and defers delivery until recovery',
    file:'test/communication-message-wake.test.mjs',nesting:0,kind:'test',status:'fail',
    reason:{code:'ERR_ASSERTION',operator:'deepStrictEqual',...wake().trigger.difference},
  };
  const receipt = {summary:{success:false,counts:{tests:1}},events:[event]};
  assert.deepEqual(businessEvent('wake.disconnect',receipt,1,1),
    {status:'detected',difference:wake().trigger.difference});
  for (const patch of [
    row => { row.events[0].file = 'test/irrelevant.test.mjs'; },
    row => { row.events[0].reason.code = 'ERR_MODULE_NOT_FOUND'; },
    row => { row.events[0].reason.actual = ['different']; },
    row => { row.events.push(event); },
    row => { row.environmentError = 'SyntaxError'; },
    row => { row.summary.success = true; },
    row => { delete row.summary.success; },
    row => { row.events[0].status = 'skip'; },
  ]) {
    const item = structuredClone(receipt);
    patch(item);
    assert.equal(businessEvent('wake.disconnect',item,1,1).status,'unavailable');
  }
  assert.equal(businessEvent('wake.disconnect',receipt,1,0).status,'unavailable');
});

test('归档依赖不可用时保留诊断并清理临时目录，诊断不能作为正式测试结果导入', t => {
  const dir = mkdtempSync(join(tmpdir(),'quality-no-git-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const cli = fileURLToPath(new URL('../scripts/quality/business-experiment.mjs',import.meta.url));
  const call = args => spawnSync(process.execPath,[cli,...args],{
    env:{PATH:dir,HOME:dir,TMPDIR:dir},cwd:dir,encoding:'utf8',
  });
  assert.equal(call([]).status,2);
  const result = call(['--tunnel-root',dir]);
  assert.equal(result.status,2,result.stderr);
  const diagnostic = JSON.parse(result.stdout);
  assert.equal(diagnostic.mode,'business-experiment');
  assert.equal(diagnostic.verdict,'unavailable');
  assert.deepEqual(diagnostic.projects.map(row => [row.unavailableAt,row.checks]),[['checkout',[]],['checkout',[]]]);
  assert.deepEqual(readdirSync(dir),[]);
  assert.throws(() => normalizeSnapshot(diagnostic));
  assert.throws(() => normalizeVerification(diagnostic));
});
