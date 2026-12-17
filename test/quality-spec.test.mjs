import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test('测试中心每项实施要求可追到实现与回归文件，新增专项测试纳入同一份 Spec', () => {
  const spec = new URL('../docs/reference/quality-center-spec.md',import.meta.url);
  const body = readFileSync(spec,'utf8');
  const design = new URL('../docs/explanation/design/quality-center.md',import.meta.url);
  const sections = body.split(/^### (?=QC-\d+ )/m).slice(1);
  const ids = sections.map(section => section.split(' ')[0]);
  assert.equal(new Set(ids).size,ids.length,'要求编号重复');
  for (let n=1;n<=22;n++) assert.ok(ids.includes('QC-'+String(n).padStart(2,'0')), '丢失验收要求 '+n);
  assert.match(body,/\]\(quality-remediation-spec\.md\)/);
  assert.match(readFileSync(new URL('quality-remediation-spec.md',spec),'utf8'),/22\.4 主线验收/);
  const covered = new Set();
  for (const section of sections) {
    const files = [...section.matchAll(/\]\((\.\.\/\.\.\/[^)#]+)(?:#[^)]*)?\)/g)].map(m => m[1]);
    assert.ok(files.some(f => /\/(packages|scripts|bin)\//.test(f)), '缺少实现入口 '+section.slice(0,5));
    const tests = files.filter(f => f.startsWith('../../test/quality-') && f.endsWith('.test.mjs'));
    assert.ok(tests.length, '缺少验收测试 '+section.slice(0,5));
    for (const file of files) assert.ok(statSync(new URL(file,spec)).isFile(), file);
    for (const file of tests) covered.add(file.split('/').at(-1));
  }
  const suite = readdirSync(new URL('.',import.meta.url)).filter(name => /^quality-.*\.test\.mjs$/.test(name));
  assert.deepEqual(suite.filter(name => !covered.has(name)),[], '新增质量测试须挂到相应的验收要求');
  for (const file of [design,spec]) {
    assert.doesNotMatch(readFileSync(file,'utf8'),/^#{1,6} .*?(?:分期|第[一二三四五六七八九十0-9]+(?:期|阶段)|后续计划)/m,
      '现行设计与实施要求不维护分期计划');
  }
  for (const file of [design,new URL('../README.md',import.meta.url),
    new URL('../.agents/skills/xieshu-quality/SKILL.md',import.meta.url)]) {
    const links = [...readFileSync(file,'utf8').matchAll(/\]\(([^)#]+)\)/g)];
    assert.ok(links.some(m => new URL(m[1],file).href === spec.href),'缺少实施 Spec 入口');
  }
});

const projectFile = file => new URL('../' + file,import.meta.url);
const readJson = file => JSON.parse(readFileSync(projectFile(file)));
const workspace = () => JSON.parse(execFileSync(process.execPath,[fileURLToPath(projectFile('scripts/quality/xieshu-sample.mjs'))]));

test('协枢清单可从版本化入口重建，追踪接入和验证用例，独立基准保持分离', () => {
  const catalog = workspace();
  assert.deepEqual(catalog,workspace());
  assert.equal(catalog.title,'协枢 V2');
  const baseline = readJson('scripts/quality/pilots/xieshu-protected.json');
  for (const id of ['quality.spec','quality.matrix','quality.scope','quality.mcp','quality.ci',
    'quality.mutation','quality.response','quality.evidence','quality.service.lifecycle','quality.service.capacity',
    'quality.remediation.group','quality.remediation.delivery','quality.remediation.ui','quality.monitor.observations']) {
    const selected = catalog.cases.find(item => item.behaviorIds.includes(id));
    assert.ok(selected,id);
    assert.ok(!baseline.cases.some(item => item.id === selected.id));
    assert.ok(readFileSync(new URL('../' + selected.file,import.meta.url),'utf8').includes(selected.name));
  }
});

test('协枢登记规则保留组件、技术行为和精确选择器，发件箱恢复不混入独立保护', () => {
  const {components,behaviors,cases} = workspace();
  const baseline = readJson('scripts/quality/pilots/xieshu-protected.json');
  const connector = components.find(c => c.id === 'imconn');
  assert.equal(connector?.title,'外部 IM 连接器');
  assert.ok(connector.paths.includes('src/adapters/channels/outbox.mjs'));
  assert.ok(connector.paths.includes('src/adapters/channels/store.mjs'));
  const groups = [
    ['quality-rule-links','qualityCenter',['quality.links.rule','quality.links.ticket','quality.links.read']],
    ['quality-centers-link','qualityCenter',['quality.isolate.summary']],
    ['quality-rounds','qualityCenter',['quality.isolate.store','quality.storage.concurrent','quality.storage.bytes']],
    ['quality-sync','cli',['quality.sync.collect','quality.sync.config']],
    ['quality-delivery-evidence','cli',['quality.delivery.plan','quality.delivery.pin','quality.delivery.parents']],
    ['quality-delivery-evidence','ghActions',['quality.delivery.failure']],
    ['quality-business-baseline','qualityCenter',['quality.protection.remove','quality.protection.migrate']],
    ['communication-message-wake','wakegw',['wake.recipient.isolation']],
    ['repo-governance-client','repoGovernance',['quality.links.navigate']],
    ['quality-rounds','qualityCenter',['quality.rounds.head','quality.rounds.default','quality.rounds.source','quality.rounds.drift']],
    ['quality-rounds-cli','cli',['quality.rounds.overview','quality.rounds.compare','quality.rounds.collect']],
    ['quality-mcp','cli',['quality.rounds.mcp']],
    ['quality-center-ux','qualityCenter',['quality.rounds.ui']],
    ['quality-centers-link','qualityCenter',['quality.rounds.bridge','quality.rounds.dirty']],
    ['repo-governance-client','repoGovernance',['governance.rounds.read']],
    ['quality-enrollment','cli',['quality.enroll.batch','quality.enroll.review','quality.enroll.files',
      'quality.enroll.recheck','quality.enroll.rules','quality.enroll.stale']],
    ['quality-completeness','cli',['quality.enroll.digest','quality.enroll.python']],
    ['quality-registration','cli',['quality.patrol.command']],
    ['quality-registration','qualityCenter',['quality.patrol.replace','quality.patrol.passed','quality.patrol.partial',
      'quality.patrol.range','quality.patrol.reassigned']],
    ['quality-portfolio','qualityCenter',['quality.patrol.details','quality.patrol.first','quality.patrol.gaps','quality.patrol.projects']],
    ['quality-spec','cli',['quality.enroll.workspace']],
    ['quality-centers-link','qualityCenter',['quality.centers.summary','quality.centers.access','quality.centers.projects']],
    ['quality-center-ux','qualityCenter',['quality.navigation.groups','quality.navigation.compare','quality.navigation.scope',
      'quality.business.retest','quality.assessment.view','quality.patrol.draft']],
    ['repo-governance-client','repoGovernance',['governance.quality.read','governance.project.scope',
      'governance.action.scope','governance.action.confirm']],
    ['quality-registration','qualityCenter',['quality.plan.files','quality.plan.history','quality.plan.unknown']],
    ['quality-governance','qualityCenter',['quality.audit.membership','quality.audit.paths']],
    ['quality-contract-impact','qualityCenter',['quality.impact.consumers','quality.impact.removed']],
    ['quality-matrix-history','qualityCenter',['quality.matrix.direction','quality.matrix.results']],
    ['quality-portfolio','qualityCenter',['quality.portfolio.order','quality.portfolio.count']],
    ['im-connector','imconn',['imconn.outbox.commit','imconn.outbox.snapshot','imconn.outbox.reconcile']],
  ];
  for (const [file,component,ids] of groups) {
    const path = 'test/' + file + '.test.mjs';
    const source = readFileSync(projectFile(path),'utf8');
    for (const id of ids) {
      const behavior = behaviors.find(b => b.id === id);
      assert.deepEqual(behavior?.componentIds,[component],id);
      assert.ok(behavior.title && behavior.expect && behavior.interfaces.length,id);
      const item = cases.find(c => c.id === id + '.contract');
      assert.deepEqual(item?.behaviorIds,[id],id);
      assert.equal(item.file,path);
      assert.equal(item.level,'L1');
      assert.ok(source.includes(item.name),id);
      assert.ok(!baseline.cases.some(c => c.id === item.id),id);
    }
  }
  const recovery = behaviors.find(b => b.id === 'imconn.outbox.reconcile');
  assert.equal(recovery.variant,'recovery');
  assert.match(recovery.expect,/原操作键.*不重发/);
  assert.match(cases.find(c => c.behaviorIds.includes(recovery.id)).name,/bounded reconciliation without resending/);
});

test('协枢日常清单把实际插件映射到各自的装配和测试，观察组合没有执行器', () => {
  const {components,assemblies,contracts,behaviors,cases} = workspace();
  const plugins = components.filter(c => c.type === 'plugin');
  const names = new Map(plugins.map(c => [c.id,c.attributes.plugin]));
  const profiles = readdirSync(projectFile('profiles/dsh/')).filter(file => file.endsWith('.json'));
  assert.deepEqual(assemblies.map(a => a.id + '.json').sort(), profiles.sort());
  const mounted = new Set();
  for (const assembly of assemblies) {
    const path = 'profiles/dsh/' + assembly.id + '.json';
    assert.equal(assembly.host,'DSH');
    assert.equal(assembly.profile,assembly.id);
    assert.ok(assembly.paths.includes(path));
    assert.deepEqual(assembly.componentIds.map(id => names.get(id)),readJson(path).dsh.profile.bundles);
    for (const id of assembly.componentIds) {
      mounted.add(id);
      assert.ok(assembly.paths.includes('packages/' + names.get(id).split('/')[1] + '/cordis.patch.yml'));
    }
  }
  assert.deepEqual(mounted,new Set(names.keys()));
  const protectedBy = (id,service) => behaviors.some(b => b.componentIds.includes(id) &&
    (!service || b.interfaces.includes(service)) && cases.some(c => c.behaviorIds.includes(b.id)));
  for (const c of plugins) {
    const dir = 'packages/' + names.get(c.id).split('/')[1];
    const manifest = readJson(dir + '/package.json');
    assert.equal(manifest.name,names.get(c.id));
    assert.equal(manifest.version,c.version);
    assert.ok(c.responsibility && c.paths.includes(dir + '/src') && protectedBy(c.id),c.id);
  }
  // Shared host checks must not imply e.g. a records service uses webServer.
  for (const b of behaviors.filter(row => row.id.startsWith('workbench.'))) {
    for (const id of b.componentIds) {
      for (const service of b.interfaces) {
        const contract = contracts.find(row => row.id === service);
        assert.ok(contract.providerId === id || contract.consumers.some(c => c.componentId === id),
          b.id + ' / ' + id + ' / ' + service);
      }
    }
  }
  const consumers = id => contracts.find(k => k.id === id).consumers;
  const members = id => assemblies.find(a => a.id === id).componentIds;
  assert.ok(!members('observe').includes('experimentRunner') && members('experiment').includes('experimentRunner'));
  assert.equal(contracts.find(k => k.id === 'workbenchProjects').providerId,'projectAdmin');
  assert.deepEqual(consumers('workbenchProjects'),[{componentId:'ciPanorama',optional:true}]);
  assert.equal(contracts.find(k => k.id === 'deliveryRecords').providerId,'experimentRecords');
  assert.deepEqual(consumers('deliveryRecords'),[{componentId:'experimentWorkbench'},{componentId:'precommitWorkbench',optional:true}]);
  assert.deepEqual(consumers('experimentRunner'),[{componentId:'experimentWorkbench',optional:true}]);
  for (const id of ['quality.summary','quality.projects']) {
    assert.equal(contracts.find(k => k.id === id).providerId,'qualityCenter');
    assert.deepEqual(consumers(id),[{componentId:'repoGovernance',optional:true}]);
  }
  assert.deepEqual(behaviors.find(b => b.id === 'quality.centers.mount').componentIds,['qualityCenter','repoGovernance']);
  assert.deepEqual(behaviors.find(b => b.id === 'quality.assessment.publish').componentIds,['qualityCenter','cli']);
  assert.ok(!consumers('webServer').some(c => ['experimentRecords','experimentRunner'].includes(c.componentId)));
  for (const contract of contracts) {
    for (const id of [contract.providerId,...contract.consumers.map(c => c.componentId)].filter(Boolean)) {
      assert.ok(protectedBy(id,contract.id),id + ' / ' + contract.id);
    }
  }
});

test('协枢日常清单仅保留可定位的选择器，动态排空用例留给运行时确认', async () => {
  const {registrationInventory,validateSelectors} = await import('../scripts/quality/adapters/index.mjs');
  const catalog = workspace();
  const local = JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(projectFile('scripts/quality/xieshu-sample.mjs')),'--local-only']));
  assert.deepEqual(local.cases,catalog.cases.filter(c=>c.level!=='L3'));
  assert.equal(catalog.cases.filter(c=>c.level==='L3').length,5);
  validateSelectors('node',local);
  const tests = catalog.cases.map(c => c.file);
  const {inventory} = await registrationInventory({root:fileURLToPath(projectFile('')),adapter:'node',catalog,tests});
  assert.equal(inventory.truncated,false);
  assert.deepEqual(inventory.files.flatMap(row => row.ambiguous),[]);
  const matched = new Set(inventory.files.flatMap(row => row.matched));
  const dynamic = catalog.cases.filter(c => !matched.has(c.id));
  const groups = readJson('scripts/quality/pilots/xieshu-regression.json');
  const runtime = Object.entries(groups).flatMap(([file,g]) =>
    Object.entries(g.runtime ?? {}).map(([id,name])=>({id,file,name})));
  assert.deepEqual(dynamic.filter(c=>c.id.startsWith('reg.')).map(({id,file,name})=>({id,file,name})),runtime);
  assert.deepEqual(dynamic.filter(c=>!c.id.startsWith('reg.')).map(c=>c.id),
    ['drain.recover.container.contract','drain.recover.instance.contract']);
  assert.ok(runtime.length > 100);
  const technical = new Set(catalog.behaviors.filter(b=>b.variant==='technical').map(b=>b.id));
  const additions = catalog.cases.filter(c=>c.id.startsWith('reg.'));
  assert.ok(additions.length > 1400);
  assert.ok(additions.every(c=>c.behaviorIds.length===1 && technical.has(c.behaviorIds[0])));
  assert.ok(readJson('scripts/quality/pilots/xieshu-business-v3.json').cases.every(c=>!c.id.startsWith('reg.')));
  assert.ok(catalog.cases.length > 1600);
  const all = await registrationInventory({root:fileURLToPath(projectFile('')),adapter:'node',catalog,
    tests:readdirSync(projectFile('test/')).filter(f=>f.endsWith('.test.mjs')).map(f=>'test/'+f)});
  assert.deepEqual(all.candidates.map(c=>[c.file,c.name]),[],'新增用例须经审阅后登记稳定 ID');
  assert.equal(all.inventory.truncated,false);
  assert.ok(catalog.cases.some(c=>c.name.includes('exports frozen domain enumerations') && matched.has(c.id)));
  for (const id of ['gateway.delivery','gateway.access','gateway.backoff','sender.terminal','workbench.governance-redirect',
    'workbench.governance-reload','workbench.governance-evidence','workbench.orchestration']) {
    assert.ok(matched.has(id + '.contract'),id);
  }
});

test('受测依赖按真实声明分开登记，微编排合并回读不冒充旧派发恢复及会话回放', () => {
  const {dependencies,behaviors,cases,components} = workspace();
  const recovery = behaviors.find(b => b.id === 'orchestrator.merge-receipt');
  assert.ok(recovery.componentIds.includes('wfV2') && recovery.interfaces.includes('getPullRequest'));
  assert.equal(cases.find(c => c.behaviorIds.includes(recovery.id)).file,'test/orchestrator-e2e.test.mjs');
  assert.ok(!components.some(c => c.id === 'workflowReplay'));
  assert.ok(!dependencies.some(d => d.name.startsWith('@temporalio/')));
  const original = readJson('scripts/quality/pilots/xieshu-business.json');
  const replay = original.cases.find(c => c.id === 'workflow.receipt.contract');
  assert.equal(replay.file,'test/replay-history.test.mjs');
  assert.match(replay.name,/original-key readback and no second dispatch/);
  for (const id of ['workflow.receipt','worker.session']) {
    const active = cases.find(c => c.id === id + '.contract');
    assert.equal(active.file,'test/orchestrator-business-recovery.test.mjs');
    assert.notEqual(active.file,original.cases.find(c => c.id === active.id).file);
    assert.ok(readFileSync(projectFile(active.file),'utf8').includes(active.name));
  }
  assert.ok(!cases.some(c => c.id === 'feedback.check-url.contract'));
  const usage = (source,name) => dependencies.find(d => d.source === source && d.name === name).componentIds;
  assert.deepEqual(usage('package.json','@noble/hashes'),['wfV2']);
  assert.deepEqual(usage('packages/experiment-records/package.json','@deepseek-ai/cordis'),['experimentRecords']);
  assert.deepEqual(usage('packages/repo-governance/package.json','@deepseek-ai/cordis'),['repoGovernance']);
  assert.deepEqual(usage('packages/orchestration-board/package.json','@deepseek-ai/cordis'),['orchestrationBoard']);
  for (const dep of dependencies) {
    const pkg = readJson(dep.source);
    assert.equal(pkg[dep.kind][dep.name],dep.declared);
    assert.ok(dep.componentIds.length,dep.name);
  }
});

test('门禁诊断与提交前检查的独立装配分别注册、释放本插件的宿主标记', async t => {
  const {startWorkbenchHost} = await import('../scripts/quality/workbench-host.mjs');
  for (const [service,profile] of [['gateDiagnostics','gate-diagnostics'],['precommitWorkbench','precommit']]) {
    const config = readJson('profiles/dsh/' + profile + '.json');
    const {origin,ctx,dispose,fibers} = await startWorkbenchHost(config);
    t.after(dispose);
    const url = origin + '/xieshu/' + profile + '/';
    assert.equal(ctx.get(service),true);
    const response = await fetch(url);
    assert.equal(response.status,200);
    const html = await response.text();
    if (profile === 'precommit') {
      assert.match(html,/id="precommit"/);
      assert.match(html,/href="\/xieshu\/precommit\/"/);
    } else assert.ok(html.includes('/xieshu/' + profile + '/'));
    await fibers.get(config.dsh.profile.bundles[0]).dispose();
    assert.equal(ctx.get(service),undefined);
    assert.equal((await fetch(url)).status,404);
  }
});
