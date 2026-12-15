const fs = require('node:fs');
const path = require('node:path');

// Paths are resolved by dependency-cruiser, including workspace links and node: imports.
const deliveryAdapters = '^src/(agents|github|control)/';
const deliveryCommands = '^bin/(run-task|delivery|project)\\.mjs$';
const ioModules = '^(?:node:)?(fs|child_process|worker_threads|http|http2|https|net|tls|dns|dgram|cluster|readline|tty|inspector|sqlite|process|module|os)(/|$)';
// Also match unresolved specifiers and packages installed under a nested node_modules.
const npmRoot = '(?:^|(?:^|/)node_modules/)';
const externalClients = `${npmRoot}(@octokit/|@temporalio/(client|worker|activity)(/|$)|undici(/|$))`;
const dshPackages = `${npmRoot}(@deepseek-ai/|@cordisjs/|cordis(/|$))`;
const browserClients = '^packages/[^/]+/client/';
const workbenchPackages = '^packages/(agent-profiles|container-config|ci-panorama|communication|document-governance|experiment-workbench|gate-diagnostics|investigations|issue-observer|precommit-workbench|project-admin|repo-governance|workbench-shell|worktrees)/';
// Additional page bundles inherit the boundary for their entire package, including server code.
const discoveredPageBundles = fs.globSync('packages/*/client')
  .map(dir => `^packages/${escapeRegExp(path.basename(path.dirname(dir)))}/`);
const controlCommands = '^bin/(project|delivery|run-task|issue-task-controller|governance-worker-process|xieshu|[^/]+-hook)\\.mjs$';
const gitHook = '^src/agents/git-hook-check\\.mjs$';
const runtimeConditions = ['import', 'require', 'node', 'default'];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, (char) => (char === '$' ? '[$]' : `\\${char}`));
}

// A distinct, escaped path per business also isolates names containing regex metacharacters.
function businessIsolationRules() {
  const root = 'src/business';
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => {
    const ownBusiness = `^src/business/${escapeRegExp(entry.name)}/`;
    return {
      name: `business-isolation-${entry.name}`,
      severity: 'error',
      comment: '业务模块可依赖自身实现与共享契约；跨业务协作经平台契约。',
      from: { path: ownBusiness },
      to: { reachable: true, path: '^src/business/[^/]+/', pathNot: ownBusiness },
    };
  });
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

const knownDshBundles = [
  'agent-profiles', 'ci-panorama', 'communication', 'container-config',
  'document-governance', 'experiment-records', 'experiment-runner',
  'experiment-workbench', 'gate-diagnostics', 'investigations',
  'issue-observer', 'precommit-workbench', 'project-admin', 'repo-governance', 'worktrees',
];
const knownSharedLibraries = [
  'daemon-client', 'experiment-trace', 'project-console', 'workbench-shell',
];
const observerFile = '^src/control/issue-observer\\.mjs$';

function classifyWorkspacePackages(rootDir = process.cwd()) {
  const packagesDir = path.join(rootDir, 'packages');
  const dshBundles = new Set(knownDshBundles);
  const sharedLibraries = new Set(knownSharedLibraries);
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(packagesDir, entry.name);
      const pkgJsonPath = path.join(pkgDir, 'package.json');
      const hasClient = fs.existsSync(path.join(pkgDir, 'client'));
      let isBundle = hasClient;
      if (fs.existsSync(pkgJsonPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        if (pkg.dsh?.bundle) isBundle = true;
      }
      if (isBundle) {
        dshBundles.add(entry.name);
        sharedLibraries.delete(entry.name);
      } else if (!dshBundles.has(entry.name)) {
        sharedLibraries.add(entry.name);
      }
    }
  }
  return {
    dshBundlePatterns: [...dshBundles].sort().map(name => `^packages/${escapeRegExp(name)}/`),
    sharedLibraryPatterns: [...sharedLibraries].sort().map(name => `^packages/${escapeRegExp(name)}/`),
  };
}

