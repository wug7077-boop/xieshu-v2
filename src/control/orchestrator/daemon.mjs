import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../../agents/native-orca.mjs';
import { agentCatalog, listAgentProfiles, listRoleAgentModels } from '../agent-profiles.mjs';
import { codeGovernanceControl } from '../code-governance.mjs';
import { communicationService } from '../communication.mjs';
import { servePlanning } from '../planning-http.mjs';
import { planningService } from '../planning.mjs';
import { DEFAULT_COMMUNICATION_PORT, listenCommunication } from '../communication-http.mjs';
import { issueDelegationReadback } from '../issue-delegation.mjs';
import { readIssueMerge } from '../issue-merge-readback.mjs';
import { issueObserver } from '../issue-observer.mjs';
import { openProjectStore, projectStorePath } from '../project-store.mjs';
import { wakeGateway } from '../wake-gateway.mjs';
import { workbenchCommands } from '../workbench-commands.mjs';
import { managedGitHub } from './adapters/managed-github.mjs';
import { managedOrca } from './adapters/managed-orca.mjs';
import { createDefaultOrchestrator, createOrchestratorRoute } from './index.mjs';

const defaultRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Render the single static systemd user unit for xieshu-daemon.
 * Replaces 499 lines of dynamic per-issue unit signing / cgroup verification / self-destruction.
 */
