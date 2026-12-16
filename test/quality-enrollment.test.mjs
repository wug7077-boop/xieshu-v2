import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,statSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {applyRegistration,verifyRegistrationFiles} from '../scripts/quality/enrollment.mjs';

const example=fileURLToPath(new URL('../examples/quality/python/',import.meta.url));
const entry=fileURLToPath(new URL('../bin/xieshu.mjs',import.meta.url));
const read=file=>JSON.parse(readFileSync(file));
const write=(file,doc)=>writeFileSync(file,JSON.stringify(doc));
const sample=()=>read(join(example,'quality.json'));

test('项目生成器只按文件和完整选择器登记，保留原清单，批次中任何错误都应拒绝',()=>{
  const source=sample();
  const target=source.cases.pop();
  const candidates=[{file:target.file,name:target.name,occurrences:1}];
  const revised=applyRegistration(source,candidates,[target]);
  assert.deepEqual(revised,sample());
  assert.equal(source.cases.length,2);
  for (const patch of [{id:'negative'},{file:'tests/test_else.py'},{name:target.name+'2'},
    {behaviorIds:[]},{behaviorIds:['missing']},{level:'L2'}]) {
    assert.throws(()=>applyRegistration(source,candidates,[{...target,...patch}]));
  }
  assert.throws(()=>applyRegistration(source,[{...candidates[0],occurrences:2}],[target]));
  assert.throws(()=>applyRegistration(source,candidates,[target,{...target,id:'other'}]));
  assert.throws(()=>applyRegistration(source,candidates,[target,{...target,name:'unknown'}]));
  assert.equal(source.cases.length,2);
});

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'enroll-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'temperature');
  cpSync(example,root,{recursive:true});
  const catalog=join(root,'quality.json');
  const base=read(catalog);
  const last=base.cases.pop();
  write(catalog,base);
  const git=(...args)=>execFileSync('git',args,{cwd:root});
  git('init','-q');
  git('add','.');
  git('-c','user.email=test@example.invalid','-c','user.name=Test','commit','-qm','sample');
  const run=(args,status=0)=>{
    const command=spawnSync(process.execPath,[entry,'quality','enroll','--root',root,'--catalog',catalog,...args],{encoding:'utf8'});
    assert.equal(command.status,status,command.stderr+command.stdout);
    return command;
  };
  return {dir,root,catalog,last,base,run,git};
}

test('登记草案保留来源，默认不选，只有显式关联行为的精确目标进入新清单',t=>{
  const {dir,catalog,run,base,last}=fixture(t);
  const draft=join(dir,'draft.json'),review=join(dir,'review.json'),output=join(dir,'new.json');
  const {stdout}=run(['--output',draft]);
  assert.ok(!stdout.includes(last.name));
  if (process.platform !== 'win32') assert.equal(statSync(draft).mode & 0o777,0o600);
  const doc=read(draft);
  assert.equal(doc.repository,base.repository);
  assert.equal(doc.mode,'registration-draft');
  assert.equal(doc.incomplete,false);
  assert.equal(doc.candidates.length,1);
  const [row]=doc.candidates;
  assert.equal(row.name,last.name);
  assert.equal(row.selected,false);
  assert.deepEqual(row.behaviorIds,[]);
  assert.match(row.fileDigest,/^[a-f0-9]{64}$/);
  assert.deepEqual(row.relatedBehaviorIds,['decode.temperature','decode.invalid']);
  run(['--review',draft,'--output',output],2);
  assert.equal(existsSync(output),false);
  Object.assign(row,{selected:true,id:last.id,behaviorIds:last.behaviorIds});
  write(review,doc);
  run(['--review',review,'--output',output]);
  assert.deepEqual(read(output),sample());
  assert.deepEqual(read(catalog),base);
  run(['--review',review,'--output',output],2);
  run(['--review',review,'--output',catalog],2);
  assert.deepEqual(read(catalog),base);
});

