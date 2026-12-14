import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { command, sessionIdFormat } from '../agents/native-orca.mjs';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { normalizeSessionId } from '../domain/communication.mjs';
import { issueTaskId, taskApprovalFile } from '../domain/issue-task.mjs';
import { resolveIssueContinuationStarter } from './issue-continuation-activities.mjs';
import { grantAccess } from './communication-access.mjs';
import { DEFAULT_COMMUNICATION_API, normalizeCommunicationApi } from './communication-http.mjs';
import { openProjectStore } from './project-store.mjs';
import { assertIssueDeliveryAvailable, validateDeliveryEngine } from './delivery-engine.mjs';

const forwardedSettings = [
  'PATH', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'ORCA_CLI_COMMAND',
  'XIESHU_ORCA_AGENT', 'XIESHU_ORCA_COORDINATOR_HANDLE', 'XIESHU_MANUAL_CONTINUATION',
  'XIESHU_COMMUNICATION_API', 'XIESHU_COMMUNICATION_HOME',
];

// A systemd user service does not inherit the launch shell's proxy. Unit files
// persist across restarts, so forward only plain endpoints without credentials.
function proxySettings(env) {
  const settings = {};
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    const value = env[key];
    if (value && /^(?:https?|socks5h?):\/\/[^@/?#\\\s]+\/?$/i.test(value) && URL.canParse(value)) {
      settings[key] = value;
    }
  }
  for (const key of ['NO_PROXY', 'no_proxy']) {
    if (env[key] && !/[@?#\0\r\n]/.test(env[key])) settings[key] = env[key];
  }
  return settings;
}

const running = new Set(['active', 'activating', 'reloading']);
const digest = data => createHash('sha256').update(data).digest('hex');

export const CONTROLLER_NON_RETRYABLE_EXIT = 78;
const supervision = {
  '[Unit]': ['StartLimitIntervalSec=600', 'StartLimitBurst=6'],
  '[Service]': ['RestartSec=10s', 'RestartSteps=4', 'RestartMaxDelaySec=120s',
    'RestartPreventExitStatus=' + CONTROLLER_NON_RETRYABLE_EXIT],
};

export class ControllerStartupError extends Error {}

export function validateControllerTemporalAddress(address) {
  if (!address) throw new ControllerStartupError('需要指定 TEMPORAL_ADDRESS');
  // The SDK defaults the port for a bare host. Keep the original text for the owner binding.
  const [endpoint, host, port] = /^(\[[\da-f:.]+\]|[\p{L}\p{M}\p{N}._-]+)(?::(\d+))?$/iu.exec(address) ?? [];
  if (endpoint !== address || (host.startsWith('[') && !isIPv6(host.slice(1, -1))) ||
      (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) {
    throw new ControllerStartupError('工单控制服务的 TEMPORAL_ADDRESS 无效，须使用主机或主机:端口，例如 127.0.0.1:7233');
  }
}

export function issueControllerLocation(workflowId, {registry, address, stateRoot, env = process.env}) {
  const unit = 'xieshu-' + workflowId + '.service';
  const filename = path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'systemd', 'user', unit);
  const identity = digest(JSON.stringify([workflowId, registry, address, stateRoot]));
  return {unit, filename, workflowId, owner: '# Managed by Xieshu: ' + identity};
}

export function issueControllerStarter(value = process.env.XIESHU_ISSUE_CONTROLLER_STARTER) {
  if (value === undefined) return undefined;
  let starter;
  try { starter = JSON.parse(value); }
  catch (error) { throw new ControllerStartupError('工单控制服务的原发起会话无效', {cause: error}); }
  if (starter !== null && (typeof starter?.sessionId !== 'string' || !sessionIdFormat.test(starter.sessionId) ||
      typeof starter.workspaceIdentity !== 'string' || !starter.workspaceIdentity.trim())) {
    throw new ControllerStartupError('工单控制服务的原发起会话无效');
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
    ...supervision['[Unit]'],
    '',
    '[Service]',
    'Type=exec',
    ...Object.entries(env).map(([key, value]) => 'Environment=' + unitWord(key + '=' + value)),
    // Prevent systemd from interpreting dollar signs in trusted local paths as environment references.
    'ExecStart=:' + [process.execPath, path.join(root, 'bin/issue-task-controller.mjs'), String(issue), profile, unit]
      .map(unitWord).join(' '),
    'Restart=on-failure',
    ...supervision['[Service]'],
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  return signedUnit(owner, body);
}

function signedUnit(owner, body) {
  return owner + ' ' + digest(body) + '\n' + body;
}

async function readUnitFile(filename) {
  let file;
  try {
    file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) throw new Error('工单控制服务配置不是普通文件：' + path.basename(filename));
    return await file.readFile('utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  } finally {
    await file?.close();
  }
}

function hasUnitOwner(contents, owner) {
  const newline = contents.indexOf('\n');
  return newline !== -1 && contents.slice(0, newline) === owner + ' ' + digest(contents.slice(newline + 1));
}

export async function ownedFile(filename, owner) {
  const contents = await readUnitFile(filename);
  if (contents !== null && !hasUnitOwner(contents, owner)) {
    throw new Error('工单控制服务已有不同的登记配置：' + path.basename(filename));
  }
  return contents;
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
  return signedUnit(owner, lines.join('\n'));
}

export function withUnitSupervision(contents, owner) {
  const lines = contents.slice(contents.indexOf('\n') + 1).split('\n');
  for (const [section, settings] of Object.entries(supervision)) {
    const start = lines.indexOf(section) + 1;
    if (!start) throw new Error('工单控制服务缺少 ' + section + ' 配置');
    let end = lines.findIndex((line, index) => index >= start && line.startsWith('['));
    if (end < 0) end = lines.length;
    while (end > start && lines[end - 1] === '') end--;
    for (const setting of settings) {
      const key = setting.slice(0, setting.indexOf('=') + 1);
      const index = lines.findIndex((line, i) => i >= start && i < end && line.startsWith(key));
      if (index >= 0) lines[index] = setting;
      else lines.splice(end++, 0, setting);
    }
  }
  return signedUnit(owner, lines.join('\n'));
}

async function updateOwnedUnit(filename, owner, update) {
  // The launcher and the exiting service can both upgrade legacy supervision.
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await ownedFile(filename, owner);
    if (existing === null) throw new Error('工单控制服务配置已移除：' + path.basename(filename));
    const updated = update(existing);
    if (updated === existing) return false;
    const staging = filename + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(staging, updated, {flag: 'wx', mode: 0o600, flush: true});
      if (await ownedFile(filename, owner) !== existing) continue;
      await rename(staging, filename);
      return true;
    } finally {
      await rm(staging, {force: true});
    }
  }
  throw new Error('工单控制服务配置持续变化：' + path.basename(filename));
}

async function showUnit(ctl, unit, properties) {
  const stdout = await ctl(['show', '--property=' + properties, '--', unit]);
  return Object.fromEntries(stdout.trim().split('\n').filter(line => line.includes('=')).map(line => {
    const separator = line.indexOf('=');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

function unitFragment(filename, unit) {
  if (!filename || !path.isAbsolute(filename) || path.basename(filename) !== unit) {
    throw new Error('无法确认工单控制服务的实际配置路径：' + unit);
  }
  return filename;
}

export async function verifyIssueControllerBinding({unit, owner}, ctl) {
  const {FragmentPath: fragment} = await showUnit(ctl, unit, 'FragmentPath');
  try {
    const filename = unitFragment(fragment, unit);
    if (await ownedFile(filename, owner) !== null) return;
    throw new Error('工单控制服务配置已移除：' + unit);
  } catch (cause) {
    throw new ControllerStartupError('工单控制服务的登记库、Temporal 地址或状态目录与原单元签名绑定不符：' + unit, {cause});
  }
}

async function upgradeLoadedUnit({unit, owner, workflowId}, ctl, {useInstalledOwner = false} = {}) {
  const observed = await showUnit(ctl, unit, 'FragmentPath,NeedDaemonReload');
  const filename = unitFragment(observed.FragmentPath, unit);
  if (useInstalledOwner) {
    const contents = await readUnitFile(filename);
    // An invalid effective environment can itself be the startup fault. Check
    // the owner against the original settings in the installed unit in that case.
    if (contents && !hasUnitOwner(contents, owner)) {
      owner = issueControllerLocation(workflowId, {
        registry: readUnitSetting(contents, 'XIESHU_PROJECT_STATE'),
        address: readUnitSetting(contents, 'TEMPORAL_ADDRESS'),
        stateRoot: readUnitSetting(contents, 'XIESHU_STATE_DIR'),
      }).owner;
    }
  }
  const changed = await updateOwnedUnit(filename, owner, contents => withUnitSupervision(contents, owner));
  return changed || observed.NeedDaemonReload === 'yes';
}

export async function upgradeRetryingIssueController(location, ctl) {
  if (await upgradeLoadedUnit(location, ctl)) await ctl(['daemon-reload']);
}

export async function stopFailedIssueController(location, ctl) {
  const {unit} = location;
  try { await upgradeLoadedUnit(location, ctl, {useInstalledOwner: true}); }
  catch (error) { console.warn('工单控制服务无法写入退出码止停配置：' + error.message); }
  try { await ctl(['disable', '--no-reload', '--', unit]); }
  catch (error) { console.warn('工单控制服务无法取消自动启用：' + error.message); }
  try {
    await ctl(['daemon-reload']);
    const {RestartPreventExitStatus: status} = await showUnit(ctl, unit, 'RestartPreventExitStatus');
    if (status?.split(/\s+/).includes(String(CONTROLLER_NON_RETRYABLE_EXIT))) return;
    console.warn('systemd 未加载退出码止停配置：' + unit);
  } catch (error) { console.warn('工单控制服务无法确认退出码止停配置：' + error.message); }
  // The current process must still report the diagnosis if systemd signals it.
  process.once('SIGTERM', () => {});
  try { await ctl(['stop', '--no-block', '--', unit]); }
  catch (error) { console.warn('工单控制服务无法请求止停：' + error.message); }
}

export async function cleanupIssueController({unit, owner}, ctl) {
  try {
    const filename = unitFragment((await showUnit(ctl, unit, 'FragmentPath')).FragmentPath, unit);
    const existing = await ownedFile(filename, owner);
    if (existing === null) throw new Error('工单控制服务配置已移除：' + unit);
    await ctl(['disable', '--no-reload', '--', unit]);
    if (await ownedFile(filename, owner) !== existing) throw new Error('工单控制服务配置已变化：' + unit);
    await rm(filename, {force: true});
    await ctl(['daemon-reload']);
  } catch (error) { console.warn('工单控制服务完工清理跳过或未完成：' + error.message); }
}

async function installOnce(filename, owner, contents) {
  await mkdir(path.dirname(filename), {recursive: true, mode: 0o700});
  const staging = filename + '.' + randomUUID() + '.tmp';
  await writeFile(staging, contents, {flag: 'wx', mode: 0o600, flush: true});
  try {
    await link(staging, filename);
    return contents;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await ownedFile(filename, owner);
    if (!existing) throw error;
    return existing;
  } finally {
    await rm(staging);
  }
}

function starterDiagnostic(store, subject, starter) {
  if (!starter) return {status: 'missing', starterSessionId: null, occupiedByThreadId: null,
    reason: '原登记或控制服务未固定可用于自动续办的 Orca 发起会话'};
  const starterSessionId = normalizeSessionId(starter.sessionId);
  const reserved = store.hasDeliveryReservation(subject.threadId);
  const binding = store.communicationThread(subject.threadId);
  if (reserved || (binding && binding.sessionId !== starterSessionId)) {
    return {status: 'occupied', starterSessionId, occupiedByThreadId: subject.threadId,
      reason: reserved ? '本工单已为交付会话预留' : '本工单已绑定其他主会话'};
  }
  const blocker = store.communicationSessionBlocker(starterSessionId, subject);
  if (!blocker) return {status: 'eligible', starterSessionId, occupiedByThreadId: null, reason: null};
  return {status: 'occupied', starterSessionId, occupiedByThreadId: blocker.threadId,
    reason: blocker.reason === 'agent-scope' ? '发起会话已获授其他活跃事项' : '发起会话仍绑定其他活跃事项'};
}

/** Start or recover the same managed Issue controller through the host's user service manager. */
export async function startIssueController({
  repository, issue, root, profile, registry, reservation, env = process.env, cwd = env.INIT_CWD || process.cwd(),
}, {
  run = command, locateStarter = repo => resolveIssueContinuationStarter(repo, issueContinuationOrca(), {env, cwd}),
} = {}) {
  validateDeliveryEngine(env.XIESHU_DELIVERY_ENGINE);
  assertIssueDeliveryAvailable(reservation);
  const address = env.TEMPORAL_ADDRESS;
  validateControllerTemporalAddress(address);
  if (reservation?.address && reservation.address !== address) throw new Error('工单控制服务须使用原登记的 Temporal 地址');
  const originalRoot = reservation?.intakeRequest?.stateRoot;
  const requestedRoot = env.XIESHU_STATE_DIR ? await canonicalPath(path.resolve(root, env.XIESHU_STATE_DIR)) : undefined;
  if (originalRoot && requestedRoot && originalRoot !== requestedRoot) {
    throw new Error('工单控制服务须使用原登记的状态目录');
  }
  const stateRoot = originalRoot ?? requestedRoot ?? path.resolve(path.dirname(registry), '../tasks');
  const workflowId = issueTaskId(repository, issue);
  const {unit, filename, owner} = issueControllerLocation(workflowId, {registry, address, stateRoot, env});
  const ctl = args => run('systemctl', ['--user', ...args], root, {environment: env, timeout: 30_000});
  const approvalFile = reservation?.intakeRequest?.acceptance || reservation?.intakeRequest?.coordinationOnly
    ? null : taskApprovalFile(stateRoot, workflowId);
  let unitContents;
  const receipt = controller => {
    const store = openProjectStore(registry, {readOnly: true});
    try {
      return store.readSnapshot(() => {
        const request = (store.operation(repository, workflowId + '-intake') ?? reservation)?.intakeRequest;
        const starter = request ? request.startupContinuation?.starter
          : issueControllerStarter(readUnitSetting(unitContents, 'XIESHU_ISSUE_CONTROLLER_STARTER') ?? 'null');
        return {repository, issue, workflowId, unit, controller, stateRoot, temporalAddress: address, approvalFile,
          starterContinuation: starterDiagnostic(store, {repository, threadId: workflowId}, starter)};
      });
    } finally { store.close(); }
  };

  async function observe({target = filename, reloaded = false, afterStart = false} = {}) {
    let values;
    try { values = await showUnit(ctl, unit, 'LoadState,ActiveState,SubState,FragmentPath,NeedDaemonReload'); }
    catch (error) { throw new Error('无法访问 systemd 用户服务管理器，请核对本机控制端', {cause: error}); }
    const {LoadState: load, ActiveState: state, SubState: subState, FragmentPath: fragment, NeedDaemonReload: reload} = values;
    if (load === 'not-found') return {state: null, target};
    if (load === 'loaded' && fragment) {
      const loaded = unitFragment(fragment, unit);
      const contents = await ownedFile(loaded, owner);
      if (contents !== null) return {state, subState, needsReload: reload === 'yes', target: loaded, contents};
      if (!reloaded && loaded === target && (state === 'inactive' || afterStart)) {
        await ctl(['daemon-reload']);
        return observe({target, afterStart, reloaded: true});
      }
    }
    if (afterStart && load === 'loaded' && (!fragment || fragment === target) && !await ownedFile(target, owner)) {
      // systemd can still hold the running process while its unit removes its own fragment.
      if (state === 'inactive' || running.has(state)) return {state, target};
    }
    throw new Error('工单控制服务的来源或登记配置无法确认：' + unit);
  }

  const observed = await observe();
  let {state, target} = observed;
  const waitingToRestart = state === 'activating' && observed.subState === 'auto-restart';
  const existing = observed.contents ?? await ownedFile(target, owner);
  unitContents = existing;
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
    const amend = contents => {
      let updated = contents;
      if (readUnitSetting(contents, 'XIESHU_DELIVERY_ENGINE') === 'v1') {
        updated = withUnitSetting(updated, owner, 'XIESHU_DELIVERY_ENGINE', undefined);
      }
      if (env.XIESHU_COMMUNICATION_HOME !== undefined &&
          env.XIESHU_COMMUNICATION_HOME !== readUnitSetting(contents, 'XIESHU_COMMUNICATION_HOME')) {
        updated = withUnitSetting(updated, owner, 'XIESHU_COMMUNICATION_HOME', env.XIESHU_COMMUNICATION_HOME);
      }
      return updated !== contents || !running.has(state) || waitingToRestart
        ? withUnitSupervision(updated, owner) : updated;
    };
    if (amend(existing) !== existing) {
      if (running.has(state)) {
        // Re-read after stop: the service can finish its own supervision upgrade
        // just before stopping. Apply any remaining changes to that version.
        await ctl(['stop', '--', unit]);
        state = 'inactive';
        if (await ownedFile(target, owner) === null) {
          await ctl(['daemon-reload']);
          return receipt((await observe({target, afterStart: true})).state ?? 'inactive');
        }
      }
      await updateOwnedUnit(target, owner, amend);
    }
    // This also finishes an upgrade interrupted between the atomic rename and the service-manager reload.
    if (!running.has(state) || (waitingToRestart && observed.needsReload)) await ctl(['daemon-reload']);
  }
  if (running.has(state)) return receipt(state);
  if (!existing) {
    target = filename;
    const starter = reservation?.intakeRequest ? reservation.intakeRequest.startupContinuation?.starter
      : env.XIESHU_MANUAL_CONTINUATION === '1' ? null : await locateStarter(repository);
    const callerSession = env.ORCA_AGENT_SESSION_ID;
    const settings = {
      ...Object.fromEntries(forwardedSettings.filter(key => env[key] !== undefined).map(key => [key, env[key]])),
      ...proxySettings(env),
      // 保留原启动者记录。后台派工的 Orca 调用身份由协调终端提供。
      ...(sessionIdFormat.test(callerSession ?? '') && {ORCA_AGENT_SESSION_ID: callerSession}),
      TEMPORAL_ADDRESS: address, XIESHU_PROJECT_STATE: registry, XIESHU_STATE_DIR: stateRoot,
      XIESHU_ISSUE_CONTROLLER_STARTER: JSON.stringify(starter ?? null),
    };
    unitContents = await installOnce(filename, owner, unitContent({owner, workflowId, issue, unit, root, profile, env: settings}));
  }
  if (state === 'failed') await ctl(['reset-failed', '--', unit]);
  try {
    await ctl(['enable', '--now', '--', target]);
  } catch (error) {
    const {state} = await observe({target});
    if (running.has(state)) return receipt(state);
    throw new Error('工单控制服务启动回执待核对，请查看用户日志：' + unit, {cause: error});
  }
  const {state: started} = await observe({target, afterStart: true});
  if (running.has(started) || started === 'inactive' || started === null) return receipt(started ?? 'inactive');
  throw new Error('工单控制服务未就绪，请查看用户日志：' + unit);
}