function resolvePackageSubpathExportPatterns(pkgDirName, subpath, rootDir = process.cwd()) {
  const pkgJsonPath = path.join(rootDir, 'packages', pkgDirName, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return [];
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const entry = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports[subpath] : undefined;
  if (!entry) return [];
  return collectExportTargets(entry)
    .map(target => exportTargetToPattern(pkgDirName, target))
    .filter(Boolean);
}

const { dshBundlePatterns, sharedLibraryPatterns } = classifyWorkspacePackages();
const observerAllowedDshExports = resolvePackageSubpathExportPatterns('experiment-records', './live-delivery-source');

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
      from: { path: '^src/(domain|platform/contracts)/' },
      to: { reachable: true, path: [
        ioModules, externalClients, dshPackages, deliveryAdapters,
        '^src/engine/', '^bin/', '^packages/', `${npmRoot}@temporalio/`,
      ] },
    },
    {
      name: 'workflow-activity-boundary',
      severity: 'error',
      comment: '用 Temporal Activity 代理请求外部操作，在 Worker 入口装配适配器。',
      from: { path: '^src/engine/' },
      to: { reachable: true, path: [
        deliveryAdapters, deliveryCommands, ioModules, externalClients, dshPackages, '^packages/',
        `${npmRoot}@temporalio/(?!workflow(/|$))`,
      ] },
    },
    {
      name: 'backend-no-workbench',
      severity: 'error',
      comment: '后端与非工作台控制命令可脱离 DSH 运行，不能加载 Cordis、工作台页面包或浏览器客户端。',
      from: { path: ['^src/', controlCommands] },
      to: { reachable: true, path: [dshPackages, browserClients, workbenchPackages, ...discoveredPageBundles] },
    },
    {
      name: 'backend-no-direct-dsh-packages',
      severity: 'error',
      comment: '后端、受限控制命令与共享库不得直接引用 DSH 插件包；当前仅允许 src/control/issue-observer.mjs 经 @xieshu-v2/experiment-records/live-delivery-source 公开子入口只读访问。',
      from: {
        path: ['^src/', controlCommands, ...sharedLibraryPatterns],
        pathNot: observerFile,
      },
      to: { path: dshBundlePatterns },
    },
    {
      name: 'observer-dsh-export-only',
      severity: 'error',
      comment: '控制端观察者仅允许经 @xieshu-v2/experiment-records/live-delivery-source 公开子入口只读访问，不得引用其他 DSH 包或包根入口。',
      from: { path: observerFile },
      to: {
        path: dshBundlePatterns,
        ...(observerAllowedDshExports.length ? { pathNot: observerAllowedDshExports } : {}),
      },
    },
    ...businessIsolationRules(),
    {
      name: 'browser-client-boundary',
      severity: 'error',
      comment: '浏览器客户端经同源 HTTP 读取页面数据，凭据读取、控制命令与 Node IO 留在服务端。',
      from: { path: browserClients },
      to: { reachable: true, path: [
        '^packages/[^/]+/src/', '^packages/daemon-client/',
        '^packages/(project-console|workbench-shell)/(?!client/)', '^(src|bin)/', ioModules,
      ] },
    },
    {
      name: 'hook-lightweight-dependencies',
      severity: 'error',
      comment: 'Hook 的整个导入链须避开 DSH/Cordis、Temporal、Octokit、文档解析器与工作台包。',
      from: { path: [gitHook, '^bin/(stop-guard|pretool-guard|clarification|communication)-hook\\.mjs$'] },
      to: { reachable: true, path: [
        dshPackages, `${npmRoot}(@temporalio/|@octokit/|marked(/|$)|yaml(/|$))`, '^packages/',
      ] },
    },
    {
      name: 'git-hook-no-npm',
      severity: 'error',
      comment: '安装到受管项目的 Git Hook 检查器仅使用已审本地模块和 Node 内置模块。',
      from: { path: gitHook },
      to: { reachable: true, path: '(^|/)node_modules/' },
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
        '^packages/(experiment-(records|runner|workbench)|project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|investigations|worktrees|communication|issue-observer|agent-profiles|container-config|repo-governance|daemon-client)/',
        '^bin/(experiment|run-task|delivery)\\.mjs$',
      ] },
    },
    {
      name: 'project-tools-use-controller-command',
      severity: 'error',
      comment: '项目工具、工作树盘点与调查详情使用受限的控制端命令，复用原项目登记和交付规则；任务对话页面只经 HTTP 代理接入独立的控制端沟通接口。',
      from: { path: '^packages/(project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|investigations|worktrees|communication|issue-observer|agent-profiles|container-config|repo-governance)/' },
      to: { reachable: true, path: [
        deliveryAdapters, '^bin/', externalClients, '^src/engine/', '^packages/experiment-(records|runner|workbench)/',
      ] },
    },
    {
      name: 'daemon-client-boundary',
      severity: 'error',
      comment: 'daemon-client 只承载可信服务端到控制端的代理能力，不得依赖交付实现、CLI、外部客户端或 DSH/Cordis。',
      from: { path: '^packages/daemon-client/' },
      to: { reachable: true, path: [
        '^src/(agents|github|control|engine)/', '^bin/', externalClients,
        dshPackages,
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
    // Hook baselines include the internal imports of their only reviewed npm dependency.
    doNotFollow: { path: '(^|/)node_modules/(?!smol-toml/)' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: runtimeConditions,
    },
  },
};
