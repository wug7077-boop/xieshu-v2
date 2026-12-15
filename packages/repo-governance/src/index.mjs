import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { registerLegacyRedirect, registerNavigation } from '@xieshu-v2/workbench-shell';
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
  registerLegacyRedirect(ctx, host, '/xieshu/governance', mount + '/');
  ctx.effect(() => {
    const unregister = host.register({ kind: 'prefix', path: mount, handler });
    return () => Promise.all([controller.dispose(), unregister()]);
  });
}
