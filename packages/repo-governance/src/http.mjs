import { entries, withNavigation } from '@xieshu-v2/workbench-shell';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';

export const key = 'repo-governance';
export const mount = entries[key].href.slice(0, -1);

const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['repo-governance.js', ['repo-governance.js', 'text/javascript']],
  ['repo-governance.css', ['repo-governance.css', 'text/css']],
]);

function renderHtml(content, available) {
  const docsNote = available.includes('governance')
    ? `当前宿主同时装配了既有文档治理页面，如需先行查看可前往<a href="${entries.governance.href}">文档治理</a>；完整文档治理台账与旧页收口将在子单 #4 接入本 Tab。`
    : '文档治理台账与旧页收口将在后续子单 #4 接入本 Tab。';
  return withNavigation(
    content.replace('<!-- document-governance-tab2-note -->', docsNote),
    available,
  );
}

export function createHandler(origin, controller, navigation) {
  return createControlPage({
    origin,
    mount,
    assets,
    label: entries[key].label,
    navigation,
    renderHtml,
    client: new URL('../client/', import.meta.url),
    proxy: controller.proxy,
    stream: controller.stream,
  });
}
