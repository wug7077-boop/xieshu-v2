import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-orchestration-board';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('编排与验收看板需要本机回环地址');
  const handler = createHandler(ctx, config);
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
}
