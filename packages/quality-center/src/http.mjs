import { entries, withNavigation } from '@xieshu-v2/workbench-shell';
import { createControlPage } from '@xieshu-v2/workbench-shell/control-page';
import { repositoryKey, qualityScopes, recordIssues, selectQualityRuns } from '../client/projection.js';
import { businessSummary } from '../client/impact.js';
import { governanceTrackingSummary, issueTrackingPortfolio } from '../client/issue-tracking.js';
import { repositoryId } from './catalog.mjs';
import { ruleLinkSummary } from './rule-links.mjs';

export const mount = entries.quality.href.slice(0, -1);
const assets = new Map([
  ['', ['index.html', 'text/html']],
  ['quality.css', ['quality.css', 'text/css']],
  ['quality.js', ['quality.js', 'text/javascript']],
  ['governance.js', ['governance.js', 'text/javascript']],
  ['portfolio.js', ['portfolio.js', 'text/javascript']],
  ['remediation-plan.js', ['remediation-plan.js', 'text/javascript']],
  ['remediation.js', ['remediation.js', 'text/javascript']],
  ['remediation-ui.js', ['remediation-ui.js', 'text/javascript']],
  ['issue-tracking.js', ['issue-tracking.js', 'text/javascript']],
  ['issue-tracking-ui.js', ['issue-tracking-ui.js', 'text/javascript']],
  ['impact.js', ['impact.js', 'text/javascript']],
  ['tree.js', ['tree.js', 'text/javascript']],
  ['projection.js', ['projection.js', 'text/javascript']],
  ['interfaces.js', ['interfaces.js', 'text/javascript']],
]);

// Match the workbench default. Keep the project visible even if it only has
// non-mainline runs, without sending their IDs or exposing the full catalog.
function governanceScope(repository, {current, mainline, status, counts, runs}, tracking) {
  const context = {repository, status, mainline, counts, hasReports: runs.length > 0, ...(tracking && {tracking})};
  if (!current) return context;
  const {headSha, runId, startedAt, dirty, checkoutChanged} = current;
  return {...context, headSha, runId, startedAt, dirty, checkoutChanged};
}

function summaryFor(records, repository) {
  const scope = selectQualityRuns(records, repository);
  const {current} = scope;
  const tracking = governanceTrackingSummary(records, repository);
  const base = {...governanceScope(repository, scope, tracking), issues: recordIssues(records,repository).length};
  if (!current) return {...base, available: false, summary: null};
  const {mode, catalogDigest} = current;
  const {baseline, summary, previousRunId} = businessSummary(current, records);
  return {...base, mode, catalogDigest, previousRunId, baseline,
    ruleLinks: ruleLinkSummary(records,current,baseline),
    available: Boolean(baseline), summary: baseline ? summary : null};
}

function projectList(records) {
  const baselines = new Set(records.businessBaselines?.map(row => repositoryKey(row.repository)));
  const seen = new Set();
  const scopes = qualityScopes(records);
  for (const s of scopes) seen.add(repositoryKey(s.repository));
  const extraRepos = [];
  for (const row of [...(records.work?.projects ?? []), ...(records.work?.deliveries ?? []), ...(records.checkouts?.checkouts ?? []), ...(records.remediation?.tasks ?? [])]) {
    const repo = row?.repository;
    if (!repo || seen.has(repositoryKey(repo))) continue;
    seen.add(repositoryKey(repo));
    extraRepos.push(repo);
  }
  const allScopes = [...scopes, ...extraRepos.map(repository => ({repository, ...selectQualityRuns(records, repository)}))];
  const portfolio = issueTrackingPortfolio(records);
  const projects = allScopes.map(scope => {
    const tracking = governanceTrackingSummary(records, scope.repository, portfolio);
    return {...governanceScope(scope.repository, scope, tracking), hasBaseline: baselines.has(repositoryKey(scope.repository))};
  });
  const issues = records.issues.length;
  const directoryIssues = recordIssues(records).length;
  return {projects, issues, ...(directoryIssues !== issues && {directoryIssues})};
}

export function createHandler(origin, readRecords, navigation, readPatrol) {
  // Parallel requests share a single validated read. Once it settles the next
  // request must see newly published, replaced or quarantined evidence.
  let reading;
  const records = () => reading ??= Promise.resolve().then(readRecords).finally(() => { reading = null; });
  return createControlPage({
    origin, mount, assets, client: new URL('../client/', import.meta.url), label: '测试中心', navigation,
    renderHtml(content, available) {
      const attrs = [
        available.includes('repo-governance') && ' data-governance-url="' + entries['repo-governance'].href + '"',
        available.includes('orchestration') && ' data-orchestration-url="' + entries.orchestration.href + '"',
        available.includes('issues') && ' data-issues-url="' + entries.issues.href + '"',
        available.includes('approvals') && ' data-approvals-url="' + entries.approvals.href + '"',
        available.includes('deliveries') && ' data-deliveries-url="' + entries.deliveries.href + '"',
      ].filter(Boolean).join('');
      return withNavigation(content.replace('id="quality"','id="quality"' + attrs),available);
    },
    async proxy({ route, search, method }) {
      if (method !== 'GET' && method !== 'HEAD') {
        return { status: 405, allow: 'GET, HEAD', body: { error: '此入口仅供读取' } };
      }
      if (!['records','summary','projects','patrol'].includes(route)) return { status: 404, body: { error: '路径不存在' } };
      if (route !== 'summary' && search) return { status: 400, body: { error: '测试记录接口不接受查询参数' } };
      const params = new URLSearchParams(search);
      const repository = params.get('repository');
      if (route === 'summary' && (params.size !== 1 || !repositoryId(repository))) {
        return { status: 400, body: { error: '摘要需要唯一的仓库标识' } };
      }
      try {
        if (route === 'patrol') {
          const {service,monitor} = await (readPatrol ? readPatrol() : records());
          return {status:200,body:{service,attemptedAt:monitor?.attempt?.attemptedAt,finishedAt:monitor?.history?.[0]?.finishedAt}};
        }
        const data = await records();
        if (route === 'projects') return { status: 200, body: projectList(data) };
        return { status: 200, body: route === 'summary' ? summaryFor(data, repository) : data };
      } catch {
        return { status: 503, body: { error: '测试记录读取失败' } };
      }
    },
  });
}
