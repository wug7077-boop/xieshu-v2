import { createDaemonProxy } from '@xieshu-v2/daemon-client';
import { entries, registerNavigation } from '@xieshu-v2/workbench-shell';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';

export const mount = entries.orchestration.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['board.js', ['board.js', 'text/javascript']],
  ['board.css', ['board.css', 'text/css']],
]);

// Generic orchestration & acceptance routes: zero flow-specific frontend proxies.
const routes = [
  ['GET', /^orchestrator\/runs$/],
  ['POST', /^orchestrator\/runs$/],
  ['GET', /^orchestrator\/runs\/[^/]+$/],
  ['POST', /^orchestrator\/runs\/[^/]+\/cancel$/],
  ['POST', /^orchestrator\/waits\/[^/]+\/resolve$/],
  ['GET', /^orchestrator\/locks$/],
];

export function createHandler(ctx, config) {
  const origin = ctx.webServer.getOrigin();
  const label = '编排看板';
  const proxy = createDaemonProxy({ ...config, origin, label, routes });
  return createControlPage({
    origin, mount, assets, label, proxy, client: new URL('../client/', import.meta.url),
    navigation: registerNavigation(ctx, 'orchestration'),
  });
}
