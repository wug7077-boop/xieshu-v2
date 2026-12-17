/**
 * 代码治理 CLI 命令分发器：
 * - 被 bin/xieshu.mjs（Agent 侧 `xieshu governance ...`）与 bin/project.mjs（控制端 `npm run project -- code-governance ...`）共用
 * - 严格脱离 DSH 宿主独立运行
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { isValidRepository } from '../domain/project.mjs';
import {
  applyCodeGovernanceManifest,
  codeGovernanceMatrix,
  initCodeGovernanceManifest,
  inspectCodeGovernance,
  mutateCodeGovernanceGate,
  planAdaptCodeGovernance,
  planCodeGovernanceGates,
  resolveRepoRoot,
  runCodeGovernanceGates,
  syncCodeGovernanceWaivers,
  verifyCodeGovernance,
} from './code-governance.mjs';
import {
  getGovernanceTemplate,
  listGovernanceTemplates,
  resolveGovernanceTemplate,
} from '../domain/code-governance.mjs';
import {
  applyDocumentGovernance,
  readDocumentGovernance,
  readLocalDocumentGovernance,
  withGovernancePatch,
} from './document-governance.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

const exec = promisify(execFile);

export const AGENT_GOVERNANCE_USAGE = `代码与文档治理（受管工作树内运行）
  xieshu governance inspect [--report <path>]
  xieshu governance plan-adapt [--template <id>] [--traits <a,b>] [--tier <observe|standard|strict>]
  xieshu governance init [--template <id>] [--traits <a,b>] [--tier <observe|standard|strict>] [--force]
  xieshu governance apply-manifest <draft.json|->
  xieshu governance gate register <gate.json|-> [--extra]
  xieshu governance gate update <gateId> <patch.json|->
  xieshu governance gate remove <gateId>
  xieshu governance waiver propose (<waiver.json|-> | --id <id> --gate <gateId> [--rule <rule>] --reason <reason> --expires-at <iso> [--operation-key <key>])
  xieshu governance waiver list [--status <pending|approved|rejected|revoked>]
  xieshu governance waiver sync
  xieshu governance plan-gates [--timing local-ci|pr-ci|merge-queue]
  xieshu governance run-gates [--timing <timing>]... [--gate <id>]... [--mode local|ci] [--output <path>]
  xieshu governance verify [--ci] [--report <path>] [--quality-report <path>]
    [--timing pr-ci|merge-queue --base-sha <sha> --tested-sha <sha> --run-id <id> --attempt <n>]
  xieshu governance docs check [--remote]
  xieshu governance docs apply [<planId>] [--remote]
  xieshu governance docs verify`;

export const PROJECT_CODE_GOVERNANCE_USAGE = `代码治理控制端命令
  npm run project -- code-governance bind <owner/repo> --template <id> [--traits <a,b>] --tier <observe|standard|strict> [--protected-path <p>]... [--manifest-path <p>] [--binding-version <v>] [--expected-revision <n>] [--operation-key <key>] [--bound-by <actor>]
  npm run project -- code-governance show <owner/repo>
  npm run project -- code-governance matrix [<owner/repo>]
  npm run project -- code-governance overview [--cache-dir <dir>] [--skip-remote]
  npm run project -- code-governance detail <owner/repo> [--cache-dir <dir>] [--skip-remote]
  npm run project -- code-governance cache-fetch <owner/repo> <commitSha> [--cache-dir <dir>]
  npm run project -- code-governance launch-orca <owner/repo>
  npm run project -- code-governance waiver list <owner/repo> [--status <pending|approved|rejected|revoked>]
  npm run project -- code-governance waiver propose <owner/repo> (<waiver.json|-> | --id <id> --gate <gateId> [--rule <rule>] --reason <reason> --expires-at <iso> [--operation-key <key>])
  npm run project -- code-governance waiver approve <waiverId> [--actor <actor>] [--note <note>] [--signature <sig>] [--operation-key <key>]
  npm run project -- code-governance waiver reject <waiverId> [--actor <actor>] [--note <note>] [--operation-key <key>]
  npm run project -- code-governance waiver revoke <waiverId> [--actor <actor>] [--note <note>] [--operation-key <key>]
  npm run project -- code-governance inspect|plan-adapt|init|apply-manifest|gate|run-gates|verify|docs <owner/repo> [--cwd <dir>] [子命令参数]`;

const CLI_OPTIONS = {
  help: { type: 'boolean' },
  state: { type: 'string' },
  cwd: { type: 'string' },
  template: { type: 'string' },
  traits: { type: 'string' },
  tier: { type: 'string' },
  'protected-path': { type: 'string', multiple: true },
  'manifest-path': { type: 'string' },
  'binding-version': { type: 'string' },
  'expected-revision': { type: 'string' },
  'operation-key': { type: 'string' },
  'bound-by': { type: 'string' },
  force: { type: 'boolean' },
  extra: { type: 'boolean' },
  id: { type: 'string' },
  gate: { type: 'string', multiple: true },
  rule: { type: 'string' },
  reason: { type: 'string' },
  'expires-at': { type: 'string' },
  status: { type: 'string' },
  actor: { type: 'string' },
  note: { type: 'string' },
  signature: { type: 'string' },
  timing: { type: 'string', multiple: true },
  mode: { type: 'string' },
  output: { type: 'string' },
  report: { type: 'string' },
  'quality-report': { type: 'string' },
  'base-sha': { type: 'string' },
  'tested-sha': { type: 'string' },
  'run-id': { type: 'string' },
  attempt: { type: 'string' },
  ci: { type: 'boolean' },
  remote: { type: 'boolean' },
  now: { type: 'string' },
  'commit-sha': { type: 'string' },
  'cache-dir': { type: 'string' },
  'skip-remote': { type: 'boolean' },
};

const AGENT_FORBIDDEN_OPTIONS = [
  'state', 'now', 'cwd', 'commit-sha', 'manifest-path', 'cache-dir', 'skip-remote',
  'bound-by', 'expected-revision', 'binding-version', 'protected-path', 'signature', 'actor',
];

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonInput(source, cwd) {
  if (!source) throw new Error('缺少 JSON 输入文件路径或 -（标准输入）');
  const text = source === '-' ? await readStdin() : await readFile(path.resolve(cwd, source), 'utf8');
  return JSON.parse(text);
}

function splitTraits(raw) {
  if (raw === undefined) return undefined;
  return raw.split(',').map(item => item.trim()).filter(Boolean);
}

function parseNonNegInt(value, label) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${label} 须为非负整数`);
  }
  return Number(value);
}

async function withStore(statePath, { readOnly = true } = {}, action) {
  const filename = statePath ?? await projectStorePath();
  if (readOnly && !existsSync(filename)) {
    throw new Error('控制端登记库尚未初始化');
  }
  const store = openProjectStore(filename, { readOnly });
  try {
    return await action(store);
  } finally {
    store.close();
  }
}

async function runDocsSubcommand(sub, rest, { repository, cwd, statePath, remote }) {
  const repoRootDir = resolveRepoRoot(cwd);
  if (sub === 'check') {
    if (rest.length > 0) throw new Error(AGENT_GOVERNANCE_USAGE);
    if (remote) {
      return withStore(statePath, { readOnly: true }, async store => {
        const registered = store.get(repository);
        if (!registered) throw new Error('项目尚未登记');
        return (await readDocumentGovernance(registered)).report;
      });
    }
    return (await readLocalDocumentGovernance(repoRootDir)).report;
  }

  if (sub === 'apply') {
    if (rest.length > 1) throw new Error(AGENT_GOVERNANCE_USAGE);
    const planId = rest[0];
    if (planId !== undefined && !/^[a-f0-9]{64}$/.test(planId)) {
      throw new Error('planId 须为 64 位小写十六进制计划 ID');
    }
    if (remote) {
      if (!planId) throw new Error('远程 docs apply 需要提供完整 64 位 planId');
      return withStore(statePath, { readOnly: true }, async store => {
        const registered = store.get(repository);
        if (!registered) throw new Error('项目尚未登记');
        return applyDocumentGovernance(registered, repoRootDir, planId);
      });
    }
    const { report, patch } = await readLocalDocumentGovernance(repoRootDir);
    if (planId && report.id !== planId) {
      throw new Error('治理计划或当前提交已变化，请重新运行 docs check');
    }
    if (report.blocked) {
      throw new Error('治理计划存在冲突，请在独立工作树核对后再应用');
    }
    if (!patch) return { ...report, applied: [] };
    await withGovernancePatch(patch, async filename => {
      await exec('git', ['apply', '--check', '--whitespace=nowarn', filename], { cwd: repoRootDir });
      await exec('git', ['apply', '--whitespace=nowarn', filename], { cwd: repoRootDir });
    });
    return { ...report, applied: report.changes.map(change => change.path) };
  }

  if (sub === 'verify') {
    if (rest.length > 0) throw new Error(AGENT_GOVERNANCE_USAGE);
    const { report } = await readLocalDocumentGovernance(repoRootDir);
    const ok = !report.blocked && report.changes.length === 0 && report.dispatchPaths.length === 0;
    if (!ok) process.exitCode = 1;
    return { ok, report };
  }

  throw new Error(AGENT_GOVERNANCE_USAGE);
}

/**
 * 执行代码治理命令。
 * - `mode: 'agent'`：来自 `xieshu governance ...`（repository 与 cwd 由调用方工作树自动解析，禁止调用 bind / waiver approve|reject|revoke）
 * - `mode: 'control'`：来自 `npm run project -- code-governance ...`
 */
