#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'experiment' },
    port: { type: 'string', default: '4328' },
    reports: { type: 'string', multiple: true, default: [] },
    'temporal-address': { type: 'string' },
    'project-admin': { type: 'boolean' },
    'dump-config': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log(
    'npm run workbench -- [--profile observe|experiment|project-admin] [--port 4328] [--reports <试验父目录>] [--temporal-address host:port] [--project-admin] [--dump-config]',
  );
  process.exit(0);
}
const profileName = values.profile;
const temporalAddress =
  values['temporal-address'] ?? process.env.TEMPORAL_ADDRESS;
if (!['observe', 'experiment', 'project-admin'].includes(profileName))
  throw new Error('工作台 profile 应为 observe、experiment 或 project-admin');
const standaloneAdmin = profileName === 'project-admin';
const enableProjectAdmin = standaloneAdmin || values['project-admin'];
const projectAdminBundle = '@xieshu-v2/project-admin';
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('端口应在 1 到 65535 之间');
const { stdout } = await promisify(execFile)(
  'git',
  ['rev-parse', '--path-format=absolute', '--git-common-dir'],
  { cwd: root },
);
const common = stdout.trim();
const roots = [
  ...new Set([
    path.join(common, 'experiments'),
    path.join(path.dirname(common), '.xieshu', 'reports'),
    ...values.reports.map((dir) => path.resolve(dir)),
  ]),
];
const home = await mkdtemp(path.join(os.tmpdir(), 'xieshu-v2-dsh-'));
try {
  const profile = path.join(home, 'profiles', profileName);
  await mkdir(profile, { recursive: true });
  const manifest = JSON.parse(
    await readFile(
      path.join(root, 'profiles/dsh', profileName + '.json'),
      'utf8',
    ),
  );
  if (enableProjectAdmin && !standaloneAdmin) {
    manifest.dependencies[projectAdminBundle] = '0.1.0';
    manifest.dsh.profile.bundles.push(projectAdminBundle);
  }
  await writeFile(path.join(profile, 'package.json'), JSON.stringify(manifest));
  await symlink(
    path.join(root, 'node_modules'),
    path.join(profile, 'node_modules'),
    'dir',
  );
  // The experiment bundle already supplies the listener in combined profiles.
  const listener = {
    id: 'xieshu-v2-webserver',
    config: { host: '127.0.0.1', port },
  };
  const patch = standaloneAdmin
    ? [{ insert: [{ ...listener, name: '@deepseek-ai/dsh-host-webserver' }] }]
    : [
        listener,
        {
          id: 'xieshu-v2-experiment-records',
          config: {
            roots,
            repository: root,
            ...(temporalAddress ? { temporalAddress } : {}),
            signoffRoot: path.join(path.dirname(common), '.xieshu', 'signoff'),
          },
        },
      ];
  if (enableProjectAdmin) {
    patch.push({
      id: 'xieshu-v2-project-admin',
      config: {
        repository: root,
        ...(temporalAddress && { temporalAddress }),
        experimentNavigation: !standaloneAdmin,
      },
    });
  }
  if (profileName === 'experiment')
    patch.push({
      id: 'xieshu-v2-experiment-runner',
      config: { repository: root },
    });
  await writeFile(
    path.join(profile, 'cordis.patch.yml'),
    JSON.stringify(patch),
  );
  const args = ['--profile', profileName];
  if (values['dump-config']) args.push('--dump-config');
  const host = spawn('dsh', args, {
    cwd: root,
    env: { ...process.env, DSH_HOME: home },
    stdio: 'inherit',
  });
  const stop = () => host.kill('SIGTERM');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      host.once('error', reject);
      host.once('exit', (code, signal) =>
        resolve(code ?? (signal === 'SIGTERM' ? 0 : 1)),
      );
    });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.error(
      '请先安装 DSH 宿主：npm install -g @deepseek-ai/dsh@0.2.2-rc.1',
    );
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
