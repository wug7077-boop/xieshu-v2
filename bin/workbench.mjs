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
    precommit: { type: 'boolean' },
    'gate-diagnostics': { type: 'boolean' },
    quality: { type: 'boolean' },
    'agent-profiles': { type: 'boolean' },
    'container-config': { type: 'boolean' },
    communication: { type: 'boolean' },
    orchestration: { type: 'boolean' },
    'document-governance': { type: 'boolean' },
    'repo-governance': { type: 'boolean' },
    'dump-config': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log(
    'npm run workbench -- [--profile observe|experiment|orchestration|project-admin|document-governance|repo-governance|precommit|gate-diagnostics|quality|communication|observer|agent-profiles|container-config] [--port 4328] [--reports <试验父目录>] [--orchestration] [--project-admin] [--document-governance] [--repo-governance] [--precommit] [--gate-diagnostics] [--quality] [--communication] [--agent-profiles] [--container-config] [--dump-config]',
  );
  process.exit(0);
}
const profileName = values.profile;
const temporalAddress =
  values['temporal-address'] ?? process.env.TEMPORAL_ADDRESS;
if (!['observe', 'experiment', 'orchestration', 'project-admin', 'document-governance', 'repo-governance', 'precommit', 'gate-diagnostics', 'quality', 'communication', 'observer', 'agent-profiles', 'container-config'].includes(profileName))
  throw new Error('工作台 profile 应为 observe、experiment、orchestration、project-admin、document-governance、repo-governance、precommit、gate-diagnostics、quality、communication、observer、agent-profiles 或 container-config');
const standaloneAdmin = profileName === 'project-admin';
const enableProjectAdmin = standaloneAdmin || values['project-admin'];
const enableGovernance = profileName === 'document-governance' || values['document-governance'];
const enablePrecommit = profileName === 'precommit' || values.precommit;
const enableGateDiagnostics = profileName === 'gate-diagnostics' || values['gate-diagnostics'];
const enableQuality = profileName === 'quality' || values.quality;
const standalone = !['observe', 'experiment'].includes(profileName);
const enableOrchestration = !standalone || profileName === 'orchestration' || values.orchestration;
const enableCommunication =
  !standalone || profileName === 'communication' || values.communication;
