import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  USER_ENTRIES,
  communicationError,
  normalizeSessionId,
  onlyFields,
  validThreadId,
} from '../domain/communication.mjs';

export const DEFAULT_COMMUNICATION_API = 'http://127.0.0.1:4330';
export const DEFAULT_COMMUNICATION_PORT = 4330;
const BODY_LIMIT = 65_536;
// 超限正文继续读到这个上限，保证客户端能收到 413；再大直接断开。
const DRAIN_LIMIT = 1_048_576;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const notFound = () => communicationError(404, 'not-found', '接口路径不存在');
const methodNotAllowed = allow => communicationError(405, 'method-not-allowed', '接口不支持该请求方法', { allow });

function actorFrom(headers) {
  const role = headers['x-xieshu-role'];
  if (role === undefined) return null;
  if (role === 'agent') {
    if (headers['x-xieshu-session'] === undefined) {
      throw communicationError(400, 'session-required', '任务主会话的操作须携带会话 ID');
    }
    return { role, session: normalizeSessionId(headers['x-xieshu-session']) };
  }
  if (role === 'user') {
    if (!USER_ENTRIES.includes(headers['x-xieshu-entry'])) {
      throw communicationError(400, 'invalid-entry', '用户入口须为 workbench 或 main-agent');
    }
    return { role, entry: headers['x-xieshu-entry'] };
  }
  throw communicationError(400, 'invalid-role', '参与方身份须为 agent 或 user');
}

// 读完正文再答复：正文未读完就应答，内核会以连接重置收尾，客户端看不到错误码。
async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length <= BODY_LIMIT) chunks.push(chunk);
    else if (length > DRAIN_LIMIT) req.destroy();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), length };
}

async function readJson(req) {
  const json = req.headers['content-type']?.split(';')[0].trim() === 'application/json';
  const { text, length } = await readBody(req);
  if (!json) throw communicationError(415, 'json-required', '写入需要 JSON 请求');
  if (length > BODY_LIMIT) throw communicationError(413, 'body-too-large', '请求正文超出大小限制');
  try {
    return JSON.parse(text);
  } catch {
    throw communicationError(400, 'invalid-json', '请求正文不是有效的 JSON');
  }
}

// 读取可以不声明身份；声明了任务主会话身份时，由控制端核对该会话是否承接这条对话。
function optionalActor(headers) {
  return headers['x-xieshu-role'] === undefined ? null : actorFrom(headers);
}

function onlyQuery(query, allowed) {
  if (Object.keys(query).some(key => !allowed.includes(key)) || Object.values(query).some(value => value === '')) {
    throw communicationError(400, 'invalid-query', '接口不接受这些查询参数');
  }
}

function integerQuery(query, key, { min = 0 } = {}) {
  const value = query[key];
  if (value === undefined) return min;
  if (!/^\d{1,15}$/.test(value) || Number(value) < min) throw communicationError(400, 'invalid-sequence', `${key} 须为不小于 ${min} 的整数`);
  return Number(value);
}

