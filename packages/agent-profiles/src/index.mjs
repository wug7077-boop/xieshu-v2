import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { createDaemonProxy } from '@xieshu-v2/daemon-client';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';
import { entries, registerNavigation } from '@xieshu-v2/workbench-shell';

export const name = 'xieshu-v2-agent-profiles';
export const inject = ['webServer'];

const mount = entries.agents.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['agents.js', ['agents.js', 'text/javascript']],
  ['agents.css', ['agents.css', 'text/css']],
]);
const routes = [
  ['GET', 'service'],
  ['GET', 'agents/catalog', 15_000],
  ['GET', 'agents/models', 20_000],
  ['GET', 'agents/profiles'],
  ['POST', 'agents/profiles'],
];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('Agent 配置需要本机回环地址');
  const origin = host.getOrigin();
  const label = 'Agent 配置';
  const lifecycle = new AbortController();
  const proxy = createDaemonProxy({ ...config, origin, label, routes, signal: lifecycle.signal });
  const handler = createControlPage({
    origin, mount, assets, label, proxy, client: new URL('../client/', import.meta.url),
    navigation: registerNavigation(ctx, 'agents'),
  });
  ctx.effect(() => {
    const unregister = host.register({ kind: 'prefix', path: mount, handler });
    return () => {
      lifecycle.abort();
      return unregister();
    };
  });
}
