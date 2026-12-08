import { readFile } from 'node:fs/promises';
import { readShellCss, withNavigation } from './navigation.mjs';

const BODY_LIMIT = 65_536;
// 超限正文继续读到这个上限，保证浏览器能收到 413；再大直接断开。
const DRAIN_LIMIT = 1_048_576;

export function registerLegacyPageRedirect(host, key, destination) {
  const origin = host.getOrigin();
  const authority = new URL(origin).host;
  return host.register({
    kind: 'exact',
    path: '/xieshu/flow-plugins/' + key,
    handler(req, res) {
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== origin)) {
        return res.writeHead(403).end();
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      }
      // URL.search can re-encode characters and drops a bare question mark.
      const queryStart = req.url.indexOf('?');
      const search = queryStart === -1 ? '' : req.url.slice(queryStart);
      return res.writeHead(307, { Location: destination + search }).end();
    },
  });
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

export function createControlPage({ origin, mount, assets, client, label, navigation, proxy, stream, renderHtml = withNavigation }) {
  const host = new URL(origin).host;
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
      if (route === 'api/events' && stream) return await stream(req, res, search);
      if (route.startsWith('api/')) {
        const { status, body, allow } = await proxy({
          route: route.slice(4), search, method: req.method,
          origin: req.headers.origin, readJson: () => readJson(req),
        });
        if (allow) res.setHeader('Allow', allow);
        return json(status, body);
      }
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
      return send(200, type, type === 'text/html' ? renderHtml(content, navigation()) : content);
    } catch (error) {
      const status = [400, 403, 413, 415, 503].includes(error.status) ? error.status : 500;
      return json(status, { error: status === 500 ? label + '暂不可用' : error.message });
    }
  };
}
