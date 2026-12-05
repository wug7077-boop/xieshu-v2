import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { command, sessionIdFormat } from '../agents/native-orca.mjs';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { issueTaskId, taskApprovalFile } from '../domain/issue-task.mjs';
import { resolveIssueContinuationStarter } from './issue-continuation-activities.mjs';
import { grantAccess } from './communication-access.mjs';
import { DEFAULT_COMMUNICATION_API, normalizeCommunicationApi } from './communication-http.mjs';
import { openProjectStore } from './project-store.mjs';
import { issueTaskLocation } from './issue-task-entry.mjs';
import { validateDeliveryEngine } from './delivery-engine.mjs';

const forwardedSettings = [
  'PATH', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'ORCA_CLI_COMMAND',
  'XIESHU_ORCA_AGENT', 'XIESHU_ORCA_COORDINATOR_HANDLE', 'XIESHU_MANUAL_CONTINUATION', 'XIESHU_DELIVERY_ENGINE',
  'XIESHU_COMMUNICATION_API', 'XIESHU_COMMUNICATION_HOME',
];
const running = new Set(['active', 'activating', 'reloading']);
const digest = data => createHash('sha256').update(data).digest('hex');

export function issueControllerStarter(value = process.env.XIESHU_ISSUE_CONTROLLER_STARTER) {
  if (value === undefined) return undefined;
  const starter = JSON.parse(value);
  if (starter !== null && (!sessionIdFormat.test(starter?.sessionId ?? '') ||
      typeof starter.workspaceIdentity !== 'string' || !starter.workspaceIdentity.trim())) {
    throw new Error('工单控制服务的原发起会话无效');
  }
  return starter;
}

function unitWord(value) {
  if (/[\0\r\n]/.test(value)) throw new Error('控制服务配置不能包含换行或空字符');
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"';
}

