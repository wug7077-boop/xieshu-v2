import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const DEFAULT_API = 'http://127.0.0.1:4330';

export function isControlEnd(api) {
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?\/?$/.test(api);
}

async function readCredential(credentialFile, controlOrigin) {
  if (!credentialFile) throw Object.assign(new Error('工作台机器凭据未配置'), { status: 503 });
  const { token, api } = JSON.parse(await readFile(credentialFile, 'utf8'));
  if (new URL(api).origin !== controlOrigin) {
    throw Object.assign(new Error('工作台凭据对应其他控制端'), { status: 503 });
  }
  return token;
}

export function createDaemonProxy({
  origin, api = DEFAULT_API, credentialFile = process.env.XIESHU_WORKBENCH_CREDENTIAL, routes, label, signal: lifecycle,
}) {
  if (!isControlEnd(api)) throw new Error('控制端沟通接口地址须为本机回环地址');
  const controlOrigin = new URL(api).origin;

  // 浏览器的身份一律换成工作台的用户入口再转给控制端，由控制端按当前管控模式核对是否受理。
  return async ({ route, search = '', method, origin: requestOrigin, readJson }) => {
    const matches = routes.filter(([, pattern]) => typeof pattern === 'string' ? pattern === route : pattern.test(route));
    if (!matches.length) return { status: 404, body: { error: '路径不存在' } };
    const allowed = matches.find(([verb]) => verb === (method === 'HEAD' ? 'GET' : method));
    if (!allowed) {
      return { status: 405, allow: matches.map(([verb]) => verb).join(', '), body: { error: label + '接口不支持该请求方法' } };
    }
    const [allowedMethod, , timeout = 10_000] = allowed;
    const write = allowedMethod !== 'GET';
    if (write && (!requestOrigin || requestOrigin !== origin)) {
      return { status: 403, body: { error: '请从当前工作台操作' } };
    }

    let deadline;
    try {
      let token;
      try {
        token = await readCredential(credentialFile, controlOrigin);
      } catch (error) {
        if (error.status === 503) return { status: 503, body: { error: error.message } };
        throw error;
      }
      const payload = write ? JSON.stringify(await readJson()) : undefined;
      deadline = AbortSignal.timeout(timeout);
      const signal = lifecycle ? AbortSignal.any([lifecycle, deadline]) : deadline;
      const response = await fetch(controlOrigin + '/v1/' + route + search, {
        method: allowedMethod, redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + token, ...(write ? { 'content-type': 'application/json' } : {}) },
        body: payload,
      });
      try {
        return { status: response.status, body: await response.json() };
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return { status: response.ok ? 502 : response.status, body: {
          error: '控制端沟通接口返回了无法识别的内容', code: 'bad-response',
        } };
      }
    } catch (error) {
      if (error.status) throw error;
      if (write && deadline?.aborted) return { status: 503, body: {
        error: '控制端响应超时，请核对原操作回执', code: 'control-end-timeout',
      } };
      return { status: 503, body: {
        error: '控制端沟通接口未启动或不可达。请在可信控制树运行：xieshu daemon',
        code: 'control-end-unavailable',
      } };
    }
  };
}

export function createDaemonEventProxy({
  activity = false, planning = false, api = DEFAULT_API, credentialFile = process.env.XIESHU_WORKBENCH_CREDENTIAL, signal: lifecycle,
}) {
  if (!isControlEnd(api)) throw new Error('控制端沟通接口地址须为本机回环地址');
  const controlOrigin = new URL(api).origin;
  return async (req, res, search) => {
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    const connection = new AbortController();
    const disconnect = () => connection.abort();
    res.once('close', disconnect);
    const timer = setTimeout(disconnect, 10_000);
    function unavailable() {
      if (req.method === 'HEAD' || lifecycle?.aborted) return res.writeHead(503).end();
      // A non-200 EventSource response is terminal. A short stream keeps native
      // reconnection and Last-Event-ID intact while the controller is unavailable.
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      return res.end('retry: 1500\n\n');
    }
    try {
      const token = await readCredential(credentialFile, controlOrigin);
      const signal = lifecycle ? AbortSignal.any([lifecycle, connection.signal]) : connection.signal;
      const headers = { authorization: 'Bearer ' + token };
      if (req.headers['last-event-id'] !== undefined) headers['last-event-id'] = req.headers['last-event-id'];
      let endpoint = activity ? '/v1/activity/stream' : '/v1/events';
      if (planning) {
        const id = new URLSearchParams(search).get('task');
        if (!/^[a-z0-9-]{1,128}$/.test(id ?? '')) return res.writeHead(400).end();
        endpoint = '/v1/planning/' + id + '/events';
        search = '';
      }
      const response = await fetch(controlOrigin + endpoint + search, {
        headers, signal, redirect: 'error', method: req.method,
      });
      clearTimeout(timer);
      if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel();
        return response.status >= 400 && response.status < 500
          ? res.writeHead(response.status).end() : unavailable();
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (req.method === 'HEAD') return res.end();
      res.flushHeaders();
      await pipeline(response.body, res, { signal });
    } catch {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else unavailable();
    } finally {
      clearTimeout(timer);
      res.off('close', disconnect);
    }
  };
}

// 静态写路由与命令行执行器生命周期独立；卸载时等待已经受理的 HTTP 回执。
export function createDaemonCommand(config, route) {
  const active = new Set();
  let accepting = true;
  async function submit(body, requestOrigin) {
    const { operationKey = randomUUID() } = body;
    if (!accepting) throw Object.assign(new Error('工作台正在停止'), { status: 503,
      code: 'control-end-unavailable', operationKey });
    let proxy;
    try {
      proxy = createDaemonProxy({ ...config, routes: [['POST', route]], label: route });
    } catch {
      throw Object.assign(new Error('控制端沟通接口地址须为有效的本机回环地址'), { status: 503,
        code: 'control-end-unavailable', operationKey });
    }
    const response = await proxy({ route, method: 'POST', origin: requestOrigin,
      readJson: () => ({ ...body, operationKey }) });
    if (response.status >= 400 || response.body?.code === 'bad-response') {
      throw Object.assign(new Error(response.body?.error ?? '控制端写操作失败'), {
        status: response.status >= 400 ? response.status : 502,
        code: response.body?.code ?? (response.status === 503 ? 'control-end-unavailable' : undefined),
        operationKey,
      });
    }
    return response.body;
  }
  return {
    run(body, requestOrigin) {
      const operation = submit(body, requestOrigin);
      active.add(operation);
      return operation.finally(() => active.delete(operation));
    },
    dispose() {
      accepting = false;
      return Promise.allSettled(active);
    },
  };
}
