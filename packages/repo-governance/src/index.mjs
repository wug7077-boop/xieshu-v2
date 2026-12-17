import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { createLegacyRedirectHandler, registerNavigation } from '@xieshu-v2/workbench-shell';
import { repoGovernanceController } from './controller.mjs';
import { createHandler, key, mount } from './http.mjs';

export const name = 'xieshu-v2-repo-governance';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('多仓治理中心需要本机回环地址');
  const origin = host.getOrigin();
  const controller = repoGovernanceController({ ...config, origin });
  const handler = createHandler(origin, controller, registerNavigation(ctx, key));
  const legacyPath = '/xieshu/governance';
  ctx.effect(() => host.register({
    kind: 'prefix', path: legacyPath, handler: createLegacyRedirectHandler(origin, legacyPath, mount + '/'),
  }));
  ctx.effect(() => {
    const unregister = host.register({ kind: 'prefix', path: mount, handler });
    return () => Promise.all([controller.dispose(), unregister()]);
  });
}
