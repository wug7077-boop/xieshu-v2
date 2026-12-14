import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function listDshProfiles() {
  const dir = path.join(repoRoot, 'profiles/dsh');
  const entries = (await readdir(dir)).filter(name => name.endsWith('.json')).sort();
  return Promise.all(
    entries.map(async file => ({
      name: file.replace(/\.json$/, ''),
      file,
      manifest: JSON.parse(await readFile(path.join(dir, file), 'utf8')),
    })),
  );
}

test('全部 profiles/dsh/*.json 声明的工作区包与 profiles/product.json 允许路径均真实存在', async () => {
  const pkgDirs = await readdir(path.join(repoRoot, 'packages'));
  const workspacePackages = new Set();
  for (const dir of pkgDirs) {
    const pkgPath = path.join(repoRoot, 'packages', dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    workspacePackages.add(pkg.name);
  }

  const profiles = await listDshProfiles();
  assert.ok(profiles.length >= 10, `预期至少 10 个 DSH profile，实际为 ${profiles.length}`);

  for (const { name, manifest } of profiles) {
    const bundles = manifest?.dsh?.profile?.bundles ?? [];
    const deps = manifest?.dependencies ?? {};
    assert.ok(bundles.length > 0, `profile ${name} 不应为空 bundles`);
    for (const bundle of bundles) {
      assert.ok(Object.hasOwn(deps, bundle), `profile ${name} 的 dependencies 缺少 ${bundle}`);
      if (bundle.startsWith('@xieshu-v2/')) {
        assert.ok(workspacePackages.has(bundle), `profile ${name} 引用了不存在的工作区包 ${bundle}`);
      }
    }
  }

  const productProfile = JSON.parse(await readFile(path.join(repoRoot, 'profiles/product.json'), 'utf8'));
  for (const allowedPath of productProfile.allowedPaths) {
    assert.equal(existsSync(path.join(repoRoot, allowedPath)), true, `profiles/product.json 缺少路径：${allowedPath}`);
  }
});

test('全部 DSH profile 与叠加开关通过 bin/workbench.mjs --dump-config 且不泄漏明文 token', async t => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'xieshu-workbench-profiles-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  await writeFile(
    path.join(scratch, 'dsh'),
    `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const [option, profile, mode] = process.argv.slice(2);
if (option !== '--profile' || mode !== '--dump-config') process.exit(2);
const base = join(process.env.DSH_HOME, 'profiles', profile);
const pkg = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'));
const patch = JSON.parse(readFileSync(join(base, 'cordis.patch.yml'), 'utf8'));
console.log(JSON.stringify({ bundles: pkg.dsh.profile.bundles, patch }));
`,
    { mode: 0o700 },
  );

  const secretToken = 'sentinel-secret-token-9f4e2a';
  const credentialFile = path.join(scratch, 'workbench-cred.json');
  await writeFile(credentialFile, JSON.stringify({ api: 'http://127.0.0.1:54330', token: secretToken }), 'utf8');
  const env = {
    ...process.env,
    PATH: scratch + path.delimiter + process.env.PATH,
    XIESHU_COMMUNICATION_API: 'http://127.0.0.1:54330',
    XIESHU_WORKBENCH_CREDENTIAL: credentialFile,
  };

  for (const { name } of await listDshProfiles()) {
    const { stdout } = await exec(
      process.execPath,
      ['bin/workbench.mjs', '--profile', name, '--port', '44123', '--dump-config'],
      { cwd: repoRoot, env },
    );
    assert.equal(stdout.includes(secretToken), false, `profile=${name} 泄漏了明文 token`);
    const parsed = JSON.parse(stdout);
    assert.ok(Array.isArray(parsed.bundles) && parsed.bundles.length > 0);
    assert.match(JSON.stringify(parsed.patch), /"port":44123/);
  }

  const { stdout: combinedOut } = await exec(
    process.execPath,
    [
      'bin/workbench.mjs', '--profile', 'observe',
      '--project-admin', '--document-governance', '--precommit', '--gate-diagnostics',
      '--dump-config',
    ],
    { cwd: repoRoot, env },
  );
  assert.equal(combinedOut.includes(secretToken), false);
  const combined = JSON.parse(combinedOut);
  for (const bundle of [
    '@xieshu-v2/project-admin',
    '@xieshu-v2/document-governance',
    '@xieshu-v2/precommit-workbench',
    '@xieshu-v2/gate-diagnostics',
  ]) {
    assert.ok(combined.bundles.includes(bundle), `组合 observe 缺少 ${bundle}`);
  }
});

test('bin/workbench.mjs 拒绝未知 profile 名称与越界端口', async () => {
  await assert.rejects(
    exec(process.execPath, ['bin/workbench.mjs', '--profile', 'nonexistent-profile', '--dump-config'], { cwd: repoRoot }),
    error => /工作台 profile 应为/.test(error.stderr ?? ''),
  );
  for (const badPort of ['0', '65536', 'abc']) {
    await assert.rejects(
      exec(process.execPath, ['bin/workbench.mjs', '--profile', 'observe', '--port', badPort, '--dump-config'], { cwd: repoRoot }),
      error => /端口应在 1 到 65535 之间/.test(error.stderr ?? ''),
    );
  }
});
