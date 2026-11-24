import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { registerNavigation } from '@xieshu-v2/workbench-shell';
import { documentGovernance } from './controller.mjs';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-document-governance';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('文档治理需要本机回环地址');
  const controller = documentGovernance(config);
  const handler = createHandler(host.getOrigin(), controller, registerNavigation(ctx, 'governance'));
  ctx.effect(() => controller.dispose);
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
}
