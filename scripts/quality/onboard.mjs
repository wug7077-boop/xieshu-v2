import {createHash} from 'node:crypto';
import {lstat,readFile,readdir,realpath,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {repositoryId,validateCatalog} from '@xieshu-v2/quality-center/catalog';
import {openProjectStore} from '../../src/control/project-store.mjs';
import {selfRoot,selfRepository} from './self.mjs';
import {checkoutRepository} from './checkout.mjs';

const pathValue = value => typeof value === 'string' && value.trim() && !value.includes('\0');
export async function catalogDigest(catalog,repository) {
  const bytes=await readFile(catalog);
  const data=JSON.parse(bytes);
  validateCatalog(data,{importOnly:true});
  if (data.repository!==repository) throw new Error('项目身份不符');
  return createHash('sha256').update(bytes).digest('hex');
}

function allowedProject(p) {
  if (!repositoryId(p?.repository) || p.repository.startsWith('local/')) return false;
  if (p.collector !== undefined) {
    return p.collector==='xieshu-release' && p.repository===selfRepository && Object.keys(p).length===2;
  }
  return pathValue(p.root) && (p.catalog===undefined || pathValue(p.catalog)) &&
    (p.observations===undefined || (p.catalog && pathValue(p.observations))) &&
    Object.keys(p).every(k=>['repository','root','catalog','observations'].includes(k));
}

async function settings(config, registry) {
  if (config === undefined && registry) return [];
  const data = JSON.parse(await readFile(config,'utf8'));
  const projects = data?.projects;
  if (data?.schemaVersion !== 1 || Object.keys(data).some(k=>!['schemaVersion','projects'].includes(k)) || !Array.isArray(projects) || (!projects.length && !registry) || projects.length>100 ||
    !projects.every(allowedProject) ||
    new Set(projects.map(p=>p.repository.toLowerCase())).size !== projects.length) {
    throw new Error('请配置不重复的 GitHub 项目、检出路径和可选清单，不接受项目命令');
  }
  return projects.map(({repository,root,catalog,observations,collector})=>collector ?
    {repository,root:selfRoot,collector} : {repository,root:resolve(dirname(config),root),
    catalog:catalog && resolve(dirname(config),catalog),observations:observations && resolve(dirname(config),observations)});
}

// The operator's registry can restrict a local allowlist, never expand execution rights.
function activeProjects(registry) {
  let store;
  try {
    store=openProjectStore(registry,{readOnly:true});
    const active=store.projects().filter(p=>p.state==='active').map(p=>p.profile.repository);
    if (active.length>100 || active.some(repo=>!repositoryId(repo) || repo.startsWith('local/')) ||
        new Set(active.map(repo=>repo.toLowerCase())).size!==active.length) throw new Error();
    return active;
  } catch {
    throw new Error('受管项目名册不可用或超出 100 个活跃项目，请核对登记库');
  } finally {
    store?.close();
  }
}

export async function targets({config,registry}) {
  if (registry!==undefined && !pathValue(registry)) throw new Error('请指定受管项目名册');
  const rows=await settings(config,registry);
  if (!registry) return rows;
  const map=new Map(rows.map(p=>[p.repository,p]));
  const active=activeProjects(registry);
  return [...active.map(repository=>map.get(repository) ?? {repository,status:'unconfigured'}),
    ...rows.filter(p=>!active.includes(p.repository)).map(({repository})=>({repository,status:'inactive'}))];
}

async function candidates(workspace,allowed) {
  const matches=new Map();
  if (!workspace) return matches;
  const base=await realpath(workspace);
  for (const entry of await readdir(base,{withFileTypes:true})) {
    if (!entry.isDirectory()) continue;
    const root=join(base,entry.name);
    try {
      const git=await lstat(join(root,'.git'));
      if (!git.isDirectory() && !git.isFile()) continue;
      const repository=checkoutRepository(root);
      if (!allowed.has(repository)) continue;
      const list=matches.get(repository) ?? [];
      list.push(root);
      matches.set(repository,list);
    } catch { /* Unrelated or unreadable checkouts are not candidates. */ }
  }
  return matches;
}

export async function onboard(options) {
  if (!options.registry || !options.output) throw new Error('请指定 --registry 和新建的 --output 配置路径');
  const rows=await targets(options);
  const found=await candidates(options.workspace,new Set(rows.filter(p=>!p.root).map(p=>p.repository)));
  const draft=[], projects=[];
  for (const {repository,root,catalog,observations,collector,status} of rows) {
    if (status==='inactive') { projects.push({repository,status}); continue; }
    const paths=root ? [root] : found.get(repository) ?? [];
    if (paths.length!==1) {
      projects.push({repository,status:paths.length?'ambiguous':'unconfigured'});
      continue;
    }
    try {
      const path=await realpath(paths[0]);
      if (checkoutRepository(path)!==repository) throw new Error();
      if (collector) {
        draft.push({repository,collector});
        projects.push({repository,status:'configured',collector});
        continue;
      }
      draft.push({repository,root:path,catalog,observations});
      const hint=await lstat(join(path,'.xieshu/quality/project.json')).then(s=>s.isFile(),()=>false);
      const verified=catalog && await catalogDigest(catalog,repository).catch(()=>null);
      const state=!catalog?'observe-only':verified?'configured':'catalog-invalid';
      projects.push({repository,status:state,catalogCandidate:hint});
    } catch {
      projects.push({repository,status:'unavailable'});
    }
  }
  await writeFile(options.output,JSON.stringify({schemaVersion:1,projects:draft},null,2)+'\n',{flag:'wx',mode:0o600});
  return {projects,needsReview:!projects.length || projects.some(p=>p.status!=='configured')};
}
