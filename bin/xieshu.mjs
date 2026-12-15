#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../src/agents/native-orca.mjs';
import { issueTaskLocation, projectTemporalAddress } from '../src/control/issue-task-entry.mjs';
import { assertIssueDeliveryAvailable, validateDeliveryEngine } from '../src/control/delivery-engine.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { openProjectStore, projectStorePath } from '../src/control/project-store.mjs';
import { parseGitHubRemote } from '../src/domain/clarification-hook.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const usage = `在已登记项目的 Git 工作树中使用协枢
  xieshu status | doctor
  xieshu injection status | plan | apply [--uninstall] [--user]
  xieshu clarification open|start|inventory|verify|history <主题>
  xieshu clarification save|preview|record|agree|close <主题> <输入.json|->
  xieshu clarification approve <主题> <决定 ID> <预览版本>
  xieshu clarification dispatch|status <主题> <决定 ID>
  xieshu issue-preview <工单号>
  xieshu issue-approve <工单号> <预览版本> <决定 ID>
  xieshu issue-readback <工单号>
  xieshu communication show|read|ack|message|ask|answer|close|submit-draft|decision|re-nudge <工单号> [参数]
  xieshu governance inspect|plan-adapt|init|apply-manifest|gate|waiver|run-gates|verify|docs [参数]
  xieshu approval-path <工单号>
  xieshu task <工单号>`;
const clarificationReads = ['open', 'start', 'inventory', 'verify', 'history'];
const clarificationInputs = ['save', 'preview', 'record', 'agree', 'close'];
const clarificationDecisions = ['dispatch', 'status'];
const communicationActions = ['show', 'read', 'ack', 'message', 'ask', 'answer', 'close', 'submit-draft', 'decision', 're-nudge'];
const issueNumber = value => /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(Number(value));

async function registeredFromDirectory() {
  let origin;
  try {
    origin = await command('git', ['remote', 'get-url', 'origin'], process.cwd(), {timeout: 5000});
  } catch {
    throw new Error('请在已登记仓库的 Git 工作树内运行，当前目录没有可读的 Git origin');
  }
  const repository = parseGitHubRemote(origin);
  if (!repository) throw new Error('当前 Git origin 须指向 GitHub 仓库');
  const filename = await projectStorePath();
  if (!existsSync(filename)) throw new Error('当前仓库尚未登记');
  const store = openProjectStore(filename, {readOnly: true});
  try {
    const registration = store.get(repository);
    if (!registration) throw new Error('当前仓库尚未登记');
    if (registration.state === 'removed') throw new Error('当前仓库已退出协枢');
    return registration.profile.repository;
  } finally { store.close(); }
}

async function invocationCwd(repository) {
  const cwd = process.cwd();
  const inherited = process.env.INIT_CWD && path.resolve(cwd, process.env.INIT_CWD);
  if (!inherited || inherited === cwd) return cwd;
  try {
    const origin = await command('git', ['remote', 'get-url', 'origin'], inherited, {timeout: 5000});
    if (parseGitHubRemote(origin) === repository.toLowerCase()) return inherited;
  } catch { /* The inherited directory no longer supplies a readable origin. */ }
  return cwd;
}

function run(script, args, env = {...process.env, INIT_CWD: process.cwd()}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'bin', script), ...args], {
      cwd: root, stdio: 'inherit', env,
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      process.exitCode = code ?? 1;
      if (signal) reject(new Error('协枢命令收到信号 ' + signal));
      else resolve(code);
    });
  });
}

async function runProject(repository, args) {
  return run('project.mjs', args, {...process.env, INIT_CWD: await invocationCwd(repository)});
}

async function runTask(repository, issue) {
  const registry = await projectStorePath();
  const store = openProjectStore(registry, {readOnly: true});
  let reservation, address;
  try {
    ({reservation} = issueTaskLocation(store, repository, Number(issue)));
    const direct = !reservation && store.operation(repository, issueTaskId(repository, Number(issue)));
    assertIssueDeliveryAvailable(reservation ?? direct);
    const override = process.env.TEMPORAL_ADDRESS;
    if (override && reservation?.address && override !== reservation.address) {
      throw new Error('工单控制服务须使用原登记的 Temporal 地址：' + reservation.address);
    }
    address = reservation?.address || override || projectTemporalAddress(store, repository);
  } finally { store.close(); }
  if (!address) {
    throw new Error('未配置项目的 Temporal 地址，请由操作员运行 npm run project -- temporal-address ' +
      repository + ' <主机:端口>，或为本次开工设置 TEMPORAL_ADDRESS');
  }
  const env = {...process.env, TEMPORAL_ADDRESS: address, INIT_CWD: await invocationCwd(repository)};
  const profile = (await command(process.execPath, [path.join(root, 'bin/project.mjs'), 'profile', repository], root)).trim();
  if (!path.isAbsolute(profile)) throw new Error('控制端未返回登记项目的清单绝对路径');
  if (process.platform !== 'linux') return run('run-task.mjs', ['--issue', issue, profile], env);
  const { startIssueController } = await import('../src/control/issue-controller.mjs');
  const receipt = await startIssueController({
    repository, issue: Number(issue), root, profile, registry, reservation, env,
  });
  const {status, occupiedByThreadId, reason} = receipt.starterContinuation;
  if (status !== 'eligible') {
    console.warn(`工单 #${issue} 自动续办告警 [${status}]：${reason}${occupiedByThreadId ? `（${occupiedByThreadId}）` : ''}`);
  }
  console.log(JSON.stringify(receipt));
}

