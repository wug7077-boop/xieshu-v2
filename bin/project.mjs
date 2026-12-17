#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { isValidBranch, isValidRepository, parseProject } from '../src/domain/project.mjs';
import { isReadinessBlocker } from '../src/control/project-health.mjs';
import { hookDatabaseMissing } from '../src/control/hook-registry-read.mjs';
import { api as githubRead } from '../src/github/api.mjs';
import { previewIssue } from '../src/control/issue-admission.mjs';
import { communicationSession } from '../src/agents/communication-session.mjs';
import { approveIssue, diagnoseIssueApproval, readIssueApproval } from '../src/control/issue-approval.mjs';
import { applyDocumentGovernance, readDocumentGovernance, readLocalDocumentGovernance } from '../src/control/document-governance.mjs';
import { projectLifecycle } from '../src/control/project-lifecycle.mjs';
import { openProjectStore, projectStorePath } from '../src/control/project-store.mjs';
import { projectGitHooks } from '../src/control/project-git-hooks.mjs';
import { projectGates } from '../src/control/project-gates.mjs';
import { authorizeProjectScopeExtensions, readPathPolicyWithExtensions } from '../src/control/project-scope-extensions.mjs';
import { agentCatalog, listAgentProfiles, listRoleAgentModels, resetAgentProfile, setAgentProfile } from '../src/control/agent-profiles.mjs';

// 定稿与回读带上当前原生会话：只有该会话绑定的任务对话才随定稿回执切换入口。识别不出会话时定稿照常办理。
const currentSession = () => communicationSession(process.env, undefined, {
  cwd: process.env.INIT_CWD || process.cwd(),
}).catch(() => undefined);

const usage = `项目管理
  npm run project -- plan onboard <profile.json> [--node-version 24] [--control-repo <owner/repo> --control-branch <branch>]
                                                 [--dependency-workflow <file.yml>]
  npm run project -- apply <完整计划 ID> [--repository <owner/repo>]
  npm run project -- verify <owner/repo> <PR 编号> <完整 SHA> [--workflow-blob <已审核的文件 blob SHA>]
  npm run project -- verify <owner/repo>  # 基础项目
  npm run project -- status [owner/repo] [--summary]
  npm run project -- repositories
  npm run project -- issue-list <owner/repo> <页码>
  npm run project -- workflow-diff <owner/repo>
  npm run project -- doctor <owner/repo> [--summary]
  npm run project -- injection status|plan|apply [<owner/repo> | --user] [--uninstall] [--plan-id <仅 apply，确认完整计划 ID>] [--recover-stale-lease]
  npm run project -- watch [owner/repo] [--interval 300]
  npm run project -- pause <owner/repo>
  npm run project -- issue-preview <owner/repo> <Issue 编号>
  npm run project -- issue-approve <owner/repo> <Issue 编号> <预览版本> <决定 ID>
  npm run project -- issue-readback <owner/repo> <Issue 编号>
  npm run project -- issue-diff <owner/repo> <Issue 编号>
  npm run project -- issue-policy <owner/repo> required|off
  npm run project -- path-allowlist <owner/repo> on|off [<allowlist.txt>|-]
  npm run project -- governance <owner/repo>
  npm run project -- governance-apply <owner/repo> <绝对工作树路径> <完整计划 ID>
  npm run project -- governance-local <工作树根目录>
  npm run project -- code-governance bind|show|matrix|waiver|inspect|plan-adapt|init|apply-manifest|gate|run-gates|verify|docs [参数见 code-governance --help]
  npm run project -- plan offboard <owner/repo>
  npm run project -- profile <owner/repo>
  npm run project -- path-policy <owner/repo> [<policy.json>|off]
  npm run project -- gate-context <owner/repo>
  npm run project -- git-hooks status|install|uninstall <owner/repo>
  npm run project -- worktree-inventory
  npm run project -- worktree-name backfill [--apply]
  npm run project -- worktree-name retry <工作树 identity>
  node bin/project.mjs gate-diagnose catalog|projects|smoke [<门禁 ID>]
  node bin/project.mjs gate-diagnose worktrees <owner/repo>
  node bin/project.mjs gate-diagnose health <owner/repo> <工作树 identity> [<门禁 ID>]
  npm run --silent project -- config show (--global | --repository <owner/repo> [--container <id>]) [--state <path>] [--json]
  npm run --silent project -- config set (--global | --repository <owner/repo> [--container <id>]) --expected-revision <n> --operation-key <key> <key=value ... | JSON>
  npm run --silent project -- config unset (--global | --repository <owner/repo> [--container <id>]) --expected-revision <n> --operation-key <key> <路径 ...>
  npm run --silent project -- config inspect [--state <path>]
  npm run --silent project -- config shadow-migrate [--state <path>] [--dry-run]
  npm run --silent project -- config cutover [--state <path>] [--apply] [--json]
  npm run --silent project -- config verify-cutover [--state <path>] [--json]
  npm run --silent project -- config retire [--state <path>] [--apply] [--json]
  npm run project -- agents catalog|list [--repository <owner/repo>]
  npm run project -- agents models --agent <claude|codex|antigravity> [--repository <owner/repo>] [--role <角色>] [--refresh]
  npm run project -- agents configure <角色> [--repository <owner/repo>] [--agent <类型>] [--model <模型 ID>] [--effort <档位>]
  npm run project -- agents reset <角色> [--repository <owner/repo>]
  npm run project -- clarification open|start|inventory|verify|history <owner/repo> <主题>
  npm run project -- clarification save|preview|record|agree|close <owner/repo> <主题> <输入.json|->
  npm run project -- clarification approve <owner/repo> <主题> <决定 ID> <预览版本>
  npm run project -- clarification dispatch|status <owner/repo> <主题> <决定 ID>
  npm run project -- clarification-hooks status|install|uninstall [--user | <工作树根目录>]
  npm run project -- stop-guard-hooks status|install|uninstall [--user | <工作树根目录>]
  npm run project -- pretool-guard-hooks status|install|uninstall --user
  npm run project -- communication serve [--port 4330]
  npm run project -- communication submit-draft|bind|show|read|message|ask|decision|answer|close|deliver|re-nudge <owner/repo> (--issue <编号> | --task <任务 ID>) [参数见 communication --help]`;

