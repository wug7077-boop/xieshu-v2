import {readFile} from 'node:fs/promises';
import {readShellCss} from '@xieshu-v2/workbench-shell';

// Keep the offline entry point and its browser assets in the same package.
const asset = name => readFile(new URL('../client/' + name, import.meta.url), 'utf8');

export async function renderOffline(records) {
  const moduleUrl = code => 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
  const projection = (await asset('projection.js')).replace('./interfaces.js', moduleUrl(await asset('interfaces.js')));
  const projectionUrl = moduleUrl(projection);
  const impact = (await asset('impact.js')).replace('./projection.js', projectionUrl);
  const impactUrl = moduleUrl(impact);
  const governance = (await asset('governance.js')).replace('./projection.js', projectionUrl);
  const governanceUrl = moduleUrl(governance);
  const portfolio = (await asset('portfolio.js')).replaceAll('./projection.js', projectionUrl);
  const portfolioUrl = moduleUrl(portfolio);
  const remediation = (await asset('remediation-plan.js')).replace('./projection.js',projectionUrl)
    .replace('./governance.js',governanceUrl).replace('./impact.js',impactUrl);
  const remediationUrl = moduleUrl(remediation);
  const tasks = (await asset('remediation-ui.js')).replace('./portfolio.js',portfolioUrl)
    .replace('./remediation-plan.js',remediationUrl);
  const issueTracking = (await asset('issue-tracking.js'))
    .replace('./governance.js', governanceUrl)
    .replace('./impact.js', impactUrl)
    .replace('./projection.js', projectionUrl)
    .replace('./remediation-plan.js', remediationUrl);
  const issueTrackingUrl = moduleUrl(issueTracking);
  const issueTrackingUi = (await asset('issue-tracking-ui.js'))
    .replace('./portfolio.js', portfolioUrl)
    .replace('./projection.js', projectionUrl)
    .replace('./issue-tracking.js', issueTrackingUrl);
  const issueTrackingUiUrl = moduleUrl(issueTrackingUi);
  const script = (await asset('quality.js')).replaceAll('./projection.js', projectionUrl)
    .replace('./remediation-ui.js',moduleUrl(tasks)).replace('./remediation-plan.js',remediationUrl)
    .replace('./issue-tracking.js', issueTrackingUrl).replace('./issue-tracking-ui.js', issueTrackingUiUrl)
    .replace('./governance.js', governanceUrl).replace('./portfolio.js', portfolioUrl)
    .replace('./impact.js', impactUrl).replace('./tree.js', moduleUrl(await asset('tree.js')));
  const payload = {...records, generatedAt: records.generatedAt ?? new Date().toISOString()};
  const data = JSON.stringify(payload).replaceAll('<', '\\u003c');
  return (await asset('index.html'))
    .replace('<link rel="stylesheet" href="shell.css">', '<style>' + await readShellCss() + '</style>')
    .replace('<link rel="stylesheet" href="quality.css">', '<style>' + await asset('quality.css') + '</style>')
    .replace('<script type="module" src="quality.js"></script>', () =>
      '<script type="application/json" id="quality-snapshots">' + data + '</script>\n' +
      '<script type="module">' + script + '</script>');
}
