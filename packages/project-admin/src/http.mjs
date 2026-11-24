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
const files = new Map([
  ['', ['projects.html', 'text/html']],
  ['projects.js', ['projects.js', 'text/javascript']],
  ['projects.css', ['projects.css', 'text/css']],
]);

async function handleApi(req, res, origin, { read, execute }, json) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return json(200, await read());
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, HEAD, POST');
    return json(405, { error: '不支持该操作' });
  }
  if (req.headers.origin !== origin)
    return json(403, { error: '请从当前本机工作台操作' });
  if (
    req.headers['content-type']?.split(';')[0].trim() !== 'application/json'
  ) {
    return json(415, { error: '需要 JSON 请求' });
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16_384)
      return json(413, { error: '项目计划草案超出大小限制' });
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return json(400, { error: '项目草案格式错误' });
  }
  return json(200, await execute(body));
}

export function createHandler(origin, controller, experimentNavigation) {
  const host = new URL(origin).host;
  // 独立宿主只列本页；与试验工作台共享监听器时，后者连同 CI 全景一并可达。
  const navigation = experimentNavigation
    ? ['experiments', 'deliveries', 'projects', 'ci']
    : ['projects'];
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
        return await handleApi(req, res, origin, { read: controller.list, execute: controller.execute }, json);
      if (route === 'api/precommit-worktree') {
        if ([...searchParams.keys()].some(key => !['repository', 'identity'].includes(key)))
          return json(400, { error: '提交前检查只接受项目和工作树身份' });
        return await handleApi(req, res, origin, {
          read: () => controller.precommitWorktree(searchParams.get('repository'), searchParams.get('identity')),
          execute: controller.changePrecommitWorktree,
        }, json);
      }
      if (route === 'api/precommit-smoke') {
        if (search) return json(400, { error: '提交前检查试验不接受查询参数' });
        return await handleApi(req, res, origin, {
          read: () => controller.precommitSmoke(),
          execute: controller.precommitSmoke,
        }, json);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return json(405, { error: '此入口仅供读取' });
      }
      if (route === 'api/governance')
        return json(200, await controller.governance(searchParams.get('repository')));
      if (route === 'api/governance-dispatch')
        return json(200, await controller.governanceProgress(searchParams.get('repository'),searchParams.get('planId')));
      if (redirect) {
        res.writeHead(308, { location: mount + '/' + search });
        res.end();
        return;
      }
      if (route === 'shell.css')
        return send('text/css', await readShellCss());
      const asset = files.get(route);
      if (!asset) return json(404, { error: '路径不存在' });
      const text = await readFile(
        new URL('../client/' + asset[0], import.meta.url),
        'utf8',
      );
      return send(
        asset[1],
        asset[1] === 'text/html' ? withNavigation(text, navigation) : text,
      );
    } catch (error) {
      const status = [400, 422, 503].includes(error.status)
        ? error.status
        : 500;
      return json(status, {
        error: status === 500 ? '读取项目管理失败' : error.message,
      });
    }
  };
}
