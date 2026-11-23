import { readFile } from 'node:fs/promises';
export const mount = '/xieshu/experiments';
const files = new Map([
  ['', ['index.html', 'text/html']],
  ['projects', ['projects.html', 'text/html']],
  ['projects.js', ['projects.js', 'text/javascript']],
  ['projects.css', ['projects.css', 'text/css']],
  ['deliveries', ['deliveries.html', 'text/html']],
  ['deliveries.js', ['deliveries.js', 'text/javascript']],
  ['app.js', ['app.js', 'text/javascript']],
  ['scenario-list.js', ['scenario-list.js', 'text/javascript']],
  ['experiment-human-detail.js', ['experiment-human-detail.js', 'text/javascript']],
  ['styles.css', ['styles.css', 'text/css']],
  ['layer-comparison.js', ['layer-comparison.js', 'text/javascript']],
]);

export function createHandler(
  records,
  origin,
  getExperimentRunner = () => undefined,
  projects,
) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (code, data) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(data));
    };
    try {
      if (
        req.headers.host !== new URL(origin).host ||
        (req.headers.origin && req.headers.origin !== origin)
      ) {
        return json(403, { error: '请从本机工作台地址访问' });
      }
      const { pathname, searchParams } = new URL(req.url, origin);
      if (pathname === mount) {
        res.writeHead(308, { location: mount + '/' });
        res.end();
        return;
      }
      if (!pathname.startsWith(mount + '/'))
        return json(404, { error: '路径不存在' });
      const route = pathname.slice(mount.length + 1);
      if (route === 'api/projects') {
        if (!projects) return json(404, {error: '启动工作台时加 --project-admin 可启用项目管理'});
        if (req.method === 'GET' || req.method === 'HEAD') return json(200, await projects.list());
        if (req.method === 'POST') {
          if (req.headers.origin !== origin) return json(403, {error: '请从当前本机工作台操作'});
          if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
            return json(415, {error: '需要 JSON 请求'});
          }
          const chunks = [];
          let length = 0;
          for await (const chunk of req) {
            length += chunk.length;
            if (length > 16_384) return json(413, {error: '项目计划草案超出大小限制'});
            chunks.push(chunk);
          }
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch { return json(400, {error: '项目草案格式错误'}); }
          return json(200, await projects.execute(body));
        }
        res.setHeader('Allow', 'GET, HEAD, POST');
        return json(405, {error: '不支持该操作'});
      }
      if (route === 'api/experiment') {
        const experimentRunner = getExperimentRunner();
        if (!experimentRunner)
          return json(404, { error: '当前配置未启用固定试验运行能力' });
        if (req.method === 'GET' || req.method === 'HEAD') {
          return json(200, await experimentRunner.status());
        }
        if (req.method === 'POST') {
          if (req.headers.origin !== origin)
            return json(403, { error: '请从当前本机工作台启动试验' });
          if (
            req.headers['content-type']?.split(';')[0].trim() !==
            'application/json'
          ) {
            return json(415, { error: '启动试验需要空 JSON 对象' });
          }
          // The workbench can only start its own committed version and fixed scenarios.
          let body = '';
          for await (const chunk of req) {
            if (body.length + chunk.length > 64)
              return json(413, { error: '启动试验无需额外参数' });
            body += chunk.toString();
          }
          if (!/^\s*\{\s*\}\s*$/.test(body))
            return json(400, { error: '启动试验无需额外参数' });
          return json(202, await experimentRunner.start());
        }
        res.setHeader('Allow', 'GET, HEAD, POST');
        return json(405, { error: '不支持该操作' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return json(405, { error: '此入口仅供读取' });
      }
      const asset = files.get(route);
      if (asset) {
        const body = await readFile(
          new URL('../client/' + asset[0], import.meta.url),
        );
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        );
        res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' });
        res.end(body);
        return;
      }
      const parts = route.split('/');
      if (parts.length === 4 && parts[0] === 'api' && parts[1] === 'compare') {
        return json(200, await records.compareAll(parts[2], parts[3]));
      }
      if (parts[0] === 'api' && parts[1] === 'deliveries') {
        if (parts.length === 2) return json(200, searchParams.get('withStatus') === '1'
          ? await records.deliveries.listWithStatus() : await records.deliveries.list());
        const runId = searchParams.get('runId') ?? undefined;
        if (parts.length === 3 && parts[2])
          return json(200, await records.deliveries.read(parts[2], runId));
        if (parts.length === 5 && parts[3] === 'events')
          return json(200, await records.deliveries.event(parts[2], parts[4], runId));
      }
      if (parts.length === 5 && parts[0] === 'api' && parts[1] === 'compare') {
        return json(200, await records.compare(parts[2], parts[3], parts[4]));
      }
      if (parts[0] === 'api' && parts[1] === 'runs') {
        if (parts.length === 2) return json(200, await records.list());
        if (parts.length === 3 && parts[2])
          return json(200, await records.read(parts[2]));
        if (parts.length === 6 && parts[3] === 'layers')
          return json(200, await records.layers(parts[2], parts[4], parts[5]));
        if (parts.length === 7 && parts[3] === 'events')
          return json(
            200,
            await records.event(parts[2], parts[4], parts[5], parts[6]),
          );
      }
      return json(404, { error: '路径不存在' });
    } catch (error) {
      const status = [400, 404, 409, 413, 422, 503].includes(error.status)
        ? error.status
        : 500;
      return json(status, {
        error: status === 500 ? '读取工作台记录失败' : error.message,
      });
    }
  };
}