async function canonicalPath(filename) {
  try { return await realpath(filename); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const parent = path.dirname(filename);
  if (parent === filename) return filename;
  return path.join(await canonicalPath(parent), path.basename(filename));
}

function unitContent({owner, workflowId, issue, unit, root, profile, env}) {
  const body = [
    '[Unit]',
    'Description=协枢交付 ' + workflowId,
    '',
    '[Service]',
    'Type=exec',
    ...Object.entries(env).map(([key, value]) => 'Environment=' + unitWord(key + '=' + value)),
    // Prevent systemd from interpreting dollar signs in trusted local paths as environment references.
    'ExecStart=:' + [process.execPath, path.join(root, 'bin/issue-task-controller.mjs'), String(issue), profile, unit]
      .map(unitWord).join(' '),
    'Restart=on-failure',
    'RestartSec=10s',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  return owner + ' ' + digest(body) + '\n' + body;
}

async function ownedFile(filename, owner) {
  try {
    const contents = await readFile(filename, 'utf8');
    const newline = contents.indexOf('\n');
    if (contents.slice(0, newline) !== owner + ' ' + digest(contents.slice(newline + 1))) {
      throw new Error('工单控制服务已有不同的登记配置：' + path.basename(filename));
    }
    return contents;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function readUnitSetting(contents, key) {
  const prefix = 'Environment="' + key + '=';
  const line = contents?.split('\n').find(line => line.startsWith(prefix));
  return line && JSON.parse('"' + line.slice(prefix.length)).replaceAll('%%', '%');
}

function withUnitSetting(contents, owner, key, value) {
  const lines = contents.slice(contents.indexOf('\n') + 1).split('\n');
  const current = lines.findIndex(line => line.startsWith('Environment="' + key + '='));
  if (value === undefined) {
    if (current >= 0) lines.splice(current, 1);
  } else {
    const setting = 'Environment=' + unitWord(key + '=' + value);
    if (current >= 0) lines[current] = setting;
    else lines.splice(lines.indexOf('[Service]') + 1, 0, setting);
  }
  const body = lines.join('\n');
  return owner + ' ' + digest(body) + '\n' + body;
}

async function installOnce(filename, owner, contents) {
  await mkdir(path.dirname(filename), {recursive: true, mode: 0o700});
  const staging = filename + '.' + randomUUID() + '.tmp';
  await writeFile(staging, contents, {flag: 'wx', mode: 0o600, flush: true});
  try {
    await link(staging, filename);
  } catch (error) {
    if (error.code !== 'EEXIST' || !await ownedFile(filename, owner)) throw error;
  } finally {
    await rm(staging);
  }
}

/** Start or recover the same managed Issue controller through the host's user service manager. */
export async function startIssueController({repository, issue, root, profile, registry, reservation, env = process.env}, {
  run = command, locateStarter = repo => resolveIssueContinuationStarter(repo, issueContinuationOrca()),
} = {}) {
  validateDeliveryEngine(env.XIESHU_DELIVERY_ENGINE);
  const address = env.TEMPORAL_ADDRESS;
  if (!address) throw new Error('需要指定 TEMPORAL_ADDRESS');
  if (reservation?.address && reservation.address !== address) throw new Error('工单控制服务须使用原登记的 Temporal 地址');
  const originalRoot = reservation?.intakeRequest?.stateRoot;
  const requestedRoot = env.XIESHU_STATE_DIR ? await canonicalPath(path.resolve(root, env.XIESHU_STATE_DIR)) : undefined;
  if (originalRoot && requestedRoot && originalRoot !== requestedRoot) {
    throw new Error('工单控制服务须使用原登记的状态目录');
  }
  const stateRoot = originalRoot ?? requestedRoot ?? path.resolve(path.dirname(registry), '../tasks');
  const workflowId = issueTaskId(repository, issue);
  const unit = 'xieshu-' + workflowId + '.service';
  const filename = path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'systemd', 'user', unit);
  const identity = digest(JSON.stringify([workflowId, registry, address, stateRoot]));
  const owner = '# Managed by Xieshu: ' + identity;
  const ctl = args => run('systemctl', ['--user', ...args], root, {environment: env, timeout: 30_000});
  const receipt = controller => ({repository, issue, workflowId, unit, controller, stateRoot, temporalAddress: address,
    approvalFile: reservation?.intakeRequest?.acceptance || reservation?.intakeRequest?.coordinationOnly
      ? null : taskApprovalFile(stateRoot, workflowId)});

  async function observe() {
    let stdout;
    try { stdout = await ctl(['show', '--property=LoadState,ActiveState,SubState,FragmentPath', '--', unit]); }
    catch (error) { throw new Error('无法访问 systemd 用户服务管理器，请核对本机控制端', {cause: error}); }
    const values = new Map(stdout.trim().split('\n').map(line => {
      const separator = line.indexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    if (values.get('LoadState') === 'not-found') return {state: null};
    if (values.get('LoadState') !== 'loaded' || values.get('FragmentPath') !== filename || !await ownedFile(filename, owner)) {
      throw new Error('工单控制服务的来源或登记配置无法确认：' + unit);
    }
    return {state: values.get('ActiveState'), subState: values.get('SubState')};
  }

  function hasReservation() {
    const store = openProjectStore(registry, {readOnly: true});
    try { return Boolean(issueTaskLocation(store, repository, issue).reservation); }
    finally { store.close(); }
  }

  const observed = await observe();
  let state = observed.state;
  const autoRestart = state === 'activating' && observed.subState === 'auto-restart';
  const existing = await ownedFile(filename, owner);
  const credentialEnv = {...env,
    XIESHU_COMMUNICATION_HOME: env.XIESHU_COMMUNICATION_HOME ?? readUnitSetting(existing, 'XIESHU_COMMUNICATION_HOME')};
  const credentialApi = (existing ? readUnitSetting(existing, 'XIESHU_COMMUNICATION_API') : env.XIESHU_COMMUNICATION_API)
    ?? DEFAULT_COMMUNICATION_API;
  const store = openProjectStore(registry);
  try {
    grantAccess(store, {role: 'controller', repository: repository.toLowerCase(), threadId: workflowId, issue,
      api: normalizeCommunicationApi(credentialApi), env: credentialEnv});
  } finally { store.close(); }
  if (existing) {
    let updated = existing;
    if (env.XIESHU_COMMUNICATION_HOME !== undefined) {
      updated = withUnitSetting(updated, owner, 'XIESHU_COMMUNICATION_HOME', env.XIESHU_COMMUNICATION_HOME);
    }
    if (!reservation && (autoRestart || state === null || state === 'inactive' || state === 'failed')) {
      const withEngine = withUnitSetting(updated, owner, 'XIESHU_DELIVERY_ENGINE', env.XIESHU_DELIVERY_ENGINE);
      if (withEngine !== updated && !hasReservation()) {
        if (autoRestart) {
          await ctl(['stop', '--', unit]);
          state = 'inactive';
        }
        // The pending retry may have reserved the issue before systemd stopped it.
        if (!autoRestart || !hasReservation()) updated = withEngine;
      }
    }
    if (updated !== existing) {
      const staging = filename + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(staging, updated, {flag: 'wx', mode: 0o600, flush: true});
        // Stop before publishing the new config so a retry never mistakes the old process for an upgraded one.
        if (running.has(state)) {
          await ctl(['stop', '--', unit]);
          state = 'inactive';
        }
        await rename(staging, filename);
      } finally {
        await rm(staging, {force: true});
      }
    }
    // This also finishes an upgrade interrupted between the atomic rename and the service-manager reload.
    if (!running.has(state)) await ctl(['daemon-reload']);
  }
  if (running.has(state)) return receipt(state);
  if (!existing) {
    const starter = env.XIESHU_MANUAL_CONTINUATION === '1' ? null : await locateStarter(repository);
    const callerSession = env.ORCA_AGENT_SESSION_ID;
    const settings = {
      ...Object.fromEntries(forwardedSettings.filter(key => env[key] !== undefined).map(key => [key, env[key]])),
      // 保留原启动者记录。后台派工的 Orca 调用身份由协调终端提供。
      ...(sessionIdFormat.test(callerSession ?? '') && {ORCA_AGENT_SESSION_ID: callerSession}),
      TEMPORAL_ADDRESS: address, XIESHU_PROJECT_STATE: registry, XIESHU_STATE_DIR: stateRoot,
      XIESHU_ISSUE_CONTROLLER_STARTER: JSON.stringify(starter ?? null),
    };
    await installOnce(filename, owner, unitContent({owner, workflowId, issue, unit, root, profile, env: settings}));
  }
  try {
    await ctl(['enable', '--now', '--', filename]);
  } catch (error) {
    const {state} = await observe();
    if (running.has(state)) return receipt(state);
    throw new Error('工单控制服务启动回执待核对，请查看用户日志：' + unit, {cause: error});
  }
  const {state: started} = await observe();
  if (running.has(started) || started === 'inactive') return receipt(started);
  throw new Error('工单控制服务未就绪，请查看用户日志：' + unit);
}