export function renderDaemonSystemdUnit({
  root = defaultRoot,
  nodePath = process.execPath,
  registry,
  host = '127.0.0.1',
  port = DEFAULT_COMMUNICATION_PORT,
  extraEnv = {},
} = {}) {
  const quote = value => '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"';
  const env = {
    XIESHU_DAEMON_HOST: host,
    XIESHU_DAEMON_PORT: String(port),
    ...(registry && { XIESHU_PROJECT_STATE: registry }),
    ...extraEnv,
  };
  return [
    '[Unit]',
    'Description=Xieshu Daemon (Micro-Orchestrator + 4330 Communication Bus)',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    ...Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`),
    `ExecStart=${quote(nodePath)} ${quote(path.join(root, 'bin/xieshu.mjs'))} daemon --port ${port}`,
    'Restart=on-failure',
    'RestartSec=5s',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export async function installDaemonSystemdUnit(options = {}, { run = command, env = process.env } = {}) {
  const unitName = 'xieshu-daemon.service';
  const unitDir = path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'systemd', 'user');
  const filename = path.join(unitDir, unitName);
  const content = renderDaemonSystemdUnit(options);
  await mkdir(unitDir, { recursive: true, mode: 0o700 });
  await writeFile(filename, content, { mode: 0o600 });
  await run('systemctl', ['--user', 'daemon-reload'], options.root ?? defaultRoot, { timeout: 15_000 });
  await run('systemctl', ['--user', 'enable', '--now', unitName], options.root ?? defaultRoot, { timeout: 15_000 });
  return { unit: unitName, filename };
}

/**
 * Start the unified single-process xieshu-daemon:
 * - Single SQLite connection (registry + 7 micro-orchestrator kernel tables)
 * - Async concurrent micro-orchestrator scheduler
 * - Full 4330 control plane (communication, code-governance, config, agent-profiles, delegations, observer)
 * - Slim wake gateway + unified /api/runs + /api/events SSE API
 */
export async function startXieshuDaemon({
  filename,
  host = '127.0.0.1',
  port = DEFAULT_COMMUNICATION_PORT,
  adapters,
  hostServices,
  extraFlows = [],
  pollIntervalMs = 2_000,
  wakeIntervalMs = 3_500,
  claimTimeoutMs,
  startScheduler = true,
  qualityPollMs,
  startWakeLoop = false,
  initializeSender = startWakeLoop,
  transport,
} = {}) {
  if (claimTimeoutMs !== undefined && (!/^\d{1,15}$/.test(claimTimeoutMs) || Number(claimTimeoutMs) === 0)) {
    throw new Error('唤醒认领时限（毫秒）须为正整数');
  }
  const storePath = filename ?? await projectStorePath();
  const store = openProjectStore(storePath);
  const observer = issueObserver(store, { statePath: storePath });
  const services = adapters ?? { orca: managedOrca(store, hostServices), github: managedGitHub(store, hostServices) };
  const orchestrator = createDefaultOrchestrator({
    store: store.orchestrator,
    adapters: services,
    extraFlows,
    pollIntervalMs,
  });
  const service = communicationService(store, { storePath, observer, readMerge: readIssueMerge, kernelDecisions: true });
  let server = null;
  // 嵌入调用方未提供发布适配器时，不能把测试库的未完成操作交给本机 gh。
  const planning = planningService(store,service,{api:()=>server.url,
    publicationRemote:adapters==null?undefined:adapters.publication??null});
  const gateway = wakeGateway(store, storePath, {
    api: () => server?.url,
    claimTimeoutMs: claimTimeoutMs === undefined ? undefined : Number(claimTimeoutMs),
    refreshMergedDelivery: service.refreshMergedDelivery,
    collectWakeReports: service.collectWakeReports,
    recordWakeOverdue: service.recordWakeOverdue,
    ...(transport && { transport }),
  });

  let waking = null;
  let wakeQueued = false;
  let closed = false;
  const triggerWakePoll = () => {
    if (closed || !startWakeLoop) return;
    if (waking) { wakeQueued = true; return; }
    wakeQueued = false;
    waking = gateway.poll()
      .catch(error => console.error('任务唤醒核对失败', error.message))
      .finally(() => {
        waking = null;
        if (wakeQueued && !closed) triggerWakePoll();
      });
  };

  try {
    if (initializeSender) await gateway.initializeSender();
    server = await listenCommunication(service, {
      host,
      port,
      wakeGateway: gateway,
      onWakeQueued: triggerWakePoll,
      planningRoute: options => servePlanning({...options,planning}),
      workbenchCommands: workbenchCommands(store),
      delegations: {read: (id, actor) => issueDelegationReadback(store, id, actor)},
      codeGovernance: codeGovernanceControl(store),
      orchestratorRoute: createOrchestratorRoute({ orchestrator, store: store.orchestrator,
        verifyQuality: async runId => {
          const { verifyDispatch } = await import('../quality-worker.mjs');
          return verifyDispatch(storePath,runId);
        } }),
      agentProfiles: {
        catalog: query => agentCatalog({ ...query, store }),
        models: query => listRoleAgentModels({ ...query, store }),
        profiles: query => listAgentProfiles({ ...query, store }),
      },
    });
  } catch (error) {
    await orchestrator.stop();
    await observer.close();
    store.close();
    throw error;
  }

  // Keep the control CLI independent of the optional quality worker at boot.
  let patrol;
  if (startScheduler) {
    try {
      const { daemonPatrol } = await import('../quality-patrol.mjs');
      patrol = await daemonPatrol(storePath, qualityPollMs);
    } catch {
      console.error('常驻巡检未加载，请检查本机协枢安装和登记库');
    }
  }
  let cleanup, cleanupTimer;
  if (startScheduler) {
    orchestrator.start();
    planning.recoverPublications();
    if (services.orca?.collectReviewTrees) {
      const sweep = () => {
        if (!closed && !cleanup) cleanup = services.orca.collectReviewTrees()
          .catch(() => console.error('审查树清理待核对'))
          .finally(() => {cleanup = null;});
      };
      cleanupTimer = setInterval(sweep, 60_000);
      cleanupTimer.unref();
      sweep();
    }
  }
  let wakeTimer = null;
  if (startWakeLoop) {
    triggerWakePoll();
    wakeTimer = setInterval(triggerWakePoll, wakeIntervalMs);
    wakeTimer.unref?.();
  }

  return {
    url: server.url,
    store,
    orchestrator,
    gateway,
    async close() {
      closed = true;
      wakeQueued = false;
      if (wakeTimer) { clearInterval(wakeTimer); wakeTimer = null; }
      clearInterval(cleanupTimer);
      await Promise.all([orchestrator.stop(), patrol?.close(), cleanup]);
      await server.close();
      await planning.close();
      await waking;
      await observer.close();
      store.close();
    },
  };
}

export async function waitForDaemonShutdown(daemon) {
  await new Promise(resolve => {
    const shutdown = () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  await daemon.close();
}
