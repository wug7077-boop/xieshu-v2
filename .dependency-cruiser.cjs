// Paths are resolved by dependency-cruiser, including workspace links and node: imports.
const deliveryAdapters = '^src/(agents|github|control)/';
const deliveryCommands = '^bin/(run-task|delivery|project)\\.mjs$';
const ioModules = '^(fs|child_process|worker_threads|http|http2|https|net|tls|dns|dgram|cluster|readline|sqlite)(/|$)';
const externalClients = '^(node_modules/)?(@octokit/|@temporalio/(client|worker|activity)(/|$)|undici(/|$))';

module.exports = {
  forbidden: [
    {
      name: 'domain-explicit-input',
      severity: 'error',
      comment: '由控制端或 Activity 读取外部事实，再显式传给领域规则。',
      from: { path: '^src/domain/' },
      to: { reachable: true, path: [
        ioModules, externalClients, deliveryAdapters, deliveryCommands,
        '^src/engine/', '^packages/(experiment-(records|runner|workbench)|project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|flow-plugins)/',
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
        '^packages/(experiment-(records|runner|workbench)|project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|flow-plugins)/',
        '^bin/(experiment|run-task|delivery)\\.mjs$',
      ] },
    },
    {
      name: 'project-tools-use-controller-command',
      severity: 'error',
      comment: '项目管理、文档治理、提交前检查、门禁诊断与流程插件管理使用受限的控制端命令，复用原项目登记和交付规则。',
      from: { path: '^packages/(project-admin|document-governance|project-console|precommit-workbench|gate-diagnostics|flow-plugins)/' },
      to: { reachable: true, path: [
        deliveryAdapters, deliveryCommands, externalClients, '^src/engine/', '^packages/experiment-(records|runner|workbench)/',
      ] },
    },
  ],
  options: { doNotFollow: { path: '(^|/)node_modules/' } },
};
