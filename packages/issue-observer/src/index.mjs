import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { createDaemonProxy } from '@xieshu-v2/daemon-client';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';
import { entries, registerNavigation } from '@xieshu-v2/workbench-shell';

export const name = 'xieshu-v2-issue-observer';
export const inject = ['webServer'];

const mount = entries.observer.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['observer.js', ['observer.js', 'text/javascript']],
  ['observer.css', ['observer.css', 'text/css']],
]);
const routes = [
  ['GET', /^service$/],
  ['GET', /^threads$/],
  ['GET', /^threads\/[^/]+\/observer$/],
  ['PUT', /^threads\/[^/]+\/observer\/config$/],
];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('观察者情报需要本机回环地址');
  const origin = host.getOrigin();
  const label = '观察者情报';
  const lifecycle = new AbortController();
  const proxy = createDaemonProxy({ ...config, origin, label, routes, signal: lifecycle.signal });
  const handler = createControlPage({
    origin, mount, assets, label, proxy, client: new URL('../client/', import.meta.url),
    navigation: registerNavigation(ctx, 'observer'),
  });
  ctx.effect(() => {
    const unregister = host.register({ kind: 'prefix', path: mount, handler });
    return () => {
      lifecycle.abort();
      return unregister();
    };
  });
}
