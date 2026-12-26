#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../src/agents/native-orca.mjs';
import { openProjectStore, projectStorePath } from '../src/control/project-store.mjs';
import { parseGitHubRemote } from '../src/domain/clarification-hook.mjs';
import {
  runDaemonCommand,
  runDaemonUnitCommand,
  runOrchestratorSubcommand,
  submitIssueTaskToDaemon,
} from '../src/control/orchestrator/cli.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const usage = `在已登记项目的 Git 工作树中使用协枢
  xieshu quality init|discover|enroll|doctor|collect|business|impact|plan|patrol|onboard|sync|service|overview|publish|mcp|ci-plan|ci-merge [参数]（独立质量工具）
  xieshu status | doctor
  xieshu injection status | plan | apply [--uninstall] [--user]
  xieshu plan read|history|capture|create|append|update|finalize|cancel [--outline|-]
  xieshu spec help|list|read|history|sources|check|create|update [-]
  xieshu launch help|list|read|history|check|create|update [-]
  xieshu clarification open|inventory|verify|history <存量主题>
  xieshu clarification save|preview|record|agree|close <主题> <输入.json|->
  xieshu clarification approve <主题> <决定 ID> <预览版本>
  xieshu clarification dispatch|status <主题> <决定 ID>
  xieshu issue-preview <工单号>
  xieshu issue-approve <工单号> <预览版本> <决定 ID>
  xieshu issue-readback <工单号>
  xieshu communication show|read|ack|message|ask|answer|close|submit-draft|decision|re-nudge <工单号> [参数]
  xieshu governance inspect|plan-adapt|init|apply-manifest|gate|waiver|plan-gates|run-gates|verify|docs [参数]
  xieshu daemon [--host 127.0.0.1] [--port 4330] [--no-wake]
  xieshu daemon-unit [--print | --install] [--port 4330]
  xieshu run list|start|show|cancel|resolve|locks [参数]
  xieshu task <工单号> [--api <URL>]`;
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

function run(script, args, env = {...process.env, INIT_CWD: process.cwd()}, cwd = root) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'bin', script), ...args], {
      cwd, stdio: 'inherit', env,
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

async function runTask(repository, issue, { api } = {}) {
  const cwd = await invocationCwd(repository);
  const receipt = await submitIssueTaskToDaemon({ repository, issue, cwd, api });
  console.log(JSON.stringify(receipt, null, 2));
}

async function main([action, ...args]) {
  if (action === undefined || (['--help', '-h', 'help'].includes(action) && args.length === 0)) {
    return console.log(usage);
  }
  if (['plan','spec','launch'].includes(action)) {
    const { planCommand } = await import('../src/control/planning-cli.mjs');
    console.log(JSON.stringify(await planCommand(args,process.env,action),null,2));
    return;
  }
  if (action === 'quality') return run('../scripts/quality/cli.mjs', args, undefined, process.cwd());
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
  if (action === 'daemon') {
    return runDaemonCommand(args);
  }
  if (action === 'daemon-unit') {
    return runDaemonUnitCommand(args);
  }
  if (action === 'run') {
    return runOrchestratorSubcommand(args, {
      defaultRepository: () => registeredFromDirectory().catch(() => null),
    });
  }
  if (action === 'task') {
    let issue;
    let api;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--issue' && i + 1 < args.length) issue = args[++i];
      else if (args[i] === '--api' && i + 1 < args.length) api = args[++i];
      else if (!args[i].startsWith('-') && issue === undefined) issue = args[i];
      else throw new Error(usage);
    }
    if (!issueNumber(issue)) throw new Error(usage);
    return runTask(await registeredFromDirectory(), issue, { api });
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
