// Operator opt-in for this installed release only. No commands, selectors or
// checkout paths are accepted from a managed project.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {reportCatalog} from '@xieshu-v2/quality-center/records';
import {scanProject} from './scan.mjs';
import {commands} from './observe-interfaces.mjs';
import {beginRound} from './mainline.mjs';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {checkout} from './checkout.mjs';
import {collect} from './adapters/index.mjs';
import {observeFile} from './adapters/node.mjs';
import regression from './pilots/xieshu-regression.json' with {type:'json'};

export const selfRoot = resolve(import.meta.dirname,'../..');
export const selfRepository = 'wug7077-boop/xieshu-v2';
const special = new Map([
  ['test/benchmark-hook-cold-start.test.mjs','XIESHU_BENCH_SMOKE'],
  ['test/stop-guard-hook.test.mjs','XIESHU_STOP_GUARD_LATENCY'],
  ['test/integration/baseline-4449faf-hooks.test.mjs',null],
  ['test/integration/baseline-4449faf-independence.test.mjs',null],
]);

export function specialGroups(catalog) {
  const groups = Map.groupBy(catalog.cases,c=>c.file);
  const expected = new Map();
  for (const file of special.keys()) {
    const group = regression[file];
    for (const id of group.special) expected.set(id,{file,name:group.selectors[id]});
  }
  for (const {id,file,name,level} of catalog.cases) {
    if (['L0','L1'].includes(level)) continue;
    const entry = expected.get(id);
    if (level!=='L3' || entry?.file!==file || entry.name!==name) throw new Error('未核准的协枢专项 '+id);
    expected.delete(id);
  }
  if (expected.size) throw new Error('缺少协枢专项用例');
  return [...special.keys()].map(file=>[file,groups.get(file)]);
}

function run(script,...args) {
  return execFileSync(process.execPath,[join(import.meta.dirname,script),...args],
    {cwd:selfRoot,timeout:120000,maxBuffer:8*1024*1024});
}

// Compare to the release's own reviewed manifest, never to a report's
// self-declared subset. The stored catalog is the public projection.
export function releaseManifest() {
  const bytes = run('xieshu-sample.mjs');
  const catalog = reportCatalog(JSON.parse(bytes));
  specialGroups(catalog);
  const {sources,tests,truncated} = scanProject(selfRoot,'node');
  return {catalog,sources,tests,truncated,digest:createHash('sha256').update(bytes).digest('hex')};
}

export function selfReceipt(row,manifest) {
  if (!row || row.dirty || row.checkoutChanged || row.headSha!==manifest.catalog.sourceSha ||
      row.catalogDigest!==manifest.digest || !isDeepStrictEqual(row.catalog,manifest.catalog)) return false;
  const {scan,observations} = row.governance ?? {};
  if (manifest.truncated || !scan?.testSelectors || scan.truncated || scan.testSelectors.truncated ||
      !isDeepStrictEqual(scan.sources,manifest.sources) || !isDeepStrictEqual(scan.tests,manifest.tests)) return false;
  if (!manifest.catalog.assemblies.every(a=>a.componentIds.every(id=>observations?.some(o=>
    o.assemblyId===a.id && o.componentId===id && o.source==='local-cordis')))) return false;
  if (!commands.every(([command,components,flags])=>row.observation?.interfaces.some(o=>
    o.id==='orca '+command && components.every(id=>o.componentIds.includes(id)) &&
    [...flags,'--environment','--json'].every(flag=>o.required.includes(flag))))) return false;
  const scanned = new Set(scan.testSelectors.files.map(f=>f.file));
  const files = new Map(row.files.map(f=>[f.file,f]));
  return [...Map.groupBy(manifest.catalog.cases,c=>c.file)].every(([file,cases])=>{
    const receipt = files.get(file);
    return scanned.has(file) && receipt?.wholeFile && receipt.enumerated===cases.length &&
      cases.every(c=>receipt.results.some(r=>r.id===c.id && ['pass','fail'].includes(r.status)));
  });
}

export async function selfInputs({round='development',directory,output}) {
  if (!['development','mainline'].includes(round) || !output) throw new Error('协枢采集需要 --output 和有效轮次');
  if (existsSync(output)) throw new Error('输出文件已存在，保留原始证据');
  const revision = checkout(selfRoot);
  if (revision.repository!==selfRepository || revision.dirty) throw new Error('需要干净的协枢发行检出');
  const reference = await beginRound(selfRoot,revision,round,directory);
  const reports = join(selfRoot,'.xieshu','reports');
  for (const dir of [join(selfRoot,'.xieshu'),reports]) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    if (realpathSync(dir)!==dir) throw new Error('协枢采集目录不能使用软链接');
  }
  // The assembly observations link back to evidence.json. Retain the original
  // alongside its catalog; only normalized fields enter shared snapshots.
  const work = mkdtempSync(join(reports,'self-'));
  const catalog = join(work,'catalog.json'), host = join(work,'host'), interfaces = join(work,'interfaces.json');
  writeFileSync(catalog,run('xieshu-sample.mjs'),{flag:'wx'});
  run('observe-workbenches.mjs','--catalog',catalog,'--directory',host);
  let observation;
  try { observation = run('observe-interfaces.mjs'); }
  catch (error) {
    // Exit 1 carries normalized unavailable observations. Preserve this gap
    // without losing unrelated test evidence; malformed input still fails.
    if (error.status!==1 || !error.stdout?.length) throw error;
    observation = error.stdout;
  }
  writeFileSync(interfaces,observation,{flag:'wx'});
  if (!isDeepStrictEqual(checkout(selfRoot),revision)) throw new Error('协枢观测期间检出发生变化');
  return {reference,values:{root:selfRoot,catalog,observations:join(host,'observations.json'),
    interfaces,round,output,directory}};
}

export async function collectSelf(root,catalog) {
  const revision = checkout(root);
  if (root!==selfRoot || revision.dirty || revision.repository!==selfRepository ||
    catalog.repository!==selfRepository || revision.headSha!==catalog.sourceSha) throw new Error('协枢检出与采集清单不一致');
  const groups = specialGroups(catalog);
  const cases = catalog.cases.filter(c=>!special.has(c.file));
  const result = await collect({root,adapter:'node',catalog:{cases},wholeFiles:true,jobs:4});
  // Run performance probes serially, after all ordinary workers have exited.
  for (const [file,items] of groups) {
    const flag = special.get(file);
    const prior = flag && process.env[flag];
    try {
      if (flag) process.env[flag]='1';
      result.files.push(await observeFile(root,file,items,{wholeFiles:true}));
    } finally {
      if (flag && prior===undefined) delete process.env[flag];
      else if (flag) process.env[flag]=prior;
    }
  }
  return result;
}
