import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { readCommand } from '@xieshu-v2/project-console/http';
import { readFile } from 'node:fs/promises';
import { readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';

export const mount = '/xieshu/projects';
const oldPage = '/xieshu/experiments/projects';
const aliases = new Map([
  [oldPage, ''],
  [oldPage + '/', ''],
  [oldPage + '.js', 'projects.js'],
  [oldPage + '.css', 'projects.css'],
  ['/xieshu/experiments/api/projects', 'api/projects'],
]);
export const legacyPaths = [...aliases.keys()];
const hubs = {home: '事件流', issues: '工单管理', approvals: '待我处理'};
const files = new Map([
  ...Object.keys(hubs).map(key => [key, [key === 'issues' ? 'hub.html' : 'activity.html', 'text/html']]),
  ['system', ['projects.html', 'text/html']],
  ['activity.css', ['activity.css','text/css']],
  ...['workspace', 'hub', 'ui', 'overview', 'activity', 'activity-live', 'activity-model', 'activity-answer', 'new-task'].map(name => [name + '.js', [name + '.js', 'text/javascript']]),
  ['', ['projects.html', 'text/html']],
  ['projects.js', ['projects.js', 'text/javascript']],
  ['injection.js', ['injection.js', 'text/javascript']],
  ['issue-finalization.js', ['issue-finalization.js', 'text/javascript']],
  ['projects.css', ['projects.css', 'text/css']],
]);

async function handleApi(req, res, origin, controller, json) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return json(200, await controller.list());
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, HEAD, POST');
    return json(405, { error: '不支持该操作' });
  }
  if (!isLoopbackHost(req.socket.remoteAddress)) {
    return json(403, { error: '项目操作需要本机回环连接' });
  }
  const command = await readCommand(req, origin);
  return json(200, await controller.execute(command, req.headers.origin));
}

export function createHandler(origin, controller, navigation = () => ['projects']) {
  const host = new URL(origin).host;
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (code, data) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(data));
    };
    // 页面与样式在返回前带上内容安全策略；页面同时插入左侧导航。
    const send = (type, body) => {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      res.end(body);
    };
    try {
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== origin)
      ) {
        return json(403, { error: '请从本机工作台地址访问' });
      }
      const { pathname, search, searchParams } = new URL(req.url, origin);
      const redirect =
        pathname === mount ||
        pathname === oldPage ||
        pathname === oldPage + '/';
      const route =
        aliases.get(pathname) ??
        (pathname.startsWith(mount + '/')
          ? pathname.slice(mount.length + 1)
          : undefined);
      if (route === 'api/projects')
        return await handleApi(req, res, origin, controller, json);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return json(405, { error: '此入口仅供读取' });
      }
      if (route === 'api/repositories')
        return json(200, await controller.listRepositories());
      if ((route === '' || pathname === mount) && searchParams.get('tab') === 'governance' && navigation().includes('repo-governance')) {
        const nextParams = new URLSearchParams(searchParams);
        nextParams.set('tab', 'docs');
        if (nextParams.has('repo') && !nextParams.has('repository')) {
          nextParams.set('repository', nextParams.get('repo'));
          nextParams.delete('repo');
        }
        res.writeHead(308, { location: '/xieshu/repo-governance/?' + nextParams });
        return res.end();
      }
      if (redirect) {
        res.writeHead(308, { location: mount + '/' + search });
        res.end();
        return;
      }
      if (route === 'shell.css')
        return send('text/css', await readShellCss());
      if (pathname === oldPage + '.js') {
        res.writeHead(308, { location: mount + '/projects.js' + search });
        return res.end();
      }
      const asset = files.get(route);
      if (!asset) return json(404, { error: '路径不存在' });
      let text = await readFile(
        new URL('../client/' + asset[0], import.meta.url),
        'utf8',
      );
      if (asset[1] !== 'text/html') return send(asset[1], text);
      const pages = navigation();
      if (Object.hasOwn(hubs, route)) {
        text = text.replace('navigation:hub', 'navigation:' + route).replaceAll('<!-- title -->', hubs[route]);
      }
      if (route === 'system') text = text.replace('navigation:projects', 'navigation:system').replaceAll('项目列表', '运行与诊断');
      if (route === 'issues' || (route === '' && !pages.includes('issues'))) {
        text = text.replace('<!-- issue-query -->', await readFile(new URL('../client/issue-query.html', import.meta.url), 'utf8'));
      }
      const link = pages.includes('repo-governance')
        ? '<a id="governance-link" href="/xieshu/repo-governance/?tab=docs">治理中心</a>'
        : '';
      const configLink = pages.includes('container-config')
        ? '<a id="container-config-link" class="link-button" href="/xieshu/config/">前往容器配置</a>'
        : '<span id="container-config-note" class="subtle">只读，修改需装配容器配置插件（/xieshu/config/）</span>';
      return send(
        asset[1],
        withNavigation(
          text
            .replace('<!-- governance-link -->', link)
            .replace('<!-- container-config-link -->', configLink),
          pages,
        ),
      );
    } catch (error) {
      const status = [400, 401, 403, 404, 409, 413, 415, 422, 502, 503].includes(error.status)
        ? error.status
        : 500;
      return json(status, {
        error: status === 500 ? '读取项目管理失败' : error.message,
        ...(error.operationKey !== undefined && { code: error.code, operationKey: error.operationKey }),
      });
    }
  };
}
