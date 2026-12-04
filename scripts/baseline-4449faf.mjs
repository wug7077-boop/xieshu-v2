#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const intake = fileURLToPath(new URL('./baseline-4449faf-intake.mjs', import.meta.url));
const baseline = '4449fafa2b2ecc7e3fa64d185321b98f9a6c9486';

const { values } = parseArgs({
  options: {
    smoke: { type: 'boolean' }, samples: { type: 'string' }, product: { type: 'string' },
    'allow-dirty': { type: 'boolean' },
    'hooks-only': { type: 'boolean' }, 'independence-only': { type: 'boolean' }, help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log('node scripts/baseline-4449faf.mjs [--smoke | --samples N] [--hooks-only | --independence-only] [--product <checkout>] [--allow-dirty]');
  console.log('默认每组 120 个样本。--smoke 每组 1 个样本。独立性验证需要 Linux、bwrap 与 Temporal CLI。');
  process.exit(0);
}
if ((values['hooks-only'] && values['independence-only']) || (values.smoke && values.samples !== undefined)) {
  throw new Error('采样选项或运行模式互斥，请查看 --help');
}
const samples = values.smoke ? 1 : Number(values.samples ?? '120');
if (!Number.isSafeInteger(samples) || samples < 1 || (values.samples !== undefined && !/^\d+$/.test(values.samples))) {
  throw new Error('--samples 需要正整数');
}

const product = await realpath(values.product ?? root);
const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'xieshu-baseline-4449faf-')));
const isolated = path.join(scratch, 'isolated');
const home = path.join(isolated, 'home');
await mkdir(home, { recursive: true, mode: 0o700 });
const cliOverride = process.env.TEMPORAL_CLI;
const isolatedEnv = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  LANG: 'C.UTF-8',
  HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.state'),
  XDG_DATA_HOME: path.join(home, '.data'), XDG_CACHE_HOME: path.join(home, '.cache'),
  TMPDIR: isolated, npm_config_cache: path.join(home, 'npm-cache'),
  SWC_NATIVE_BINDING_CACHE: path.join(home, 'swc-native-cache'),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file',
  XIESHU_STATE_DIR: path.join(isolated, 'state'),
};
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, isolatedEnv);

const git = async (...args) => (await exec('git', args, { cwd: product })).stdout.trim();

async function verifyIndependence() {
  const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
  const cached = path.join(common, 'experiment-tools', 'temporal');
  const cli = cliOverride || (await access(cached).then(() => cached, () => 'temporal'));
  const temporal = cli.includes(path.sep) ? path.resolve(cli) : cli;
  const evidenceDir = path.join(scratch, 'issue-intake');
  const { stdout } = await exec('bwrap', [
    '--die-with-parent', '--unshare-net', '--unshare-pid', '--new-session',
    '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--bind', scratch, scratch,
    '--chdir', product, process.execPath, intake, product, evidenceDir,
  ], { timeout: 310_000, env: { ...isolatedEnv, TEMPORAL_CLI: temporal } });
  return JSON.parse(stdout);
}

try {
  const reportPath = path.join(scratch, 'baseline.json');
  const dirty = Boolean(await git('status', '--porcelain', '--untracked-files=normal'));
  if (dirty && !values['allow-dirty']) {
    throw new Error(`产品检出存在未提交改动：${product}。如需采样当前工作区，请传入 --allow-dirty`);
  }
  const revision = await git('rev-parse', '--verify', 'HEAD');
  const result = { formatVersion: 1, baseline, revision, dirty, reportPath };
  if (!values['independence-only']) {
    const { measureHooks } = await import('./baseline-4449faf-hooks.mjs');
    result.hooks = await measureHooks({ product, scratch: isolated, samples });
  }
  if (!values['hooks-only']) {
    result.independence = await verifyIndependence();
    if (result.independence.revision !== revision) throw new Error('S11 产品提交与报告不符');
  }
  const output = JSON.stringify(result, null, 2) + '\n';
  await writeFile(reportPath, output, { flag: 'wx', mode: 0o600 });
  await rm(isolated, { recursive: true });
  process.stdout.write(output);
} catch (error) {
  console.error('基线验证失败，临时证据目录 ' + scratch);
  throw error;
}