const registryCommands = new Set([
  'plan', 'apply', 'verify', 'status', 'doctor', 'watch', 'pause',
  'path-policy', 'issue-policy', 'path-allowlist', 'discard-slices', 'profile',
]);
const projectCommands = new Set([
  ...registryCommands, 'communication', 'config', 'agents', 'gate-diagnose', 'clarification', 'clarification-review',
  'clarification-hooks', 'stop-guard-hooks', 'pretool-guard-hooks', 'injection', 'worktree-inventory', 'worktree-name',
  'workflow-diff', 'issue-list', 'repositories', 'gate-context', 'git-hooks', 'issue-preview', 'issue-approve', 'issue-readback',
  'issue-diff', 'governance-local', 'governance',
  'governance-apply', 'code-governance',
]);
const firstArgument = process.argv[2];
if (firstArgument && !firstArgument.startsWith('-') && !projectCommands.has(firstArgument)) {
  console.error('未知命令：' + firstArgument);
  process.exit(1);
}

// 沟通子命令的参数较多，由 communication-cli 自行解析，不扩大通用参数表。
const communication = process.argv[2] === 'communication';
const config = process.argv[2] === 'config';
const codeGovernance = process.argv[2] === 'code-governance';
const {positionals, values} = communication || config || codeGovernance ? {positionals: [], values: {}} : parseArgs({allowPositionals: true, options: {
  help: {type: 'boolean'}, 'node-version': {type: 'string'}, 'control-repo': {type: 'string'},
  'control-branch': {type: 'string'}, 'dependency-workflow': {type: 'string'}, interval: {type: 'string'},
  draft: {type: 'string'}, repository: {type: 'string'}, user: {type: 'boolean'}, uninstall: {type: 'boolean'},
  'recover-stale-lease': {type: 'boolean'}, summary: {type: 'boolean'},
  'plan-id': {type: 'string'}, 'workflow-blob': {type: 'string'}, apply: {type: 'boolean'},
  model: {type: 'string'}, agent: {type: 'string'}, effort: {type: 'string'}, role: {type: 'string'}, refresh: {type: 'boolean'},
}});
const [action, target, third, fourth] = positionals;
const print = value => console.log(JSON.stringify(value, null, 2));

