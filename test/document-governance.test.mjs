import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readDocumentGovernance, applyDocumentGovernance, readLocalDocumentGovernance, readRecentGovernanceCommits } from '../src/control/document-governance.mjs';
import { projectDocumentInjectionStatus } from '../src/domain/document-governance.mjs';
import { governanceTask } from '../src/control/governance-dispatch.mjs';
import { governanceActivities } from '../src/control/governance-activities.mjs';
import { issueCard } from '../src/domain/issue-card.mjs';

const repository = 'example/delivery';
const project = {repositoryId:17,state:'active',
  profile:{repository,baseBranch:'main',workflow:'ci.yml',job:'candidate-test',allowedPaths:['README.md']}};
const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trimEnd();

test('the rules document maintains the shared governance block and legacy rules asset is removed', async () => {
  const source = await readFile(new URL('../docs/document-governance.md', import.meta.url), 'utf8');
  assert.match(source, /^<!-- xieshu:governance:start -->$[\s\S]+^<!-- xieshu:governance:end -->$/m);
  await assert.rejects(
    access(new URL('../packages/document-governance/client/governance-rules.txt', import.meta.url)),
    { code: 'ENOENT' },
  );
});

test('a shared topic layout update is proposed even when the older fixed directories already exist', async t=>{
  const {repo,file,commit,options}=await fixture(t);
  const rules='docs/document-governance.md';
  const guide='docs/agents/issue-tracker.md';
  await file('README.md','# 项目\n');
  await file(rules,[
    '# 项目治理','', '## 固定目录','', '- .scratch · 本地 tracker','',
    '每个项目使用一个 tracker。GitHub 项目把方案、任务票和 Wayfinder 地图存入 Issue；本地 Markdown 项目把任务资料随仓库提交到 .scratch/。','',
    '## 本项目约定','', '观察结果由原记录回查。','',
  ].join('\n'));
  await file(guide,[
    '# Issue tracker: GitHub','', '- 正式方案须使用 /to-spec 和 implement-spec。',
    '- 短方案写在 Issue 的 Solution 段。独立方案放 docs/explanation/design/，从 Issue 的 Design Document 段引用本仓文件的完整提交永久链接。','',
  ].join('\n'));
  commit();
  const {report}=await readDocumentGovernance(project,options);
  for (const path of [rules,guide]) {
    const change=report.changes.find(change=>change.path===path);
    assert.equal(change?.action,'update',path);
    assert.ok(change.preview.includes('.scratch/<feature-slug>/spec.md'),path);
    assert.ok(report.dispatchPaths.includes(path),path);
    await file(path,change.preview);
  }
  const migrated=await readFile(path.join(repo,rules),'utf8');
  assert.match(migrated,/观察结果由原记录回查。/);
  assert.doesNotMatch(await readFile(path.join(repo,guide),'utf8'),/docs\/explanation\/design/);
  commit();
  const after=(await readDocumentGovernance(project,options)).report;
  assert.ok(after.changes.every(change=>![rules,guide].includes(change.path)));
  assert.ok(after.changes.every(change=>!change.path.startsWith('.scratch/')));
});

