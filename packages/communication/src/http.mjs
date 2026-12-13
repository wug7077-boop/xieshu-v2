import { createDaemonProxy } from '@xieshu-v2/daemon-client';
import { entries, registerNavigation } from '@xieshu-v2/workbench-shell';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';

export const mount = entries.communication.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['communication.js', ['communication.js', 'text/javascript']],
  ['communication.css', ['communication.css', 'text/css']],
]);
// 页面只用到读进展、发消息、提交答复、批准调查、合并批准与审查停损风险放行；绑定、提问与撤回由任务主会话经命令行办理。
const routes = [
  ['GET', /^service$/],
  ['GET', /^threads$/],
  ['GET', /^threads\/[^/]+$/],
  ['GET', /^threads\/[^/]+\/events$/],
  ['POST', /^threads\/[^/]+\/messages$/],
  ['POST', /^threads\/[^/]+\/re-nudge$/],
  ['PUT', /^threads\/[^/]+\/input-requests\/[^/]+\/answer$/],
  // 批准后控制端沿原决定接续派发，按派发的时限等待它的回执。
  ['POST', /^threads\/[^/]+\/investigation-approvals$/, 195_000],
  // 合并批准需核对原 Run 实况、原子写入批准原件并等待 approve Update 回执。
  ['POST', /^threads\/[^/]+\/merge-approvals$/, 60_000],
  // 审查停损风险放行需核对原 Run 实况并等待 acceptReviewRisk Update 回执。
  ['POST', /^threads\/[^/]+\/review-risk-acceptances$/, 60_000],
];

export function createHandler(ctx, config) {
  const origin = ctx.webServer.getOrigin();
  const label = '任务对话';
  const proxy = createDaemonProxy({ ...config, origin, label, routes });
  return createControlPage({
    origin, mount, assets, label, proxy, client: new URL('../client/', import.meta.url),
    navigation: registerNavigation(ctx, 'communication'),
  });
}
