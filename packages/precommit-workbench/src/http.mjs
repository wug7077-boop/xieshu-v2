import { readFile } from 'node:fs/promises';
import { entries, readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';

export const mount = entries.precommit.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['precommit.js', ['precommit.js', 'text/javascript']],
  ['precommit.css', ['precommit.css', 'text/css']],
  ['gate-rules.js', ['gate-rules.js', 'text/javascript']],
  ['gate-location.js', ['gate-location.js', 'text/javascript']],
]);

const gateQueries = {
  'api/gate-context': ['context', ['repository']],
  'api/gate-deliveries': ['deliveries', ['repository']],
  'api/gate-run': ['delivery', ['repository', 'workflowId', 'runId']],
  'api/gate-trees': ['trees', ['repository']],
  'api/git-hooks': ['gitHooks', ['repository']],
};

async function readBody(req, limit = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('提交前检查请求过大'), {status: 413});
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('提交前检查请求需要 JSON'), {status: 400}); }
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
    // 写入只接受当前页面发出的同源 JSON 请求；已答复拒绝时返回 true，调用方不得继续执行写入。
    const sameOriginJson = () => {
      if (req.headers.origin !== origin) {
        json(403, {error: '请从当前本机工作台操作'});
        return true;
      }
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        json(415, {error: '需要 JSON 请求'});
        return true;
      }
      return false;
    };

    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
        return json(403, {error: '请从本机工作台地址访问'});
      }
      const {pathname, search, searchParams} = new URL(req.url, origin);
      if (pathname !== mount && !pathname.startsWith(mount + '/')) {
        return json(404, {error: '路径不存在'});
      }
      const route = pathname.slice(mount.length + 1);
      if (route === 'api/projects' && read && !search) return json(200, await controller.projects());
      if (read && Object.hasOwn(gateQueries, route)) {
        const [method, keys] = gateQueries[route];
        if (searchParams.size !== keys.length || !keys.every(key => searchParams.has(key))) {
          return json(400, {error: '门禁查询参数与当前选择不符'});
        }
        return json(200, await controller[method](...keys.map(key => searchParams.get(key))));
      }
      if (route === 'api/git-hooks') {
        if (search) return json(400, {error: '项目级 Git 钩子操作不接受查询参数'});
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(405, {error: '项目级 Git 钩子操作需要显式写入请求'});
        }
        if (sameOriginJson()) return;
        return json(200, await controller.changeGitHooks(await readBody(req)));
      }
      if (route === 'api/gate-allowlist') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(405, {error: '路径白名单需要显式写入请求'});
        }
        if (search) return json(400, {error: '路径白名单不接受查询参数'});
        if (sameOriginJson()) return;
        // 在原有 256 KiB 正文上为操作键预留空间。
        return json(200, await controller.allowlist(await readBody(req, 262_144 + 1024), req.headers.origin));
      }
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
    } catch (error) {
      const status = [400, 401, 403, 404, 409, 413, 415, 422, 502, 503].includes(error.status) ? error.status : 500;
      return json(status, {
        error: status === 500 ? '读取提交前检查失败' : error.message,
        ...(error.operationKey !== undefined && {code: error.code, operationKey: error.operationKey}),
      });
    }
  };
}
