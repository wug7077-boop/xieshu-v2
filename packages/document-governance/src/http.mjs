import { readFile } from 'node:fs/promises';
import { readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';
import { readCommand } from '@xieshu-v2/project-console/http';

export const mount = '/xieshu/governance';
const files = new Map([
  ['', ['governance.html', 'text/html']],
  ['governance.js', ['governance.js', 'text/javascript']],
  ['governance.css', ['governance.css', 'text/css']],
]);
const rulesAsset = new URL('../client/governance-rules.txt', import.meta.url);

export function createHandler(origin, controller, navigation) {
  const host = new URL(origin).host;
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
        return json(403, { error: '请从本机工作台地址访问' });
      const { pathname, search, searchParams } = new URL(req.url, origin);
      const route = pathname.slice(mount.length + 1);
      if (req.method === 'POST' && route === 'api/governance-dispatch')
        return json(200, await controller.dispatch(await readCommand(req, origin)));
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', route === 'api/governance-dispatch' ? 'GET, HEAD, POST' : 'GET, HEAD');
        return json(405, { error: '不支持该操作' });
      }
      if (pathname === mount) {
        res.writeHead(308, { location: mount + '/' + search });
        return res.end();
      }
      const repo = searchParams.get('repository');
      if (route === 'api/projects') return json(200, await controller.list());
      if (route === 'api/governance') return json(200, await controller.inspect(repo));
      if (route === 'api/governance-dispatch')
        return json(200, await controller.progress(repo, searchParams.get('planId')));
      res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
      if (route === 'shell.css') {
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        return res.end(await readShellCss());
      }
      const asset = files.get(route);
      if (!asset) return json(404, { error: '路径不存在' });
      const body = await readFile(new URL('../client/' + asset[0], import.meta.url), 'utf8');
      res.setHeader('Content-Type', asset[1] + '; charset=utf-8');
      if (route !== '') return res.end(body);
      const rules = (await readFile(rulesAsset, 'utf8')).trimEnd();
      const tree = /^```text\n([\s\S]+?)^```$/m.exec(rules)[1];
      const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      const page = body.replace('<!-- governance-overview-tree -->', () => escapeHtml(tree))
        .replace('<!-- governance-shared-rules -->', () => escapeHtml(rules));
      return res.end(withNavigation(page, navigation()));
    } catch (error) {
      const status = [400, 403, 410, 413, 415, 422, 503].includes(error.status) ? error.status : 500;
      json(status, { error: status === 500 ? '读取文档治理失败' : error.message });
    }
  };
}