function configSetArguments(fields) {
  if (fields.length === 1 && fields[0].trimStart().startsWith('{')) return JSON.parse(fields[0]);
  const set = Object.create(null);
  for (const field of fields) {
    const equals = field.indexOf('=');
    const key = field.slice(0, equals);
    if (equals < 1 || Object.hasOwn(set, key)) throw new Error('set 需要不重复的 key=value 或一个 JSON 对象');
    const value = field.slice(equals + 1);
    try { set[key] = JSON.parse(value); }
    catch { set[key] = value; }
  }
  return set;
}

async function runConfigCommand(command, argv) {
  const {positionals: fields, values: flags} = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      state: {type: 'string'}, global: {type: 'boolean'}, repository: {type: 'string'},
      container: {type: 'string'}, 'expected-revision': {type: 'string'}, 'operation-key': {type: 'string'},
      json: {type: 'boolean'}, help: {type: 'boolean'},
    },
  });
  if (flags.help) return console.log(usage);
  const {repository, container: containerId} = flags;
  if (Boolean(flags.global) === (repository !== undefined) || flags.global && containerId !== undefined) {
    throw new Error('须选择 --global 或 --repository；--container 需要 --repository');
  }
  const scope = flags.global ? 'global' : containerId === undefined ? 'project' : 'container';
  const input = {repository, containerId};
  const read = command === 'show';
  const revision = flags['expected-revision'];
  const operationKey = flags['operation-key'];
  if (read ? fields.length || revision !== undefined || operationKey !== undefined
    : !fields.length || !/^\d+$/.test(revision ?? '') || !operationKey) throw new Error(usage);
  const {readContainerConfig, requireConfigWriteAuthority, writeContainerConfig} = await import('../src/control/container-config.mjs');
  const filename = flags.state ?? await projectStorePath();
  let store;
  try {
    store = openProjectStore(filename, {readOnly: true});
    if (!read) {
      requireConfigWriteAuthority(store);
      store.close();
      store = undefined;
      store = openProjectStore(filename, {initialize: false});
    }
    let result;
    if (read) {
      result = readContainerConfig(store, scope, input);
    } else {
      const patch = command === 'set' ? {set: configSetArguments(fields)} : {unset: fields};
      result = store.transaction(() => {
        // Check authority under the write lock before upgrading an existing registry.
        requireConfigWriteAuthority(store);
        store.backfillIdentities();
        return writeContainerConfig(store, scope, {...input, operationKey, expectedRevision: Number(revision), ...patch});
      });
    }
    if (flags.json) console.log(JSON.stringify(result));
    else print(result);
  } catch (error) {
    const sqliteError = error.code === 'ERR_SQLITE_ERROR';
    if (!sqliteError && (!error.code || !error.status)) throw error;
    const {revision, conflicts} = error;
    const code = sqliteError ? 'config-registry-unavailable' : error.code;
    const message = sqliteError ? '无法读取或修改配置登记库' : error.message;
    const details = {code, error: message, revision, conflicts};
    if (flags.json) console.error(JSON.stringify(details));
    else console.error(code + ' ' + message, revision === undefined ? '' : 'revision=' + revision,
      conflicts ? JSON.stringify(conflicts) : '');
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}

async function readDraft(filename) {
  const text = values.draft ?? await readFile(filename, 'utf8');
  return parseProject(JSON.parse(text));
}

