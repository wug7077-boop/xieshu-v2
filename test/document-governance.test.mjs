import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readDocumentGovernance, applyDocumentGovernance } from '../src/control/document-governance.mjs';
import { issueCard } from '../src/domain/issue-card.mjs';
import { parseGovernanceLayout } from '../src/domain/document-governance.mjs';

const repository = 'example/delivery';
const project = {repositoryId:17,state:'active',
  profile:{repository,baseBranch:'main',workflow:'ci.yml',job:'candidate-test',allowedPaths:['README.md']}};
const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trimEnd();

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(),'xieshu-governance-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo = path.join(root,'repo');
  await mkdir(repo);
  git(repo,'init','-b','main');
  git(repo,'config','user.name','Governance test');
  git(repo,'config','user.email','governance@example.invalid');
  git(repo,'remote','add','origin','https://github.com/'+repository+'.git');
  async function file(name,text) {
    const pathname=path.join(repo,name);
    await mkdir(path.dirname(pathname),{recursive:true});
    await writeFile(pathname,text);
  }
  async function request(owner,endpoint) {
    assert.equal(owner,repository);
    const base=git(repo,'rev-parse','main');
    if (!endpoint) return {id:17,full_name:repository};
    if (endpoint==='git/ref/heads/main') return {ref:'refs/heads/main',object:{type:'commit',sha:base}};
    if (endpoint==='git/trees/'+base+'?recursive=1') {
      const list=git(repo,'ls-tree','-rt',base).split('\n').filter(Boolean).map(line=>{
        const [,mode,type,sha,path]=/^(\S+) (\S+) (\S+)\t(.+)$/.exec(line);
        return {mode,type,sha,path};
      });
      return {truncated:false,tree:list};
    }
    const match=/^contents\/(.+)\?ref=([a-f0-9]{40})$/.exec(endpoint);
    assert.ok(match,endpoint);
    const name=match[1].split('/').map(decodeURIComponent).join('/');
    const object=match[2]+':'+name;
    const content=execFileSync('git',['show',object],{cwd:repo}).toString('base64');
    return {type:'file',encoding:'base64',content,sha:git(repo,'rev-parse',object)};
  }
  function commit() {
    git(repo,'add','.');
    git(repo,'commit','-m','Fixture change');
  }
  return {root,repo,file,commit,options:{request}};
}

test('governance preview preserves project paths and applies a checked scaffold to a separate clean branch', async t=>{
  const {root,repo,file,commit,options}=await fixture(t);
  await file('AGENTS.md','# 原有指令\n\n保留现有测试约定。');
  await file('docs/local-rules.md','# 原有规则\n');
  await file('notes/design/accepted.md','# 已接受方案\n');
  await file('notes/evidence.md','# 其他管理资料\n');
  await file('notes/decisions/01.md','# 已接受的长期决策\n');
  await file('docs/agents/governance.json',JSON.stringify({rules:'docs/local-rules.md',plans:'notes/design',extra:['notes/evidence.md','notes/decisions']}));
  commit();
  const {report}=await readDocumentGovernance(project,options);
  assert.ok(report.resources.some(entry=>entry.path==='docs/local-rules.md'&&entry.preview.includes('原有规则')));
  assert.ok(report.resources.some(entry=>entry.path==='notes/design'&&entry.entries.includes('notes/design/accepted.md')));
  assert.ok(report.resources.some(entry=>entry.path==='notes/evidence.md'));
  assert.ok(report.resources.some(entry=>entry.path==='notes/decisions' && entry.entries.includes('notes/decisions/01.md')));
  assert.ok(!report.changes.some(change=>change.path==='GOVERNANCE.md' || change.path.startsWith('notes/design/')));
  const guide=report.changes.find(change=>change.path==='docs/agents/issue-tracker.md').preview;
  assert.ok(guide.includes('/to-spec') && guide.includes('$mattpocock-skills:implement-spec'));
  await assert.rejects(applyDocumentGovernance(project,repo,report.id,options),/干净独立分支/);
  const checkout=path.join(root,'scaffold');
  git(repo,'worktree','add','-b','governance',checkout,'main');
  await assert.rejects(applyDocumentGovernance(project,checkout,'0'.repeat(64),options),/重新预览/);
  const applied=await applyDocumentGovernance(project,checkout,report.id,options);
  assert.deepEqual(applied.applied,report.changes.map(row=>row.path));
  assert.equal(git(repo,'status','--porcelain'),'');
  const entry=await readFile(path.join(checkout,'AGENTS.md'),'utf8');
  assert.ok(entry.startsWith('# 原有指令\n\n保留现有测试约定。\n') && entry.includes('](notes/design)'));
  const template=await readFile(path.join(checkout,'.github/ISSUE_TEMPLATE/delivery.md'),'utf8');
  const body=template.replace(/^(## .+)$/gm,'$1\n测试字段');
  assert.ok(issueCard(repository,1,{title:'测试规格',body}).scope);
  await assert.rejects(applyDocumentGovernance(project,checkout,report.id,options),/干净独立分支/);
  git(checkout,'add','.');
  git(checkout,'commit','-m','Accept scaffold');
  git(repo,'merge','--ff-only','governance');
  const after=(await readDocumentGovernance(project,options)).report;
  assert.deepEqual(after.changes,[]);
  assert.ok(after.checks.every(check=>check.status==='ready'));
  assert.ok(after.resources.some(entry=>entry.path==='docs/research'&&entry.kind==='directory'));
});

test('existing nonstandard templates are visible for review and unsafe mappings are rejected', async t=>{
  const {file,commit,options}=await fixture(t);
  await file('.github/ISSUE_TEMPLATE/legacy.md','---\nname: Existing\nabout: Existing\n---\n## 自定义需求\n');
  await file('docs/agents/issue-tracker.md','# 既有工单约定\n\n正式方案须使用 /to-spec。\n');
  commit();
  const {report,patch}=await readDocumentGovernance(project,options);
  assert.equal(report.checks.find(check=>check.name==='GitHub Issue 模板').status,'review');
  assert.equal(report.checks.find(check=>check.name==='Matt 方案要求').status,'missing');
  const guide=report.changes.find(change=>change.path==='docs/agents/issue-tracker.md');
  assert.equal(guide.action,'append');
  assert.ok(guide.preview.includes('$mattpocock-skills:implement-spec'));
  assert.ok(patch.includes('+正式方案须使用 /to-spec。'));
  assert.ok(report.resources.some(entry=>entry.path.endsWith('legacy.md')&&entry.preview.includes('自定义需求')));
  assert.ok(!report.changes.some(change=>change.path.startsWith('.github/ISSUE_TEMPLATE/')));
  assert.throws(()=>parseGovernanceLayout('{"research":"../outside"}'),/仓库内路径/);
  assert.throws(()=>parseGovernanceLayout('{"plans":".github/workflows/other"}'),/仓库内路径/);
});
