import { registerNavigation } from '@xieshu-v2/workbench-shell';
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { gateController } from './controller.mjs';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-gate-diagnostics';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('门禁诊断需要本机回环地址');
  const controller = gateController(config);
  const navigation = registerNavigation(ctx, 'gate-diagnostics');
  const origin = host.getOrigin();
  const handler = createHandler(origin, controller, navigation);
  ctx.effect(() => controller.dispose);
  ctx.effect(() => host.register({kind: 'prefix', path: mount, handler}));
  ctx.provide('gateDiagnostics', true);
}
