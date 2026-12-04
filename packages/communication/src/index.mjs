import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver';
import { createHandler, mount } from './http.mjs';

export const name = 'xieshu-v2-communication';
export const inject = ['webServer'];

// 任务对话页面只做同源代理；沟通事件与接口由独立运行的控制端持有，宿主停用不影响原会话收发。
export function apply(ctx, config) {
  const host = ctx.webServer;
  if (!isLoopbackHost(host.host)) throw new Error('任务对话需要本机回环地址');
  const handler = createHandler(ctx, config);
  ctx.effect(() => host.register({ kind: 'prefix', path: mount, handler }));
}
