import {readFile} from 'node:fs/promises';
import {readShellCss} from '@xieshu-v2/workbench-shell';

// Keep the offline entry point and its browser assets in the same package.
const asset = name => readFile(new URL('../client/' + name, import.meta.url), 'utf8');

export async function renderOffline(records) {
  const moduleUrl = code => 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
  const projection = (await asset('projection.js')).replace('./interfaces.js', moduleUrl(await asset('interfaces.js')));
  const projectionUrl = moduleUrl(projection);
  const impact = (await asset('impact.js')).replace('./projection.js', projectionUrl);
  const governance = (await asset('governance.js')).replace('./projection.js', projectionUrl);
  const portfolio = (await asset('portfolio.js')).replaceAll('./projection.js', projectionUrl);
  const remediation = (await asset('remediation.js')).replace('./projection.js',projectionUrl)
    .replace('./governance.js',moduleUrl(governance)).replace('./impact.js',moduleUrl(impact));
  const tasks = (await asset('remediation-ui.js')).replace('./portfolio.js',moduleUrl(portfolio))
    .replace('./remediation.js',moduleUrl(remediation));
  const script = (await asset('quality.js')).replaceAll('./projection.js', projectionUrl)
    .replace('./remediation-ui.js',moduleUrl(tasks)).replace('./remediation.js',moduleUrl(remediation))
    .replace('./governance.js', moduleUrl(governance)).replace('./portfolio.js', moduleUrl(portfolio))
    .replace('./impact.js', moduleUrl(impact)).replace('./tree.js', moduleUrl(await asset('tree.js')));
  const data = JSON.stringify(records).replaceAll('<', '\\u003c');
  return (await asset('index.html'))
    .replace('<link rel="stylesheet" href="shell.css">', '<style>' + await readShellCss() + '</style>')
    .replace('<link rel="stylesheet" href="quality.css">', '<style>' + await asset('quality.css') + '</style>')
    .replace('<script type="module" src="quality.js"></script>', () =>
      '<script type="application/json" id="quality-snapshots">' + data + '</script>\n' +
      '<script type="module">' + script + '</script>');
}
