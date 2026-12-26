import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {governanceOf} from '@xieshu-v2/quality-center/records';
import {assemblyView} from '@xieshu-v2/quality-center/governance';

test('本机临时装配来源随回执导入，旧回执不补来源，未知来源拒绝', () => {
  const repository = 'local/sample', headSha = 'a'.repeat(40);
  const catalog = {repository, components:[{id:'meter'}], assemblies:[{id:'standalone',profile:'quality',host:'DSH',componentIds:['meter']}]};
  const receipt = {repository,headSha,host:'DSH',profile:'quality',assemblyId:'standalone',
    componentId:'meter',observedAt:new Date().toISOString(),evidence:'reports/probe.json',status:'loaded'};
  function inspect(extra) {
    const governance = governanceOf({observations:[{...receipt,...extra}]},catalog,headSha);
    return assemblyView({catalog,governance})[0].members[0];
  }
  assert.equal(inspect({source:'local-cordis'}).source,'local-cordis');
  assert.equal(inspect({}).source,undefined);
  assert.throws(() => inspect({source:'production'}));
});

test('临时回环宿主逐项核对真实页面与服务，区分观察和试验，不调用业务入口', async () => {
  const {probeWorkbenches} = await import('../scripts/quality/observe-workbenches.mjs');
  const catalog = workbenches();
  const revision = {repository:catalog.repository,headSha:catalog.sourceSha,dirty:false};
  const {observations,checks} = await probeWorkbenches(catalog,revision,'reports/evidence.json');
  assert.deepEqual(governanceOf({observations},catalog,revision.headSha).observations,observations);
  assert.equal(observations.length,32);
  assert.equal(new Set(observations.map(row => row.assemblyId)).size,11);
  assert.ok(observations.every(o => o.source === 'local-cordis' && o.status === 'loaded'));
  const records = checks.filter(row => row.plugin === '@xieshu-v2/experiment-records');
  assert.equal(records.length,2);
  assert.deepEqual(records[0].services,['experimentRecords','deliveryRecords']);
  const runner = checks.filter(row => row.plugin === '@xieshu-v2/experiment-runner');
  assert.deepEqual(runner.map(row => row.assemblyId),['experiment']);
  assert.deepEqual(runner[0].services,['experimentRunner']);
  const pages = checks.flatMap(row => row.pages);
  assert.equal(pages.length,41);
  assert.equal(pages.filter(page => page.path === '/xieshu/communication/planning').length,3);
  const profiles = componentId => checks.filter(row => row.componentId === componentId).map(row => row.assemblyId);
  assert.deepEqual(profiles('orchestrationBoard'),['experiment','observe','orchestration']);
  assert.deepEqual(profiles('repoGovernance'),['experiment','observe','repo-governance']);
  const redirects = checks.filter(row => row.redirect);
  assert.deepEqual(redirects.map(row => row.assemblyId), profiles('repoGovernance'));
  for (const row of redirects) assert.deepEqual(row.redirect,
    {path:'/xieshu/governance/',status:308,location:'/xieshu/repo-governance/'});
  for (const route of ['repo-governance','orchestration','quality']) {
    assert.ok(pages.some(p => p.path === '/xieshu/' + route + '/'));
  }
  assert.ok(pages.every(p => p.path.startsWith('/xieshu/') && !p.path.includes('/api/') &&
    p.status === 200 && /^[a-f0-9]{64}$/.test(p.digest)));
  assert.equal(new Set(pages.map(p => p.path)).size,20);
});

function workbenches() {
  const generator = fileURLToPath(new URL('../scripts/quality/xieshu-sample.mjs', import.meta.url));
  return JSON.parse(execFileSync(process.execPath,[generator]));
}

test('临时宿主拒绝脏检出、错仓、错提交、组合遗漏、插件冒名和越界证据路径', async () => {
  const {probeWorkbenches} = await import('../scripts/quality/observe-workbenches.mjs');
  const source = workbenches();
  const revision = {repository:source.repository,headSha:source.sourceSha,dirty:false};
  for (const change of [
    (_,r) => { r.dirty = true; },
    (_,r) => { r.headSha = '0'.repeat(40); },
    (c,r) => { c.repository = r.repository = 'other/repo'; },
    c => { c.assemblies.pop(); },
    c => { c.assemblies.find(a => a.id === 'experiment').componentIds.pop(); },
    c => { c.assemblies[0].host = 'other'; },
    c => { c.assemblies[0].paths = []; },
    c => { c.components.find(k => k.id === 'qualityCenter').attributes.plugin = '@xieshu-v2/ci-panorama'; },
  ]) {
    const input = structuredClone(source), ref = {...revision};
    change(input,ref);
    await assert.rejects(probeWorkbenches(input,ref,'reports/workbenches.json'));
  }
  await assert.rejects(probeWorkbenches(source,revision,'../other.json'));
});

test('本地装配命令要求指定协枢报告目录内的子目录', () => {
  const script = fileURLToPath(new URL('../scripts/quality/observe-workbenches.mjs',import.meta.url));
  for (const directory of ['../outside','./.xieshu/reports']) {
    assert.throws(() => execFileSync(process.execPath,[script,'--catalog','missing.json','--directory',directory],
      {cwd:fileURLToPath(new URL('../',import.meta.url)),stdio:'pipe'}), error =>
      error.status === 2 && /指定协枢/.test(error.stderr.toString()));
  }
});
