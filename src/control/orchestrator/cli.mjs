import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { machineCredential } from '../communication-access.mjs';
import { DEFAULT_COMMUNICATION_API, DEFAULT_COMMUNICATION_PORT } from '../communication-http.mjs';
import { installDaemonSystemdUnit, renderDaemonSystemdUnit, startXieshuDaemon } from './daemon.mjs';

export const ORCHESTRATOR_CLI_USAGE = `编排与常驻守护进程命令
  xieshu daemon [--host 127.0.0.1] [--port 4330] [--no-wake]
  xieshu daemon-unit [--print | --install] [--host 127.0.0.1] [--port 4330]
  xieshu run list [--status <状态>] [--repository <owner/repo>] [--root-only] [--api <URL>]
  xieshu run start <flowType> <输入.json|-> [--repository <owner/repo>] [--ref <externalRef>] [--api <URL>]
  xieshu run show <runId> [--api <URL>]
  xieshu run cancel <runId> [--reason <原因>] [--api <URL>]
  xieshu run resolve <waitId> <裁决.json|-> [--api <URL>]
  xieshu run locks [--prefix <前缀>] [--api <URL>]
  xieshu task <工单号> [--api <URL>]`;

async function readJsonArg(source) {
  let raw;
  if (source === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks).toString('utf8');
  } else if (source.trim().startsWith('{')) {
    raw = source;
  } else {
    raw = readFileSync(source, 'utf8');
  }
  return JSON.parse(raw);
}

function parsePort(value, fallback = DEFAULT_COMMUNICATION_PORT) {
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('端口须为 0 到 65535 的整数');
  }
  return port;
}

