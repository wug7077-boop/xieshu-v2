import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { registerLegacyRedirect } from '@xieshu-v2/workbench-shell';
import { mount, target } from './http.mjs';

export const name = 'xieshu-v2-document-governance';
export const inject = ['webServer'];

export function apply(ctx) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('文档治理需要本机回环地址');
  registerLegacyRedirect(ctx, host, mount, target);
}
