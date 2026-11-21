// Paths are resolved by dependency-cruiser, including workspace links and node: imports.
const deliveryAdapters = '^src/(agents|github|control)/';
const deliveryCommands = '^bin/(run-task|delivery)\\.mjs$';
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
        '^src/engine/', '^packages/experiment-(records|workbench)/',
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
      name: 'workbench-observes-delivery',
      severity: 'error',
      comment: '通过注入的 experimentRecords 服务回读真实交付或启动固定试验。',
      from: { path: '^packages/experiment-workbench/' },
      to: { reachable: true, path: [
        deliveryAdapters, deliveryCommands, externalClients, '^src/engine/',
        '^packages/experiment-records/', '^bin/experiment\\.mjs$',
      ] },
    },
  ],
  options: { doNotFollow: { path: '(^|/)node_modules/' } },
};
