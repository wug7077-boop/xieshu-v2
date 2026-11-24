import { readFile } from 'node:fs/promises';
import { readShellCss, withNavigation } from '@xieshu-v2/workbench-shell';

export const mount = '/xieshu/ci';
const navigation = ['experiments', 'deliveries', 'projects', 'ci'];
const files = new Map([
  ['', ['index.html', 'text/html']],
  ['ci.js', ['ci.js', 'text/javascript']],
  ['colors.css', ['colors.css', 'text/css']],
  ['styles.css', ['styles.css', 'text/css']],
]);

const MAX_BODY = 4096;

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY)
      throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求体应为 JSON'), { status: 400 });
  }
}

function projectFields(value) {
  const repository = typeof value?.repository === 'string' ? value.repository.trim() : '';
  const pick = (key) =>
    typeof value?.[key] === 'string' && value[key].trim() ? value[key].trim() : undefined;
  return { repository, role: pick('role'), description: pick('description') };
}

export function createHandler(service, origin) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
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
        req.headers.host !== new URL(origin).host ||
        (req.headers.origin && req.headers.origin !== origin)
      )
        return json(403, { error: '请从本机工作台地址访问' });
      const { pathname, searchParams } = new URL(req.url, origin);
      if (pathname === mount) {
        res.writeHead(308, { location: mount + '/' });
        res.end();
        return;
      }
      if (!pathname.startsWith(mount + '/')) return json(404, { error: '路径不存在' });
      const route = pathname.slice(mount.length + 1);
      if (route === 'api/overview') {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return json(405, { error: '概览仅供读取' });
        // 跨站页面读不到响应，却能在缓存过期时驱动 gh 刷新、被动消耗
        // GitHub 额度（每 30 秒最多 8 次调用）；该头由浏览器附加且不可伪造。
        if (req.headers['sec-fetch-site'] === 'cross-site')
          return json(403, { error: '请从本机工作台地址访问' });
        return json(200, await service.overview());
      }
      if (route === 'api/projects') {
        if (req.method === 'GET' || req.method === 'HEAD')
          return json(200, { projects: service.listProjects() });
        if (req.method === 'POST') {
          if (req.headers.origin !== origin)
            return json(403, { error: '请从当前本机工作台管理项目' });
          const fields = projectFields(await readJsonBody(req));
          if (!fields.repository)
            return json(400, { error: '需要 repository 字段' });
          const data = await service.addProject(fields.repository, fields);
          return json(201, { project: { ...data, error: null } });
        }
        if (req.method === 'DELETE') {
          if (req.headers.origin !== origin)
            return json(403, { error: '请从当前本机工作台管理项目' });
          const repository = searchParams.get('repo') ?? '';
          await service.removeProject(repository);
          return json(200, { projects: service.listProjects() });
        }
        res.setHeader('Allow', 'GET, HEAD, POST, DELETE');
        return json(405, { error: '不支持该操作' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return json(405, { error: '此入口仅供读取' });
      }
      if (route === 'shell.css')
        return send('text/css', await readShellCss());
      const asset = files.get(route);
      if (asset) {
        const page = asset[1] === 'text/html';
        const body = await readFile(
          new URL('../client/' + asset[0], import.meta.url),
          page ? 'utf8' : null,
        );
        return send(
          asset[1],
          page ? withNavigation(body, navigation) : body,
        );
      }
      return json(404, { error: '路径不存在' });
    } catch (error) {
      const status = [400, 404, 409, 413, 422, 503].includes(error.status)
        ? error.status
        : 502;
      return json(status, {
        error:
          status === 502 ? '读取 GitHub CI 数据失败：' + (error.message ?? '') : error.message,
      });
    }
  };
}
