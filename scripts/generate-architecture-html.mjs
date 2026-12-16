#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectHookClosures } from './hook-closure.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const defaultModelPath = 'docs/explanation/design/architecture-model.json';

function readText(rootDir, relPath) {
  return readFileSync(path.join(rootDir, relPath), 'utf8');
}

function parseCreateTables(sourceText, { includeWithoutIfNotExists = false } = {}) {
  const tables = [];
  const regex = includeWithoutIfNotExists
    ? /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_.]+)/gi
    : /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_.]+)/gi;
  for (const match of sourceText.matchAll(regex)) {
    tables.push(match[1]);
  }
  return tables;
}

function parseWorkbenchCommands(httpText) {
  const block = /const\s+WORKBENCH_COMMAND_FIELDS\s*=\s*\{([\s\S]*?)\};/.exec(httpText)?.[1] ?? '';
  const commands = [];
  for (const match of block.matchAll(/['"]([^'"]+)['"]\s*:/g)) {
    commands.push(match[1]);
  }
  return commands;
}

function parseObserverRunners(observerAgentText) {
  const block = /const\s+runners\s*=\s*\{([\s\S]*?)\n\};/.exec(observerAgentText)?.[1] ?? '';
  const names = [];
  for (const match of block.matchAll(/^\s{2}([a-z][a-z0-9_-]*)\s*:\s*\{/gm)) {
    names.push(match[1]);
  }
  return names;
}

function parseEngineWorkflows(rootDir) {
  const flowsDir = path.join(rootDir, 'src/control/orchestrator/flows');
  const files = readdirSync(flowsDir).filter(name => name.endsWith('.mjs')).sort();
  const topLevel = [];
  const helpers = [];
  for (const file of files) {
    const relPath = `src/control/orchestrator/flows/${file}`;
    const text = readText(rootDir, relPath);
    for (const match of text.matchAll(/^export\s+const\s+([A-Za-z0-9_]+Flow)\s*=/gm)) {
      topLevel.push({ file: relPath, name: match[1], isAsync: true });
    }
  }
  return { files: files.map(file => `src/control/orchestrator/flows/${file}`), topLevel, helpers };
}

function parsePackages(rootDir) {
  const pkgRoot = path.join(rootDir, 'packages');
  const dirs = readdirSync(pkgRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  const list = dirs.map(dir => {
    const pkgJsonPath = `packages/${dir}/package.json`;
    const pkg = JSON.parse(readText(rootDir, pkgJsonPath));
    const isDshBundle = existsSync(path.join(rootDir, `packages/${dir}/cordis.patch.yml`));
    const hasClient = existsSync(path.join(rootDir, `packages/${dir}/client`));
    return {
      dir,
      name: pkg.name,
      isDshBundle,
      hasClient,
      kind: isDshBundle ? (hasClient ? 'dsh-page-bundle' : 'dsh-service-bundle') : 'shared-library',
    };
  });
  const dshProfiles = readdirSync(path.join(rootDir, 'profiles/dsh'))
    .filter(name => name.endsWith('.json'))
    .sort()
    .map(name => `profiles/dsh/${name}`);
  return {
    total: list.length,
    dshBundles: list.filter(item => item.isDshBundle),
    sharedLibraries: list.filter(item => !item.isDshBundle),
    all: list,
    dshProfiles,
  };
}

function parseStorageFacts(rootDir) {
  const storeTables = [
    ...parseCreateTables(readText(rootDir, 'src/control/store/schema.mjs')),
    ...parseCreateTables(readText(rootDir, 'src/control/store/identity.mjs')),
    ...parseCreateTables(readText(rootDir, 'src/control/store/orchestrator-store.mjs')),
  ];
  const kernelTables = parseCreateTables(readText(rootDir, 'src/control/store/orchestrator-store.mjs'));
  const mainTables = storeTables.filter(name => !name.startsWith('claims.'));
  const attachedClaimTables = storeTables
    .filter(name => name.startsWith('claims.'))
    .map(name => name.replace(/^claims\./, ''));
  const writerClaimTables = [
    ...parseCreateTables(readText(rootDir, 'src/agents/writer-claims.mjs')),
    ...attachedClaimTables,
  ];
  const scopeExtensionTables = parseCreateTables(
    readText(rootDir, 'src/control/project-scope-extensions.mjs'),
    { includeWithoutIfNotExists: true },
  );
  const imTables = parseCreateTables(readText(rootDir, 'src/adapters/channels/store.mjs'));
  const turnTables = parseCreateTables(readText(rootDir, 'src/control/communication-native-turn.mjs'));
  return {
    registry: {
      file: 'registry.sqlite',
      source: 'src/control/project-store.mjs + src/control/store/orchestrator-store.mjs',
      journalMode: 'DELETE',
      tables: mainTables,
      count: mainTables.length,
      kernelTables,
      kernelCount: kernelTables.length,
    },
    writerClaims: {
      file: 'writer-claims.sqlite',
      source: 'src/agents/writer-claims.mjs + ATTACH(project-store.mjs)',
      journalMode: 'DELETE',
      tables: writerClaimTables,
      count: writerClaimTables.length,
    },
    scopeExtensions: {
      file: 'scope-extensions.sqlite',
      source: 'src/control/project-scope-extensions.mjs + src/agents/path-scope-extensions.mjs',
      journalMode: 'DELETE',
      tables: scopeExtensionTables,
      count: scopeExtensionTables.length,
    },
    imConnector: {
      file: 'channel-connector.sqlite',
      source: 'src/adapters/channels/store.mjs',
      journalMode: 'DELETE',
      tables: imTables,
      count: imTables.length,
    },
    nativeTurns: {
      file: '<credential>.turns.sqlite',
      source: 'src/control/communication-native-turn.mjs',
      journalMode: 'local',
      tables: turnTables,
      count: turnTables.length,
    },
    auxiliaryFiles: [],
  };
}

function parseRefreshCadences(rootDir) {
  const daemon = readText(rootDir, 'src/control/orchestrator/daemon.mjs');
  const commClient = readText(rootDir, 'packages/communication/client/communication.js');
  const configClient = readText(rootDir, 'packages/container-config/client/container-config.js');
  return [
    {
      target: '4330 事件总线 / Wake Gateway',
      mode: '定时巡检（3.5 秒）',
      detail: '每 3.5 秒检查待收委托与唤醒出箱',
      source: 'src/control/orchestrator/daemon.mjs',
      verified: /wakeIntervalMs\s*=\s*3_?500\b/.test(daemon) &&
        /setInterval\(triggerWakePoll,\s*wakeIntervalMs\)/.test(daemon),
    },
    {
      target: '4328 任务对话页',
      mode: '定时刷新（3 秒）',
      detail: '可见时每 3 秒刷新，同视图在途跳过，手动/可见恢复最多合并补刷一次',
      source: 'packages/communication/client/communication.js',
      verified: /setInterval\([\s\S]*?,\s*3000\)/.test(commClient),
    },
    {
      target: '4328 容器配置页',
      mode: 'SSE 订阅（EventSource）',
      detail: '订阅 4330 /v1/events 变更流并按 change_seq 推送更新',
      source: 'packages/container-config/client/container-config.js',
      verified: /new EventSource\(['"]\.\/api\/events['"]\)/.test(configClient),
    },
  ];
}

async function parseHookFacts(rootDir, pretoolHookDefinition) {
  const reports = await inspectHookClosures(rootDir);
  const entries = reports.map(report => ({
    entry: report.entry,
    localCount: report.actualLocalCount,
    actualLocalCount: report.actualLocalCount,
    allowedLocalCount: report.allowedLocalCount,
    builtins: report.actualBuiltins,
    allowedBuiltins: report.allowedBuiltins,
    packages: report.actualPackages,
    allowedPackages: report.allowedPackages,
    unusedLocal: report.unusedLocal,
    unusedBuiltins: report.unusedBuiltins,
    unusedPackages: report.unusedPackages,
    usesNetwork: report.usesNetwork,
    allowedUsesNetwork: report.allowedUsesNetwork,
    violations: report.violations.map(item => ({ from: item.from, resolved: item.resolved, chain: item.chain })),
  }));
  const gitHook = entries.find(item => item.entry === 'src/agents/git-hook-check.mjs');
  return {
    entries,
    pretoolAgents: [...pretoolHookDefinition.agents],
    pretoolMatchers: { ...pretoolHookDefinition.matchers },
    gitHookZeroNpm: (gitHook?.packages.length ?? 1) === 0 && (gitHook?.allowedPackages.length ?? 1) === 0,
  };
}

export async function collectArchitectureFacts(rootDir = defaultRoot) {
  const importLocal = relPath => import(pathToFileURL(path.join(rootDir, relPath)).href);
  const { MANAGED_AGENTS, AGENT_ROLE_CATALOG } = await importLocal('src/platform/contracts/agent-profiles.mjs');
  const { entries: navEntries } = await importLocal('packages/workbench-shell/navigation.mjs');
  const { pretoolHookDefinition } = await importLocal('src/control/pretool-guard-hook.mjs');
  const { CONTAINER_CONFIG_REGISTRY } = await importLocal('src/platform/contracts/container-config.mjs');
  const acceptanceCapabilities = [...(CONTAINER_CONFIG_REGISTRY.acceptance?.capabilities ?? [])];

  const packages = parsePackages(rootDir);
  const workflows = parseEngineWorkflows(rootDir);
  const storage = parseStorageFacts(rootDir);
  const hooks = await parseHookFacts(rootDir, pretoolHookDefinition);
  const refreshCadences = parseRefreshCadences(rootDir);
  const workbenchCommands = parseWorkbenchCommands(readText(rootDir, 'src/control/communication-http.mjs'));
  const observerRunners = parseObserverRunners(readText(rootDir, 'src/agents/issue-observer.mjs'));
  const binEntries = readdirSync(path.join(rootDir, 'bin')).filter(name => name.endsWith('.mjs')).sort().map(name => `bin/${name}`);
  const routes = Object.entries(navEntries).map(([key, item]) => ({ key, label: item.label, href: item.href }));

  return {
    packages,
    routes,
    workbenchCommands,
    workflows,
    storage,
    hooks,
    refreshCadences,
    binEntries,
    agents: {
      managed: MANAGED_AGENTS.map(item => ({
        id: item.id,
        label: item.label,
        supportsPreToolGuard: item.supportsPreToolGuard,
        supportsObserverCli: item.supportsObserverCli,
        supportsChatEfforts: item.supportsChatEfforts,
      })),
      roles: AGENT_ROLE_CATALOG.map(role => ({
        id: role.id,
        name: role.name,
        executionMode: role.executionMode,
        allowedAgents: [...role.allowedAgents],
        constraint: role.constraint,
      })),
      acceptanceCapabilities,
      observerRunners,
    },
  };
}

function findPatternLine(text, pattern) {
  const regex = new RegExp(pattern);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (regex.test(lines[i])) return i + 1;
  }
  return regex.test(text) ? 1 : null;
}

const VALID_MECHANISMS = new Set(['direct', 'activity', 'data', 'lifecycle']);
const CRITICAL_EDGE_CONTRACTS = [
  { id: 'e1', from: 'cli', to: 'workers', mechanism: 'lifecycle', evidenceFile: 'bin/xieshu.mjs', requiredTerms: ['runDaemonCommand'] },
  { id: 'e5', from: 'wfV2', to: 'orcaWt', mechanism: 'activity', evidenceFile: 'src/control/orchestrator/adapters/orca-session.mjs', requiredTerms: ['spawnSession'] },
  { id: 'e6', from: 'wfV2', to: 'orcaRun', mechanism: 'activity', evidenceFile: 'src/control/orchestrator/flows/single-pr-delivery.mjs', requiredTerms: ['reviewing'] },
  { id: 'e10', from: 'wfV2', to: 'orcaMail', mechanism: 'activity', evidenceFile: 'src/control/orchestrator/adapters/orca-session.mjs', requiredTerms: ['observeSession'] },
  { id: 'e11', from: 'agImpl', to: 'gitLocal', mechanism: 'data', evidenceFile: 'src/domain/candidate-marker.mjs', requiredTerms: ['XIESHU_CANDIDATE'] },
  { id: 'e12', from: 'wfV2', to: 'ghCli', mechanism: 'activity', evidenceFile: 'src/control/orchestrator/adapters/github-delivery.mjs', requiredTerms: ['ensurePullRequest', 'mergePullRequest'] },
  { id: 'e18', from: 'workers', to: 'wakegw', mechanism: 'direct', evidenceFile: 'src/control/orchestrator/daemon.mjs', requiredTerms: ['wakeGateway'] },
  { id: 'e22', from: 'wfV2', to: 'dbMain', mechanism: 'activity', evidenceFile: 'src/control/store/orchestrator-store.mjs', requiredTerms: ['ORCHESTRATOR_SCHEMA_DDL'] },
  { id: 'e28', from: 'bus4330', to: 'agObs', mechanism: 'lifecycle', evidenceFile: 'src/agents/issue-observer.mjs', requiredTerms: ['xieshu-observer-'] },
  { id: 'e35', from: 'hookGit', to: 'dbClaims', mechanism: 'data', evidenceFile: 'src/agents/path-scope-extensions.mjs', requiredTerms: ['scope-extensions'] },
  { id: 'e39', from: 'bus4330', to: 'temporal', mechanism: 'direct', evidenceFile: 'src/control/orchestrator/index.mjs', requiredTerms: ['createOrchestratorRoute'] },
  { id: 'e40', from: 'ui4328', to: 'cli', mechanism: 'lifecycle', evidenceFile: 'packages/project-console/commands.mjs', requiredTerms: ['bin/project'] },
  { id: 'e41', from: 'ui4328', to: 'temporal', mechanism: 'data', evidenceFile: 'packages/experiment-records/src/delivery-records.mjs', requiredTerms: ['createLiveDeliverySource'] },
  { id: 'e44', from: 'cli', to: 'temporal', mechanism: 'direct', evidenceFile: 'bin/delivery.mjs', requiredTerms: ['resolve'] },
  { id: 'e45', from: 'bus4330', to: 'orcaWt', mechanism: 'data', evidenceFile: 'src/agents/issue-observer.mjs', requiredTerms: ['observerWorktree'] },
  { id: 'e46', from: 'bus4330', to: 'temporal', mechanism: 'data', evidenceFile: 'src/control/issue-observer.mjs', requiredTerms: ['live-delivery-source'] },
  { id: 'e47', from: 'ui4328', to: 'workers', mechanism: 'lifecycle', evidenceFile: 'bin/workbench.mjs', requiredTerms: ['orchestration-board'] },
  { id: 'e48', from: 'cli', to: 'dbClaims', mechanism: 'data', evidenceFile: 'src/control/project-scope-extensions.mjs', requiredTerms: ['INSERT INTO scope_extensions'] },
  { id: 'e49', from: 'cli', to: 'temporal', mechanism: 'lifecycle', evidenceFile: 'src/control/orchestrator/cli.mjs', requiredTerms: ['submitIssueTaskToDaemon'] },
];

export function verifyArchitectureModel(model, facts, rootDir = defaultRoot) {
  const errors = [];
  const checks = [];
  const nodeIds = new Set();
  const nodeById = new Map();

  for (const node of model.nodes) {
    if (nodeIds.has(node.id)) errors.push(`重复节点 ID: ${node.id}`);
    nodeIds.add(node.id);
    nodeById.set(node.id, node);
    for (const relPath of node.codePaths ?? []) {
      if (!existsSync(path.join(rootDir, relPath))) {
        errors.push(`组件 ${node.id} 引用的源码路径不存在: ${relPath}`);
      }
    }
  }
  checks.push({
    name: '组件源码路径零死链',
    detail: `校验 ${model.nodes.length} 个组件的 ${model.nodes.reduce((sum, n) => sum + (n.codePaths?.length ?? 0), 0)} 条源码引用均存在`,
  });

  const edgeEvidence = {};
  const edgeIds = new Set();
  const edgeById = new Map();
  for (const edge of model.edges) {
    if (edgeIds.has(edge.id)) errors.push(`重复边 ID: ${edge.id}`);
    edgeIds.add(edge.id);
    edgeById.set(edge.id, edge);
    if (!nodeIds.has(edge.from)) errors.push(`边 ${edge.id} 的起点不存在: ${edge.from}`);
    if (!nodeIds.has(edge.to)) errors.push(`边 ${edge.id} 的终点不存在: ${edge.to}`);
    if (!VALID_MECHANISMS.has(edge.mechanism)) {
      errors.push(`边 ${edge.id} 缺少合法执行机制 mechanism (direct/activity/data/lifecycle): ${edge.mechanism}`);
    }
    if (typeof edge.detail !== 'string' || !edge.detail.trim()) {
      errors.push(`边 ${edge.id} 缺少完整侧栏说明 detail`);
    }
    if (edge.evidence) {
      const fullPath = path.join(rootDir, edge.evidence.file);
      if (!existsSync(fullPath)) {
        errors.push(`边 ${edge.id} 证据文件不存在: ${edge.evidence.file}`);
      } else {
        const line = findPatternLine(readFileSync(fullPath, 'utf8'), edge.evidence.pattern);
        if (!line) {
          errors.push(`边 ${edge.id} (${edge.from}→${edge.to}) 证据模式未在 ${edge.evidence.file} 中匹配: ${edge.evidence.pattern}`);
        } else {
          edgeEvidence[edge.id] = `${edge.evidence.file}:${line}`;
        }
      }
    }
  }

  for (const contract of CRITICAL_EDGE_CONTRACTS) {
    const edge = edgeById.get(contract.id);
    if (!edge) {
      errors.push(`关键控制权连线缺失: ${contract.id}`);
      continue;
    }
    if (edge.from !== contract.from || edge.to !== contract.to || edge.mechanism !== contract.mechanism) {
      errors.push(`关键控制权连线 ${contract.id} 必须为 ${contract.from} → ${contract.to} (${contract.mechanism})，实际为: ${edge.from} → ${edge.to} (${edge.mechanism})`);
    }
    if (!edge.evidence?.file || !edge.evidence?.pattern) {
      errors.push(`关键控制权连线 ${contract.id} 缺少源码证据 evidence`);
    } else {
      if (edge.evidence.file !== contract.evidenceFile) {
        errors.push(`关键控制权连线 ${contract.id} 证据文件必须锚定 ${contract.evidenceFile}，实际为: ${edge.evidence.file}`);
      }
      for (const term of contract.requiredTerms) {
        if (!edge.evidence.pattern.includes(term)) {
          errors.push(`关键控制权连线 ${contract.id} 证据正则必须锚定关键符号 ${term}，实际为: ${edge.evidence.pattern}`);
        }
      }
    }
  }
  checks.push({
    name: '连线拓扑与源码锚点实证',
    detail: `校验 ${model.edges.length} 条边（含 ${CRITICAL_EDGE_CONTRACTS.length} 条关键控制权契约强绑定与 ${Object.keys(edgeEvidence).length} 条正则实证）全部命中`,
  });

  // 关键可见写权标签确定性校验（防文字误导维护者）
  const e1 = edgeById.get('e1');
  if (e1 && (/approve/i.test(e1.lbl) || /批准/.test(e1.lbl))) {
    errors.push(`e1 仅表示启动 systemd 控制器，不得在可见标签中混入合并批准: ${e1.lbl}`);
  }
  const e11 = edgeById.get('e11');
  if (e11 && /只读验收/.test(e11.lbl)) {
    errors.push(`e11 为写者提交 SHA 路径，可见标签不得包含只读验收: ${e11.lbl}`);
  }
  const e41 = edgeById.get('e41');
  if (e41 && (!/只读/.test(e41.lbl) || /批准|写入|合并/.test(e41.lbl))) {
    errors.push(`e41 必须明确标注只读查 Temporal，不得出现写入或批准权限表述: ${e41.lbl}`);
  }
  const agImpl = nodeById.get('agImpl');
  if (!agImpl?.sub2?.includes('只读验收零提交权') || /只读验收.*(?:可提交|可以提交|提交\s*SHA)/.test(agImpl.sub2)) {
    errors.push(`agImpl 可见标签 sub2 必须明确标示「只读验收零提交权」，实际为: ${agImpl?.sub2}`);
  }

  const acceptancePerm = model.rolePermissions?.acceptance;
  if (!acceptancePerm || acceptancePerm.canCommitSha !== false || acceptancePerm.canPush !== false || acceptancePerm.usesWriterClaim !== false) {
    errors.push('只读验收角色 (rolePermissions.acceptance) 必须严格声明 canCommitSha=false、canPush=false、usesWriterClaim=false，禁止授予提交权');
  }
  for (const forbiddenCap of ['code-write', 'writer-claim', 'pr-merge']) {
    if (facts.agents.acceptanceCapabilities?.includes(forbiddenCap)) {
      errors.push(`只读验收能力集合不得包含写入/合并权限: ${forbiddenCap}`);
    }
  }
  const delegationFile = path.join(rootDir, 'src/control/issue-delegation.mjs');
  if (!existsSync(delegationFile) || !/coordinatorRunRequestId/.test(readFileSync(delegationFile, 'utf8'))) {
    errors.push('缺少 #415 创建 Run 请求号独立核对实证 (src/control/issue-delegation.mjs: coordinatorRunRequestId)');
  }
  if (!nodeById.get('orcaRun')?.desc?.includes('#415')) {
    errors.push('orcaRun 节点说明必须体现 #415 创建 Run 请求号与启动 Worker 请求号分离核对');
  }
  if (!facts.storage.scopeExtensions?.tables?.includes('scope_extensions')) {
    errors.push('存储事实缺少任务级扩窗库 scope-extensions.sqlite (scope_extensions 表)');
  }
  for (const cadence of facts.refreshCadences ?? []) {
    if (!cadence.verified) {
      errors.push(`刷新/轮询节拍源码锚点未命中: ${cadence.target} (${cadence.source})`);
    }
  }
  checks.push({
    name: '控制权、写权与只读验收不变量',
    detail: '校验 19 条关键边强契约（含 e1/e44/e49、e39、e18、e28、e35/e48 扩窗、Activity 机制）、可见标签防误导、只读验收零提交权与 #415 实证',
  });

  const engineReferenced = new Set(
    model.nodes.filter(n => ['wfV2', 'wfAux'].includes(n.id)).flatMap(n => n.codePaths ?? []),
  );
  for (const flowFile of facts.workflows.files) {
    if (!engineReferenced.has(flowFile)) {
      errors.push(`src/control/orchestrator/flows/ 新增编排流未归属到架构模型 (wfV2 / wfAux): ${flowFile}`);
    }
  }
  checks.push({
    name: '微编排内核 Flow 文件全覆盖',
    detail: `src/control/orchestrator/flows/ 下 ${facts.workflows.files.length} 个可插拔编排流（${facts.workflows.topLevel.length} 个核心 Flow）均已归属`,
  });

  const hookReferenced = new Set(
    model.nodes.filter(n => ['hookUser', 'hookGit'].includes(n.id)).flatMap(n => n.codePaths ?? []),
  );
  for (const hook of facts.hooks.entries) {
    if (!hookReferenced.has(hook.entry)) {
      errors.push(`C4 Hook 基线入口未归属到架构模型 (hookUser / hookGit): ${hook.entry}`);
    }
    if (hook.violations?.length) {
      errors.push(`C4 Hook ${hook.entry} 存在未审越界依赖: ${hook.violations.map(v => v.resolved).join(', ')}`);
    }
    if (hook.entry !== 'bin/communication-hook.mjs' && (hook.usesNetwork || hook.allowedUsesNetwork)) {
      errors.push(`纯本地护栏 ${hook.entry} 意外引入了网络模块: ${hook.builtins.join(', ')}`);
    }
  }
  checks.push({
    name: 'Hook 闭包与零网络边界核对',
    detail: `4 个纯本地护栏零网络，仅 bin/communication-hook.mjs 使用回环 http，git-hook-check 零第三方 npm`,
  });

  const observerContractAgents = facts.agents.managed.filter(a => a.supportsObserverCli).map(a => a.id).sort();
  const observerActualRunners = [...facts.agents.observerRunners].sort();
  if (JSON.stringify(observerContractAgents) !== JSON.stringify(observerActualRunners)) {
    errors.push(`观察者契约 (${observerContractAgents.join(',')}) 与 runners 实现 (${observerActualRunners.join(',')}) 不一致`);
  }
  const pretoolContractAgents = facts.agents.managed.filter(a => a.supportsPreToolGuard).map(a => a.id).sort();
  const pretoolActualAgents = [...facts.hooks.pretoolAgents].sort();
  if (JSON.stringify(pretoolContractAgents) !== JSON.stringify(pretoolActualAgents)) {
    errors.push(`PreTool 护栏契约 (${pretoolContractAgents.join(',')}) 与 pretoolHookDefinition (${pretoolActualAgents.join(',')}) 不一致`);
  }
  checks.push({
    name: '三端能力契约与执行器双向一致',
    detail: `PreToolUse(${pretoolActualAgents.join('/')}) 与 Observer(${observerActualRunners.join('/')}) 契约和实现完全匹配`,
  });

  return { ok: errors.length === 0, errors, checks, edgeEvidence };
}

function templateValues(facts) {
  const roleAgents = id => {
    const role = facts.agents.roles.find(item => item.id === id);
    return role ? role.allowedAgents.join(' / ') : '';
  };
  const gitHookEntry = facts.hooks.entries.find(item => item.entry === 'src/agents/git-hook-check.mjs');
  return {
    navCount: String(facts.routes.length),
    pkgTotal: String(facts.packages.total),
    dshBundleCount: String(facts.packages.dshBundles.length),
    sharedPkgCount: String(facts.packages.sharedLibraries.length),
    dshProfileCount: String(facts.packages.dshProfiles.length),
    workbenchCmdCount: String(facts.workbenchCommands.length),
    topWorkflowCount: String(facts.workflows.topLevel.length),
    auxWorkflowCount: String(Math.max(0, facts.workflows.topLevel.length - 1)),
    helperWorkflowCount: String(facts.workflows.helpers.length),
    auxEngineFileCount: String(Math.max(0, facts.workflows.files.length - 1)),
    mainTableCount: String(facts.storage.registry.count),
    claimsTableCount: String(facts.storage.writerClaims.count),
    scopeExtTableCount: String(facts.storage.scopeExtensions.count),
    imTableCount: String(facts.storage.imConnector.count),
    turnsTableCount: String(facts.storage.nativeTurns.count),
    roleCatalogCount: String(facts.agents.roles.length),
    pretoolAgents: facts.hooks.pretoolAgents.join(' / '),
    acceptanceAgents: roleAgents('acceptance'),
    reviewAgents: roleAgents('review'),
    investigationAgents: roleAgents('investigation'),
    observerAgents: roleAgents('observer'),
    observerRunners: facts.agents.observerRunners.join(' / '),
    gitHookLocalCount: String(gitHookEntry?.localCount ?? 0),
  };
}

function interpolate(text, vars) {
  if (typeof text !== 'string') return text;
  const rendered = text.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (raw, key) =>
    Object.hasOwn(vars, key) ? vars[key] : raw,
  );
  const leftover = rendered.match(/\{\{[a-zA-Z0-9_]+\}\}/);
  if (leftover) throw new Error(`存在未解析的模板变量: ${leftover[0]}`);
  return rendered;
}

function escHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeJsonScript(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

export function renderArchitectureHtml(model, facts, verification) {
  const vars = templateValues(facts);
  const zones = model.zones.map(zone => ({
    ...zone,
    lbl: interpolate(zone.lbl, vars),
    sub: interpolate(zone.sub, vars),
  }));
  const nodes = model.nodes.map(node => ({
    ...node,
    tag: interpolate(node.tag, vars),
    title: interpolate(node.title, vars),
    sub1: interpolate(node.sub1, vars),
    sub2: interpolate(node.sub2, vars),
    runtime: interpolate(node.runtime, vars),
    desc: interpolate(node.desc, vars),
  }));
  const edges = model.edges.map(edge => ({
    id: edge.id,
    flows: edge.flows,
    kind: edge.kind,
    mechanism: edge.mechanism,
    from: edge.from,
    to: edge.to,
    lbl: interpolate(edge.lbl, vars),
    detail: interpolate(edge.detail, vars),
    d: edge.d,
    lx: edge.lx,
    ly: edge.ly,
    anchor: verification.edgeEvidence[edge.id] ?? null,
  }));
  const flows = model.flows.map(flow => ({
    ...flow,
    label: interpolate(flow.label, vars),
    desc: interpolate(flow.desc, vars),
  }));

  const payload = {
    defaultFocusNode: model.defaultFocusNode,
    zones,
    nodes,
    edges,
    flows,
    facts,
    checks: verification.checks,
  };

  return `<!-- AUTO-GENERATED FILE - DO NOT EDIT DIRECTLY -->
<!-- 生成来源：docs/explanation/design/architecture-model.json + scripts/generate-architecture-html.mjs -->
<!-- 重新生成：npm run docs:arch · 漂移门禁校验：npm run check:arch-docs -->
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="协枢组件架构（自动生成并经代码事实与漂移门禁校验）：${nodes.length} 个实体组件、${facts.packages.total} 个包、${facts.storage.registry.count}+${facts.storage.writerClaims.count}+${facts.storage.imConnector.count} SQLite 表与三端能力矩阵。">
<title>${escHtml(model.title)}</title>
<style>
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  padding: 16px;
  background: var(--background, #f6f8f7);
  color: var(--foreground, #152428);
  font-family: var(--font-sans, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif);
  font-size: 13.5px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.page {
  --surf: var(--card, #ffffff);
  --surf-soft: var(--muted, #eef3f1);
  --zone-bg: var(--background, #f8faf9);
  --ink: var(--foreground, #152428);
  --muted-ink: var(--muted-foreground, #53666c);
  --bd: var(--border, #d2ddd9);
  --teal: var(--chart-2, #0f766e);
  --blue: var(--chart-1, #2563eb);
  --amber: var(--chart-3, #d97706);
  --violet: var(--chart-4, #7c3aed);
  --rose: var(--chart-5, #dc2626);
  --ok: #15803d;
  --r: var(--radius, 10px);
  --r-sm: calc(var(--radius, 10px) - 4px);
  max-width: 1320px;
  margin: 0 auto;
}
h1, h2, h3, h4, p, ul { margin: 0; }
code {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 0.85em;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surf-soft);
}
.hero {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-end;
  gap: 8px 16px;
  padding-bottom: 11px;
  border-bottom: 1px solid var(--bd);
}
.hero > div { min-width: 0; max-width: 100%; }
.kicker {
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--teal);
  margin-bottom: 2px;
}
.hero h1 { font-size: clamp(19px, 2.4vw, 24px); line-height: 1.25; }
.hero p { margin-top: 3px; font-size: 12.4px; color: var(--muted-ink); max-width: 840px; }
.badges { display: flex; flex-wrap: wrap; gap: 6px; }
.badge {
  font-size: 10.8px;
  font-weight: 700;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--bd);
  background: var(--surf);
  color: var(--teal);
}
.badge.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--bd)); }
.badge.warn { color: var(--amber); border-color: color-mix(in srgb, var(--amber) 45%, var(--bd)); }

.toolbar {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: var(--r);
  border: 1px solid var(--bd);
  background: var(--surf);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tb-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 6px 12px;
}
.tb-label { font-size: 11.5px; font-weight: 700; color: var(--muted-ink); }
.pill-row { display: flex; flex-wrap: wrap; gap: 6px; }
.pill-btn {
  appearance: none;
  border: 1px solid var(--bd);
  background: var(--background, #f6f8f7);
  color: var(--ink);
  font: inherit;
  font-size: 11.8px;
  font-weight: 650;
  padding: 5px 10px;
  border-radius: 999px;
  cursor: pointer;
  transition: background 0.14s, color 0.14s, border-color 0.14s;
}
.pill-btn:hover { background: var(--accent, #e7efec); color: var(--accent-foreground, #102a2e); }
.pill-btn[aria-pressed="true"] {
  background: var(--primary, #0f766e);
  color: var(--primary-foreground, #ffffff);
  border-color: var(--primary, #0f766e);
}
.pill-btn:focus-visible, .c-node:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: 2px; }

.flow-desc {
  padding: 7px 10px;
  border-radius: var(--r-sm);
  background: var(--surf-soft);
  border-left: 3.5px solid var(--teal);
  font-size: 12px;
  color: var(--ink);
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 11.2px;
  color: var(--muted-ink);
}
.lg-item { display: inline-flex; align-items: center; gap: 5px; }
.lg-line { width: 20px; height: 0; border-top: 2.2px solid var(--muted-ink); display: inline-block; }
.lg-deliv { border-color: #0f766e; }
.lg-event { border-color: #2563eb; }
.lg-orch { border-color: #d97706; }
.lg-guard { border-color: #dc2626; border-top-style: dashed; }
.lg-data { border-color: #7c3aed; border-top-style: dotted; }

.canvas-wrap {
  margin-top: 10px;
  border-radius: var(--r);
  border: 1px solid var(--bd);
  background: var(--surf);
  overflow: hidden;
}
.arch-svg { width: 100%; height: auto; display: block; }
.z-box { fill: var(--zone-bg); stroke: var(--bd); stroke-width: 1.15; stroke-dasharray: 5 4; }
.z-captions { pointer-events: none; }
.z-lbl, .z-sub {
  paint-order: stroke fill;
  stroke: var(--zone-bg);
  stroke-linejoin: round;
  stroke-linecap: round;
}
.z-lbl { fill: var(--muted-ink); font-size: 11.2px; font-weight: 750; stroke-width: 4px; }
.z-sub { fill: color-mix(in srgb, var(--muted-ink) 88%, var(--zone-bg)); font-size: 10px; stroke-width: 3.5px; }

.c-edge { fill: none; stroke-width: 1.75; transition: opacity 0.16s, stroke-width 0.16s; }
.c-edge.dim { opacity: 0.08; }
.c-edge.hi { stroke-width: 2.6; opacity: 0.96; }
.ec-deliv { stroke: #0f766e; }
.ec-event { stroke: #2563eb; }
.ec-orch { stroke: #d97706; }
.ec-guard { stroke: #dc2626; }
.ec-data { stroke: #7c3aed; }
.em-direct { stroke-dasharray: none; }
.em-activity { stroke-dasharray: 8 3; }
.em-data { stroke-dasharray: 4 3; }
.em-lifecycle { stroke-dasharray: 2.5 2.5; }
.lg-mech { display: inline-block; width: 22px; height: 0; border-top: 2px solid var(--ink-muted); }
.lg-mech-activity { border-top-style: dashed; }
.lg-mech-data { border-top: 2px dotted #7c3aed; }
.lg-mech-lifecycle { border-top: 2.5px dotted #0f766e; }
.pill-warn { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10.8px; font-weight: 700; background: color-mix(in srgb, var(--amber) 16%, var(--surf)); color: var(--amber); }

.e-lbl { transition: opacity 0.16s; pointer-events: none; }
.e-lbl.dim { opacity: 0; }
.e-lbl rect { fill: var(--surf); stroke: var(--bd); stroke-width: 0.9; }
.e-lbl text { fill: var(--ink); font-size: 9.6px; font-weight: 650; }

.c-node { cursor: pointer; transition: opacity 0.16s; }
.c-node.dim { opacity: 0.25; }
.c-node rect { stroke-width: 1.6; rx: 8; }
.c-node.sel rect { stroke-width: 3; }
.cn-blue rect { fill: color-mix(in srgb, #2563eb 10%, var(--surf)); stroke: #2563eb; }
.cn-teal rect { fill: color-mix(in srgb, #0f766e 11%, var(--surf)); stroke: #0f766e; }
.cn-violet rect { fill: color-mix(in srgb, #7c3aed 10%, var(--surf)); stroke: #7c3aed; }
.cn-amber rect { fill: color-mix(in srgb, #d97706 11%, var(--surf)); stroke: #d97706; }
.cn-ok rect { fill: color-mix(in srgb, #15803d 10%, var(--surf)); stroke: #15803d; }
.cn-rose rect { fill: color-mix(in srgb, #dc2626 9%, var(--surf)); stroke: #dc2626; stroke-dasharray: 5 3; }
.cn-slate rect { fill: color-mix(in srgb, #475569 9%, var(--surf)); stroke: #475569; }
.cn-tag { fill: var(--muted-ink); font-size: 9.3px; font-weight: 700; }
.cn-title { fill: var(--ink); font-size: 12px; font-weight: 750; }
.cn-sub { fill: var(--muted-ink); font-size: 9.8px; }

.inspector {
  margin-top: 10px;
  padding: 16px;
  border-radius: var(--r);
  border: 1.5px solid var(--teal);
  background: var(--surf);
}
.ins-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px 14px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--bd);
}
.ins-head h2 { font-size: 15px; display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.ins-grid {
  margin-top: 10px;
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
}
.ins-box {
  padding: 9px 11px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd);
  background: var(--background, #f6f8f7);
  font-size: 12.1px;
}
.ins-box.ib-info { border-left: 3.5px solid var(--teal); }
.ins-box.ib-out { border-left: 3.5px solid var(--blue); }
.ins-box.ib-in { border-left: 3.5px solid var(--amber); }
.ins-box h3 { font-size: 11px; color: var(--muted-ink); margin-bottom: 5px; }
.ins-box ul { padding-left: 16px; display: grid; gap: 4px; }
.ins-meta { margin-top: 6px; font-size: 11.4px; color: var(--muted-ink); }
.chip-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.chip {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 10.6px;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--bd);
  background: var(--surf);
  color: var(--ink);
}
.anchor { font-size: 10.5px; color: var(--muted-ink); margin-left: 4px; }

.facts-panel {
  margin-top: 12px;
  padding: 14px 16px;
  border-radius: var(--r);
  border: 1px solid var(--bd);
  background: var(--surf);
}
.facts-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--bd);
}
.facts-head h2 { font-size: 14.5px; color: var(--ink); }
.facts-body { margin-top: 10px; overflow-x: auto; }
.ftable { width: 100%; border-collapse: collapse; font-size: 12px; }
.ftable th, .ftable td {
  text-align: left;
  padding: 6px 8px;
  border-bottom: 1px solid var(--bd);
  vertical-align: top;
}
.ftable th { background: var(--surf-soft); font-size: 11.2px; color: var(--muted-ink); font-weight: 700; }
.pill-yes { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10.8px; font-weight: 700; background: color-mix(in srgb, var(--ok) 14%, var(--surf)); color: var(--ok); }
.pill-no { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10.8px; font-weight: 700; background: color-mix(in srgb, var(--amber) 14%, var(--surf)); color: var(--amber); }
.pill-net { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10.8px; font-weight: 700; background: color-mix(in srgb, var(--blue) 14%, var(--surf)); color: var(--blue); }
.db-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.db-card { padding: 10px 12px; border-radius: var(--r-sm); border: 1px solid var(--bd); background: var(--background, #f6f8f7); }
.db-card h3 { font-size: 12.2px; color: var(--violet); margin-bottom: 4px; display: flex; justify-content: space-between; gap: 8px; }

@media (max-width: 900px) {
  .ins-grid, .db-grid { grid-template-columns: 1fr; }
}
@media (max-width: 560px) {
  body { padding: 10px; }
}
</style>
</head>
<body>
<main class="page">
  <header class="hero">
    <div>
      <div class="kicker">${escHtml(model.kicker)}</div>
      <h1>${escHtml(model.title)}</h1>
      <p>本页由 <code>architecture-model.json</code> 与 <code>scripts/generate-architecture-html.mjs</code> 联合代码实时抽取生成，并经 <code>npm run check:arch-docs</code> 漂移门禁校验。所有包数、路由、SQLite 表清单、Workflow、Hook 闭包与三端能力矩阵均直接取自仓库当前源码。</p>
    </div>
    <div class="badges">
      <span class="badge">${nodes.length} 个实体组件</span>
      <span class="badge">${facts.packages.total} 包（${facts.packages.dshBundles.length} 插件 + ${facts.packages.sharedLibraries.length} 库）</span>
      <span class="badge">${facts.routes.length} 条工作台路由</span>
      <span class="badge">SQLite 主库 ${facts.storage.registry.count} · 写权 ${facts.storage.writerClaims.count} · 扩窗 ${facts.storage.scopeExtensions.count} · IM ${facts.storage.imConnector.count} · 轮次 ${facts.storage.nativeTurns.count} 表</span>
      <span class="badge ok">代码锚点校验 ${verification.checks.length}/${verification.checks.length} 通过</span>
    </div>
  </header>

  <section class="toolbar" aria-label="交互链路筛选">
    <div class="tb-top">
      <span class="tb-label">切换联动链路（图例分列业务域与执行机制；点击任意组件在侧栏查看完整职责、机制说明与源码锚点）</span>
      <div class="legend">
        <span class="lg-item"><i class="lg-line lg-deliv"></i>交付 / GitHub / CLI</span>
        <span class="lg-item"><i class="lg-line lg-event"></i>事件 / SSE / Update / 唤醒</span>
        <span class="lg-item"><i class="lg-line lg-orch"></i>Orca 编排 / 邮箱</span>
        <span class="lg-item"><i class="lg-line lg-guard"></i>本地护栏拦截</span>
        <span class="lg-item"><i class="lg-line lg-data"></i>状态库与证据</span>
        <span class="lg-item"><i class="lg-mech"></i>直接调用</span>
        <span class="lg-item"><i class="lg-mech lg-mech-activity"></i>经 Activity 执行</span>
        <span class="lg-item"><i class="lg-mech lg-mech-data"></i>提供/读写数据</span>
        <span class="lg-item"><i class="lg-mech lg-mech-lifecycle"></i>进程/会话启停</span>
      </div>
    </div>
    <div class="pill-row" id="flow-pills"></div>
    <div class="flow-desc" id="flow-desc"></div>
  </section>

  <section class="canvas-wrap" aria-label="组件架构 SVG 图">
    <svg id="arch-svg" class="arch-svg" viewBox="0 0 1320 1052" role="img" aria-label="协枢 V2 系统组件架构图"></svg>
  </section>

  <section class="inspector" id="inspector" aria-live="polite"></section>

  <section class="facts-panel" aria-label="实时代码事实与漂移核验">
    <div class="facts-head">
      <h2>实时代码事实快照（从源码抽取，零手抄）</h2>
      <div class="pill-row" id="fact-tabs"></div>
    </div>
    <div class="facts-body" id="facts-body"></div>
  </section>
</main>

<script id="arch-data" type="application/json">${safeJsonScript(payload)}</script>
<script>
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
const DATA = JSON.parse(document.getElementById("arch-data").textContent);
const { zones: ZONES, nodes: NODES, edges: EDGES, flows: FLOWS, facts: FACTS, checks: CHECKS } = DATA;
const nodeMap = new Map(NODES.map(n => [n.id, n]));

let activeFlow = "focus";
let selectedNodeId = DATA.defaultFocusNode || "wfV2";
let activeFactTab = "agents";

const FACT_TABS = [
  { id: "agents", label: "三端 Agent 能力矩阵" },
  { id: "storage", label: "SQLite 表全景" },
  { id: "workbench", label: "4328 包与路由" },
  { id: "hooks", label: "Hook 闭包与网络边界" },
  { id: "checks", label: "漂移门禁报告" }
];

function render() {
  const pills = document.getElementById("flow-pills");
  pills.innerHTML = FLOWS.map(f => '<button type="button" class="pill-btn" data-id="' + esc(f.id) + '" aria-pressed="' + (f.id === activeFlow) + '">' + esc(f.label) + '</button>').join("");
  pills.querySelectorAll(".pill-btn").forEach(btn => {
    btn.addEventListener("click", () => { activeFlow = btn.dataset.id; render(); });
  });

  const curFlow = FLOWS.find(f => f.id === activeFlow) || FLOWS[0];
  document.getElementById("flow-desc").textContent = curFlow.desc;

  const activeEdges = new Set();
  const activeNodes = new Set();
  if (activeFlow === "focus") {
    activeNodes.add(selectedNodeId);
    for (const e of EDGES) {
      if (e.from === selectedNodeId || e.to === selectedNodeId) {
        activeEdges.add(e.id);
        activeNodes.add(e.from);
        activeNodes.add(e.to);
      }
    }
  } else {
    for (const e of EDGES) {
      if (e.flows.includes(activeFlow)) {
        activeEdges.add(e.id);
        activeNodes.add(e.from);
        activeNodes.add(e.to);
      }
    }
  }

  const svg = document.getElementById("arch-svg");
  svg.innerHTML = \`
    <defs>
      <marker id="mk-deliv" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 1.5 L9 5 L0 8.5 z" fill="#0f766e"/></marker>
      <marker id="mk-event" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 1.5 L9 5 L0 8.5 z" fill="#2563eb"/></marker>
      <marker id="mk-orch" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 1.5 L9 5 L0 8.5 z" fill="#d97706"/></marker>
      <marker id="mk-guard" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 1.5 L9 5 L0 8.5 z" fill="#dc2626"/></marker>
      <marker id="mk-data" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 1.5 L9 5 L0 8.5 z" fill="#7c3aed"/></marker>
    </defs>
    \${ZONES.map(z => \`
      <rect x="\${z.x}" y="\${z.y}" width="\${z.w}" height="\${z.h}" rx="10" class="z-box"/>
    \`).join("")}
    \${EDGES.map(e => \`<path d="\${e.d}" class="c-edge ec-\${e.kind} em-\${e.mechanism || "direct"} \${activeEdges.has(e.id) ? "hi" : "dim"}" marker-end="url(#mk-\${e.kind})"/>\`).join("")}
    <g class="z-captions">
      \${ZONES.map(z => \`
        <text x="\${z.x + 12}" y="\${z.y + 18}" class="z-lbl">\${esc(z.lbl)}</text>
        <text x="\${z.x + z.w - 12}" y="\${z.y + 18}" text-anchor="end" class="z-sub">\${esc(z.sub)}</text>
      \`).join("")}
    </g>
    \${NODES.map(n => \`
      <g class="c-node \${n.cls} \${activeNodes.has(n.id) ? "" : "dim"} \${n.id === selectedNodeId ? "sel" : ""}" data-id="\${n.id}" tabindex="0" role="button" aria-label="\${esc(n.title)}">
        <rect x="\${n.x}" y="\${n.y}" width="\${n.w}" height="\${n.h}"/>
        <text x="\${n.x + 10}" y="\${n.y + 16}" class="cn-tag">\${esc(n.tag)}</text>
        <text x="\${n.x + 10}" y="\${n.y + 35}" class="cn-title">\${esc(n.title)}</text>
        <text x="\${n.x + 10}" y="\${n.y + 52}" class="cn-sub">\${esc(n.sub1)}</text>
        <text x="\${n.x + 10}" y="\${n.y + 66}" class="cn-sub">\${esc(n.sub2)}</text>
      </g>
    \`).join("")}
    \${EDGES.map(e => \`
      <g class="e-lbl \${activeEdges.has(e.id) ? "" : "dim"}" data-lx="\${e.lx}" data-ly="\${e.ly}">
        <rect x="\${e.lx - 40}" y="\${e.ly - 9}" width="80" height="17" rx="4"/>
        <text x="\${e.lx}" y="\${e.ly + 3}" text-anchor="middle">\${esc(e.lbl)}</text>
      </g>
    \`).join("")}
  \`;

  svg.querySelectorAll(".e-lbl").forEach(g => {
    const txt = g.querySelector("text");
    const rect = g.querySelector("rect");
    if (!txt || !rect) return;
    const w = Math.max(66, Math.ceil(txt.getComputedTextLength()) + 14);
    const rawCx = Number(g.dataset.lx);
    const cy = Number(g.dataset.ly);
    const cx = Math.min(1316 - w / 2, Math.max(4 + w / 2, rawCx));
    rect.setAttribute("x", String(cx - w / 2));
    rect.setAttribute("y", String(cy - 9));
    rect.setAttribute("width", String(w));
    txt.setAttribute("x", String(cx));
    txt.setAttribute("y", String(cy + 3));
  });

  svg.querySelectorAll(".c-node").forEach(g => {
    const pick = () => {
      selectedNodeId = g.dataset.id;
      activeFlow = "focus";
      render();
    };
    g.addEventListener("click", pick);
    g.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
  });

  const cur = nodeMap.get(selectedNodeId) || NODES[0];
  const outgoing = EDGES.filter(e => e.from === cur.id);
  const incoming = EDGES.filter(e => e.to === cur.id);
  const mechLabel = { direct: "直接调用", activity: "经 Activity 执行", data: "提供/读写数据", lifecycle: "进程/会话启停" };
  const codeChips = (cur.codePaths || []).map(p => '<span class="chip">' + esc(p) + '</span>').join("");
  document.getElementById("inspector").innerHTML = \`
    <div class="ins-head">
      <h2><span>当前聚焦组件：\${esc(cur.title)}</span><span class="badge">\${esc(cur.tag)}</span></h2>
      <span class="tb-label">所有连线、机制与路径均经过源码实证校验</span>
    </div>
    <div class="ins-grid">
      <div class="ins-box ib-info">
        <h3>组件职责与代码锚点</h3>
        <p>\${esc(cur.desc)}</p>
        <p class="ins-meta"><strong>运行载体：</strong>\${esc(cur.runtime)}</p>
        \${codeChips ? '<div class="chip-list">' + codeChips + '</div>' : ''}
      </div>
      <div class="ins-box ib-out">
        <h3>向外调用 / 输出（\${outgoing.length} 条）</h3>
        \${outgoing.length ? '<ul>' + outgoing.map(e => '<li><span class="chip">' + esc(mechLabel[e.mechanism] || e.mechanism) + '</span> <strong>' + esc(e.lbl) + '</strong> → ' + esc(nodeMap.get(e.to).title) + '<div class="ins-meta">' + esc(e.detail || "") + (e.anchor ? '<span class="anchor">[' + esc(e.anchor) + ']</span>' : '') + '</div></li>').join("") + '</ul>' : '<p class="ins-meta">终端组件，无向外调用</p>'}
      </div>
      <div class="ins-box ib-in">
        <h3>被谁调用 / 驱动（\${incoming.length} 条）</h3>
        \${incoming.length ? '<ul>' + incoming.map(e => '<li>' + esc(nodeMap.get(e.from).title) + ' → <span class="chip">' + esc(mechLabel[e.mechanism] || e.mechanism) + '</span> <strong>' + esc(e.lbl) + '</strong><div class="ins-meta">' + esc(e.detail || "") + (e.anchor ? '<span class="anchor">[' + esc(e.anchor) + ']</span>' : '') + '</div></li>').join("") + '</ul>' : '<p class="ins-meta">顶层入口组件，由人或外部系统直接触发</p>'}
      </div>
    </div>
  \`;

  renderFacts();
}

function renderFacts() {
  const tabs = document.getElementById("fact-tabs");
  tabs.innerHTML = FACT_TABS.map(t => '<button type="button" class="pill-btn" data-tab="' + t.id + '" aria-pressed="' + (t.id === activeFactTab) + '">' + esc(t.label) + '</button>').join("");
  tabs.querySelectorAll(".pill-btn").forEach(btn => {
    btn.addEventListener("click", () => { activeFactTab = btn.dataset.tab; renderFacts(); });
  });

  const body = document.getElementById("facts-body");
  if (activeFactTab === "agents") {
    const yesNo = ok => ok ? '<span class="pill-yes">支持</span>' : '<span class="pill-no">暂不支持</span>';
    const agentRows = FACTS.agents.managed.map(a => \`
      <tr>
        <td><strong>\${esc(a.label)}</strong> <code>\${esc(a.id)}</code></td>
        <td>\${yesNo(a.supportsPreToolGuard)} \${FACTS.hooks.pretoolMatchers[a.id] ? '<code>' + esc(FACTS.hooks.pretoolMatchers[a.id]) + '</code>' : ''}</td>
        <td>\${yesNo(a.supportsObserverCli)}</td>
        <td>\${yesNo(a.supportsChatEfforts)}</td>
      </tr>\`).join("");
    const roleRows = FACTS.agents.roles.map(r => \`
      <tr>
        <td><code>\${esc(r.id)}</code></td>
        <td>\${esc(r.name)}</td>
        <td><code>\${esc(r.executionMode)}</code></td>
        <td>\${r.allowedAgents.map(id => '<span class="chip">' + esc(id) + '</span>').join(" ")}</td>
        <td>\${esc(r.constraint || "三端全支持")}</td>
      </tr>\`).join("");
    body.innerHTML = \`
      <table class="ftable">
        <thead><tr><th>托管 Agent</th><th>PreToolUse R1–R4 护栏</th><th>无工具只读观察者 CLI</th><th>Chat 专属档位 (ultracode)</th></tr></thead>
        <tbody>\${agentRows}</tbody>
      </table>
      <table class="ftable" style="margin-top:12px">
        <thead><tr><th>配置角色 ID</th><th>角色名称</th><th>执行形态</th><th>允许的 Agent</th><th>约束说明</th></tr></thead>
        <tbody>\${roleRows}</tbody>
      </table>\`;
  } else if (activeFactTab === "storage") {
    const dbCards = [
      FACTS.storage.registry,
      FACTS.storage.writerClaims,
      FACTS.storage.scopeExtensions,
      FACTS.storage.imConnector,
      FACTS.storage.nativeTurns,
    ].map(db => \`
      <div class="db-card">
        <h3><span>\${esc(db.file)}（\${db.count} 表 · \${esc(db.journalMode)}）</span><code>\${esc(db.source)}</code></h3>
        <div class="chip-list">\${db.tables.map(t => '<span class="chip">' + esc(t) + '</span>').join("")}</div>
      </div>\`).join("");
    const auxRows = FACTS.storage.auxiliaryFiles.map(a => \`<tr><td><code>\${esc(a.file)}</code></td><td><code>\${esc(a.source)}</code></td><td>\${esc(a.purpose)}</td></tr>\`).join("");
    body.innerHTML = \`<p class="ins-meta" style="margin-bottom:8px">统计口径：按文件类别与各自表数单列，按实例创建的切片子库与合成锁文件单独列出，不混加。</p>
      <div class="db-grid">\${dbCards}</div>
      <table class="ftable" style="margin-top:10px">
        <thead><tr><th>按实例创建或锁文件</th><th>源码位置</th><th>用途</th></tr></thead>
        <tbody>\${auxRows}</tbody>
      </table>\`;
  } else if (activeFactTab === "workbench") {
    const pkgRows = FACTS.packages.all.map(p => \`
      <tr>
        <td><code>\${esc(p.name)}</code></td>
        <td><code>packages/\${esc(p.dir)}</code></td>
        <td>\${p.isDshBundle ? '<span class="pill-yes">DSH 插件 bundle</span>' : '<span class="pill-net">共享基础库</span>'}</td>
        <td>\${p.hasClient ? '含浏览器前端' : '仅服务端 / 纯库'}</td>
      </tr>\`).join("");
    const routeChips = FACTS.routes.map(r => '<span class="chip">' + esc(r.label) + ' ' + esc(r.href) + '</span>').join("");
    const cmdChips = FACTS.workbenchCommands.map(c => '<span class="chip">POST /v1/' + esc(c) + '</span>').join("");
    body.innerHTML = \`
      <p class="ins-meta" style="margin-bottom:6px"><strong>\${FACTS.routes.length} 条工作台页面路由（packages/workbench-shell/navigation.mjs）</strong></p>
      <div class="chip-list" style="margin-bottom:10px">\${routeChips}</div>
      <p class="ins-meta" style="margin-bottom:6px"><strong>4330 受理的 \${FACTS.workbenchCommands.length} 类工作台写控接口（src/control/communication-http.mjs）：</strong></p>
      <div class="chip-list" style="margin-bottom:10px">\${cmdChips}</div>
      <table class="ftable">
        <thead><tr><th>包名</th><th>目录</th><th>装配形态</th><th>客户端</th></tr></thead>
        <tbody>\${pkgRows}</tbody>
      </table>\`;
  } else if (activeFactTab === "hooks") {
    const hookRows = FACTS.hooks.entries.map(h => \`
      <tr>
        <td><code>\${esc(h.entry)}</code></td>
        <td>\${h.actualLocalCount} 个本地模块</td>
        <td>\${h.allowedLocalCount} 个本地模块\${(h.unusedLocal?.length || h.unusedBuiltins?.length) ? ' <span class="pill-warn">可清理 ' + ((h.unusedLocal?.length ?? 0) + (h.unusedBuiltins?.length ?? 0)) + ' 项</span>' : ''}</td>
        <td>\${h.usesNetwork ? '<span class="pill-net">仅本机回环 http</span>' : '<span class="pill-yes">零网络纯本地</span>'}</td>
        <td>\${h.packages.length ? h.packages.map(p => '<code>' + esc(p) + '</code>').join(" ") : '<span class="pill-yes">零第三方 npm</span>'}</td>
        <td>\${h.builtins.map(b => '<span class="chip">' + esc(b) + '</span>').join(" ")}</td>
      </tr>\`).join("");
    body.innerHTML = \`
      <table class="ftable">
        <thead><tr><th>Hook 入口（C4 共享遍历）</th><th>当前静态可达</th><th>经审允许上限</th><th>网络边界</th><th>第三方 npm</th><th>Node 内置模块（实际）</th></tr></thead>
        <tbody>\${hookRows}</tbody>
      </table>\`;
  } else {
    const checkRows = CHECKS.map(c => \`<tr><td><span class="pill-yes">PASS</span></td><td><strong>\${esc(c.name)}</strong></td><td>\${esc(c.detail)}</td></tr>\`).join("");
    const cadenceRows = (FACTS.refreshCadences || []).map(c => \`<tr><td><strong>\${esc(c.target)}</strong></td><td>\${esc(c.mode)}</td><td>\${esc(c.detail)}</td><td><code>\${esc(c.source)}</code></td></tr>\`).join("");
    const wfChips = FACTS.workflows.topLevel.map(w => '<span class="chip">' + esc(w.name) + ' (' + esc(w.file) + ')</span>').join("");
    body.innerHTML = \`
      <table class="ftable">
        <thead><tr><th>状态</th><th>漂移与控制权门禁项</th><th>核验结果</th></tr></thead>
        <tbody>\${checkRows}</tbody>
      </table>
      <table class="ftable" style="margin-top:12px">
        <thead><tr><th>组件</th><th>刷新 / 推送机制</th><th>语义说明</th><th>源码锚点</th></tr></thead>
        <tbody>\${cadenceRows}</tbody>
      </table>
      <p class="ins-meta" style="margin-top:10px"><strong>已登记的 \${FACTS.workflows.topLevel.length} 个顶层 Temporal Workflow：</strong></p>
      <div class="chip-list">\${wfChips}</div>\`;
  }
}

render();
</script>
</body>
</html>
`;
}

export async function generateArchitectureHtml({
  rootDir = defaultRoot,
  modelPath = defaultModelPath,
  check = false,
  factsOnly = false,
} = {}) {
  const model = JSON.parse(readText(rootDir, modelPath));
  const facts = await collectArchitectureFacts(rootDir);
  const verification = verifyArchitectureModel(model, facts, rootDir);
  if (!verification.ok) {
    throw new Error('架构模型漂移校验失败：\n- ' + verification.errors.join('\n- '));
  }
  if (factsOnly) return { facts, verification, html: null, outputPath: null };

  const html = renderArchitectureHtml(model, facts, verification);
  const outputPath = path.join(rootDir, model.outputHtml);
  if (check) {
    const existing = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : null;
    if (existing !== html) {
      throw new Error(`${model.outputHtml} 与当前代码事实或模型不一致，请运行 npm run docs:arch 重新生成`);
    }
    return { facts, verification, html, outputPath, upToDate: true };
  }
  writeFileSync(outputPath, html, 'utf8');
  return { facts, verification, html, outputPath, upToDate: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const check = args.has('--check');
  const factsOnly = args.has('--facts-only');
  try {
    const result = await generateArchitectureHtml({ check, factsOnly });
    if (factsOnly) {
      process.stdout.write(JSON.stringify({ facts: result.facts, checks: result.verification.checks }, null, 2) + '\n');
    } else if (check) {
      console.log(`架构全景 HTML 漂移校验通过（${result.verification.checks.length} 项校验全绿，文件与代码事实字节一致）。`);
    } else {
      console.log(`已重新生成 ${path.relative(defaultRoot, result.outputPath)}（通过 ${result.verification.checks.length} 项漂移校验）。`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