const enableObserver = !standalone || profileName === 'observer';
const enableAgentProfiles = !standalone || profileName === 'agent-profiles' || values['agent-profiles'];
const enableContainerConfig = !standalone || profileName === 'container-config' || values['container-config'];
const enableRepoGovernance = !standalone || profileName === 'repo-governance' || profileName === 'document-governance' || values['repo-governance'];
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
  for (const [enabled, bundle] of [
    [enableProjectAdmin, '@xieshu-v2/project-admin'],
    [enablePrecommit, '@xieshu-v2/precommit-workbench'],
    [enableGovernance, '@xieshu-v2/document-governance'],
    [enableGateDiagnostics, '@xieshu-v2/gate-diagnostics'],
    [enableQuality, '@xieshu-v2/quality-center'],
    [enableAgentProfiles, '@xieshu-v2/agent-profiles'],
    [enableContainerConfig, '@xieshu-v2/container-config'],
    [enableCommunication, '@xieshu-v2/communication'],
    [enableOrchestration, '@xieshu-v2/orchestration-board'],
    [enableRepoGovernance, '@xieshu-v2/repo-governance'],
  ]) {
    if (enabled && !manifest.dsh.profile.bundles.includes(bundle)) {
      manifest.dependencies[bundle] = '0.1.0';
      manifest.dsh.profile.bundles.push(bundle);
    }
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
  const patch = standalone
    ? [{ insert: [{ ...listener, name: '@deepseek-ai/dsh-host-webserver' }] }]
    : [
        listener,
        {
          id: 'xieshu-v2-experiment-records',
          config: {
            roots,
            repository: root,
            ...(temporalAddress ? { temporalAddress } : {}),
            ...(process.env.XIESHU_PROJECT_STATE?.trim()
              ? { statePath: process.env.XIESHU_PROJECT_STATE.trim() }
              : {}),
            signoffRoot: path.join(path.dirname(common), '.xieshu', 'signoff'),
          },
        },
      ];
  const controlConfig = {
    api: process.env.XIESHU_COMMUNICATION_API || 'http://127.0.0.1:4330',
    credentialFile: process.env.XIESHU_WORKBENCH_CREDENTIAL,
  };
  if (enableProjectAdmin) {
    patch.push({
      id: 'xieshu-v2-project-admin',
      config: {
        ...controlConfig,
        repository: root,
        ...(temporalAddress && { temporalAddress }),
      },
    });
  }
  if (enablePrecommit) {
    patch.push({ id: 'xieshu-v2-precommit-workbench', config: { repository: root, ...controlConfig } });
  }
  if (enableGateDiagnostics) {
    patch.push({
      id: 'xieshu-v2-gate-diagnostics',
      config: { repository: root, ...(temporalAddress && { temporalAddress }) },
    });
  }
  if (enableQuality) {
    patch.push({
      id: 'xieshu-v2-quality-center',
      config: { directory: path.join(root, '.xieshu', 'reports', 'engineering-quality', 'center') },
    });
  }
  if (!standalone) {
    patch.push(
      { id: 'xieshu-v2-worktrees', config: { repository: root } },
      { id: 'xieshu-v2-investigations', config: { repository: root } },
    );
  }
  if (enableCommunication) {
    // 任务对话页面经独立运行的控制端沟通接口收发；地址可用环境变量指向另一个本机端口。
    patch.push({
      id: 'xieshu-v2-communication',
      config: process.env.XIESHU_COMMUNICATION_API
        ? { api: process.env.XIESHU_COMMUNICATION_API }
        : {},
    });
  }
  if (enableObserver) {
    patch.push({
      id: 'xieshu-v2-issue-observer',
      config: process.env.XIESHU_COMMUNICATION_API ? {api: process.env.XIESHU_COMMUNICATION_API} : {},
    });
  }
  if (enableAgentProfiles) patch.push({ id: 'xieshu-v2-agent-profiles', config: controlConfig });
  if (enableContainerConfig) patch.push({ id: 'xieshu-v2-container-config', config: controlConfig });
  if (enableOrchestration) patch.push({ id: 'xieshu-v2-orchestration-board', config: controlConfig });
  if (enableGovernance) {
    patch.push({
      id: 'xieshu-v2-document-governance',
      config: {},
    });
  }
  if (enableRepoGovernance) {
    patch.push({
      id: 'xieshu-v2-repo-governance',
      config: {
        ...controlConfig,
        repository: root,
        ...(temporalAddress && { temporalAddress }),
        enableBackgroundCacheFetch: true,
      },
    });
  }
  if (!standalone) {
    patch.push({
      id: 'xieshu-v2-ci-panorama',
      config: {
        stateFile: path.join(path.dirname(common), '.xieshu', 'ci-projects.json'),
        projects: [
          {
            repository: 'wug7077-boop/xieshu-v2',
            role: '产品仓',
            description:
              'V2 产品与试验插件：PR 门禁检查、基准↔候选迭代试验、证据自动归档到 experiment-history 分支。',
            workflowNotes: {
              '.github/workflows/check.yml': {
                summary: 'PR 门禁 · 管代码合规',
                items: [
                  'check:architecture — 架构依赖规则（dependency-cruiser）：领域规则不得碰外部 I/O、Workflow 只能经 Activity、工作台不得绕过记录服务、CI 全景不得引用交付适配器或写入通道；覆盖 94 个模块、260 条依赖',
                  'npm test — 全量测试 235 项，覆盖交付流程（发布、合并、恢复、PR 门禁）、试验记录与分层投影、工作台宿主装配与页面、领域策略与项目清单、Orca/GitHub 适配、CI 全景插件等',
                  '环境：Node 24 · npm ci --ignore-scripts · 权限 contents: read',
                ],
              },
              '.github/workflows/experiment.yml': {
                summary: '行为对比 · 管版本差异（不是代码规范）',
                items: [
                  '精确检出候选完整 SHA，并校验与事件一致',
                  '选基准：PR → 目标分支；PR 更新 → 上一个候选；push main → 推送前提交；手动 → 指定或 HEAD^',
                  '跑固定场景迭代试验，产出 manifest.json + report.html（artifact 留 90 天，失败时写 incomparable 占位）',
                ],
              },
              '.github/workflows/experiment-archive.yml': {
                summary: '证据链门禁 · 管证据可信（不是查代码）',
                items: [
                  '只接受同仓同源的 PR / push main / 手动 main 运行',
                  '校验：唯一 artifact · ≤64MiB · zip 只收 manifest + report 两个文件 · 拒符号链接与重复 · manifest 里的候选 SHA 必须等于上游 head_sha',
                  '通过后以 fast-forward 追加到 experiment-history 分支 runs/<sha>/<runId>-<attempt>/，相同证据幂等退出',
                ],
              },
            },
          },
          {
            repository: 'wug7077-boop/xieshu-v2-pilot',
            role: '验证仓',
            description:
              '真实 GitHub 副作用的验收目标仓：交付 CLI 在此开 PR，候选审批后按完整 SHA 合并。',
            workflowNotes: {
              '.github/workflows/pilot.yml': {
                summary: '候选验证 · 管真实副作用目标仓',
                items: [
                  'node --test（Node 内置测试器，无依赖安装）',
                  '失败→修复→重跑即交付流程验证本身',
                ],
              },
            },
          },
        ],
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
      '请先安装 DSH 宿主：npm install -g @deepseek-ai/dsh@0.2.2-rc.5',
    );
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