async function main([action, ...args]) {
  if (action === undefined || (['--help', '-h', 'help'].includes(action) && args.length === 0)) {
    return console.log(usage);
  }
  if (action === 'injection') {
    const [operation, ...flags] = args;
    if (!['status', 'plan', 'apply'].includes(operation) || new Set(flags).size !== flags.length ||
        flags.some(flag => !['--user', '--uninstall'].includes(flag)) ||
        (operation === 'status' && flags.includes('--uninstall'))) throw new Error(usage);
    const target = flags.includes('--user') ? [] : [await registeredFromDirectory()];
    return run('project.mjs', [action, operation, ...target, ...flags]);
  }
  if (['status', 'doctor'].includes(action) && args.length === 0) {
    return run('project.mjs', [action, await registeredFromDirectory()]);
  }
  if (action === 'issue-preview' && args.length === 1 && issueNumber(args[0])) {
    return run('project.mjs', [action, await registeredFromDirectory(), args[0]]);
  }
  if (action === 'issue-readback' && args.length === 1 && issueNumber(args[0])) {
    const repository = await registeredFromDirectory();
    return runProject(repository, [action, repository, args[0]]);
  }
  if (action === 'issue-approve' && args.length === 3 && issueNumber(args[0]) &&
      /^[a-f0-9]{64}$/.test(args[1]) && args[2]) {
    const repository = await registeredFromDirectory();
    return runProject(repository, [action, repository, args[0], args[1], args[2]]);
  }
  if (action === 'communication') {
    const [operation, issue, ...flags] = args;
    if (operation === '--help' && args.length === 1) return run('project.mjs', [action, operation]);
    if (!communicationActions.includes(operation) || !issueNumber(issue)) throw new Error(usage);
    const repository = await registeredFromDirectory();
    const { communicationCommand } = await import('../src/control/communication-cli.mjs');
    const result = await communicationCommand([operation, repository, ...flags], {issue, cwd: await invocationCwd(repository)});
    if (result !== undefined) console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === 'governance') {
    const { codeGovernanceCommand, AGENT_GOVERNANCE_USAGE } = await import('../src/control/code-governance-cli.mjs');
    if (args.length === 0 || (args.length === 1 && ['--help', '-h', 'help'].includes(args[0]))) {
      console.log(AGENT_GOVERNANCE_USAGE);
      return;
    }
    const repository = await registeredFromDirectory();
    const result = await codeGovernanceCommand(args, {
      mode: 'agent',
      repository,
      cwd: await invocationCwd(repository),
    });
    if (result !== undefined) console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === 'approval-path' && args.length === 1 && issueNumber(args[0])) {
    const repository = await registeredFromDirectory();
    const store = openProjectStore(await projectStorePath(), {readOnly: true});
    try {
      const {approvalFile} = issueTaskLocation(store, repository, Number(args[0]));
      if (!approvalFile) throw new Error('该工单没有可核实的交付批准文件路径，请核对原开工登记');
      console.log(approvalFile);
    } finally { store.close(); }
    return;
  }
  if (action === 'task') {
    const issue = args[0] === '--issue' && args.length === 2 ? args[1] : args.length === 1 ? args[0] : undefined;
    if (!issueNumber(issue)) throw new Error(usage);
    validateDeliveryEngine(process.env.XIESHU_DELIVERY_ENGINE);
    return runTask(await registeredFromDirectory(), issue);
  }
  if (action === 'clarification') {
    const [operation, topic, argument, revision] = args;
    if (!topic || topic.startsWith('-')) throw new Error(usage);
    const repository = await registeredFromDirectory();
    const projectArgs = [action, operation, repository, topic];
    if (clarificationReads.includes(operation) && args.length === 2) return runProject(repository, projectArgs);
    if (clarificationInputs.includes(operation) && args.length === 3) {
      return runProject(repository, [...projectArgs, argument === '-' ? argument : path.resolve(argument)]);
    }
    if (clarificationDecisions.includes(operation) && args.length === 3 && argument && !argument.startsWith('-')) {
      return runProject(repository, [...projectArgs, argument]);
    }
    if (operation === 'approve' && args.length === 4 && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(argument) &&
        /^[a-f0-9]{64}$/.test(revision)) {
      return runProject(repository, [...projectArgs, argument, revision]);
    }
  }
  throw new Error(usage);
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(error.cmd ? '协枢控制端命令执行失败，请核对项目登记' : error.message);
  process.exitCode = 1;
}