test('登记摘要区分测试文件、实际盘点和适配器范围外的文件',t=>{
  const {root,dir,run,git}=fixture(t);
  writeFileSync(join(root,'tests','helper.py'),'# helper\n');
  git('add','tests/helper.py');
  const {testFiles,scannedFiles,unscannedFiles}=JSON.parse(run(['--output',join(dir,'draft.json')]).stdout);
  assert.deepEqual([testFiles,scannedFiles,unscannedFiles],[2,1,1]);
});

test('保存前仅复验选中文件，拒绝盘点后的内容变化、目录和同内容符号链接',t=>{
  const {root,dir,run,last}=fixture(t);
  const draft=join(dir,'draft.json');
  run(['--output',draft]);
  const {candidates}=read(draft);
  candidates.push({file:'tests/test_other.py',fileDigest:'a'.repeat(64)});
  const verify=()=>verifyRegistrationFiles(root,candidates,[last]);
  verify();
  const file=join(root,last.file), original=readFileSync(file);
  writeFileSync(file,'\n# changed after inventory\n',{flag:'a'});
  assert.throws(verify,/测试文件/);
  rmSync(file);
  assert.throws(verify,/测试文件/);
  mkdirSync(file);
  assert.throws(verify,/测试文件/);
  if (process.platform !== 'win32') {
    rmSync(file,{recursive:true});
    const elsewhere=join(dir,'same.py');
    writeFileSync(elsewhere,original);
    symlinkSync(elsewhere,file);
    assert.throws(verify,/测试文件/);
  }
});

test('版本化规则可跨提交重建清单，错仓、缺失、同名及重复登记均拒绝整个批次',t=>{
  const {root,dir,run,last,base,git}=fixture(t);
  const rules=join(dir,'rules.json'),output=join(dir,'live.json');
  const doc={schemaVersion:1,mode:'registration-rules',repository:base.repository,adapter:base.adapter,entries:[last]};
  const args=['--rules',rules,'--output',output];
  for (const change of [{repository:'local/other'},{adapter:'node'},{entries:[last,last]},{mode:'registration-draft'}]) {
    write(rules,{...doc,...change});
    run(args,2);
    assert.ok(!existsSync(output));
  }
  write(rules,doc);
  run([...args,'--review',rules],2);
  run(args);
  assert.deepEqual(read(output),sample());
  rmSync(output);
  const file=join(root,last.file);
  const tests=readFileSync(file,'utf8');
  writeFileSync(file,tests+'\n# unrelated edit\n');
  git('-c','user.email=test@example.invalid','-c','user.name=Test','commit','-am','comment','-q');
  run(args);
  assert.deepEqual(read(output),sample());
  rmSync(output);
  for (const edited of [tests.replace('test_threshold','test_new'), tests+'\n    def test_threshold(self): pass\n']) {
    writeFileSync(file,edited);
    run(args,2);
    assert.ok(!existsSync(output));
  }
});

test('本地草案绑定检出、项目清单和选中的文件，过期草案不得自动登记',t=>{
  const {root,dir,run,catalog,last,base,git}=fixture(t);
  const draft=join(dir,'draft.json'),review=join(dir,'review.json'),output=join(dir,'result.json');
  run(['--output',draft]);
  const doc=read(draft);
  Object.assign(doc.candidates[0],{selected:true,behaviorIds:last.behaviorIds});
  function reject(input=doc) {
    write(review,input);
    run(['--review',review,'--output',output],2);
    assert.equal(existsSync(output),false);
  }
  for (const patch of [{adapter:'node'},{repository:'local/another'},{mode:'registration-rules'},{catalogDigest:'a'.repeat(64)}]) {
    reject({...doc,...patch});
  }
  const testFile=join(root,last.file);
  writeFileSync(testFile,'\n# same names, altered body\n',{flag:'a'});
  reject();
  git('restore',last.file);
  write(catalog,{...base,title:'modified'});
  reject();
  git('restore','quality.json');
  git('-c','user.email=test@example.invalid','-c','user.name=Test','commit','--allow-empty','-qm','new commit');
  reject();
});