export async function daemonRequest(pathname, { method = 'GET', body, api, env = process.env, fetchImpl = fetch } = {}) {
  const credential = env.XIESHU_OPERATOR_CREDENTIAL
    ? JSON.parse(readFileSync(env.XIESHU_OPERATOR_CREDENTIAL, 'utf8'))
    : machineCredential('operator', undefined, env);
  const baseApi = (api || env.XIESHU_DAEMON_API || env.XIESHU_COMMUNICATION_API || credential?.api || DEFAULT_COMMUNICATION_API).replace(/\/$/, '');
  if (!credential?.token) {
    throw new Error('缺少 operator 机器凭据，请先运行 npm run project -- communication grant global --role operator');
  }
  const url = `${baseApi}${pathname.startsWith('/') ? pathname : '/' + pathname}`;
  const res = await fetchImpl(url, {
    method,
    headers: {
      authorization: `Bearer ${credential.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) {
    throw new Error(data.error ?? `xieshu-daemon 返回 HTTP ${res.status}`);
  }
  return data;
}

export async function runDaemonCommand(args, { env = process.env } = {}) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      host: { type: 'string', default: env.XIESHU_DAEMON_HOST || '127.0.0.1' },
      port: { type: 'string', default: env.XIESHU_DAEMON_PORT || String(DEFAULT_COMMUNICATION_PORT) },
      'no-wake': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(ORCHESTRATOR_CLI_USAGE);
    return undefined;
  }
  const daemon = await startXieshuDaemon({
    host: values.host,
    port: parsePort(values.port),
    startScheduler: true,
    startWakeLoop: !values['no-wake'],
  });
  console.log(JSON.stringify({
    status: 'running',
    url: daemon.url,
    pid: process.pid,
    flows: daemon.orchestrator.listFlows(),
  }));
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
  return undefined;
}

export async function runDaemonUnitCommand(args, { env = process.env } = {}) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      print: { type: 'boolean', default: false },
      install: { type: 'boolean', default: false },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: String(DEFAULT_COMMUNICATION_PORT) },
      registry: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(ORCHESTRATOR_CLI_USAGE);
    return undefined;
  }
  const options = {
    host: values.host,
    port: parsePort(values.port),
    ...(values.registry && { registry: values.registry }),
  };
  if (values.install) {
    const receipt = await installDaemonSystemdUnit(options, { env });
    console.log(JSON.stringify(receipt, null, 2));
    return receipt;
  }
  const unit = renderDaemonSystemdUnit(options);
  console.log(unit);
  return unit;
}

export async function runOrchestratorSubcommand(args, { defaultRepository, env = process.env, fetchImpl = fetch } = {}) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: 'string' },
      repository: { type: 'string' },
      ref: { type: 'string' },
      reason: { type: 'string' },
      prefix: { type: 'string' },
      'root-only': { type: 'boolean', default: false },
      api: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help || positionals.length === 0) {
    console.log(ORCHESTRATOR_CLI_USAGE);
    return undefined;
  }
  const [sub, ...rest] = positionals;
  const reqOpts = { api: values.api, env, fetchImpl };

  if (sub === 'list') {
    const qs = new URLSearchParams();
    if (values.status) qs.set('status', values.status);
    if (values.repository) qs.set('repository', values.repository);
    if (values['root-only']) qs.set('rootOnly', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const data = await daemonRequest(`/api/runs${suffix}`, reqOpts);
    console.log(JSON.stringify(data, null, 2));
    return data;
  }

  if (sub === 'start') {
    const [flowType, inputArg] = rest;
    if (!flowType) throw new Error('请指定 flowType，例如：xieshu run start single-pr-delivery input.json');
    const payload = inputArg ? await readJsonArg(inputArg) : {};
    const repository = values.repository ?? payload.repository ?? (defaultRepository ? await defaultRepository() : null);
    if (!repository) throw new Error('请通过 --repository 或输入 JSON 提供 repository');
    const body = {
      flowType,
      repository,
      externalRef: values.ref ?? payload.externalRef ?? null,
      threadId: payload.threadId ?? null,
      parentRunId: payload.parentRunId ?? null,
      configSnapshot: payload.configSnapshot ?? {},
      input: payload.input ?? payload,
      ...(payload.runId && { runId: payload.runId }),
    };
    const data = await daemonRequest('/api/runs', { ...reqOpts, method: 'POST', body });
    console.log(JSON.stringify(data, null, 2));
    return data;
  }

  if (sub === 'show') {
    const [runId] = rest;
    if (!runId) throw new Error('请提供 runId：xieshu run show <runId>');
    const data = await daemonRequest(`/api/runs/${encodeURIComponent(runId)}`, reqOpts);
    console.log(JSON.stringify(data, null, 2));
    return data;
  }

  if (sub === 'cancel') {
    const [runId] = rest;
    if (!runId) throw new Error('请提供 runId：xieshu run cancel <runId>');
    const data = await daemonRequest(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      ...reqOpts,
      method: 'POST',
      body: { reason: values.reason ?? 'cancelled-via-cli' },
    });
    console.log(JSON.stringify(data, null, 2));
    return data;
  }

  if (sub === 'resolve') {
    const [waitId, jsonArg] = rest;
    if (!waitId || !jsonArg) throw new Error('请提供 waitId 和裁决 JSON：xieshu run resolve <waitId> <json|->');
    const body = await readJsonArg(jsonArg);
    const data = await daemonRequest(`/api/waits/${encodeURIComponent(waitId)}/resolve`, {
      ...reqOpts,
      method: 'POST',
      body,
    });
    console.log(JSON.stringify(data, null, 2));
    return data;
  }

  if (sub === 'locks') {
    const qs = values.prefix ? `?prefix=${encodeURIComponent(values.prefix)}` : '';
    const data = await daemonRequest(`/api/locks${qs}`, reqOpts);
    console.log(JSON.stringify(data, null, 2));
    return data;
  }

  throw new Error(ORCHESTRATOR_CLI_USAGE);
}

export async function submitIssueTaskToDaemon({ repository, issue, cwd, api, env = process.env, fetchImpl = fetch }) {
  const num = Number(issue);
  const data = await daemonRequest('/api/runs', {
    api,
    env,
    fetchImpl,
    method: 'POST',
    body: {
      flowType: 'single-pr-delivery',
      repository,
      externalRef: `issue:${num}`,
      input: {
        issue: num,
        title: `Issue #${num}`,
        cwd,
      },
    },
  });
  return data;
}
