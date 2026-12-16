// Historical diagnostics only. Never load a live workspace package into an archive.
import {existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync} from 'node:fs';
import path from 'node:path';
import {checkout} from './checkout.mjs';

export function archiveModules(root, dependencyRoot) {
  if (dependencyRoot === undefined) return path.join(root,'node_modules');
  const source = realpathSync(dependencyRoot);
  if (checkout(source).repository !== 'wug7077-boop/xieshu-v2') throw new Error('归档依赖须来自可信的协枢仓库检出');
  const modules = path.join(source,'node_modules');
  if (realpathSync(modules) !== modules) throw new Error('归档依赖目录不能为软链接');
  return modules;
}

export function linkArchiveModules(dir, installed) {
  const modules = path.join(dir,'node_modules');
  mkdirSync(path.join(modules,'@xieshu-v2'),{recursive:true});
  for (const dep of readdirSync(installed)) {
    if (dep.startsWith('.') || dep === '@xieshu-v2') continue;
    symlinkSync(path.join(installed,dep),path.join(modules,dep),'dir');
  }
  // src/domain became a workspace after the historical #306 and #329 fixes.
  const packages = readdirSync(path.join(dir,'packages')).map(pkg => 'packages/' + pkg);
  if (existsSync(path.join(dir,'src/domain/package.json'))) packages.push('src/domain');
  for (const pkg of packages) {
    const location = path.join(dir,pkg);
    const {name} = JSON.parse(readFileSync(path.join(location,'package.json')));
    if (/^@xieshu-v2\/[\w-]+$/.test(name)) symlinkSync(location,path.join(modules,name),'dir');
  }
}
