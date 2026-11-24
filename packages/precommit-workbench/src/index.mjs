import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { precommitWorkbench } from './controller.mjs';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-precommit-workbench';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('提交前检查需要本机回环地址');
  const controller = precommitWorkbench(config);
  const navigation = [
    ...(config.experimentNavigation ? ['experiments', 'deliveries', 'ci'] : []),
    ...(config.projectNavigation ? ['projects'] : []),
    'precommit',
  ];
  const origin = host.getOrigin();
  const handler = createHandler(origin, controller, navigation);
  ctx.effect(() => controller.dispose);
  ctx.effect(() => host.register({kind: 'prefix', path: mount, handler}));
  ctx.provide('precommitWorkbench', true);
}
