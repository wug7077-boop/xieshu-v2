import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { createControlPage, isControlEnd } from '@xieshu-v2/communication/control-page';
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
  if (config?.api !== undefined && !isControlEnd(config.api)) throw new Error('控制端沟通接口地址须为本机回环地址');
  const navigation = registerNavigation(ctx, 'observer');
  const handler = createControlPage(host.getOrigin(), config, navigation,
    {mount, assets, routes, client: new URL('../client/', import.meta.url), label: '观察者情报'});
  ctx.effect(() => host.register({kind: 'prefix', path: mount, handler}));
}
