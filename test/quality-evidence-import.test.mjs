import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readQualityRecords} from '@xieshu-v2/quality-center/records';

test('接口样例与断言试验独立于项目用例，按仓库和运行号隔离冲突并过滤原始数据', async t => {
  const root = fileURLToPath(new URL('../',import.meta.url));
  const dir = mkdtempSync(join(tmpdir(),'quality-verify-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'result.json'), center = join(dir,'center');
  const run = args => execFileSync(process.execPath,args,{cwd:root,encoding:'utf8',stdio:'pipe'});
  const proof = JSON.parse(run(['scripts/quality/verify-response.mjs','--contract','examples/quality/responses/orca-terminal.json',
    '--digest','a5fb3ffddf30c2d1c3ac0ccee2bb57cf7eb1ab032bff820c1854b90026bf27b1',
    '--catalog','scripts/quality/pilots/xieshu-protected.json','--receipt','examples/quality/responses/terminal-fixture.json']));
  writeFileSync(file,JSON.stringify({...proof,rawResponse:'PRIVATE-EXAMPLE'}));
  const publish = () => run(['scripts/quality/cli.mjs','publish','--verification',file,'--directory',center,'--offline']);
  publish();publish();
  const records = await readQualityRecords(center);
  assert.deepEqual(records.verifications.map(r => r.runId),[proof.runId]);
  assert.deepEqual(records.snapshots,[]);
  assert.deepEqual(records.shadows,[]);
  assert.ok(!readFileSync(join(center,'index.html'),'utf8').includes('PRIVATE-EXAMPLE'));
  writeFileSync(file,JSON.stringify({...proof,providerVersion:'changed'}));
  assert.throws(publish,/同一运行/);
  copyFileSync(file,join(center,'duplicate.json'));
  const conflict = await readQualityRecords(center);
  assert.equal(conflict.verifications.length,0);
  assert.equal(conflict.issues.length,2);
});
