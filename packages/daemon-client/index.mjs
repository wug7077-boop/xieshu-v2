import { readFile } from 'node:fs/promises';

const DEFAULT_API = 'http://127.0.0.1:4330';

export function isControlEnd(api) {
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?\/?$/.test(api);
}

export function createDaemonProxy({
  origin, api = DEFAULT_API, credentialFile = process.env.XIESHU_WORKBENCH_CREDENTIAL, routes, label,
}) {
  if (!isControlEnd(api)) throw new Error('控制端沟通接口地址须为本机回环地址');
  const controlOrigin = new URL(api).origin;

  // 浏览器的身份一律换成工作台的用户入口再转给控制端，由控制端按当前管控模式核对是否受理。
  return async ({ route, search = '', method, origin: requestOrigin, readJson }) => {
    const allowed = routes.find(([, pattern]) => pattern.test(route));
    if (!allowed) return { status: 404, body: { error: '路径不存在' } };
    const [allowedMethod, , timeout = 10_000] = allowed;
    if ((method === 'HEAD' ? 'GET' : method) !== allowedMethod) {
      return { status: 405, allow: allowedMethod, body: { error: label + '接口不支持该请求方法' } };
    }
    const write = allowedMethod !== 'GET';
    if (write && (!requestOrigin || requestOrigin !== origin)) {
      return { status: 403, body: { error: '请从当前工作台操作' } };
    }

    let response;
    try {
      if (!credentialFile) return { status: 503, body: { error: '工作台机器凭据未配置' } };
      const { token, api: boundApi } = JSON.parse(await readFile(credentialFile, 'utf8'));
      if (new URL(boundApi).origin !== controlOrigin) {
        return { status: 503, body: { error: '工作台凭据对应其他控制端' } };
      }
      response = await fetch(controlOrigin + '/v1/' + route + search, {
        method: allowedMethod, redirect: 'error',
        signal: AbortSignal.timeout(timeout),
        headers: { authorization: 'Bearer ' + token, ...(write ? { 'content-type': 'application/json' } : {}) },
        body: write ? JSON.stringify(await readJson()) : undefined,
      });
    } catch (error) {
      if (error.status) throw error;
      return { status: 503, body: {
        error: '控制端沟通接口未启动或不可达。请在可信控制树运行：npm run project -- communication serve',
        code: 'control-end-unavailable',
      } };
    }
    const body = await response.json().catch(() => ({
      error: '控制端沟通接口返回了无法识别的内容', code: 'bad-response',
    }));
    return { status: response.status, body };
  };
}
