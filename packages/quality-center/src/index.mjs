import path from 'node:path';
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { registerNavigation } from '@xieshu-v2/workbench-shell';
import { createHandler, mount } from './http.mjs';
import { readServiceStatus } from '@xieshu-v2/quality-runtime/status';
import { readMonitor, readQualityRecords } from './records.mjs';

export const name = 'xieshu-v2-quality-center';
export const inject = ['webServer'];

export function apply(ctx, { directory }) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('测试中心需要本机回环地址');
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('测试中心需要绝对报告目录');
  const navigation = registerNavigation(ctx, 'quality');
  const handler = createHandler(host.getOrigin(), () => readQualityRecords(directory), navigation,
    async () => ({service:await readServiceStatus(directory),monitor:await readMonitor(directory)}));
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
}
