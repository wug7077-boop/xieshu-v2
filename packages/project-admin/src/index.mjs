import { registerNavigation } from '@xieshu-v2/workbench-shell';
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { projectAdmin } from './controller.mjs';
import { createHandler, legacyPaths, mount } from './http.mjs';

export const name = 'xieshu-v2-project-admin';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('项目管理需要本机回环地址');
  const origin = host.getOrigin();
  const controller = projectAdmin({ ...config, origin });
  const handler = createHandler(
    origin,
    controller,
    registerNavigation(ctx, 'projects'),
  );
  ctx.effect(() => controller.dispose);
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
  for (const path of legacyPaths) {
    ctx.effect(() => host.register({ kind: 'exact', path, handler }));
  }
  ctx.logger.info('协枢 V2 项目管理 ' + origin + mount + '/');
}
