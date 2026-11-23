import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { projectAdmin } from './project-admin.mjs';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-experiment-workbench';
export const inject = ['experimentRecords', 'webServer'];

export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('试验工作台需要本机回环地址');
  const handler = createHandler(
    ctx.experimentRecords,
    host.getOrigin(),
    () => ctx.get('experimentRunner'),
    projectAdmin(config?.projectAdmin),
  );
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
  ctx.logger.info('协枢 V2 试验工作台 ' + host.getOrigin() + mount + '/');
}
