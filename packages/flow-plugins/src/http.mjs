import { readFile } from 'node:fs/promises';
import { entries, readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';
import { readCommand } from '@xieshu-v2/project-console/http';

export const mount = entries['flow-plugins'].href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['flow-plugins.js', ['flow-plugins.js', 'text/javascript']],
  ['flow-plugins.css', ['flow-plugins.css', 'text/css']],
  ['investigations', ['investigations.html', 'text/html']],
  ['investigations.js', ['investigations.js', 'text/javascript']],
  ['worktrees', ['worktrees.html', 'text/html']],
  ['worktrees.js', ['worktrees.js', 'text/javascript']],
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
      // 「调查详情」只读：批准只在任务对话的审批卡上办理，原批准接口明确拒绝。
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
      if (route === 'api/plugins') {
        const query = new URLSearchParams(search);
        const repositories = query.getAll('repository');
        if ([...query.keys()].some(key => key !== 'repository') || repositories.length > 1) {
          return json(400, { error: '流程插件接口仅接受一个 repository 参数' });
        }
        const repository = repositories[0];
        if (repository !== undefined && !repository) {
          return json(400, { error: '仓库须为 owner/repo' });
        }
        if (read) return json(200, await controller.list(repository));
        if (search) return json(400, { error: '更新插件时请在请求正文指定 repository' });
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'GET, HEAD, POST');
          return json(405, { error: '不支持该操作' });
        }
        const body = await readCommand(req, origin);
        return json(200, await controller.update(body, req.headers.origin));
      }
      if (route === 'api/repositories') {
        if (search) return json(400, { error: '仓库列表接口不接受查询参数' });
        if (!read) {
          res.setHeader('Allow', 'GET, HEAD');
          return json(405, { error: '此入口仅供读取' });
        }
        return json(200, { repositories: await controller.repositories() });
      }
      if (route === 'api/review-models') {
        if (!read) {
          res.setHeader('Allow', 'GET, HEAD');
          return json(405, { error: '此入口仅供读取' });
        }
        const query = new URLSearchParams(search);
        const repositories = query.getAll('repository');
        const agents = query.getAll('agent');
        if ([...query.keys()].some(key => !['repository', 'agent'].includes(key)) || repositories.length !== 1 || !repositories[0] || agents.length > 1) {
          return json(400, { error: '模型目录接口需要 repository 参数和可选 agent 参数' });
        }
        return json(200, await controller.reviewModels(repositories[0], agents[0]));
      }
      if (route === 'api/worktrees') {
        if (search) return json(400, { error: '工作树盘点接口不接受查询参数' });
        if (!read) {
          res.setHeader('Allow', 'GET, HEAD');
          return json(405, { error: '此入口仅供读取' });
        }
        return json(200, await controller.worktrees());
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
      const content = await readFile(new URL('../client/' + file, import.meta.url), 'utf8');
      return send(200, type, type === 'text/html' ? withNavigation(content, navigation()) : content);
    } catch (error) {
      const status = [400, 401, 403, 404, 409, 413, 415, 422, 502, 503].includes(error.status) ? error.status : 500;
      return json(status, {
        error: status === 500 ? '读取流程插件失败' : error.message,
        ...(error.operationKey !== undefined && { code: error.code, operationKey: error.operationKey }),
      });
    }
  };
}
