import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { registerNavigation } from '@xieshu-v2/workbench-shell';
import { flowPluginsController } from './controller.mjs';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-flow-plugins';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('流程插件管理需要本机回环地址');
  const origin = host.getOrigin();
  const controller = flowPluginsController({ ...config, origin });
  const navigation = registerNavigation(ctx, 'flow-plugins', 'investigations', 'worktrees');
  const handler = createHandler(origin, controller, navigation);
  ctx.effect(() => controller.dispose);
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
  ctx.provide('flowPlugins', true);
}
