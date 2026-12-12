import { readFile } from 'node:fs/promises';
import { readCommand } from '@xieshu-v2/project-console/http';
import { entries, readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';

export const mount = entries.investigations.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['investigations.js', ['investigations.js', 'text/javascript']],
  ['investigations.css', ['investigations.css', 'text/css']],
]);

export function createHandler(origin, controller, navigation) {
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
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
        return json(403, { error: '请从本机工作台地址访问' });
      }
      const { pathname, search } = new URL(req.url, origin);
      if (pathname !== mount && !pathname.startsWith(mount + '/')) {
        return json(404, { error: '路径不存在' });
      }
      const route = pathname.slice(mount.length + 1);
      if (route === 'api/investigations/approve') {
        return json(403, { error: '调查详情只提供查询与回读，请在任务对话的审批卡上批准调查' });
      }
      const investigation = /^api\/investigations\/(list|review)$/.exec(route);
      if (investigation) {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(405, { error: '调查详情需要使用 POST' });
        }
        if (search) return json(400, { error: '调查详情接口不接受查询参数' });
        const body = await readCommand(req, origin);
        return json(200, await controller.investigation(investigation[1], body));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return json(405, { error: '此入口仅供读取' });
      }
      if (pathname === mount) {
        res.writeHead(308, { location: mount + '/' + search });
        return res.end();
      }
      if (route === 'api/channel' || route === 'api/repositories') {
        if (search) return json(400, { error: '此接口不接受查询参数' });
        if (route === 'api/channel') return json(200, await controller.channel());
        return json(200, { repositories: await controller.repositories() });
      }
      if (route === 'shell.css') return send(200, 'text/css', await readShellCss());
      const asset = assets.get(route);
      if (!asset) return json(404, { error: '路径不存在' });
      const [file, type] = asset;
      const content = await readFile(new URL('../client/' + file, import.meta.url), 'utf8');
      return send(200, type, type === 'text/html' ? withNavigation(content, navigation()) : content);
    } catch (error) {
      const status = [400, 403, 413, 415, 422, 503].includes(error.status) ? error.status : 500;
      return json(status, { error: status === 500 ? '读取调查详情失败' : error.message });
    }
  };
}