test('upgrading an unmarked 22a83bd governance document retires legacy directory and /to-spec boilerplate without duplication', async t=>{
  const {root,repo,file,commit,options}=await fixture(t);
  const rules='docs/document-governance.md';
  await file('README.md','# 项目\n');
  await file(rules,[
    '# 文档治理','',
    '本页是项目资料落点总图。职责变化时更新本页和引用入口。','',
    '从 [AGENTS.md](../AGENTS.md) 和 [README.md](../README.md) 进入。任务资料按 [工单及方案约定](agents/issue-tracker.md) 管理，执行按 [任务卡要求](agents/task-card.md) 留证。','',
    '## 固定目录','',
    '- AGENTS.md · Agent 入口',
    '- README.md · 项目目标、边界与用法',
    '- GLOSSARY.md · 领域术语',
    '- .out-of-scope · 明确拒绝的提案',
    '- docs/agents · 技能与交付规则',
    '- docs/agents/issue-tracker.md · 工单、方案与 Matt 技能',
    '- docs/agents/task-card.md · 任务卡要求',
    '- docs/agents/triage-labels.md · 分诊标签',
    '- docs/agents/domain.md · 术语与 ADR 约定',
    '- docs/adr · 长期决策',
    '- docs/tutorials · 教程',
    '- docs/how-to · 操作指南',
    '- docs/reference · 接口、约束与登记',
    '- docs/explanation · 解释与设计取舍',
    '- docs/explanation/design · 独立方案',
    '- docs/explanation/research · 跨任务调研',
    '- docs/history · 历史归档',
    '- docs/other · 其他文档',
    '- .github/ISSUE_TEMPLATE · GitHub Issue 模板',
    '- .scratch · 主题草稿或本地 Markdown tracker','',
    '每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：','',
    '- **GitHub tracker。** `/to-spec` 把已确认的规格发布到 GitHub Issue。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。',
    '- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。','',
    '固定文档目录随改造建立，文档按实际需要写入。已有文档迁到对应固定目录，其余迁入 docs/other/。更新所有可变引用，保留固定提交的历史证据。','',
    '先更新资料的主记录，再更新链接。历史结档记录提交、PR、检查及必要的 Temporal Run 和事件号。生成文件与生成命令一起迁移。','',
    '## 本项目细则','',
    '本项目观察记录放原工单。','',
  ].join('\n'));
  commit();
  const {report}=await readDocumentGovernance(project,options);
  assert.equal(report.blocked,false);
  const checkout=path.join(root,'upgrade');
  git(repo,'worktree','add','-b','governance-upgrade',checkout,'main');
  await applyDocumentGovernance(project,checkout,report.id,options);
  const upgraded=await readFile(path.join(checkout,rules),'utf8');
  assert.equal((upgraded.match(/^## 固定目录$/gm) ?? []).length,1);
  assert.ok(!upgraded.includes('工单、方案与 Matt 技能'));
  assert.ok(!upgraded.includes('/to-spec'));
  assert.ok(upgraded.includes('本项目观察记录放原工单。'));
  assert.ok(upgraded.includes(report.sharedRules));
  git(checkout,'add','.');
  git(checkout,'commit','-m','Apply governance upgrade');
  git(repo,'merge','--ff-only','governance-upgrade');
  const after=(await readDocumentGovernance(project,options)).report;
  assert.deepEqual(after.changes,[]);
  assert.equal(after.blocked,false);
});

test('upgrading an unmarked bcbd621 or alignTopicRules governance document also retires legacy boilerplate', async t=>{
  const {file,commit,options}=await fixture(t);
  const rules='docs/document-governance.md';
  await file('README.md','# 项目\n');
  await file(rules,[
    '# 文档治理','',
    '## 固定目录','',
    '- AGENTS.md · Agent 入口',
    '- README.md · 项目目标、边界与用法',
    '- GLOSSARY.md · 领域术语',
    '- .out-of-scope · 明确拒绝的提案',
    '- docs/agents · 技能与交付规则',
    '- docs/agents/issue-tracker.md · 工单、方案与 Matt 技能',
    '- docs/agents/task-card.md · 任务卡要求',
    '- docs/agents/triage-labels.md · 分诊标签',
    '- docs/agents/domain.md · 术语与 ADR 约定',
    '- docs/adr · 长期决策',
    '- docs/tutorials · 教程',
    '- docs/how-to · 操作指南',
    '- docs/reference · 接口、约束与登记',
    '- docs/explanation · 解释与设计取舍',
    '- docs/explanation/design · 独立方案',
    '- docs/explanation/research · 跨任务调研',
    '- docs/history · 历史归档',
    '- docs/other · 其他文档',
    '- .github/ISSUE_TEMPLATE · GitHub Issue 模板',
    '- .scratch · 本地 tracker','',
    '## 主题资料与 tracker','',
    '每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：','',
    '- **GitHub tracker。** `/to-spec` 把已确认的规格发布到 GitHub Issue。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。',
    '- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。','',
    '## 本项目细则','',
    '历史记录保留原提交。','',
  ].join('\n'));
  commit();
  const {report}=await readDocumentGovernance(project,options);
  const upgraded=report.changes.find(change=>change.path===rules).preview;
  assert.equal((upgraded.match(/^## 固定目录$/gm) ?? []).length,1);
  assert.ok(!upgraded.includes('## 主题资料与 tracker'));
  assert.ok(!upgraded.includes('工单、方案与 Matt 技能'));
  assert.ok(!upgraded.includes('/to-spec'));
  assert.ok(upgraded.includes('历史记录保留原提交。'));
  assert.ok(upgraded.includes(report.sharedRules));
});

test('upgrading a CRLF unmarked 22a83bd governance document retires legacy boilerplate and applies cleanly', async t=>{
  const {root,repo,file,commit,options}=await fixture(t);
  git(repo,'config','core.autocrlf','false');
  const rules='docs/document-governance.md';
  await file('README.md','# 项目\n');
  await file(rules,[
    '# 文档治理','',
    '本页是项目资料落点总图。职责变化时更新本页和引用入口。','',
    '从 [AGENTS.md](../AGENTS.md) 和 [README.md](../README.md) 进入。任务资料按 [工单及方案约定](agents/issue-tracker.md) 管理，执行按 [任务卡要求](agents/task-card.md) 留证。','',
    '## 固定目录','',
    '- AGENTS.md · Agent 入口',
    '- README.md · 项目目标、边界与用法',
    '- GLOSSARY.md · 领域术语',
    '- .out-of-scope · 明确拒绝的提案',
    '- docs/agents · 技能与交付规则',
    '- docs/agents/issue-tracker.md · 工单、方案与 Matt 技能',
    '- docs/agents/task-card.md · 任务卡要求',
    '- docs/agents/triage-labels.md · 分诊标签',
    '- docs/agents/domain.md · 术语与 ADR 约定',
    '- docs/adr · 长期决策',
    '- docs/tutorials · 教程',
    '- docs/how-to · 操作指南',
    '- docs/reference · 接口、约束与登记',
    '- docs/explanation · 解释与设计取舍',
    '- docs/explanation/design · 独立方案',
    '- docs/explanation/research · 跨任务调研',
    '- docs/history · 历史归档',
    '- docs/other · 其他文档',
    '- .github/ISSUE_TEMPLATE · GitHub Issue 模板',
    '- .scratch · 主题草稿或本地 Markdown tracker','',
    '每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：','',
    '- **GitHub tracker。** `/to-spec` 把已确认的规格发布到 GitHub Issue。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。',
    '- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。','',
    '固定文档目录随改造建立，文档按实际需要写入。已有文档迁到对应固定目录，其余迁入 docs/other/。更新所有可变引用，保留固定提交的历史证据。','',
    '先更新资料的主记录，再更新链接。历史结档记录提交、PR、检查及必要的 Temporal Run 和事件号。生成文件与生成命令一起迁移。','',
    '## 本项目细则','',
    'CRLF 仓库细则保持不变。','',
  ].join('\r\n'));
  commit();
  const {report}=await readDocumentGovernance(project,options);
  assert.equal(report.blocked,false);
  const checkout=path.join(root,'upgrade-crlf');
  git(repo,'worktree','add','-b','governance-upgrade-crlf',checkout,'main');
  await applyDocumentGovernance(project,checkout,report.id,options);
  const upgraded=await readFile(path.join(checkout,rules),'utf8');
  assert.ok(upgraded.includes('\r\n') && !upgraded.replaceAll('\r\n','').includes('\n'));
  const normalized=upgraded.replaceAll('\r\n','\n');
  assert.equal((normalized.match(/^## 固定目录$/gm) ?? []).length,1);
  assert.ok(!normalized.includes('工单、方案与 Matt 技能'));
  assert.ok(!normalized.includes('/to-spec'));
  assert.ok(normalized.includes('CRLF 仓库细则保持不变。'));
  assert.ok(normalized.includes(report.sharedRules));
  git(checkout,'add','.');
  git(checkout,'commit','-m','Apply CRLF governance upgrade');
  git(repo,'merge','--ff-only','governance-upgrade-crlf');
  const after=(await readDocumentGovernance(project,options)).report;
  assert.deepEqual(after.changes,[]);
  assert.equal(after.blocked,false);
});

test('dispatch and candidate inspection use the shared rules from the confirmed plan', async t=>{
  const {repo,file,commit,options}=await fixture(t);
  await file('README.md','# 接入项目\n');
  commit();
  const planning=await readDocumentGovernance(project,options);
  const task=governanceTask(project,planning,'governance-alignment');
  const source=await readFile(new URL('../docs/document-governance.md',import.meta.url),'utf8');
  assert.ok(source.includes(task.sharedRules));
  for (const topic of ['主落点','### 文档用途','### 证据引用','### 防膨胀与机械约束','## 固定目录','Wayfinder']) {
    assert.ok(task.sharedRules.includes(topic),topic);
  }
  const rules='docs/document-governance.md';
  const preview=planning.report.changes.find(change=>change.path===rules).preview;
  assert.ok(preview.includes(task.sharedRules));
  assert.ok(task.prompt.includes(task.sharedRules));
  assert.ok(!task.sharedRules.includes('/to-spec') && !task.sharedRules.includes('implement-spec'));
  assert.ok(!task.prompt.includes('/to-spec') && !task.prompt.includes('implement-spec'));
  await file(rules,preview.replace('### 证据引用','### 本地补充'));
  commit();
  const drift=await readLocalDocumentGovernance(repo,task.sharedRules);
  assert.ok(drift.report.checks.some(check=>check.status==='conflict' && check.path===rules));
  assert.ok(!drift.scriptPaths.includes(rules));
  await file(rules,preview+'\n## 本项目细则\n\n里程碑随版本标签归档。\n');
  commit();
  const aligned=await readLocalDocumentGovernance(repo,task.sharedRules);
  assert.ok(aligned.report.checks.every(check=>check.path!==rules));
  assert.ok(aligned.report.changes.every(change=>change.path!==rules));
});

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
    assert.fail('unexpected per-file GitHub request: '+endpoint);
  }
  function commit() {
    git(repo,'add','.');
    git(repo,'commit','-m','Fixture change');
  }
  return {root,repo,file,commit,options:{request,objectDirectory:repo}};
}

test('governance retries the branch lookup, then reads the pinned Git snapshot', async t=>{
  const {file,commit,options}=await fixture(t);
  await file('README.md','# 项目\n');
  commit();
  await file('README.md','# 未提交草稿\n');
  const reads=new Map();
  const {report}=await readDocumentGovernance(project,{...options,request:async (owner,endpoint)=>{
    const count=(reads.get(endpoint)??0)+1;
    reads.set(endpoint,count);
    if (count===1 && endpoint==='git/ref/heads/main') {
      throw Object.assign(new Error('GitHub read interrupted'),{stderr:'Get "https://api.github.com/fixture": EOF\n'});
    }
    return options.request(owner,endpoint);
  }});
  assert.equal(report.blocked,false);
  assert.equal(reads.get('git/ref/heads/main'),2);
  assert.equal(reads.size,2);
  assert.equal(report.resources.find(row=>row.path==='README.md').preview,'# 项目\n');
});

test('governance fetches only the pinned snapshot when the commit is unavailable locally', async t=>{
  const {root,repo,file,commit,options}=await fixture(t);
  await file('README.md','# 项目\n');
  commit();
  const pin=git(repo,'rev-parse','HEAD');
  const emptyGit=path.join(root,'empty.git');
  git(root,'init','--bare',emptyGit);
  const fetchCalls=[];
  let download;
  const {report}=await readDocumentGovernance(project,{
    ...options,
    objectDirectory:emptyGit,
    fetchSnapshot:async (directory,owner,commit)=>{
      download=directory;
      fetchCalls.push({owner,commit});
      git(directory,'fetch','--no-tags','--depth=1',repo,commit);
    },
  });
  assert.deepEqual(fetchCalls,[{owner:repository,commit:pin}]);
  assert.equal(report.baseSha,pin);
  assert.equal(report.resources.find(row=>row.path==='README.md').preview,'# 项目\n');
  await assert.rejects(readFile(path.join(download,'FETCH_HEAD')),{code:'ENOENT'});
});

test('governance bounds retries and does not retry GitHub permission errors', async t=>{
  for (const [name,stderr,attempts,message] of [
    ['interrupted reads','Get "https://api.github.com/fixture": EOF\n',3,/连接中断/],
    ['permission errors','gh: Forbidden (HTTP 403)\n',1,/CLI failed/],
  ]) {
    await t.test(name,async()=>{
      let calls=0;
      await assert.rejects(readDocumentGovernance(project,{request:async (_owner,endpoint)=>{
        if (!endpoint) return {id:17,full_name:repository};
        assert.equal(endpoint,'git/ref/heads/main');
        ++calls;
        throw Object.assign(new Error('CLI failed'),{stderr});
      }}),message);
      assert.equal(calls,attempts);
    });
  }
});

test('fixed layout migrates existing files and links in a checked separate worktree', async t=>{
  const {root,repo,file,commit,options}=await fixture(t);
  await file('AGENTS.md','# 原有指令\n\n参见[规则](GOVERNANCE.md)。');
  await file('README.md','# 项目目标\n\n看[路线](docs/plans/route.md#scope)和[附件](notes/补充%20说明.md)。\n');
  await file('GOVERNANCE.md','# 原有规则\n\n参见[项目入口](README.md)。\n');
  await file('docs/plans/route.md','# Scope\n\n[规则]: ../../GOVERNANCE.md\n');
  await file('notes/补充 说明.md','# 其他管理资料');
  await file('licenses/SeedThree.txt','Third-party license\n');
  await file('.scratch/old/notes.md','# 旧 tracker 保留资料\n');
  await file('docs/agents/governance.json',JSON.stringify({rules:'GOVERNANCE.md',plans:'notes'}));
  commit();
  const {report}=await readDocumentGovernance(project,options);
  assert.equal(report.blocked,false);
  assert.deepEqual((await readLocalDocumentGovernance(repo)).report,report);
  assert.ok(report.resources.some(node=>node.path==='docs/document-governance.md'&&node.status==='move'));
  assert.ok(report.resources.some(node=>node.path==='docs/tutorials'&&node.status==='missing'));
  assert.ok(report.resources.some(node=>node.path==='.scratch'&&node.status==='ready'&&
    node.entries.includes('.scratch/old/notes.md')));
  assert.ok(report.changes.some(change=>change.path==='docs/tutorials/.gitkeep'));
  assert.ok(!report.changes.some(change=>change.from.startsWith('.scratch')));
  const moved=report.changes.find(change=>change.from==='GOVERNANCE.md');
  assert.equal(moved.path,'docs/document-governance.md');
  assert.ok(moved.preview.includes('](../README.md)'));
  assert.ok(report.changes.some(change=>change.path==='docs/other/legacy-governance.json'));
  assert.ok(!report.changes.some(change=>change.from==='licenses/SeedThree.txt'));
  const guide=report.changes.find(change=>change.path==='docs/agents/issue-tracker.md').preview;
  assert.ok(!guide.includes('/to-spec') && !guide.includes('implement-spec'));
  assert.match(guide,/需求澄清/);
  assert.match(guide,/单 PR 自动交付/);
  assert.ok(guide.includes('.scratch/<feature-slug>/spec.md'));
  await assert.rejects(applyDocumentGovernance(project,repo,report.id,options),/干净独立分支/);
  const checkout=path.join(root,'migration');
  git(repo,'worktree','add','-b','governance',checkout,'main');
  await assert.rejects(applyDocumentGovernance(project,checkout,'0'.repeat(64),options),/重新预览/);
  const applied=await applyDocumentGovernance(project,checkout,report.id,options);
  assert.deepEqual(applied.applied,report.changes.map(row=>row.path));
  assert.equal(git(repo,'status','--porcelain'),'');
  const entry=await readFile(path.join(checkout,'AGENTS.md'),'utf8');
  assert.ok(entry.startsWith('# 原有指令\n')&&entry.includes('](docs/document-governance.md)'));
  const readme=await readFile(path.join(checkout,'README.md'),'utf8');
  assert.ok(readme.includes('](docs/explanation/design/route.md#scope)'));
  assert.ok(readme.includes('](docs/other/notes/%E8%A1%A5%E5%85%85%20%E8%AF%B4%E6%98%8E.md)'));
  const design=await readFile(path.join(checkout,'docs/explanation/design/route.md'),'utf8');
  assert.ok(design.includes('[规则]: ../../document-governance.md'));
  assert.equal(await readFile(path.join(checkout,'docs/other/notes/补充 说明.md'),'utf8'),'# 其他管理资料');
  assert.equal(await readFile(path.join(checkout,'docs/explanation/research/.gitkeep'),'utf8'),'');
  const template=await readFile(path.join(checkout,'.github/ISSUE_TEMPLATE/delivery.md'),'utf8');
  const body=template.replace(/^(## .+)$/gm,'$1\n测试字段');
  assert.ok(issueCard(repository,1,{title:'测试规格',body}).scope);
  await assert.rejects(applyDocumentGovernance(project,checkout,report.id,options),/干净独立分支/);
  git(checkout,'add','.');
  git(checkout,'commit','-m','Accept migration');
  git(repo,'merge','--ff-only','governance');
  const after=(await readDocumentGovernance(project,options)).report;
  assert.deepEqual(after.changes,[]);
  assert.equal(after.blocked,false);
  assert.ok(after.audit.summary.liveDocCount >= 4);
  assert.equal(after.audit.summary.sizeWarningCount, 0);
  assert.equal(after.audit.summary.brokenLinkCount, 0);
});

test('governance report attaches non-blocking live-doc audit with >100KB and broken-link warnings', async t=>{
  const {repo,file,commit,options}=await fixture(t);
  await file('README.md','# 项目\n\n参见[缺失文档](docs/reference/missing.md)。\n');
  await file('docs/reference/huge.md','# 超大参考\n'+'a'.repeat(105_000)+'\n');
  await file('docs/history/frozen.md','# 冻结快照\n'+'b'.repeat(120_000)+'\n');
  commit();
  const {report}=await readDocumentGovernance(project,options);
  assert.equal(report.blocked,false);
  assert.deepEqual((await readLocalDocumentGovernance(repo)).report.audit,report.audit);
  assert.equal(report.audit.summary.unreadLargeCount,1);
  assert.ok(report.audit.sizeWarnings.some(item=>item.path==='docs/reference/huge.md'&&item.unreadOverLimit));
  assert.ok(!report.audit.inventory.some(item=>item.path==='docs/history/frozen.md'));
  assert.equal(report.audit.summary.brokenLinkCount,1);
  assert.equal(report.audit.brokenLinks[0].target,'docs/reference/missing.md');
});

test('migration blocks collisions and incompatible templates without overwriting files', async t=>{
  const {file,commit,options}=await fixture(t);
  await file('README.md','# 项目\n\n[原规则](GOVERNANCE.md)。\n');
  await file('GOVERNANCE.md','# 旧规则\n');
  await file('docs/document-governance.md','# 冲突规则\n');
  await file('.github/ISSUE_TEMPLATE/legacy.md','---\nname: Existing\nabout: Existing\n---\n## 自定义需求\n');
  await file('docs/agents/issue-tracker.md','# Issue tracker: GitHub\n\n正式方案须使用 /to-spec。\n');
  commit();
  const {report,patch,scriptPatch,scriptPaths}=await readDocumentGovernance(project,options);
  assert.equal(report.blocked,true);
  assert.ok(report.checks.some(check=>check.path==='docs/document-governance.md'&&check.from==='GOVERNANCE.md'));
  assert.ok(report.checks.some(check=>check.path==='.github/ISSUE_TEMPLATE'));
  assert.ok(report.resources.some(entry=>entry.path.endsWith('legacy.md')&&entry.preview.includes('自定义需求')));
  assert.ok(!report.changes.some(change=>change.from==='GOVERNANCE.md'||change.path.startsWith('.github/ISSUE_TEMPLATE/')));
  const guide=report.changes.find(change=>change.path==='docs/agents/issue-tracker.md');
  assert.ok(guide.preview.includes('## 长方案落点') && guide.preview.includes('.scratch/<feature-slug>/spec.md'));
  assert.ok(!guide.preview.includes('## 正式方案') && !guide.preview.includes('$mattpocock-skills:implement-spec'));
  assert.ok(patch.includes('+正式方案须使用 /to-spec。'));
  for (const file of ['GOVERNANCE.md','docs/document-governance.md','README.md','.github/ISSUE_TEMPLATE/legacy.md']) {
    assert.ok(report.dispatchPaths.includes(file),file);
    assert.ok(!scriptPaths.includes(file),file);
  }
  assert.match(scriptPatch,/docs\/agents\/issue-tracker\.md/);
  await assert.rejects(applyDocumentGovernance(project,'/unused',report.id,options),/计划有冲突/);
});

test('local Markdown tracker keeps task documents in .scratch and skips the GitHub template', async t=>{
  const {file,commit,options}=await fixture(t);
  await file('README.md','# 项目\n');
  await file('docs/agents/issue-tracker.md','# Issue tracker: Local Markdown\n');
  await file('.scratch/feature/spec.md','# 需求\n');
  await file('.scratch/feature/design.md','# 详细设计\n');
  await file('.scratch/feature/research/options.md','# 选项调研\n');
  commit();
  const {report}=await readDocumentGovernance(project,options);
  assert.equal(report.tracker,'local');
  assert.equal(report.blocked,false);
  assert.ok(report.resources.some(node=>node.path==='.scratch'&&node.entries.includes('.scratch/feature/spec.md')));
  assert.ok(report.resources.some(node=>node.path==='.scratch'&&node.entries.includes('.scratch/feature/design.md')));
  assert.ok(report.resources.some(node=>node.path==='.github/ISSUE_TEMPLATE'&&node.status==='inapplicable'));
  assert.ok(!report.changes.some(change=>change.path.startsWith('.github/ISSUE_TEMPLATE')||change.from.startsWith('.scratch')));
  assert.ok(report.changes.some(change=>change.path==='docs/agents/issue-tracker.md'&&change.preview.includes('.scratch/<effort>/map.md')));
  const localGuide=report.changes.find(change=>change.path==='docs/agents/issue-tracker.md');
  assert.ok(!localGuide.preview.includes('## 正式方案') && !localGuide.preview.includes('/to-spec') && !localGuide.preview.includes('implement-spec'));
});

test('governance inspection, defaults, dispatch and client prompts do not require /to-spec or implement-spec', async t=>{
  await t.test('existing GitHub issue-tracker without Matt skills receives no forced formal-plan section', async t=>{
    const {file,commit,options}=await fixture(t);
    const guide='docs/agents/issue-tracker.md';
    await file('README.md','# 项目\n');
    await file(guide,[
      '# Issue tracker: GitHub','',
      '- 项目工单由 GitHub Issues 持有，需求澄清与工单定稿后交由协枢单 PR 自动交付。',
      '- 需要引用长方案时，在 Design Document 段贴 .scratch/<feature-slug>/spec.md 的本仓完整提交永久链接。','',
    ].join('\n'));
    commit();
    const {report}=await readDocumentGovernance(project,options);
    assert.equal(report.changes.find(change=>change.path===guide),undefined);
  });

  await t.test('existing GitHub issue-tracker missing long-plan rule only appends long-plan guidance', async t=>{
    const {file,commit,options}=await fixture(t);
    const guide='docs/agents/issue-tracker.md';
    await file('README.md','# 项目\n');
    await file(guide,'# Issue tracker: GitHub\n\n- 需求澄清与工单定稿后进入单 PR 自动交付。\n');
    commit();
    const {report}=await readDocumentGovernance(project,options);
    const change=report.changes.find(change=>change.path===guide);
    assert.equal(change?.action,'update');
    assert.ok(change.preview.includes('## 长方案落点'));
    assert.ok(!change.preview.includes('## 正式方案'));
    assert.ok(!change.preview.includes('/to-spec') && !change.preview.includes('implement-spec'));
  });

  await t.test('existing GitHub issue-tracker with legacy maintainer wording is preserved without forced edits', async t=>{
    const {file,commit,options}=await fixture(t);
    const guide='docs/agents/issue-tracker.md';
    await file('README.md','# 项目\n');
    await file(guide,[
      '# Issue tracker: GitHub','',
      '- 历史仓库维护者自留说明：继续沿用 /to-spec 习惯。',
      '- 需要引用长方案时，在 Design Document 段贴 .scratch/<feature-slug>/spec.md 的本仓完整提交永久链接。','',
    ].join('\n'));
    commit();
    const {report}=await readDocumentGovernance(project,options);
    assert.equal(report.changes.find(change=>change.path===guide),undefined);
  });

  await t.test('fresh template, dispatch prompt and shared rules omit Matt requirements', async t=>{
    const {file,commit,options}=await fixture(t);
    await file('README.md','# 项目\n');
    commit();
    const planning=await readDocumentGovernance(project,options);
    const freshGuide=planning.report.changes.find(change=>change.path==='docs/agents/issue-tracker.md').preview;
    assert.ok(!freshGuide.includes('/to-spec') && !freshGuide.includes('$mattpocock-skills:implement-spec') && !freshGuide.includes('implement-spec'));

    const task=governanceTask(project,planning,'governance-no-matt');
    assert.ok(!task.prompt.includes('/to-spec') && !task.prompt.includes('$mattpocock-skills:implement-spec') && !task.prompt.includes('implement-spec'));
    assert.ok(!planning.report.sharedRules.includes('/to-spec') && !planning.report.sharedRules.includes('implement-spec'));
  });
});

test('AC1: docs/history/ 超过 160 份不触发硬上限，接通 forbiddenLinks 并产出 5 分区台账与本机 Orca 对象库复用', async t => {
  const { root, repo, file, commit, options } = await fixture(t);
  await file('README.md', '# 项目\n\n参见 [已停用进度](docs/other/progress.md)。\n');
  await file('docs/other/progress.md', '# 旧进度\n');
  await file('docs/other/legacy-note.md', '# 待归类积压\n');
  await file('docs/explanation/design/oversized.md', '# 超大解释说明\n' + 'x'.repeat(50_000) + '\n');
  for (let i = 0; i < 165; i++) {
    await file(`docs/history/archive-${String(i).padStart(3, '0')}.md`, `# 历史归档 ${i}\n`);
  }
  commit();

  // 1) Local read succeeds despite > 160 files in docs/history/
  const local = await readLocalDocumentGovernance(repo);
  assert.equal(local.report.blocked, false);
  assert.equal(local.report.audit.summary.explanationDocCount, 1);
  assert.equal(local.report.audit.summary.explanationOverBudgetCount, 1);
  assert.equal(local.report.audit.summary.otherBacklogCount, 2);
  assert.ok(
    local.report.audit.brokenLinks.some(
      link => link.source === 'README.md' && link.resolved === 'docs/other/progress.md' && link.reason === 'forbidden-target',
    ),
    '引用停用文档 docs/other/progress.md 必须触发 forbidden-target 告警',
  );

  // 2) 5-zone read-only structured projection + document injection status
  assert.deepEqual(
    local.report.ledger.zones.map(z => z.id),
    ['resident-entries', 'governance-rules', 'live-docs', 'frozen-drafts', 'actionable-issues'],
  );
  const frozenZone = local.report.ledger.zones.find(z => z.id === 'frozen-drafts');
  assert.equal(frozenZone.entries.find(e => e.path === 'docs/history').fileCount, 165);
  assert.equal(local.report.ledger.summary.frozenHistoryCount, 165);
  assert.ok(local.report.ledger.actionableItems.some(item => item.kind === 'broken-link' && item.reason === 'forbidden-target'));
  assert.ok(local.report.ledger.actionableItems.some(item => item.kind === 'size-warning' && item.path === 'docs/explanation/design/oversized.md'));
  assert.ok(local.report.ledger.actionableItems.some(item => item.kind === 'other-backlog' && item.path === 'docs/other/legacy-note.md'));

  const injStatus = projectDocumentInjectionStatus({
    report: local.report,
    injectionReport: {
      items: [
        { id: 'skill-claude', status: 'pass' },
        { id: 'governance-skill-claude', status: 'drifted' },
      ],
    },
    repoReachable: true,
  });
  assert.equal(injStatus.items.length, 4);
  assert.equal(injStatus.items.find(i => i.id === 'doc-inj:xieshu-flow-skill').status, 'pass');
  assert.equal(injStatus.items.find(i => i.id === 'doc-inj:xieshu-governance-skill').status, 'drifted');
  assert.equal(injStatus.items.find(i => i.id === 'doc-inj:xieshu-governance-skill').localFixable, true);

  // 3) Cross-repo read prefers local Orca source repo object store with ZERO fetchSnapshot calls
  const emptyGit = path.join(root, 'empty-control.git');
  git(root, 'init', '--bare', emptyGit);
  let fetchCalls = 0;
  const remoteViaLocalOrca = await readDocumentGovernance(project, {
    request: options.request,
    objectDirectory: emptyGit,
    resolveSourceRepo: async targetRepo => {
      assert.equal(targetRepo, repository);
      return repo;
    },
    fetchSnapshot: async () => {
      fetchCalls += 1;
      throw new Error('should not fetch remotely when local Orca source repo already has commit');
    },
  });
  assert.equal(fetchCalls, 0);
  assert.equal(remoteViaLocalOrca.report.baseSha, local.report.baseSha);
  assert.equal(remoteViaLocalOrca.report.ledger.summary.frozenHistoryCount, 165);

  // 4) Recent governance commits helper returns local commits
  const commits = await readRecentGovernanceCommits(repo);
  assert.ok(commits.length >= 1);
  assert.equal(commits[0].sha, local.report.baseSha);
});

test('a governance candidate records changes outside the plan and still rejects unsupported file types', async t=>{
  const {repo,file,commit}=await fixture(t);
  await file('README.md','# 项目\n');
  commit();
  const baseSha = git(repo,'rev-parse','HEAD');
  git(repo,'switch','-c','governance');
  const allowed = 'docs/document-governance.md';
  await file(allowed,'# 治理规则\n');
  commit();
  const task = {id:'governance-test',repository,baseSha,allowedPaths:[allowed]};
  const workspace = {path:repo,identity:'fixture',branch:'governance'};
  let reportFor = task.id;
  const head = () => git(repo,'rev-parse','HEAD');
  const read = () => activities.readGovernanceCandidate(task,workspace,'session');
  const activities = governanceActivities({
    observe: async()=>({done:true,head:head(),report:{reportFor,sha:head()}}),
    readLocal:async()=>({report:{baseSha:head(),blocked:false,changes:[]}}),
  });
  assert.deepEqual(await read(), {status:'ok',candidate:{sha:head(),paths:[allowed],unplanned:[]}});
  reportFor = 'unrelated-task';
  assert.equal((await read()).status,'pending');
  reportFor = task.id;
  // 计划外的文档不再使候选被拒：路径和差异随候选 SHA 记录，留给维护者审阅。
  const outside = 'docs/other/links.md';
  await file(outside,'[治理规则](../document-governance.md)\n');
  commit();
  const reviewed = await read();
  assert.equal(reviewed.status,'ok');
  assert.equal(reviewed.candidate.sha,head());
  assert.deepEqual(reviewed.candidate.paths,[allowed,outside]);
  assert.deepEqual(reviewed.candidate.unplanned.map(row=>row.path),[outside]);
  assert.match(reviewed.candidate.unplanned[0].diff,new RegExp('^diff --git a/'+outside+' b/'+outside+'$','m'));
  assert.match(reviewed.candidate.unplanned[0].diff,/^\+\[治理规则\]\(\.\.\/document-governance\.md\)$/m);
  // 进入 Workflow 历史的差异总量有界：超出预算的计划外文件只记路径。
  for (let i=0;i<17;i++) await file('docs/other/extra-'+String(i).padStart(2,'0')+'.md','extra\n');
  commit();
  const rows = (await read()).candidate.unplanned;
  assert.equal(rows.length,18);
  assert.ok(rows.slice(0,16).every(row=>row.diff.startsWith('diff --git')));
  assert.deepEqual(rows.slice(16).map(row=>row.path),['docs/other/extra-16.md',outside]);
  assert.ok(rows.slice(16).every(row=>row.diff.includes('此文件的差异未记录')));
  await symlink('links.md',path.join(repo,'docs/other/link.md'));
  commit();
  assert.match((await read()).reason,/不支持文件类型/);
});
