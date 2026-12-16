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
  const link = available.includes('quality') ? entries.quality.href : null;
  const main = '<main class="wb-main rg-page"';
  return withNavigation(link ? content.replace(main, main + ' data-quality-url="' + link + '"') : content, available);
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