export async function codeGovernanceCommand(argv, { mode = 'control', repository: fixedRepo, cwd: defaultCwd } = {}) {
  const usage = mode === 'agent' ? AGENT_GOVERNANCE_USAGE : PROJECT_CODE_GOVERNANCE_USAGE;
  if (!argv.length || ['--help', '-h', 'help'].includes(argv[0])) {
    console.log(usage);
    return undefined;
  }

  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: CLI_OPTIONS });
  if (values.help) {
    console.log(usage);
    return undefined;
  }
  const [action, ...rest] = positionals;
  if (!action) {
    console.log(usage);
    return undefined;
  }
  if (mode === 'agent') {
    const forbidden = AGENT_FORBIDDEN_OPTIONS.filter(name => values[name] !== undefined);
    if (forbidden.length > 0) {
      throw new Error(`Agent 侧禁止覆盖受控参数：${forbidden.map(name => '--' + name).join(', ')}`);
    }
  }
  const cwd = path.resolve(mode === 'agent' ? (defaultCwd ?? process.cwd()) : (values.cwd ?? defaultCwd ?? process.cwd()));
  const statePath = mode === 'agent' ? undefined : values.state;
  const now = mode === 'agent' ? new Date().toISOString() : (values.now ?? new Date().toISOString());

  // Control-only commands: bind, show, matrix
  if (action === 'bind') {
    if (mode === 'agent') throw new Error('Agent 侧禁止修改控制端代码治理绑定，请由操作员在控制端执行 code-governance bind');
    const [repo] = rest;
    if (rest.length !== 1 || !isValidRepository(repo)) throw new Error(usage);
    return withStore(statePath, { readOnly: false }, store =>
      store.putCodeGovernanceBinding({
        repository: repo,
        template: values.template,
        traits: splitTraits(values.traits) ?? [],
        tier: values.tier,
        protectedPaths: values['protected-path'] ?? [],
        ...(values['manifest-path'] !== undefined && { manifestPath: values['manifest-path'] }),
        ...(values['binding-version'] !== undefined && { bindingVersion: values['binding-version'] }),
      }, {
        operationKey: values['operation-key'],
        actorScope: values['bound-by'] ?? 'operator',
        expectedRevision: parseNonNegInt(values['expected-revision'], '--expected-revision'),
        boundBy: values['bound-by'] ?? 'operator',
      }),
    );
  }

  if (action === 'show') {
    if (mode === 'agent') throw new Error(usage);
    const [repo] = rest;
    if (rest.length !== 1 || !isValidRepository(repo)) throw new Error(usage);
    return withStore(statePath, { readOnly: true }, store => store.readSnapshot(() => ({
      repository: repo,
      binding: store.codeGovernanceBinding(repo),
      waivers: store.codeGovernanceWaivers(repo),
    })));
  }

  if (action === 'matrix') {
    if (mode === 'agent') throw new Error(usage);
    if (rest.length > 1 || (rest[0] !== undefined && !isValidRepository(rest[0]))) throw new Error(usage);
    return withStore(statePath, { readOnly: true }, store =>
      store.readSnapshot(() => codeGovernanceMatrix(store, { repository: rest[0] })),
    );
  }

  if (action === 'overview') {
    if (mode === 'agent') throw new Error(usage);
    if (rest.length > 0) throw new Error(usage);
    const filename = statePath ?? await projectStorePath();
    if (!existsSync(filename)) {
      const templates = listGovernanceTemplates().map(id => {
        const tpl = getGovernanceTemplate(id);
        const resolved = resolveGovernanceTemplate(id, []);
        return {
          id: tpl.id,
          extends: tpl.extends,
          description: tpl.description,
          supportedTraits: [...resolved.supportedTraits],
          requiredSlots: [...resolved.requiredSlotIds],
        };
      });
      return {
        generatedAt: now,
        counts: { total: 0, healthy: 0, 'pending-verification': 0, observing: 0, 'needs-attention': 0, drifted: 0, unknown: 0 },
        templates,
        repositories: [],
      };
    }
    const { repoGovernanceOverview } = await import('./repo-governance.mjs');
    return withStore(filename, { readOnly: true }, store =>
      repoGovernanceOverview(store, {
        statePath: filename,
        cacheDir: values['cache-dir'],
        skipRemote: values['skip-remote'] !== false,
        now,
      }),
    );
  }

  if (action === 'detail') {
    if (mode === 'agent') throw new Error(usage);
    const [repo] = rest;
    if (rest.length !== 1 || !isValidRepository(repo)) throw new Error(usage);
    const filename = statePath ?? await projectStorePath();
    const { repoGovernanceDetail } = await import('./repo-governance.mjs');
    return withStore(filename, { readOnly: true }, store =>
      repoGovernanceDetail(store, repo, {
        statePath: filename,
        cacheDir: values['cache-dir'],
        skipRemote: values['skip-remote'] !== false,
        now,
      }),
    );
  }

  if (action === 'cache-fetch') {
    if (mode === 'agent') throw new Error(usage);
    const [repo, commitSha] = rest;
    if (rest.length !== 2 || !isValidRepository(repo) || !/^[a-f0-9]{40}$/.test(commitSha)) {
      throw new Error(usage);
    }
    const filename = statePath ?? await projectStorePath();
    const { createCodeGovernanceReportCache, defaultCacheDir } = await import('./code-governance-cache.mjs');
    const cache = createCodeGovernanceReportCache({
      cacheDir: values['cache-dir'] ?? defaultCacheDir({ statePath: filename }),
      statePath: filename,
    });
    const { resolveCiGateSources } = await import('./repo-governance.mjs');
    const sources = existsSync(filename) ? await withStore(filename, { readOnly: true },
      store => resolveCiGateSources(store, repo, commitSha)) : undefined;
    return cache.getOrFetch(repo, commitSha, { sources });
  }

  if (action === 'launch-orca') {
    if (mode === 'agent') throw new Error(usage);
    const [repo] = rest;
    if (rest.length !== 1 || !isValidRepository(repo)) throw new Error(usage);
    const rawText = await readStdin();
    const body = rawText.trim() ? JSON.parse(rawText) : {};
    const filename = statePath ?? await projectStorePath();
    const { launchGovernanceOrcaSession } = await import('./repo-governance.mjs');
    return withStore(filename, { readOnly: true }, store =>
      launchGovernanceOrcaSession(store, {
        repository: repo,
        commitSha: body.commitSha,
        itemIds: body.itemIds,
        items: Array.isArray(body.items) ? body.items : [],
        agent: body.agent,
        statePath: filename,
      }),
    );
  }

  // Waiver commands
  if (action === 'waiver') {
    const [sub, ...subRest] = rest;
    if (!sub) throw new Error(usage);
    if (['approve', 'reject', 'revoke'].includes(sub)) {
      if (mode === 'agent') {
        throw new Error(`Agent 侧禁止执行 waiver ${sub}，豁免审批仅限控制端操作员或工作台办理`);
      }
      const [waiverId] = subRest;
      if (subRest.length !== 1 || !waiverId) throw new Error(usage);
      return withStore(statePath, { readOnly: false }, store =>
        store.decideCodeGovernanceWaiver(waiverId, sub, {
          operationKey: values['operation-key'],
          actorScope: values.actor ?? 'operator',
          actor: values.actor ?? 'operator',
          note: values.note,
          signature: values.signature,
        }),
      );
    }

    const repo = mode === 'agent' ? fixedRepo : subRest[0];
    const extraArgs = mode === 'agent' ? subRest : subRest.slice(1);
    if (!repo || !isValidRepository(repo)) throw new Error(usage);

    if (sub === 'list') {
      if (extraArgs.length > 0) throw new Error(usage);
      return withStore(statePath, { readOnly: true }, store => ({
        repository: repo,
        waivers: store.codeGovernanceWaivers(repo, { status: values.status }),
      }));
    }

    if (sub === 'propose') {
      let payload;
      if (extraArgs.length === 1) {
        payload = await readJsonInput(extraArgs[0], cwd);
      } else if (extraArgs.length === 0) {
        payload = {
          id: values.id,
          gateId: values.gate?.[0],
          ...(values.rule !== undefined && { rule: values.rule }),
          reason: values.reason,
          expiresAt: values['expires-at'],
        };
      } else {
        throw new Error(usage);
      }
      return withStore(statePath, { readOnly: false }, store =>
        store.proposeCodeGovernanceWaiver({ ...payload, repository: repo }, {
          operationKey: values['operation-key'],
          actorScope: mode === 'agent' ? 'agent' : (values.actor ?? 'operator'),
          proposedBy: values.actor ?? (mode === 'agent' ? 'agent' : 'operator'),
        }),
      );
    }

    if (sub === 'sync') {
      if (extraArgs.length > 0) throw new Error(usage);
      return withStore(statePath, { readOnly: true }, store => {
        const result = syncCodeGovernanceWaivers({ cwd, store, repository: repo, now });
        if (!result.ok) process.exitCode = 1;
        return result;
      });
    }

    throw new Error(usage);
  }

  // Docs subcommands (thin wrapper over governance / governance-apply / governance-local)
  if (action === 'docs') {
    const [sub, ...subRest] = rest;
    const repo = mode === 'agent' ? fixedRepo : subRest[0];
    const extraArgs = mode === 'agent' ? subRest : subRest.slice(1);
    if (!sub || !repo || !isValidRepository(repo)) throw new Error(usage);
    return runDocsSubcommand(sub, extraArgs, { repository: repo, cwd, statePath, remote: Boolean(values.remote) });
  }

  // Repository-scoped worktree commands
  const repo = mode === 'agent' ? fixedRepo : rest[0];
  const args = mode === 'agent' ? rest : rest.slice(1);
  if (!repo || !isValidRepository(repo)) throw new Error(usage);

  if (action === 'inspect') {
    if (args.length > 0) throw new Error(usage);
    return withStore(statePath, { readOnly: true }, store =>
      inspectCodeGovernance({ cwd, store, repository: repo, reportPath: values.report, now }),
    );
  }

  if (action === 'plan-adapt') {
    if (args.length > 0) throw new Error(usage);
    return withStore(statePath, { readOnly: true }, store => {
      const binding = store.codeGovernanceBinding(repo);
      return planAdaptCodeGovernance({
        cwd,
        binding,
        repository: repo,
        template: values.template,
        traits: splitTraits(values.traits),
        tier: values.tier,
        manifestPath: values['manifest-path'],
        commitSha: values['commit-sha'],
      });
    });
  }

  if (action === 'init') {
    if (args.length > 0) throw new Error(usage);
    return withStore(statePath, { readOnly: true }, store => {
      const result = initCodeGovernanceManifest({
        cwd,
        store,
        repository: repo,
        template: values.template,
        traits: splitTraits(values.traits),
        tier: values.tier,
        force: Boolean(values.force),
        now,
      });
      if (!result.ok) process.exitCode = 1;
      return result;
    });
  }

  if (action === 'apply-manifest') {
    if (args.length !== 1) throw new Error(usage);
    const draft = await readJsonInput(args[0], cwd);
    return withStore(statePath, { readOnly: true }, store => {
      const result = applyCodeGovernanceManifest({ cwd, store, repository: repo, draft, now });
      if (!result.ok) process.exitCode = 1;
      return result;
    });
  }

  if (action === 'gate') {
    const [sub, ...subArgs] = args;
    if (sub === 'register') {
      if (subArgs.length !== 1) throw new Error(usage);
      const gateInput = await readJsonInput(subArgs[0], cwd);
      return withStore(statePath, { readOnly: true }, store => {
        const result = mutateCodeGovernanceGate({
          cwd, store, repository: repo, action: 'register', gateInput, extra: Boolean(values.extra), now,
        });
        if (!result.ok) process.exitCode = 1;
        return result;
      });
    }
    if (sub === 'update') {
      if (subArgs.length !== 2) throw new Error(usage);
      const gateInput = await readJsonInput(subArgs[1], cwd);
      return withStore(statePath, { readOnly: true }, store => {
        const result = mutateCodeGovernanceGate({
          cwd, store, repository: repo, action: 'update', gateId: subArgs[0], gateInput, now,
        });
        if (!result.ok) process.exitCode = 1;
        return result;
      });
    }
    if (sub === 'remove') {
      if (subArgs.length !== 1) throw new Error(usage);
      return withStore(statePath, { readOnly: true }, store => {
        const result = mutateCodeGovernanceGate({
          cwd, store, repository: repo, action: 'remove', gateId: subArgs[0], now,
        });
        if (!result.ok) process.exitCode = 1;
        return result;
      });
    }
    throw new Error(usage);
  }

  if (action === 'run-gates' || action === 'plan-gates') {
    if (args.length > 0) throw new Error(usage);
    let binding = null;
    try {
      binding = await withStore(statePath, { readOnly: true }, store =>
        store.codeGovernanceBinding(repo),
      );
    } catch {
      // Fallback to default manifest path and repo name if registry unavailable during local gate run.
    }
    const manifestPath = values['manifest-path'] ?? binding?.manifestPath;
    if (action === 'plan-gates') {
      if (values.timing?.length > 1) throw new Error('一次只规划一个执行时机');
      return planCodeGovernanceGates({ cwd, manifestPath, timing: values.timing?.[0] });
    }
    const effectiveRepository = binding?.repository ?? repo;
    const result = runCodeGovernanceGates({
      cwd,
      manifestPath,
      repository: effectiveRepository,
      timings: values.timing,
      gateIds: values.gate,
      mode: values.mode ?? (values.ci ? 'ci' : 'local'),
      outputPath: values.output,
      commitSha: mode === 'agent' ? undefined : values['commit-sha'],
    });
    if (!result.ok) process.exitCode = 1;
    return result;
  }

  if (action === 'verify') {
    if (args.length > 0) throw new Error(usage);
    return withStore(statePath, { readOnly: true }, store => {
      const result = verifyCodeGovernance({
        cwd,
        store,
        repository: repo,
        mode: values.ci ? 'ci' : (values.mode ?? 'local'),
        reportPath: values.report,
        ciTiming: values.timing?.[0],
        qualityReportPath: values['quality-report'],
        expectedExecution: { baseSha: values['base-sha'], testedSha: values['tested-sha'],
          runId: values['run-id'], attempt: values.attempt ? Number(values.attempt) : undefined },
        now,
      });
      if (!result.ok || (result.reportPath && result.summary?.executionVerified === false)) process.exitCode = 1;
      return result;
    });
  }

  throw new Error(usage);
}
