import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { registerNavigation } from '@xieshu-v2/workbench-shell';
import { registerLegacyPageRedirect } from '@xieshu-v2/workbench-shell/control-page';
import { worktreesController } from './controller.mjs';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-worktrees';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('工作树盘点需要本机回环地址');
  const controller = worktreesController(config);
  const navigation = registerNavigation(ctx, 'worktrees');
  const handler = createHandler(host.getOrigin(), controller, navigation);
  ctx.effect(() => controller.dispose);
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
  ctx.effect(() => registerLegacyPageRedirect(host, 'worktrees', mount + '/'));
}