// 沟通接口独立于工作台宿主运行，只监听本机回环地址。参与方身份由本机调用方在请求头声明。
export function createCommunicationServer(service) {
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    try {
      // 浏览器只能经工作台的同源代理接入：带 Origin 或改写 Host 的请求一律拒绝。
      if (req.headers.origin !== undefined) {
        throw communicationError(403, 'origin-rejected', '请从本机工作台的任务对话页面办理');
      }
      let host;
      try { host = new URL('http://' + req.headers.host); } catch { host = null; }
      const port = req.socket.localPort;
      if (!host || !LOOPBACK_HOSTS.includes(host.hostname) || host.port !== String(port)) {
        throw communicationError(403, 'host-rejected', '请求须使用控制端的本机回环地址');
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      const query = Object.fromEntries(url.searchParams);
      const [version, resource, threadId, sub, requestId, tail] = url.pathname.slice(1).split('/');
      const read = method === 'GET';
      if (version !== 'v1') throw notFound();

      if (resource === 'service' && threadId === undefined) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, []);
        return send(200, await service.service());
      }
      if (resource !== 'threads') throw notFound();
      if (threadId === undefined) {
        if (read) {
          onlyQuery(query, ['repository', 'session']);
          return send(200, { threads: await service.threads({ repository: query.repository, session: query.session }, optionalActor(req.headers)) });
        }
        if (method !== 'POST') throw methodNotAllowed('GET, HEAD, POST');
        return send(200, await service.bind(onlyFields(await readJson(req), ['repository', 'issue', 'task', 'session'], '绑定')));
      }
      if (!validThreadId(threadId)) throw notFound();
      if (sub === undefined) {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, []);
        return send(200, await service.view(threadId, optionalActor(req.headers)));
      }
      if (sub === 'events') {
        if (!read) throw methodNotAllowed('GET, HEAD');
        onlyQuery(query, ['after']);
        return send(200, await service.events(threadId, { after: integerQuery(query, 'after') }, optionalActor(req.headers)));
      }

      // 线程内的写操作：messages、input-requests、read-position 在 sub 结束，answer 与 close 再带请求 ID。
      const leaf = { messages: 'POST', 'input-requests': 'POST', 'read-position': 'PUT' };
      const nested = { answer: 'PUT', close: 'POST' };
      let action;
      if (requestId === undefined) {
        if (!(sub in leaf) || tail !== undefined) throw notFound();
        action = sub;
      } else {
        if (sub !== 'input-requests' || !(tail in nested) || !REQUEST_ID.test(requestId)) throw notFound();
        action = tail;
      }
      const expected = requestId === undefined ? leaf[action] : nested[action];
      if (expected !== method) throw methodNotAllowed(expected);
      const actor = actorFrom(req.headers);
      const body = await readJson(req);
      if (action === 'messages') return send(200, await service.message(threadId, body, actor));
      if (action === 'input-requests') return send(200, await service.request(threadId, body, actor));
      if (action === 'answer') return send(200, await service.answer(threadId, requestId, body, actor));
      if (action === 'close') return send(200, await service.close(threadId, requestId, body, actor));
      if (!Number.isSafeInteger(body.sequence)) throw communicationError(400, 'invalid-sequence', '已读位置须为事件序号');
      return send(200, await service.confirmRead(threadId, body.sequence, actor));
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      if (status === 500) {
        console.error(error);
        return send(500, { error: '沟通接口处理失败', code: 'internal' });
      }
      const details = { ...error };
      delete details.status;
      if (status === 405) res.setHeader('Allow', error.allow);
      return send(status, { error: error.message, ...details });
    }
  });
}

export async function listenCommunication(service, { port = DEFAULT_COMMUNICATION_PORT, host = '127.0.0.1' } = {}) {
  if (!LOOPBACK_HOSTS.includes(host)) throw new Error('控制端沟通接口只监听本机回环地址');
  const server = createCommunicationServer(service);
  server.listen(port, host);
  await once(server, 'listening');
  return {
    server,
    url: `http://${host}:${server.address().port}`,
    close: () => new Promise(resolve => {
      server.close(() => resolve());
      server.closeIdleConnections();
    }),
  };
}

// 命令行与会话适配器共用的客户端。参与方身份只发往本机回环地址上的控制端。
export function communicationClient(api, { timeout = 15_000 } = {}) {
  const base = String(api).replace(/\/+$/, '');
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(base)) {
    throw new Error(`控制端沟通接口地址须为本机回环地址：${base}`);
  }
  async function call(method, pathname, { body, actor, query } = {}) {
    const search = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined)) : '';
    let response;
    try {
      response = await fetch(base + '/v1' + pathname + search, {
        method,
        signal: AbortSignal.timeout(timeout),
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(actor?.role === 'agent' ? { 'x-xieshu-role': 'agent', 'x-xieshu-session': actor.session } : {}),
          ...(actor?.role === 'user' ? { 'x-xieshu-role': 'user', 'x-xieshu-entry': actor.entry } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw communicationError(503, 'control-end-unavailable',
        `控制端沟通接口未启动或不可达（${base}）。请在可信控制树运行：npm run project -- communication serve`);
    }
    const { error, code, ...details } = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw communicationError(response.status, code ?? 'request-failed', error ?? '沟通接口请求失败', details);
    }
    return details;
  }
  const thread = id => `/threads/${id}`;
  return {
    service: () => call('GET', '/service'),
    threads: (query, actor) => call('GET', '/threads', { query, actor }),
    bind: body => call('POST', '/threads', { body }),
    view: (id, actor) => call('GET', thread(id), { actor }),
    events: (id, after, actor) =>
      call('GET', thread(id) + '/events', { query: after === undefined ? undefined : { after }, actor }),
    message: (id, body, actor) => call('POST', thread(id) + '/messages', { body, actor }),
    request: (id, body, actor) => call('POST', thread(id) + '/input-requests', { body, actor }),
    answer: (id, requestId, body, actor) => call('PUT', thread(id) + `/input-requests/${requestId}/answer`, { body, actor }),
    close: (id, requestId, body, actor) => call('POST', thread(id) + `/input-requests/${requestId}/close`, { body, actor }),
    confirmRead: (id, sequence, actor) => call('PUT', thread(id) + '/read-position', { body: { sequence }, actor }),
  };
}
