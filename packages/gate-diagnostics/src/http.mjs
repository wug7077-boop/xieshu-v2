import { readFile } from 'node:fs/promises';
import { entries, readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';

export const mount = entries['gate-diagnostics'].href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['gate-diagnostics.js', ['gate-diagnostics.js', 'text/javascript']],
  ['gate-diagnostics.css', ['gate-diagnostics.css', 'text/css']],
]);

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw Object.assign(new Error('诊断请求过大'), {status: 413});
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 3) {
      throw new Error('请求格式错误');
    }
    return body;
  } catch {
    throw Object.assign(new Error('诊断请求需要 JSON'), {status: 400});
  }
}

export function createHandler(origin, controller, navigation) {
  const host = new URL(origin).host;
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    const send = (status, type, body) => {
      res.writeHead(status, {'Content-Type': type + '; charset=utf-8'});
      res.end(body);
    };
    const json = (status, body) => send(status, 'application/json', JSON.stringify(body));
    const read = req.method === 'GET' || req.method === 'HEAD';
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
        return json(403, {error: '请从本机工作台地址访问'});
      }
      const {pathname, search, searchParams} = new URL(req.url, origin);
      if (pathname !== mount && !pathname.startsWith(mount + '/')) return json(404, {error: '路径不存在'});
      const route = pathname.slice(mount.length + 1);
      if (!['api/catalog', 'api/projects', 'api/worktrees', 'api/health', 'api/smoke'].includes(route)) {
        if (!read) {
          res.setHeader('Allow', 'GET, HEAD');
          return json(405, {error: '此入口仅供读取'});
        }
        if (pathname === mount) {
          res.writeHead(308, {location: mount + '/' + search});
          return res.end();
        }
        if (route === 'shell.css') return send(200, 'text/css', await readShellCss());
        const asset = assets.get(route);
        if (!asset) return json(404, {error: '路径不存在'});
        const [file, type] = asset;
        const content = await readFile(new URL('../client/' + file, import.meta.url), 'utf8');
        return send(200, type, type === 'text/html' ? withNavigation(content, navigation()) : content);
      }
      const readOnly = ['api/catalog', 'api/projects', 'api/worktrees'].includes(route);
      if (readOnly && !read) {
        res.setHeader('Allow', 'GET, HEAD');
        return json(405, {error: '此入口仅供读取'});
      }
      if (route === 'api/smoke' && req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return json(405, {error: '此入口需要 POST'});
      }
      if (route === 'api/health' && !read && req.method !== 'POST') {
        res.setHeader('Allow', 'GET, HEAD, POST');
        return json(405, {error: '此入口只接受 GET、HEAD 或 POST'});
      }
      if (search && [...searchParams.keys()].some(key => !['repository', 'identity'].includes(key))) {
        return json(400, {error: '不接受此查询参数'});
      }
      if (read) {
        const repository = searchParams.get('repository');
        return json(200, route === 'api/catalog' ? await controller.catalog()
          : route === 'api/projects' ? await controller.projects()
          : route === 'api/worktrees' ? await controller.worktrees(repository)
          : await controller.health(repository, searchParams.get('identity')));
      }
      if (req.headers.origin !== origin) return json(403, {error: '请从当前本机工作台操作'});
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return json(415, {error: '需要 JSON 请求'});
      const body = await readBody(req);
      const allowed = route === 'api/health' ? ['repository', 'identity'] : ['id'];
      if (Object.keys(body).some(key => !allowed.includes(key))) return json(400, {error: '诊断请求含未知字段'});
      return json(200, route === 'api/health'
        ? await controller.health(body.repository, body.identity)
        : await controller.smoke(body.id));
    } catch (error) {
      const status = [400, 403, 413, 503].includes(error.status) ? error.status : 500;
      return json(status, {error: status === 500 ? '读取门禁诊断失败' : error.message});
    }
  };
}
