// Exercise real plugins in temporary Cordis contexts. This does not run the DSH
// deployment, call control APIs, execute client scripts or start experiments.
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import path from 'node:path';
import {entries} from '@xieshu-v2/workbench-shell';
import {relativeFile, validateCatalog} from '@xieshu-v2/quality-center/catalog';
import {checkout} from './checkout.mjs';
import {registerPackages} from './xieshu-components.mjs';
import {startWorkbenchHost} from './workbench-host.mjs';

const root = path.resolve(import.meta.dirname,'../..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const checksByPackage = new Map([
  ['agent-profiles',['agents']], ['ci-panorama',['ci']], ['communication',['communication']],
  ['container-config',['container-config']], ['document-governance',[]],
  ['experiment-records',[]], ['experiment-runner',[]], ['experiment-workbench',['experiments','deliveries']],
  ['gate-diagnostics',['gate-diagnostics']], ['investigations',['investigations']],
  ['issue-observer',['observer']], ['orchestration-board',['orchestration']], ['precommit-workbench',['precommit']],
  ['project-admin',['projects']], ['quality-center',['quality']], ['repo-governance',['repo-governance']], ['worktrees',['worktrees']],
]);

async function checkPage(origin, key) {
  const route = key === 'precommit' ? '/xieshu/precommit/' : entries[key].href;
  const response = await fetch(origin + route, {redirect:'error',signal:AbortSignal.timeout(5000)});
  const html = await response.text();
  // Gate management is still a page, but only governance owns its sidebar entry.
  const menu = /<nav\b[^>]*aria-label="工作台导航"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1];
  const mounted = key === 'precommit'
    ? html.includes('id="precommit"') && !menu?.includes('href="' + route + '"')
    : menu?.includes('href="' + route + '" aria-current="page"');
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html') ||
      menu === undefined || !mounted) throw new Error('工作台首页未正确加载 ' + route);
  return {path:route,status:response.status,digest:digest(html)};
}

async function checkRedirect(origin) {
  const route = '/xieshu/governance/';
  const response = await fetch(origin + route,{redirect:'manual',signal:AbortSignal.timeout(5000)});
  const location = response.headers.get('location');
  if (response.status !== 308 || location !== entries['repo-governance'].href)
    throw new Error('旧文档治理入口未正确跳转 ' + route);
  return {path:route,status:response.status,location};
}

function checkServices(ctx, name) {
  const services = [];
  function requireService(key, methods) {
    const service = ctx.get(key);
    if (!service || (methods ? !methods.every(method => typeof service[method] === 'function') : service !== true))
      throw new Error('工作台服务未正确装配 ' + key);
    services.push(key);
  }
  if (name === 'experiment-records') {
    requireService('experimentRecords',['list','read']);
    requireService('deliveryRecords',['list','read']);
  }
  if (name === 'experiment-runner') requireService('experimentRunner',['start','status']);
  if (name === 'gate-diagnostics') requireService('gateDiagnostics');
  if (name === 'precommit-workbench') requireService('precommitWorkbench');
  return services;
}

export async function probeWorkbenches(catalog, revision, evidence) {
  const {repository,headSha,dirty} = revision;
  if (dirty !== false || repository !== 'wug7077-boop/xieshu-v2' || catalog.repository !== repository ||
      catalog.sourceSha !== headSha || !relativeFile(evidence)) throw new Error('请核对协枢检出、清单提交与证据路径');
  validateCatalog(catalog,{importOnly:true});
  // Derive membership from this checkout. Never load a module or URL named by the caller.
  const expected = {components:[]};
  registerPackages(expected);
  const supplied = new Map(catalog.components.map(row => [row.id,row]));
  if (!isDeepStrictEqual(catalog.assemblies,expected.assemblies) || !expected.assemblies.length ||
      expected.components.some(c => supplied.get(c.id)?.attributes?.plugin !== c.attributes.plugin ||
        supplied.get(c.id)?.version !== c.version)) throw new Error('清单与实际工作台组合、包名或版本不符');
  const components = new Map(expected.components.map(c => [c.id,c.attributes.plugin]));
  const observations = [], checks = [];
  for (const {id:assemblyId,host,profile,componentIds,paths} of expected.assemblies) {
    const profileBytes = readFileSync(path.join(root,paths[0]));
    const manifest = JSON.parse(profileBytes);
    const instance = await startWorkbenchHost(manifest);
    try {
      for (const componentId of componentIds) {
        const plugin = components.get(componentId), name = plugin.split('/').at(-1);
        const services = checkServices(instance.ctx,name);
        const pages = [];
        for (const key of checksByPackage.get(name)) pages.push(await checkPage(instance.origin,key));
        const redirect = name === 'document-governance' ? await checkRedirect(instance.origin) : undefined;
        const observedAt = new Date().toISOString();
        if (!services.length && !pages.length && !redirect) throw new Error('插件缺少可核实的服务或页面 ' + plugin);
        checks.push({assemblyId,componentId,plugin,observedAt,services,pages,...(redirect && {redirect}),profileDigest:digest(profileBytes)});
        observations.push({repository,headSha,assemblyId,host,profile,componentId,observedAt,
          source:'local-cordis',status:'loaded',evidence});
      }
      // Both bundles can own the same prefix. Check the legacy bundle alone
      // before crediting it with the redirect observed in the shared host.
      if (instance.fibers.has('@xieshu-v2/document-governance')) {
        await instance.fibers.get('@xieshu-v2/repo-governance')?.dispose();
        await checkRedirect(instance.origin);
      }
    } finally {
      await instance.dispose();
    }
  }
  return {observations,checks};
}

async function main() {
  const {values} = parseArgs({options:{catalog:{type:'string'},directory:{type:'string'}}});
  if (!values.catalog || !values.directory) throw new Error('需指定 --catalog FILE 与 --directory 新报告目录');
  const directory = path.resolve(values.directory);
  const evidence = path.relative(root,path.join(directory,'evidence.json'));
  if (!relativeFile(evidence) || !path.relative(root,directory).startsWith('.xieshu/reports/') ||
      realpathSync(path.dirname(directory)) !== path.dirname(directory)) {
    throw new Error('请指定协枢 .xieshu/reports 下的新目录，父目录须已存在且不能使用软链接');
  }
  if (existsSync(directory)) throw new Error('目录已存在，请为新观测另选目录');
  const revision = checkout(root);
  const bytes = readFileSync(values.catalog);
  const {observations,checks} = await probeWorkbenches(JSON.parse(bytes),revision,evidence);
  if (!isDeepStrictEqual(checkout(root),revision) || !readFileSync(values.catalog).equals(bytes)) {
    throw new Error('装配期间检出或清单发生变化，未生成回执');
  }
  mkdirSync(directory);
  const save = (name,data) => writeFileSync(path.join(directory,name),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
  save('evidence.json',{schemaVersion:1,repository:revision.repository,headSha:revision.headSha,
    source:'local-cordis',catalogDigest:digest(bytes),node:process.version,checks});
  save('observations.json',observations);
  console.log('本机临时装配核对完成，已释放宿主。' + observations.length + ' 条记录写入 ' +
    path.join(directory,'observations.json'));
}

if (import.meta.main) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
