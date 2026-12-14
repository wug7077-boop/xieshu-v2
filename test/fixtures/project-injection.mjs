import { putSetting } from './config-settings.mjs';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { admitProjectTask } from '../../src/control/project-admission.mjs';
import { projectInjection } from '../../src/control/project-injection.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { bindWorktreeScope } from '../../src/domain/path-policy.mjs';

export const exec = promisify(execFile);
export const repository = 'acme/injection-fixture';
export const issue = 96;
export const taskId = issueTaskId(repository, issue);
export const pluginIds = ['requirement-clarification', 'project-git-hooks', 'agent-stop-guard', 'agent-pretool-guard'];
export const item = (report, id) => report.items.find(row => row.id === id);
export const gitHook = report => report.items.find(row => row.id === 'git-hooks');
export const promptEventKey = 'user_prompt_submit';

// 在宿主 PATH 上找到某个程序，夹具用自己的 PATH 单独引用它。
export async function locate(program) {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const found = await stat(path.join(directory, program)).then(value => value.isFile(), () => false);
    if (found) return path.join(directory, program);
  }
  throw new Error('宿主 PATH 上找不到 ' + program);
}

export async function fixture(t, {linkedSource = false, defaultRegistry = false, sourceAlias = false, acceptanceOnly = false} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-injection-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const home = path.join(directory, 'home');
  const main = path.join(directory, 'main');
  const target = path.join(directory, 'target');
  const filename = defaultRegistry ? path.join(main, '.git/xieshu-v2/projects/registry.sqlite') : path.join(directory, 'registry.sqlite');
  await mkdir(home);
  // PATH 只放夹具目录和 node、git 的符号链接：宿主 PATH 上有没有同名 xieshu，结果都一样。
  const tools = path.join(directory, 'tools');
  await mkdir(tools);
  for (const program of [process.execPath, await locate('git')]) {
    await symlink(program, path.join(tools, path.basename(program)));
  }
  const env = {HOME: home, PATH: path.join(home, '.local/bin') + path.delimiter + tools,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
  const git = async (cwd, ...args) => (await exec('git', args, {cwd, env})).stdout;
  await git(directory, 'init', '--quiet', '--template=', '-b', 'main', main);
  await git(main, '-c', 'user.name=Injection', '-c', 'user.email=fixture@example.test',
    'commit', '--quiet', '--allow-empty', '-m', 'fixture');
  await git(main, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  await git(main, 'worktree', 'add', '--quiet', '-b', 'xieshu/' + taskId, target);
  const tree = {id: 'tree', repoId: 'source', projectId: 'github:' + repository, path: target,
    identity: {key: 'wt2:injection'}, branch: 'refs/heads/xieshu/' + taskId, linkedIssue: issue};
  let sourcePath = linkedSource ? target : main;
  if (sourceAlias) {
    const alias = path.join(directory, 'registered-source');
    await symlink(sourcePath, alias);
    sourcePath = alias;
  }
  const repo = {id: 'source', kind: 'git', path: sourcePath,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}};
  const call = args => {
    if (args[0] === 'repo' && args[1] === 'list') return {repos: [repo]};
    if (args[0] === 'worktree' && args[1] === 'list') return {worktrees: [tree]};
    if (args[0] === 'worktree' && args[1] === 'show') return {worktree: tree};
    throw new Error('unexpected Orca request: ' + args.join(' '));
  };
  const run = async (program, args, cwd) => program === 'git' ? git(cwd, ...args)
    : JSON.stringify({ok: true, result: call(args)});
  const profile = {repository, baseBranch: 'main', ...(!acceptanceOnly &&
    {workflow: 'check.yml', job: 'check', allowedPaths: ['README.md']})};
  const registration = {state: 'active', profile, repositoryId: 10, onboardPlan: 'fixture'};
  const update = action => {
    const store = openProjectStore(filename);
    try { return action(store); } finally { store.close(); }
  };
  update(store => {
    store.put(registration);
    if (!acceptanceOnly) store.putOperation(repository, {id: taskId + '-intake', type: 'issueTaskIntake', state: 'done',
      onboardPlan: registration.onboardPlan, managed: {pathPolicy: bindWorktreeScope(repository, taskId)}});
    putSetting(store, 'admission.requireApprovedRevision', true, {repository});
  });
  const snapshot = {checks: [
    {name: '项目接入', status: 'pass', detail: 'fixture onboarded'},
    {name: '项目 CI', status: 'failed', detail: 'fixture job failed'},
    {name: '项目依赖', status: 'unconfigured', detail: 'optional workflow unconfigured'},
  ]};
  const config = {filename, home, run, env, snapshot};
  const injection = (action, {user = false, ...options} = {}) =>
    projectInjection(action, {...config, ...(user ? {user} : {repository}), ...options});
  return {home, main, target, tree, filename, registration, git, run, update, injection, env, directory};
}

export function admit(f, id, health = async () => ({checks: []})) {
  return admitProjectTask(f.registration.profile, {type: 'autoSinglePr', id}, {filename: f.filename, health});
}

export function injectionLease(f) {
  const db = new DatabaseSync(f.filename, {readOnly: true});
  try {
    return db.prepare('SELECT lease_id, intent, repository, state, owner_pid FROM injection_leases').get();
  } finally { db.close(); }
}

export async function killedApply(f, uninstall) {
  const options = {repository, filename: f.filename, home: f.home, snapshot: {checks: []}, uninstall};
  const repoList = await f.run('orca', ['repo', 'list']);
  const script = `
    import { command } from './src/agents/native-orca.mjs';
    import { projectInjection } from './src/control/project-injection.mjs';
    const [options, repoList] = JSON.parse(process.argv[1]);
    await projectInjection('apply', {...options, run: async (program, args, cwd) => {
      if (program !== 'git') {
        if (!options.uninstall) process.kill(process.pid, 'SIGKILL');
        return repoList;
      }
      const output = await command(program, args, cwd);
      if (args.includes('--unset-all')) process.kill(process.pid, 'SIGKILL');
      return output;
    }});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([options, repoList])],
    {env: f.env, encoding: 'utf8', timeout: 60000});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.throws(() => process.kill(child.pid, 0), {code: 'ESRCH'});
  return child.pid;
}

export async function recoverRepoInjectionCLI(f) {
  const orca = path.join(f.directory, 'orca-fixture');
  const repoList = await f.run('orca', ['repo', 'list']);
  await writeFile(orca, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(repoList) + ');\n', {mode: 0o700});
  const {stdout} = await exec(process.execPath, ['bin/project.mjs', 'injection', 'apply', repository, '--recover-stale-lease'],
    {env: {...f.env, ORCA_CLI_COMMAND: orca, XIESHU_PROJECT_STATE: f.filename}});
  return JSON.parse(stdout);
}

export async function codexPromptApproval(file, groupIndex = 0, event = 'UserPromptSubmit', handlerIndex = 0) {
  const {hooks} = JSON.parse(await readFile(file, 'utf8'));
  const {command, timeout, type} = hooks[event][groupIndex].hooks[handlerIndex];
  const eventKey = event === 'Stop' ? 'stop' : promptEventKey;
  const fingerprint = createHash('sha256').update(JSON.stringify({
    event_name: eventKey, hooks: [{async: false, command, timeout, type}],
  })).digest('hex');
  return `[hooks.state."${file}:${eventKey}:${groupIndex}:${handlerIndex}"]\ntrusted_hash = "sha256:${fingerprint}"\n`;
}

export function legacyRelativeClarificationCommand(entry) {
  return ': xieshu-clarification-hook; ' +
    `if [ -f ./${entry} ]; then node ./${entry} --agent codex; elif [ -f ../${entry} ]; then node ../${entry} --agent codex; else printf '{}\\n'; fi`;
}

export async function checkBashLauncherUninstall(t, configure) {
  for (const dependent of [true, false]) await t.test(dependent ? '共享启动器' : '独立程序', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const bin = path.join(f.home, '.local/bin');
    const launcher = path.join(bin, 'xieshu-hook');
    const {command, expected, searchPath = f.env.PATH} = await configure(f, launcher, dependent);
    const env = {...f.env, PATH: searchPath, XIESHU_PROJECT_STATE: f.filename, _: '/usr/bin/true'};
    const project = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args],
      {cwd: f.home, env})).stdout);
    await cli('apply', '--user');
    const installed = await readFile(launcher);
    const config = path.join(f.home, '.claude/settings.json');
    const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
    await writeFile(config, raw);
    const invoke = () => {
      const result = spawnSync('/bin/bash', ['-c', command], {cwd: f.home, env, input: '', encoding: 'utf8'});
      return {status: result.status, stdout: result.stdout, stderr: result.stderr};
    };
    const before = invoke();
    assert.deepEqual([before.status, before.stdout.trim()], typeof expected === 'function' ? expected(installed) : expected);
    const plan = await cli('plan', '--user', '--uninstall');
    const step = item(plan, 'hook-launcher');
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    await assert.rejects(readFile(path.join(bin, 'xieshu')), {code: 'ENOENT'});
    assert.equal(await readFile(config, 'utf8'), raw);
    assert.deepEqual({change: step.change, after: invoke()}, {change: dependent ? 'skip' : 'remove', after: before});
    if (dependent) {
      assert.ok(step.skipReason.includes(config));
      assert.deepEqual(await readFile(launcher), installed);
    } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
}

export function interruptedProjectUninstall(f, set) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {openProjectStore} from './src/control/project-store.mjs';
    const store = openProjectStore(process.argv[1]);
    const repository = process.argv[2];
    const {projectId} = store.projectIdentity(repository);
    store.acquireInjectionLease({repository, intent: 'uninstall'});
    const {revision} = store.projectConfig(projectId);
    store.putProjectConfig(projectId, {set: JSON.parse(process.argv[3])}, {expectedRevision: revision});
    process.kill(process.pid, 'SIGKILL');
  `, f.filename, repository, JSON.stringify(set)], {env: f.env, timeout: 60000});
  assert.equal(child.signal, 'SIGKILL');
  return child.pid;
}
