import { readFile } from 'node:fs/promises';
import { entries, readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';

export const mount = entries.communication.href.slice(0, -1);
const DEFAULT_API = 'http://127.0.0.1:4330';
const BODY_LIMIT = 65_536;
// 超限正文继续读到这个上限，保证浏览器能收到 413；再大直接断开。
const DRAIN_LIMIT = 1_048_576;
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['communication.js', ['communication.js', 'text/javascript']],
  ['communication.css', ['communication.css', 'text/css']],
]);
// 页面只用到读进展、发消息、提交答复和批准调查；绑定、提问与撤回由任务主会话经命令行办理。
const routes = [
  ['GET', /^service$/],
  ['GET', /^threads$/],
  ['GET', /^threads\/[^/]+$/],
  ['GET', /^threads\/[^/]+\/events$/],
  ['POST', /^threads\/[^/]+\/messages$/],
  ['POST', /^threads\/[^/]+\/re-nudge$/],
  ['PUT', /^threads\/[^/]+\/input-requests\/[^/]+\/answer$/],
  // 批准后控制端沿原决定接续派发，按派发的时限等待它的回执。
  ['POST', /^threads\/[^/]+\/investigation-approvals$/, 195_000],
];

export function isControlEnd(api) {
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?\/?$/.test(api);
}

// 读完正文再答复：正文未读完就应答，内核会以连接重置收尾，浏览器看不到错误码。
async function readJson(req) {
  const json = req.headers['content-type']?.split(';')[0].trim() === 'application/json';
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length <= BODY_LIMIT) chunks.push(chunk);
    else if (length > DRAIN_LIMIT) req.destroy();
  }
  if (!json) throw Object.assign(new Error('需要 JSON 请求'), { status: 415 });
  if (length > BODY_LIMIT) throw Object.assign(new Error('消息超出大小限制'), { status: 413 });
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('消息格式错误'), { status: 400 });
  }
}

export function createControlPage(origin, {api = DEFAULT_API, credentialFile = process.env.XIESHU_WORKBENCH_CREDENTIAL} = {},
  navigation, {mount, assets, routes, client, label}) {
  const control = new URL(api);
  const host = new URL(origin).host;
  // 浏览器的身份一律换成工作台的用户入口再转给控制端，由控制端按当前管控模式核对是否受理。
  const forward = async (req, res, route, search, json) => {
    const allowed = routes.find(([, pattern]) => pattern.test(route));
    if (!allowed) return json(404, { error: '路径不存在' });
    const [method, , timeout = 10_000] = allowed;
    if ((req.method === 'HEAD' ? 'GET' : req.method) !== method) {
      res.setHeader('Allow', method);
      return json(405, { error: label + '接口不支持该请求方法' });
    }
    const write = method !== 'GET';
    if (write && req.headers.origin !== origin) return json(403,{error:'请从当前工作台操作'});
    let response;
    try {
      if (!credentialFile) return json(503,{error:'工作台机器凭据未配置'});
      const { token, api: boundApi } = JSON.parse(await readFile(credentialFile,'utf8'));
      if (new URL(boundApi).origin !== control.origin) return json(503,{error:'工作台凭据对应其他控制端'});
      response = await fetch(control.origin + '/v1/' + route + search, {
        method, redirect:'error',
        signal: AbortSignal.timeout(timeout),
        headers: { authorization:'Bearer ' + token, ...(write ? { 'content-type': 'application/json' } : {}) },
        body: write ? JSON.stringify(await readJson(req)) : undefined,
      });
    } catch (error) {
      if (error.status) throw error;
      return json(503, { error: '控制端沟通接口未启动或不可达。请在可信控制树运行：npm run project -- communication serve',
        code: 'control-end-unavailable' });
    }
    return json(response.status, await response.json().catch(() => ({ error: '控制端沟通接口返回了无法识别的内容', code: 'bad-response' })));
  };
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    const send = (status, type, body) => {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
      res.end(body);
    };
    const json = (status, body) => send(status, 'application/json', JSON.stringify(body));
    const read = req.method === 'GET' || req.method === 'HEAD';
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
        return json(403, { error: '请从本机工作台地址访问' });
      }
      const { pathname, search } = new URL(req.url, origin);
      if (pathname !== mount && !pathname.startsWith(mount + '/')) {
        return json(404, { error: '路径不存在' });
      }
      const route = pathname.slice(mount.length + 1);
      if (route.startsWith('api/')) return await forward(req, res, route.slice(4), search, json);
      if (!read) {
        res.setHeader('Allow', 'GET, HEAD');
        return json(405, { error: '此入口仅供读取' });
      }
      if (pathname === mount) {
        res.writeHead(308, { location: mount + '/' + search });
        return res.end();
      }
      if (route === 'shell.css') return send(200, 'text/css', await readShellCss());
      const asset = assets.get(route);
      if (!asset) return json(404, { error: '路径不存在' });
      const [file, type] = asset;
      const content = await readFile(new URL(file, client), 'utf8');
      return send(200, type, type === 'text/html' ? withNavigation(content, navigation()) : content);
    } catch (error) {
      const status = [400, 403, 413, 415, 503].includes(error.status) ? error.status : 500;
      return json(status, { error: status === 500 ? label + '暂不可用' : error.message });
    }
  };
}

export function createHandler(origin, config, navigation = () => []) {
  return createControlPage(origin, config, navigation,
    {mount, assets, routes, client: new URL('../client/', import.meta.url), label: '任务对话'});
}
