import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../../agents/native-orca.mjs';
import { communicationService } from '../communication.mjs';
import { DEFAULT_COMMUNICATION_PORT, listenCommunication } from '../communication-http.mjs';
import { openProjectStore, projectStorePath } from '../project-store.mjs';
import { wakeGateway } from '../wake-gateway.mjs';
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
 * - Slim wake gateway + 4330 HTTP/SSE API
 */
export async function startXieshuDaemon({
  filename,
  host = '127.0.0.1',
  port = DEFAULT_COMMUNICATION_PORT,
  adapters = {},
  extraFlows = [],
  pollIntervalMs = 2_000,
  wakeIntervalMs = 3_500,
  startScheduler = true,
  startWakeLoop = false,
  transport,
} = {}) {
  const storePath = filename ?? await projectStorePath();
  const store = openProjectStore(storePath);
  const orchestrator = createDefaultOrchestrator({
    store: store.orchestrator,
    adapters,
    extraFlows,
    pollIntervalMs,
  });
  const service = communicationService(store);
  const gateway = wakeGateway(store, storePath, { ...(transport && { transport }) });
  const server = await listenCommunication(service, {
    host,
    port,
    wakeGateway: gateway,
    orchestratorRoute: createOrchestratorRoute({ orchestrator, store: store.orchestrator }),
  });

  if (startScheduler) orchestrator.start();
  let wakeTimer = null;
  if (startWakeLoop) {
    wakeTimer = setInterval(() => { gateway.poll().catch(() => {}); }, wakeIntervalMs);
    wakeTimer.unref?.();
  }

  return {
    url: server.url,
    store,
    orchestrator,
    gateway,
    async close() {
      if (wakeTimer) { clearInterval(wakeTimer); wakeTimer = null; }
      await orchestrator.stop();
      await server.close();
      store.close();
    },
  };
}
