import markedPackage from 'marked/package.json' with { type: 'json' };
import { createDaemonEventProxy, createDaemonProxy } from '@xieshu-v2/daemon-client';
import { entries, registerNavigation } from '@xieshu-v2/workbench-shell';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';

export const mount = entries.communication.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['planning', ['planning.html','text/html']],
  ['planning.js', ['planning.js','text/javascript']],
  ['planning.css', ['planning.css','text/css']],
  ['plan-render.js', ['plan-render.js','text/javascript']],
  ['plan-outline.js', ['plan-outline.js','text/javascript']],
  ['spec-reader.js', ['spec-reader.js','text/javascript']],
  ['launch-reader.js', ['launch-reader.js','text/javascript']],
  ['launch.css', ['launch.css','text/css']],
  ['marked.js', [new URL(markedPackage.browser,import.meta.resolve('marked/package.json')).href,'text/javascript']],
  ['communication.js', ['communication.js', 'text/javascript']],
  ['communication.css', ['communication.css', 'text/css']],
]);
// 页面只用到读进展、发消息、提交答复、批准调查；交付裁决只在编排看板提交；绑定、提问与撤回由任务主会话经命令行办理。
const routes = [
  ['GET', /^planning(?:\/[a-z0-9-]+)?$/],
  ['POST', /^planning$/],
  ['POST', /^planning\/[a-z0-9-]+\/(?:messages|resume|phase|publication)$/, 100_000],
  ['GET', /^service$/],
  ['GET', /^activity$/],
  ['GET', /^threads$/],
  ['GET', /^threads\/[^/]+$/],
  ['GET', /^threads\/[^/]+\/events$/],
  ['POST', /^threads\/[^/]+\/messages$/],
  ['POST', /^threads\/[^/]+\/re-nudge$/],
  ['PUT', /^threads\/[^/]+\/input-requests\/[^/]+\/answer$/],
  // 批准后控制端沿原决定接续派发，按派发的时限等待它的回执。
  ['POST', /^threads\/[^/]+\/investigation-approvals$/, 195_000],

];

export function createHandler(ctx, config) {
  const origin = ctx.webServer.getOrigin();
  const label = '任务对话';
  const lifecycle = new AbortController();
  const stream = createDaemonEventProxy({...config,planning:true,signal:lifecycle.signal});
  const activityStream = createDaemonEventProxy({...config,activity:true,signal:lifecycle.signal});
  ctx.effect(() => () => lifecycle.abort());
  const proxy = createDaemonProxy({ ...config, origin, label, routes });
  return createControlPage({
    origin, mount, assets, label, proxy, stream, activityStream, client: new URL('../client/', import.meta.url),
    navigation: registerNavigation(ctx, 'communication', 'planning'),
  });
}
