import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { registerNavigation } from '@xieshu-v2/workbench-shell';
import { containerConfigController } from './controller.mjs';
import { createHandler, key, mount } from './http.mjs';

export const name = 'xieshu-v2-container-config';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('容器配置需要本机回环地址');
  const origin = host.getOrigin();
  const controller = containerConfigController({ ...config, origin });
  const handler = createHandler(origin, controller, registerNavigation(ctx, key, 'platform'));
  ctx.effect(() => {
    const unregister = host.register({ kind: 'prefix', path: mount, handler });
    return () => {
      controller.dispose();
      return unregister();
    };
  });
}
