import { entries, withNavigation } from '@xieshu-v2/workbench-shell';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';

export const key = 'container-config';
export const mount = entries[key].href.slice(0, -1);
const assets = new Map([
  ['platform', ['index.html', 'text/html']],
  ['', ['index.html', 'text/html']],
  ['container-config.js', ['container-config.js', 'text/javascript']],
  ['container-config.css', ['container-config.css', 'text/css']],
]);

function renderHtml(content, available, route) {
  if (route === 'platform') content = content.replace('navigation:container-config', 'navigation:platform')
    .replaceAll('项目配置', '平台配置');
  const agents = available.includes('agents')
    ? `候选审查的 Agent、模型和思维强度在<a href="${entries.agents.href}">Agent 配置</a>中管理。`
    : '候选审查的模型设置需要装配 Agent 配置插件。';
  return withNavigation(content.replace('<!-- agent-profiles-link -->', agents), available);
}

export function createHandler(origin, controller, navigation) {
  return createControlPage({
    origin, mount, assets, label: entries[key].label, navigation, renderHtml,
    client: new URL('../client/', import.meta.url),
    proxy: controller.proxy, stream: controller.stream,
  });
}