async function readRegistrations() {
  const filename = await projectStorePath();
  try { await access(filename); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const store = openProjectStore(filename, {readOnly: true});
  try { return store.projects(); }
  finally { store.close(); }
}

async function materializeProfile(filename, managed) {
  const directory = path.join(path.dirname(filename), 'profiles');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const filenamePart = managed.profile.repository.toLowerCase().replace('/', '--');
  const snapshot = path.join(directory, filenamePart + '-' + managed.onboardPlan + '.json');
  const contents = JSON.stringify(managed.profile, null, 2) + '\n';
  try { await writeFile(snapshot, contents, {flag: 'wx', mode: 0o400}); }
  catch (error) {
    if (error.code !== 'EEXIST' || await readFile(snapshot, 'utf8') !== contents) throw error;
  }
  return snapshot;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// 盘点与补名都经登记库读取；没有登记库时只盘点 Orca，不新建登记库。
async function worktreeRegistry({readOnly = true} = {}) {
  const filename = await projectStorePath();
  return readOnly ? existsSync(filename) ? openProjectStore(filename, {readOnly: true}) : null : openProjectStore(filename);
}

async function doctor(project, repository, filename) {
  const report = await project.doctor(repository);
  const {projectInjection} = await import('../src/control/project-injection.mjs');
  const injection = await projectInjection('status', {repository, filename, snapshot: report.project.health});
  return {...report, injection, injectionWarnings: injection.items.filter(item => item.status !== 'pass')};
}

// 在子进程输出前缩减工作台结果，避免把工单正文、工作树绑定和历史计划文件带到浏览器。
function statusView(report, store) {
  if (!values.summary) return report;
  const {project: {temporalAddress, writers, ...project}, outstanding, plans, injectionWarnings, ...rest} = report;
  // 仅按持久化身份核对。未找到运行记录的预留仍需保留，不能推断任务已完成。
  const resourceCheck = {live:0, terminal:0, unmatched:0};
  for (const entry of outstanding) {
    const key = entry.runId ?? entry.workflowId;
    const run = key && store.orchestrator.getRun(key);
    if (!run || run.repository !== project.profile.repository) resourceCheck.unmatched++;
    else if (['failed','completed','cancelled'].includes(run.status)) resourceCheck.terminal++;
    else resourceCheck.live++;
  }
  return {...rest, project, resourceCheck,
    outstanding: outstanding.map(({workflowId, type, state}) => ({workflowId, type, state})),
    plans: plans?.map(({id, kind, targetBase}) => ({id, kind, targetBase}))};
}

async function start(filename, project, store) {
  switch (action + ' ' + (action === 'plan' ? target : '')) {
    case 'plan onboard': {
      if (Boolean(third) === Boolean(values.draft)) break;
      let control;
      if (values['control-repo'] || values['control-branch']) {
        if (!values['control-repo'] || !isValidBranch(values['control-branch'])) throw new Error('控制仓和有效控制分支需同时指定');
        control = {repository: values['control-repo'], branch: values['control-branch']};
      }
      return print(await project.planOnboard(await readDraft(third), {nodeVersion: values['node-version'], control,
        dependencyWorkflow: values['dependency-workflow']}));
    }
    case 'plan offboard':
      if (third) return print(await project.planOffboard(third));
      break;
    case 'apply ':
      if (target) return print(await project.apply(target, values.repository));
      break;
    case 'verify ':
      if (target && third === undefined && fourth === undefined && values['workflow-blob'] === undefined) {
        const result = await project.verify(target);
        return print({...result, profilePath: await materializeProfile(filename, result)});
      }
      if (target && third && fourth && /^[1-9]\d*$/.test(third)) {
        const result = await project.verify(target, Number(third), fourth, {workflowBlob: values['workflow-blob']});
        return print({...result, profilePath: await materializeProfile(filename, result)});
      }
      break;
    case 'status ':
      return print(project.list(target).map(row => statusView(row,store)));
    case 'doctor ':
      if (target) {
        const report = await doctor(project, target, filename);
        if (report.project.health.checks.some(isReadinessBlocker)) {
          process.exitCode = 1;
        }
        return print(statusView(report,store));
      }
      break;
    case 'watch ': {
      const seconds = Number(values.interval ?? '300');
      if (!Number.isSafeInteger(seconds) || seconds < 5 || seconds > 86_400) throw new Error('巡检间隔须为 5 至 86400 秒');
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        while (!controller.signal.aborted) {
          for (const {project: row} of project.list(target)) {
            if (row.state === 'removed') continue;
            try { print(await doctor(project, row.profile.repository, filename)); }
            catch (error) { print({repository: row.profile.repository, error: error.message}); }
          }
          await delay(seconds * 1000, undefined, {signal: controller.signal});
        }
      } catch (error) {
        if (error.name !== 'AbortError') throw error;
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
      return;
    }
    case 'pause ':
      if (target) return print(await project.pause(target));
      break;
    case 'path-policy ':
      if (isValidRepository(target) && !fourth) {
        const configFile = third && third !== 'off' ? await realpath(third) : undefined;
        const config = configFile ? JSON.parse(await readFile(configFile, 'utf8')) : third === 'off' ? null : undefined;
        if (third && third !== 'off' && config === null) throw new Error('路径门禁文件须为 JSON 对象');
        if (config && Object.hasOwn(config, 'scopeExtensions')) {
          return print(await authorizeProjectScopeExtensions(store, target, config, {
            filename: configFile, cwd: process.env.INIT_CWD || process.cwd(),
          }));
        }
        if (config === undefined) {
          const policy = project.setPathPolicy(target);
          return print(await readPathPolicyWithExtensions(store.get(target).profile.repository, policy));
        }
        return print(project.setPathPolicy(target, config));
      }
      break;
    case 'issue-policy ':
      if (target && third && !fourth) return print(project.setIssuePolicy(target, third));
      break;
    case 'path-allowlist ':
      if (isValidRepository(target) && ['on', 'off'].includes(third)) {
        const text = fourth === undefined ? undefined : fourth === '-' ? await readStdin() : await readFile(fourth, 'utf8');
        return print(await project.setPathAllowlist(target, third === 'on', text));
      }
      break;
    case 'discard-slices ':
      if (target && third && fourth) {
        await project.updateOperations(target);
        return print(project.discardSlices(target, third, fourth));
      }
      break;
    case 'profile ':
      if (target) return console.log(await materializeProfile(filename, project.list(target)[0].project));
      break;
  }
  throw new Error(usage);
}

try {
  if (values['recover-stale-lease'] && (action !== 'injection' || target !== 'apply' || values.uninstall)) {
    throw new Error('--recover-stale-lease 仅用于确认遗留 Git 进程已退出后的 injection apply 重装');
  }
  if (communication) {
    const {communicationCommand} = await import('../src/control/communication-cli.mjs');
    const result = await communicationCommand(process.argv.slice(3));
    if (result !== undefined) print(result);
  }
  else if (codeGovernance) {
    const {codeGovernanceCommand} = await import('../src/control/code-governance-cli.mjs');
    const result = await codeGovernanceCommand(process.argv.slice(3), {
      mode: 'control',
      cwd: process.env.INIT_CWD || process.cwd(),
    });
    if (result !== undefined) print(result);
  }
  else if (config && ['show', 'set', 'unset'].includes(process.argv[3])) {
    await runConfigCommand(process.argv[3], process.argv.slice(4));
  }
  else if (config || action === 'config') {
    if (!config) throw new Error(usage);
    const { positionals: args, values: options } = parseArgs({
      args: process.argv.slice(3), allowPositionals: true,
      options: {
        state: {type: 'string'}, 'dry-run': {type: 'boolean'}, apply: {type: 'boolean'},
        json: {type: 'boolean'}, help: {type: 'boolean'},
      },
    });
    if (options.help) console.log(usage);
    else {
      const [command] = args;
      if (args.length !== 1 || !['inspect', 'shadow-migrate', 'cutover', 'verify-cutover', 'retire'].includes(command) ||
          options['dry-run'] && command !== 'shadow-migrate' ||
          options.apply && !['cutover', 'retire'].includes(command) ||
          options.json && !['cutover', 'verify-cutover', 'retire'].includes(command)) throw new Error(usage);
      const filename = options.state ?? await projectStorePath({ required: false });
      if (command === 'inspect') {
        const { inspectConfig } = await import('../src/control/config-inspect.mjs');
        print(inspectConfig(filename));
      } else if (['cutover', 'verify-cutover', 'retire'].includes(command)) {
        const {cutoverConfig, verifyCutoverConfig, retireConfig} = await import('../src/control/config-migration.mjs');
        const migrate = {cutover: cutoverConfig, 'verify-cutover': verifyCutoverConfig, retire: retireConfig}[command];
        const report = migrate(filename, {apply: options.apply});
        print(report);
        if (!['ready', 'ok'].includes(report.status)) process.exitCode = 1;
      } else {
        const { shadowMigrateConfig } = await import('../src/control/config-migration.mjs');
        let report;
        if (options.state !== undefined || options['dry-run'] || !filename || !existsSync(filename)) {
          report = shadowMigrateConfig(filename, {apply: !options['dry-run']});
        } else {
          const directory = await mkdtemp(path.join(tmpdir(), 'xieshu-config-shadow-'));
          try {
            const copy = path.join(directory, 'registry.sqlite');
            let source;
            try {
              source = new DatabaseSync(filename, {readOnly: true, timeout: 5000});
              source.exec('PRAGMA locking_mode=EXCLUSIVE');
              await backup(source, copy);
            } catch (error) {
              const exists = !hookDatabaseMissing(filename);
              report = {path: path.resolve(filename), exists, status: exists ? 'unreadable' : 'missing',
                ...(exists && {error: error.code}), changed: false};
            } finally {
              source?.close();
            }
            report ??= {...shadowMigrateConfig(copy), target: 'temporary-copy'};
          } finally {
            await rm(directory, {recursive: true, force: true});
          }
        }
        print(report);
        if (!['ready', 'ok'].includes(report.status)) process.exitCode = 1;
      }
    }
  }
  else if (values.help || !action) console.log(usage);
  else if (action === 'gate-diagnose') {
    const {gateDiagnose} = await import('../src/control/gate-diagnose.mjs');
    const count = positionals.length;
    if (target === 'catalog' || target === 'projects' || target === 'smoke') {
      if (count > (target === 'smoke' ? 3 : 2)) throw new Error(usage);
      print(await gateDiagnose(target, {id: third}));
    } else if (target === 'worktrees') {
      if (count !== 3) throw new Error(usage);
      print(await gateDiagnose(target, {repository: third}));
    } else if (target === 'health') {
      if (count < 4 || count > 5) throw new Error(usage);
      print(await gateDiagnose(target, {repository: third, identity: fourth, id: positionals[4]}));
    } else throw new Error(usage);
  }
  else if (action === 'clarification') {
    const {clarification} = await import('../src/control/requirement-clarification.mjs');
    if (target === 'release') throw new Error('请查看整版 preview 的 approvalChannel，按当前入口批准调查');
    const argument = positionals[4];
    const count = ['open', 'start', 'inventory', 'verify', 'history'].includes(target) ? 4 : target === 'approve' ? 6 : 5;
    if (positionals.length !== count) throw new Error(usage);
    let input = argument;
    if (target === 'approve') input = {decisionId: argument, revision: positionals[5]};
    if (['save', 'preview', 'record', 'agree', 'close'].includes(target)) {
      input = JSON.parse(argument === '-' ? await readStdin() : await readFile(argument, 'utf8'));
    }
    print(await clarification(target, third, fourth, input));
  }
  else if (action === 'clarification-review') {
    if (positionals.length !== 3) throw new Error(usage);
    const {clarificationReview} = await import('../src/control/requirement-clarification.mjs');
    print(await clarificationReview(target, third, JSON.parse(await readStdin())));
  }
  else if (action === 'clarification-hooks') {
    if (positionals.length !== (values.user ? 2 : 3) || !['status', 'install', 'uninstall'].includes(target)) {
      throw new Error(usage);
    }
    const {manageClarificationHooks} = await import('../src/control/clarification-hook.mjs');
    const statePath = process.env.XIESHU_PROJECT_STATE || undefined;
    print(manageClarificationHooks(target, third, {statePath, user: values.user, env: process.env}));
  }
  else if (action === 'stop-guard-hooks') {
    if (positionals.length > (values.user ? 2 : 3)) throw new Error(usage);
    const {manageStopGuardHooks} = await import('../src/control/stop-guard-hook.mjs');
    print(manageStopGuardHooks(target, third ?? process.cwd(), {
      user: values.user, statePath: process.env.XIESHU_PROJECT_STATE, env: process.env,
    }));
  }
  else if (action === 'pretool-guard-hooks') {
    if (positionals.length !== 2 || !values.user) throw new Error(usage);
    const {managePretoolGuardHooks} = await import('../src/control/pretool-guard-hook.mjs');
    print(await managePretoolGuardHooks(target, process.cwd(), {
      user: true, statePath: process.env.XIESHU_PROJECT_STATE, env: process.env,
    }));
  }
  else if (action === 'injection') {
    if (positionals.length !== (values.user ? 2 : 3) || (!values.user && !isValidRepository(third))) throw new Error(usage);
    const {projectInjection} = await import('../src/control/project-injection.mjs');
    const result = await projectInjection(target, {repository: third, user: values.user, uninstall: values.uninstall,
      planId: values['plan-id'], recoverStaleLease: values['recover-stale-lease']});
    print(result);
    if (target === 'apply' && (result.expired || result.blockers.length || result.results.some(item => item.status === 'failed'))) {
      process.exitCode = 1;
    }
  }
  else if (action === 'agents') {
    const { agent, model, effort, repository, role, refresh } = values;
    const allowed = {
      catalog: ['repository'], list: ['repository'], models: ['repository', 'agent', 'role', 'refresh'],
      configure: ['repository', 'agent', 'model', 'effort'], reset: ['repository'],
    };
    const mutation = target === 'configure' || target === 'reset';
    if (!Object.hasOwn(allowed, target) || Object.keys(values).some(key => !allowed[target].includes(key)) ||
        positionals.length !== (mutation ? 3 : 2)) throw new Error(usage);
    if (target === 'catalog') print(await agentCatalog({ repository }));
    else if (target === 'list') print(await listAgentProfiles({ repository }));
    else if (target === 'models') print(await listRoleAgentModels({ repository, agent, role, refresh }));
    else if (target === 'configure') print(await setAgentProfile({ repository, role: third, agent, model, effort }));
    else print(await resetAgentProfile({ repository, role: third }));
  }
  else if (action === 'worktree-inventory') {
    if (positionals.length !== 1 || values.apply) throw new Error(usage);
    const {readWorktreeInventory} = await import('../src/control/worktree-inventory.mjs');
    const store = await worktreeRegistry();
    try { print(await readWorktreeInventory({store})); }
    // 工作台回读这条消息：Orca 命令失败时不带回命令行细节，只说明读不到 Orca 环境。
    catch (error) { throw error.cmd ? new Error('读取 Orca 环境失败，请核对 Orca 是否可用') : error; }
    finally { store?.close(); }
  }
  else if (action === 'worktree-name') {
    const {applyWorktreeBackfill, planWorktreeBackfill, readWorktreeInventory, retryWorktreeName} =
      await import('../src/control/worktree-inventory.mjs');
    if (target === 'backfill' && positionals.length === 2) {
      const store = await worktreeRegistry({readOnly: !values.apply});
      try {
        const inventory = await readWorktreeInventory({store});
        const plan = planWorktreeBackfill(inventory);
        print(values.apply ? {...plan, results: await applyWorktreeBackfill(store, plan, inventory)} : plan);
      } finally { store?.close(); }
    } else if (target === 'retry' && third && positionals.length === 3 && !values.apply) {
      const store = await worktreeRegistry({readOnly: false});
      try { print(await retryWorktreeName(store, third)); } finally { store.close(); }
    } else throw new Error(usage);
  }
  else if (action === 'repositories') {
    if (positionals.length !== 1) throw new Error(usage);
    print((await readRegistrations()).map(row => row.profile.repository));
  }
  else if (action === 'gate-context') {
    if (!isValidRepository(target) || positionals.length !== 2) throw new Error(usage);
    const filename = await projectStorePath();
    const store = openProjectStore(filename, {readOnly:true});
    try { print(await projectGates(store.get(target), store.operations(target), filename)); }
    finally { store.close(); }
  }
  else if (action === 'git-hooks') {
    if (!isValidRepository(third) || !['status', 'install', 'uninstall'].includes(target) || positionals.length !== 3) throw new Error(usage);
    const store = openProjectStore(await projectStorePath(), {readOnly: true});
    try { print(await projectGitHooks(target, store.get(third))); }
    finally { store.close(); }
  }
  else if (action === 'workflow-diff') {
    if (positionals.length !== 2 || !isValidRepository(target)) throw new Error(usage);
    const project = (await readRegistrations()).find(row => row.profile.repository === target);
    const from = project?.workflowBlob;
    const to = project?.health?.checks.find(check => check.name === '项目接入')?.evidence?.workflowBlob;
    if (![from,to].every(id => /^[0-9a-f]{40}$/.test(id))) throw new Error('缺少检查文件版本，请重新巡检');
    // Only use immutable blobs from the same repository as the trusted control checkout.
    const git = (...args) => promisify(execFile)('git', ['--no-replace-objects', ...args],
      {encoding:'buffer', maxBuffer:262144, timeout:5000});
    const origin = await git('remote','get-url','origin').then(({stdout}) => stdout.toString().trim(), () => '');
    const local = [`https://github.com/${target}.git`, `https://github.com/${target}`, `git@github.com:${target}.git`].includes(origin);
    const [before,after] = await Promise.all([from,to].map(async id => {
      if (local) {
        const buffer = await git('cat-file','blob',id).then(({stdout}) => stdout, () => null);
        if (buffer && createHash('sha1').update('blob ' + buffer.length + '\0').update(buffer).digest('hex') === id) return buffer;
      }
      const file = await githubRead(target,'git/blobs/' + id);
      if (file.sha !== id || file.encoding !== 'base64' || file.size > 262144) throw new Error('无法核对检查文件内容');
      return Buffer.from(file.content,'base64');
    }));
    const directory = await mkdtemp(path.join(tmpdir(),'xieshu-workflow-'));
    try {
      await writeFile(path.join(directory,'registered'),before);
      await writeFile(path.join(directory,'observed'),after);
      const {stdout} = await promisify(execFile)('git',['diff','--no-index','--no-ext-diff','--no-textconv','--','registered','observed'],
        {cwd:directory, maxBuffer:1200000}).catch(error => {
          if (error.code !== 1) throw error;
          return error;
        });
      print({from,to,diff:stdout || '文件内容一致'});
    } finally { await rm(directory,{recursive:true,force:true}); }
  }
  else if (action === 'issue-list') {
    if (positionals.length !== 3 || !isValidRepository(target) || !/^[1-9]\d{0,4}$/.test(third)) throw new Error(usage);
    const registered = (await readRegistrations()).find(row => row.profile.repository === target && row.state !== 'removed');
    if (!registered) throw new Error('请选择已登记的项目');
    const rows = await githubRead(target, 'issues?state=all&sort=updated&per_page=50&page=' + third,
      '--jq', '[.[] | {number,title,state,updated_at,pr:has("pull_request")}]');
    print({more: rows.length === 50, issues: rows.filter(row => !row.pr)});
  }
  else if (action === 'issue-preview') {
    if (positionals.length !== 3 || !/^[1-9]\d*$/.test(third ?? '')) throw new Error(usage);
    print(await previewIssue(target, Number(third)));
  }
  else if (action === 'issue-approve') {
    if (positionals.length !== 5 || !/^[1-9]\d*$/.test(third ?? '') || !/^[a-f0-9]{64}$/.test(fourth ?? '') || !positionals[4]) {
      throw new Error(usage);
    }
    print(await approveIssue(target, Number(third), fourth, positionals[4], {session: await currentSession()}));
  }
  else if (action === 'issue-readback') {
    if (positionals.length !== 3 || !/^[1-9]\d*$/.test(third ?? '')) throw new Error(usage);
    print(await readIssueApproval(target, Number(third), {session: await currentSession()}));
  }
  else if (action === 'issue-diff') {
    if (positionals.length !== 3 || !/^[1-9]\d*$/.test(third ?? '')) throw new Error(usage);
    print(await diagnoseIssueApproval(target, Number(third)));
  }
  else if (action === 'governance-local') {
    if (positionals.length !== 2) throw new Error(usage);
    print((await readLocalDocumentGovernance(target)).report);
  }
  else if (action === 'governance' || action === 'governance-apply') {
    const apply = action === 'governance-apply';
    if (!isValidRepository(target) || positionals.length !== (apply ? 4 : 2) ||
        (apply && !/^[a-f0-9]{64}$/.test(fourth))) throw new Error(usage);
    const store = openProjectStore(await projectStorePath(), {readOnly:true});
    let registered;
    try { registered = store.get(target); }
    finally { store.close(); }
    if (!registered) throw new Error('项目尚未登记');
    print(apply ? await applyDocumentGovernance(registered, third, fourth) :
      (await readDocumentGovernance(registered)).report);
  }
  else {
    if (positionals.length > 4) throw new Error(usage);
    if (!registryCommands.has(action)) throw new Error('未知命令：' + action);
    const filename = await projectStorePath();
    const store = openProjectStore(filename);
    try { await start(filename, projectLifecycle(store), store); }
    finally { store.close(); }
  }
} catch (error) {
  // The raw gh error contains command arguments. Display only safe project details.
  console.error(error.cmd ? '外部命令失败，请核对 GitHub 权限、仓库设置或连接' : error.message);
  process.exitCode = 1;
}
