// Operator opt-in for this installed release only. No commands, selectors or
// checkout paths are accepted from a managed project.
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

export function selfReceipt(row) {
  if (!row || row.catalog.sourceSha!==row.headSha || row.dirty || row.checkoutChanged) return false;
  const files = new Map(row.files.map(f=>[f.file,f]));
  try {
    specialGroups(row.catalog);
    return [...Map.groupBy(row.catalog.cases,c=>c.file)].every(([file,cases])=>{
      const receipt = files.get(file);
      return receipt?.wholeFile && receipt.enumerated!==undefined &&
        cases.every(c=>receipt.results.some(r=>r.id===c.id && ['pass','fail'].includes(r.status)));
    });
  } catch { return false; }
}

export function selfInputs({round='development',directory,output}) {
  if (!['development','mainline'].includes(round) || !output) throw new Error('协枢采集需要 --output 和有效轮次');
  if (existsSync(output)) throw new Error('输出文件已存在，保留原始证据');
  const revision = checkout(selfRoot);
  if (revision.repository!==selfRepository || revision.dirty) throw new Error('需要干净的协枢发行检出');
  const reports = join(selfRoot,'.xieshu','reports');
  for (const dir of [join(selfRoot,'.xieshu'),reports]) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    if (realpathSync(dir)!==dir) throw new Error('协枢采集目录不能使用软链接');
  }
  // The assembly observations link back to evidence.json. Retain the original
  // alongside its catalog; only normalized fields enter shared snapshots.
  const work = mkdtempSync(join(reports,'self-'));
  const catalog = join(work,'catalog.json'), host = join(work,'host'), interfaces = join(work,'interfaces.json');
  const run = (script,...args)=>execFileSync(process.execPath,[join(import.meta.dirname,script),...args],
    {cwd:selfRoot,timeout:120000,maxBuffer:8*1024*1024});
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
  return ['collect','--root',selfRoot,'--catalog',catalog,'--observations',join(host,'observations.json'),
    '--interfaces',interfaces,'--round',round,'--output',output,...(directory===undefined?[]:['--directory',directory])];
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
