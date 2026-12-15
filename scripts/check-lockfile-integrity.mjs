#!/usr/bin/env node
/**
 * 零外部依赖锁文件完整性检查：
 * 核对 package.json、package-lock.json 与所有 npm workspaces 清单是否存在、无冲突标记且依赖声明一致。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONFLICT_MARKER_RE = /^(?:<{7}(?: .*)?|={7}|>{7}(?: .*)?)$/m;

function readJsonChecked(absPath, relPath, violations) {
  if (!existsSync(absPath)) {
    violations.push({ path: relPath, message: `缺少文件 ${relPath}` });
    return null;
  }
  const raw = readFileSync(absPath, 'utf8');
  if (CONFLICT_MARKER_RE.test(raw)) {
    violations.push({ path: relPath, message: `${relPath} 包含 Git 合并冲突标记` });
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    violations.push({ path: relPath, message: `${relPath} JSON 解析失败：${error.message}` });
    return null;
  }
}

function compareDepMap(pkgMap, lockMap, field, relPath, violations) {
  const expected = pkgMap && typeof pkgMap === 'object' ? pkgMap : {};
  const actual = lockMap && typeof lockMap === 'object' ? lockMap : {};
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of [...keys].sort()) {
    if (expected[key] !== actual[key]) {
      violations.push({
        path: relPath,
        message: `${relPath}#${field}["${key}"] (${expected[key] ?? '<missing>'}) 与 package-lock.json (${actual[key] ?? '<missing>'}) 不一致`,
      });
    }
  }
}

function expandWorkspaces(rootDir, patterns) {
  const dirs = [];
  for (const pat of patterns ?? []) {
    if (typeof pat !== 'string' || !pat.trim()) continue;
    if (pat.endsWith('/*')) {
      const parent = pat.slice(0, -2);
      const absParent = path.join(rootDir, parent);
      if (!existsSync(absParent)) continue;
      for (const entry of readdirSync(absParent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const rel = `${parent}/${entry.name}`;
        if (existsSync(path.join(rootDir, rel, 'package.json'))) {
          dirs.push(rel);
        }
      }
    } else if (existsSync(path.join(rootDir, pat, 'package.json'))) {
      dirs.push(pat);
    }
  }
  return [...new Set(dirs)].sort();
}

export function checkLockfileIntegrity({ rootDir = process.cwd() } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const violations = [];

  const pkg = readJsonChecked(path.join(resolvedRoot, 'package.json'), 'package.json', violations);
  const lock = readJsonChecked(path.join(resolvedRoot, 'package-lock.json'), 'package-lock.json', violations);

  let checkedWorkspaces = 0;
  if (pkg && lock) {
    if (!Number.isSafeInteger(lock.lockfileVersion) || lock.lockfileVersion < 2) {
      violations.push({
        path: 'package-lock.json',
        message: `package-lock.json lockfileVersion 无效：${String(lock.lockfileVersion)}`,
      });
    }
    const packages = lock.packages && typeof lock.packages === 'object' ? lock.packages : null;
    const rootEntry = packages?.[''];
    if (!rootEntry || typeof rootEntry !== 'object') {
      violations.push({
        path: 'package-lock.json',
        message: 'package-lock.json 缺少根包条目 packages[""]',
      });
    } else {
      if (pkg.name && rootEntry.name !== pkg.name) {
        violations.push({
          path: 'package-lock.json',
          message: `package-lock.json 根包名称 (${rootEntry.name}) 与 package.json (${pkg.name}) 不一致`,
        });
      }
      compareDepMap(pkg.dependencies, rootEntry.dependencies, 'dependencies', 'package.json', violations);
      compareDepMap(pkg.devDependencies, rootEntry.devDependencies, 'devDependencies', 'package.json', violations);
      compareDepMap(pkg.optionalDependencies, rootEntry.optionalDependencies, 'optionalDependencies', 'package.json', violations);
    }

    const workspaces = expandWorkspaces(resolvedRoot, pkg.workspaces);
    checkedWorkspaces = workspaces.length;
    for (const wsRel of workspaces) {
      const wsPkgRel = `${wsRel}/package.json`;
      const wsPkg = readJsonChecked(path.join(resolvedRoot, wsPkgRel), wsPkgRel, violations);
      if (!wsPkg || !packages) continue;
      const lockEntry = packages[wsRel];
      if (!lockEntry || typeof lockEntry !== 'object') {
        violations.push({
          path: wsPkgRel,
          message: `package-lock.json 缺少 workspace "${wsRel}" 登记条目`,
        });
        continue;
      }
      if (wsPkg.name && lockEntry.name && lockEntry.name !== wsPkg.name) {
        violations.push({
          path: wsPkgRel,
          message: `workspace "${wsRel}" 名称 (${wsPkg.name}) 与 package-lock.json (${lockEntry.name}) 不一致`,
        });
      }
      compareDepMap(wsPkg.dependencies, lockEntry.dependencies, 'dependencies', wsPkgRel, violations);
      compareDepMap(wsPkg.devDependencies, lockEntry.devDependencies, 'devDependencies', wsPkgRel, violations);
      compareDepMap(wsPkg.peerDependencies, lockEntry.peerDependencies, 'peerDependencies', wsPkgRel, violations);
    }
  }

  return {
    ok: violations.length === 0,
    checkedWorkspaces,
    violations,
  };
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const positional = args.filter(a => a !== '--json');
  const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
  const rootDir = positional[0] ? path.resolve(positional[0]) : defaultRoot;
  const result = checkLockfileIntegrity({ rootDir });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`锁文件完整性检查通过（根清单与 ${result.checkedWorkspaces} 个 workspace 与 package-lock.json 一致）。`);
  } else {
    for (const item of result.violations) {
      console.error(`${item.path} [lockfile-integrity] ${item.message}`);
    }
    console.error(`锁文件完整性检查失败：共 ${result.violations.length} 处不一致。`);
  }
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
