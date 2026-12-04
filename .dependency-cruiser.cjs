const fs = require('node:fs');
const path = require('node:path');

// Paths are resolved by dependency-cruiser, including workspace links and node: imports.
const deliveryAdapters = '^src/(agents|github|control)/';
const deliveryCommands = '^bin/(run-task|delivery|project)\\.mjs$';
const ioModules = '^(fs|child_process|worker_threads|http|http2|https|net|tls|dns|dgram|cluster|readline|sqlite)(/|$)';
const externalClients = '^(node_modules/)?(@octokit/|@temporalio/(client|worker|activity)(/|$)|undici(/|$))';
const runtimeConditions = ['import', 'require', 'node', 'default'];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, (char) => (char === '$' ? '[$]' : `\\${char}`));
}

function collectExportTargets(value, targets = []) {
  if (typeof value === 'string') {
    targets.push(value);
    return targets;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, targets);
    return targets;
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (!key.startsWith('.') && !runtimeConditions.includes(key)) continue;
      collectExportTargets(entry, targets);
    }
  }
  return targets;
}

function exportTargetToPattern(pkgDirName, target) {
  if (!target.startsWith('./')) return null;
  const normalized = path.posix.normalize(target.slice(2));
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  const fullPath = `packages/${pkgDirName}/${normalized}`;
  const pattern = fullPath.split('*').map(escapeRegExp).join('.+');
  return `^${pattern}$`;
}

function workspaceExportPatterns(rootDir = process.cwd()) {
  const packagesDir = path.join(rootDir, 'packages');
  if (!fs.existsSync(packagesDir)) return [];
  const patterns = [];
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    for (const target of collectExportTargets(pkg.exports)) {
      const pattern = exportTargetToPattern(entry.name, target);
      if (pattern) patterns.push(pattern);
    }
  }
  return patterns;
}

module.exports = {
  forbidden: [
    {
      name: 'domain-explicit-input',
      severity: 'error',
      comment: '由控制端或 Activity 读取外部事实，再显式传给领域规则。',
      from: { path: '^src/domain/' },
      to: { reachable: true, path: [
        ioModules, externalClients, deliveryAdapters, deliveryCommands,
        '^src/engine/', '^packages/(experiment-(records|runner|workbench)|project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|flow-plugins|communication|issue-observer|daemon-client)/',
        '^(node_modules/)?(@deepseek-ai/|@temporalio/workflow(/|$))',
      ] },
    },
    {
      name: 'workflow-activity-boundary',
      severity: 'error',
      comment: '用 Temporal Activity 代理请求外部操作，在 Worker 入口装配适配器。',
      from: { path: '^src/engine/' },
      to: { reachable: true, path: [deliveryAdapters, deliveryCommands, ioModules, externalClients] },
    },
    {
      name: 'records-read-only',
      severity: 'error',
      comment: '记录服务只读证据；将固定试验的启动操作放在 experimentRunner。',
      from: { path: '^packages/experiment-records/' },
      to: { reachable: true, path: ['^packages/experiment-runner/', '^bin/experiment\\.mjs$', deliveryCommands, deliveryAdapters] },
    },
    {
      name: 'workbench-observes-delivery',
      severity: 'error',
      comment: '通过 experimentRecords 回读固定试验，通过 deliveryRecords 回读真实交付，通过可选的 experimentRunner 启动固定试验。',
      from: { path: '^packages/experiment-workbench/' },
      to: { reachable: true, path: [
        deliveryAdapters, deliveryCommands, externalClients, '^src/engine/',
        '^packages/experiment-(records|runner)/', '^bin/experiment\\.mjs$',
      ] },
    },
    {
      name: 'ci-panorama-read-only',
      severity: 'error',
      comment: 'CI 全景只经 gh CLI 读取 Actions；不引用交付适配器、其他插件或入口脚本。',
      from: { path: '^packages/ci-panorama/' },
      to: { reachable: true, path: [
        deliveryAdapters, deliveryCommands, externalClients, '^src/engine/',
        '^packages/(experiment-(records|runner|workbench)|project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|flow-plugins|communication|issue-observer|daemon-client)/',
        '^bin/(experiment|run-task|delivery)\\.mjs$',
      ] },
    },
    {
      name: 'project-tools-use-controller-command',
      severity: 'error',
      comment: '项目管理、文档治理、提交前检查、门禁诊断与流程插件管理使用受限的控制端命令，复用原项目登记和交付规则；任务对话页面只经 HTTP 代理接入独立的控制端沟通接口。',
      from: { path: '^packages/(project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|flow-plugins|communication|issue-observer)/' },
      to: { reachable: true, path: [
        deliveryAdapters, deliveryCommands, externalClients, '^src/engine/', '^packages/experiment-(records|runner|workbench)/',
      ] },
    },
    {
      name: 'daemon-client-boundary',
      severity: 'error',
      comment: 'daemon-client 只承载可信服务端到控制端的代理能力，不得依赖交付实现、CLI、外部客户端或 DSH/Cordis。',
      from: { path: '^packages/daemon-client/' },
      to: { reachable: true, path: [
        '^src/(agents|github|control|engine)/', '^bin/', externalClients,
        '^(node_modules/)?(@deepseek-ai/|@cordisjs/|cordis(/|$))',
      ] },
    },
    {
      name: 'issue-observer-no-communication',
      severity: 'error',
      comment: 'issue-observer 与 communication 通过 workbench-shell 和 daemon-client 组合，不建立插件间横向依赖。',
      from: { path: '^packages/issue-observer/' },
      to: { reachable: true, path: '^packages/communication/' },
    },
    {
      name: 'workspace-package-exports-only',
      severity: 'error',
      comment: '跨包引用 workspace 包只能通过 package.json#exports 公开入口，不得导入包内私有文件。',
      // When importing from packages/<pkg>/, $1 matches that package so intra-package imports are allowed.
      // When importing from outside packages/ (e.g. src/, bin/), group 1 is absent so ^packages/$1/ never matches.
      from: { path: '^(?:packages/([^/]+)/|(?!packages/))' },
      to: {
        path: '^packages/[^/]+/',
        pathNot: ['^packages/$1/', ...workspaceExportPatterns()],
      },
    },
    {
      name: 'no-unresolved-imports',
      severity: 'error',
      comment: '所有导入必须可静态解析并符合包 exports 声明；禁止引用未导出子路径或不存在的模块。',
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: '(^|/)node_modules/' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: runtimeConditions,
    },
  },
};
