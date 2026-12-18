import {managedGitHub} from '../src/control/orchestrator/adapters/managed-github.mjs';
import {readCandidateCheck} from '../src/github/candidate-check.mjs';
import {remediationBoard} from '@xieshu-v2/quality-center/remediation';
import {normalizeCheckoutState, normalizeDeliveryWork} from '@xieshu-v2/quality-runtime/work';
import {createLiveDeliverySource} from '@xieshu-v2/experiment-records/live-delivery-source';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {openProjectStore} from '../src/control/project-store.mjs';
import {deployVerifyFlow} from '../src/control/orchestrator/flows/deploy-verify.mjs';
import {singlePrDeliveryFlow} from '../src/control/orchestrator/flows/single-pr-delivery.mjs';
import {deliveryFromRun,readCheckouts,readWork,writeCheckouts,writeWork} from '@xieshu-v2/quality-runtime/work';
import {businessBaselineIndex} from '../packages/quality-center/src/business-baseline.mjs';
import {selectQualityRuns} from '../packages/quality-center/client/projection.js';
import {normalizeBusinessBaseline,normalizeSnapshot,bindDelivery,deliveryKey,qualityRecordFile,readQualityRecords,writeMainline} from '@xieshu-v2/quality-center/records';
import {renderOffline} from '@xieshu-v2/quality-center/offline';
import {defaultCandidateReport,taskStageLabel,candidateDiff,dataFreshness,describeRunCandidateMatch,evaluateTaskCandidate,governanceTrackingSummary,issueTrackingPortfolio,localMainlineList,verifyMergedDelivery} from '@xieshu-v2/quality-center/issue-tracking';
import {candidateDiffPanel,contextLinks,developingView,freshnessBanner,historyIssuesPanel,issueContextBar,localMainlinePanel,postMergeReviewPanel,triagePanel,viewModeBar} from '../packages/quality-center/client/issue-tracking-ui.js';
import {inspectLocalMainline} from '../scripts/quality/checkout.mjs';
import {refreshCheckouts,refreshTasks} from '../scripts/quality/task-progress.mjs';
import qualityProfile from '../profiles/dsh/quality.json' with {type:'json'};
import {startWorkbenchHost} from '../scripts/quality/workbench-host.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const SHA_D = 'd'.repeat(40);
const SHA_M = 'e'.repeat(40);
const DIGEST = '1'.repeat(64);
const ARTIFACT_DIGEST = '2'.repeat(64);

function makeCatalog(repository = 'acme/alpha', {extraCases = [], dropCaseId = null, defect = null} = {}) {
  const cases = [
    {id: 'c.ok', name: 'ok case', level: 'L1', file: 'test/core.test.mjs', behaviorIds: ['b.core']},
    {id: 'c.edge', name: 'edge case', level: 'L1', file: 'test/core.test.mjs', behaviorIds: ['b.edge']},
    ...extraCases,
  ].filter(c => c.id !== dropCaseId);
  return {
    schemaVersion: 1,
    repository,
    sourceSha: SHA_A,
    adapter: 'node',
    components: [
      {id: 'core', title: '核心引擎', responsibility: '主业务处理', paths: ['src/core.mjs']},
    ],
    behaviors: [
      {id: 'b.core', title: '核心流程', version: 1, feature: '核心能力', variant: 'normal',
        expect: '核心路径必须保持通过', componentIds: ['core'], interfaces: []},
      {id: 'b.edge', title: '边界处理', version: 1, feature: '边界保护', variant: 'boundary',
        ...(defect ? {defect} : {}),
        expect: '异常边界必须被拦截', componentIds: ['core'], interfaces: []},
    ],
    cases,
    quality: {templates: ['node'], framework: 'node:test', runtime: 'Node.js 24', rules: [], baseline: undefined},
  };
}

function makeSnapshot({
  repository = 'acme/alpha',
  runId = 'run-1',
  headSha = SHA_A,
  startedAt = '2026-12-10T01:00:00.000Z',
  round = {kind: 'mainline', branch: 'main', observedAt: startedAt},
  ci = undefined,
  statuses = {'c.ok': 'pass', 'c.edge': 'pass'},
  dirty = false,
  checkoutChanged = false,
  catalogOpts = {},
  truncated = false,
  omitSelectors = false,
  wholeFile = true,
  fileSuccess = undefined,
} = {}) {
  const catalog = makeCatalog(repository, catalogOpts);
  const byFile = Map.groupBy(catalog.cases, c => c.file);
  const files = [...byFile.entries()].map(([file, list]) => {
    const results = list.map(c => ({id: c.id, status: statuses[c.id] ?? 'pass'}));
    const success = fileSuccess === undefined ? results.every(r => r.status !== 'fail') : fileSuccess;
    return {file, success, wholeFile, enumerated: list.length, results};
  });
  const scan = {
    sourceCount: 1,
    testCount: files.length,
    truncated,
    sources: ['src/core.mjs'],
    tests: files.map(f => f.file),
    components: [],
    assemblies: [],
    ...(omitSelectors ? {} : {
      testSelectors: {
        truncated,
        files: files.map(f => ({
          file: f.file,
          count: f.results.length,
          matched: f.results.map(r => r.id),
          ambiguous: [],
          selectorDigest: DIGEST,
        })),
      },
    }),
  };
  return {
    schemaVersion: 1,
    mode: 'project-report',
    runId,
    headSha,
    startedAt,
    dirty,
    checkoutChanged,
    runtime: 'Node.js v24.19.0',
    catalogDigest: DIGEST,
    catalog,
    files,
    dependencies: [],
    governance: {scan},
    ...(ci ? {ci} : {round}),
  };
}

function makeBaseline(repository = 'acme/alpha', catalog = makeCatalog(repository)) {
  return {
    schemaVersion: 1,
    mode: 'business-baseline',
    version: 1,
    repository,
    sourceSha: SHA_A,
    digest: '9'.repeat(64),
    cases: catalog.cases,
    features: [
      {
        id: 'f.core', title: '核心交易保护', priority: 'critical', impact: '核心流程中断',
        requirements: [{
          behaviorId: 'b.core', version: 1, expect: '核心路径必须保持通过',
          componentIds: ['core'], interfaces: [], caseIds: ['c.ok'],
        }],
      },
      {
        id: 'f.edge', title: '边界拦截保护', priority: 'important', impact: '边界泄漏',
        requirements: [{
          behaviorId: 'b.edge', version: 1, expect: '异常边界必须被拦截',
          componentIds: ['core'], interfaces: [], caseIds: ['c.edge'],
        }],
      },
    ],
  };
}

function makeDelivery(overrides = {}) {
  return {
    runId: 'run-dev-1',
    rootRunId: 'run-dev-1',
    parentRunId: null,
    repository: 'acme/alpha',
    flowType: 'single-pr-delivery',
    kind: 'delivery',
    status: 'running',
    step: 'coding',
    issue: 518,
    title: '按 Issue 跟踪开发测试',
    pr: 101,
    prTitle: 'feat: issue tracking',
    branch: 'xieshu/issue-518-a',
    baseBranch: 'main',
    sha: SHA_B,
    baseSha: SHA_A,
    ciRunId: 501,
    ciAttempt: 1,
    mergeSha: null,
    mergeState: 'none',
    linkStatus: 'verified',
    ancestorOf: null,
    deliveryWorkflowId: 'wf-518',
    waitKind: null,
    remediationTaskId: null,
    deploy: [],
    createdAt: '2026-12-10T02:00:00.000Z',
    updatedAt: '2026-12-10T03:00:00.000Z',
    finishedAt: null,
    ...overrides,
  };
}

test('AC1/AC2/AC7: 主线失败不隐藏且缺证单列，四项下钻、跨仓同号隔离、多分支合并与反猜测归属', () => {
  const mainFail = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-fail', headSha: SHA_A,
    startedAt: '2026-12-10T01:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'fail'},
  });
  const prDeliveryA = {
    repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '501', attempt: 1,
    headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M,
  };
  const devBranchA = makeSnapshot({
    repository: 'acme/alpha', runId: 'dev-a', headSha: SHA_M,
    startedAt: '2026-12-10T02:30:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: prDeliveryA},
    statuses: {'c.ok': 'fail', 'c.edge': 'pass'},
  });
  const prDeliveryB = {
    repository: 'acme/alpha', event: 'pull_request', pr: 102, runId: '502', attempt: 1,
    headSha: SHA_C, baseSha: SHA_A, testedSha: SHA_D,
  };
  const devBranchB = makeSnapshot({
    repository: 'acme/alpha', runId: 'dev-b', headSha: SHA_D,
    startedAt: '2026-12-10T02:45:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: prDeliveryB},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  // Anti-guessing trap: branch name contains "518" and same SHA_B, but NOT owned by task #518.
  const orphanGuessTrap = makeSnapshot({
    repository: 'acme/alpha', runId: 'orphan-518', headSha: SHA_B,
    startedAt: '2026-12-10T02:46:00.000Z',
    round: {kind: 'development', branch: 'feature/issue-518-unrelated'},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const records = {
    snapshots: [mainFail, devBranchA, devBranchB, orphanGuessTrap],
    deliveries: [bindDelivery(devBranchA, ARTIFACT_DIGEST), bindDelivery(devBranchB, ARTIFACT_DIGEST)],
    mainlines: [
      {repository: 'acme/alpha', branch: 'main', headSha: SHA_A, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'},
      {repository: 'acme/missing', branch: 'main', headSha: SHA_D, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'},
    ],
    businessBaselines: [makeBaseline('acme/alpha')],
    issues: [],
    work: {
      schemaVersion: 1,
      checkedAt: '2026-12-10T04:00:00.000Z',
      truncated: false,
      projects: [
        {repository: 'acme/alpha', baseBranch: 'main', state: 'active'},
        {repository: 'acme/beta', baseBranch: 'main', state: 'active'}, // enrolled, zero snapshots!
      ],
      deliveries: [
        makeDelivery({runId: 'dev-run-a', repository: 'acme/alpha', issue: 518, branch: 'xieshu/issue-518-a', pr: 101, sha: SHA_B, ciRunId: 501, ciAttempt: 1}),
        makeDelivery({runId: 'dev-run-b', repository: 'acme/alpha', issue: 518, branch: 'xieshu/issue-518-b', pr: 102, sha: SHA_C, ciRunId: 502, ciAttempt: 1}),
        // Same issue #518 in another repository must stay strictly isolated.
        makeDelivery({runId: 'beta-run-518', repository: 'acme/beta', issue: 518, title: '另一仓的同号工单', branch: 'feat/beta-518', pr: 7, sha: SHA_D, ciRunId: 601, ciAttempt: 1}),
        // No issue fallback + unverified link/merge state.
        makeDelivery({runId: 'no-issue-run', repository: 'acme/alpha', issue: null, title: null, pr: 205, prTitle: 'chore: no issue pr', branch: 'chore/no-issue', linkStatus: 'unverified', sha: SHA_D, ciRunId: null, ciAttempt: null}),
      ],
    },
  };

  const portfolio = issueTrackingPortfolio(records);

  // AC1 & R06: Mainline alerts include failing repo (not hidden), missing-evidence repo, AND enrolled-only repo (acme/beta).
  assert.equal(portfolio.triage.mainlineAlerts.length, 3);
  const alphaAlert = portfolio.triage.mainlineAlerts.find(a => a.repository === 'acme/alpha');
  assert.equal(alphaAlert.kind, 'failed');
  assert.deepEqual(alphaAlert.failedCases.map(c => c.id), ['c.edge']);
  assert.deepEqual(alphaAlert.failedCases[0].componentIds, ['core']);
  assert.equal(portfolio.triage.mainlineAlerts.find(a => a.repository === 'acme/missing')?.kind, 'missing');
  assert.equal(portfolio.triage.mainlineAlerts.find(a => a.repository === 'acme/beta')?.kind, 'missing');

  // AC1: Dev failures drill-down points straight to acme/alpha #518 dev-a failing c.ok.
  assert.equal(portfolio.triage.devFailures.length, 1);
  assert.equal(portfolio.triage.devFailures[0].repository, 'acme/alpha');
  assert.equal(portfolio.triage.devFailures[0].issue, 518);
  assert.equal(portfolio.triage.devFailures[0].failedCases[0].id, 'c.ok');

  // AC2: Multi-branch same issue merged into one group with 2 items.
  const alphaDev = portfolio.developingByRepo.get('acme/alpha');
  const issue518 = alphaDev.groups.find(g => g.issue === 518);
  assert.equal(issue518.items.length, 2);
  assert.equal(issue518.branchCount, 2);
  assert.deepEqual(issue518.prs.sort((a, b) => a - b), [101, 102]);
  assert.equal(issue518.validationStatus, 'failed');

  // AC2: Anti-guessing: orphan branch named "feature/issue-518-unrelated" with same SHA is NOT merged into #518.
  const orphanGroup = alphaDev.groups.find(g => g.issue === null && g.branches.includes('feature/issue-518-unrelated'));
  assert.ok(orphanGroup);
  assert.equal(orphanGroup.fallbackLabel, true);
  assert.equal(orphanGroup.unverifiedLink, true);

  // AC2: No-issue task falls back to PR title and flags unverified link.
  const noIssueGroup = alphaDev.groups.find(g => g.prs.includes(205));
  assert.match(noIssueGroup.title, /PR #205 · chore: no issue pr/);
  assert.equal(noIssueGroup.unverifiedLink, true);

  // AC2: Cross-repo same issue isolation + enrolled repo without any snapshots still shown as "暂无测试".
  const betaDev = portfolio.developingByRepo.get('acme/beta');
  assert.equal(betaDev.hasSnapshots, false);
  assert.equal(betaDev.groups.length, 1);
  assert.equal(betaDev.groups[0].issue, 518);
  assert.equal(betaDev.groups[0].validationStatus, 'no-test');

  // Render UI checks: triage drill-down & developing view & source degradation warning.
  const triageHtml = triagePanel(portfolio, 'mainline');
  assert.match(triageHtml, /主线异常.*c\.edge.*整改入口/s);
  const devHtml = developingView(portfolio, {offline: true});
  assert.match(devHtml, /#518 按 Issue 跟踪开发测试.*2 个分支.*展开 2 个分支/s);
  assert.match(devHtml, /acme\/beta.*暂无测试快照.*#518 另一仓的同号工单.*暂无测试/s);
  assert.match(devHtml, /待核对/);

  // AC7: Degraded / truncated sources never appear all-normal.
  records.work.truncated = true;
  const degraded = issueTrackingPortfolio(records);
  assert.equal(degraded.freshness.degraded, true);
  const banner = freshnessBanner(degraded.freshness, {offline: false});
  assert.match(banner, /data-source-degraded="true".*已截断/s);
});

test('AC3/AC4: 候选换版旧绿灯失效、上下文链接在线/离线分离、默认对照主线差异与缺证不计零差异', () => {
  const mainOk = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-1', headSha: SHA_A,
    startedAt: '2026-12-10T01:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  // PR snapshot tested candidate SHA_B (all pass), merged with SHA_A into testedSha SHA_M.
  const prDelivery = {
    repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '9001', attempt: 1,
    headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M,
  };
  const prSnapOldCandidate = makeSnapshot({
    repository: 'acme/alpha', runId: 'pr-old-green', headSha: SHA_M,
    startedAt: '2026-12-10T02:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: prDelivery},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const pinned = bindDelivery(prSnapOldCandidate, ARTIFACT_DIGEST);

  // Task has moved on to a NEW candidate SHA_C! Old green PR snapshot for SHA_B must NOT represent SHA_C.
  const taskMoved = makeDelivery({
    runId: 'dev-run-moved', repository: 'acme/alpha', issue: 518, pr: 101,
    branch: 'xieshu/issue-518', sha: SHA_C,
  });
  const recordsMoved = {
    snapshots: [mainOk, prSnapOldCandidate],
    deliveries: [pinned],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_A, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'}],
    businessBaselines: [makeBaseline('acme/alpha')],
    issues: [],
    work: {schemaVersion: 1, checkedAt: '2026-12-10T03:00:00.000Z', truncated: false, projects: [], deliveries: [taskMoved]},
  };
  const portfolio = issueTrackingPortfolio(recordsMoved);
  const group = portfolio.developingByRepo.get('acme/alpha').groups[0];
  assert.equal(group.validationStatus, 'stale-candidate');
  assert.equal(group.items[0].candidate.matchState, 'mismatch');

  // Online with mounted workbench pages -> shows internal links; offline -> hides internal links and preserves IDs.
  const onlineBar = issueContextBar({
    repository: 'acme/alpha', group, selectedItem: group.items[0], current: prSnapOldCandidate,
    links: {issues: '/xieshu/projects/issues', orchestration: '/xieshu/orchestration/', approvals: '/xieshu/projects/approvals', deliveries: '/xieshu/experiments/deliveries'},
    offline: false,
  });
  assert.match(onlineBar, /data-candidate-mismatch="true".*旧绿灯不能代表新候选/s);
  assert.match(onlineBar, /\/xieshu\/projects\/issues\?repo=acme%2Falpha&amp;issue=518/);
  assert.match(onlineBar, /\/xieshu\/orchestration\/\?repo=acme%2Falpha#run=dev-run-moved/);
  assert.match(onlineBar, /\/xieshu\/projects\/approvals\?repo=acme%2Falpha/);

  const offlineBar = issueContextBar({
    repository: 'acme/alpha', group, selectedItem: group.items[0], current: prSnapOldCandidate,
    links: {}, offline: true,
  });
  assert.doesNotMatch(offlineBar, /\/xieshu\/projects\/|\/xieshu\/orchestration\//);
  assert.match(offlineBar, /可核对标识.*工单 #518.*PR #101.*任务 dev-run-moved/s);

  // AC4: Candidate diff against verified remote mainline: added case, removed case, new failure, business regression.
  const devRegressed = makeSnapshot({
    repository: 'acme/alpha', runId: 'dev-diff', headSha: SHA_C,
    startedAt: '2026-12-10T03:00:00.000Z',
    round: {kind: 'development', branch: 'xieshu/issue-518'},
    catalogOpts: {
      dropCaseId: 'c.edge',
      extraCases: [{id: 'c.new', name: 'new case', level: 'L1', file: 'test/core.test.mjs', behaviorIds: ['b.core']}],
    },
    statuses: {'c.ok': 'fail', 'c.new': 'pass'},
  });
  const diff = candidateDiff(devRegressed, {...recordsMoved, snapshots: [mainOk, devRegressed]});
  assert.equal(candidateDiff(mainOk, recordsMoved, {baseRun: devRegressed}).comparable, false);
  assert.equal(candidateDiff(devRegressed, recordsMoved, {baseRun: mainOk}).comparable, true);
  assert.equal(diff.comparable, true);
  assert.equal(diff.comparisonSource, 'mainline');
  assert.deepEqual(diff.addedCases.map(c => c.id), ['c.new']);
  assert.deepEqual(diff.removedCases.map(c => c.id), ['c.edge']);
  assert.deepEqual(diff.newFailures.map(c => c.id), ['c.ok']);
  assert.equal(diff.business.hasBaseline, true);
  const gap = structuredClone(devRegressed);
  gap.files[0].success = true;
  gap.files[0].results[0].status = 'pass';
  const gapDiff = candidateDiff(gap, {...recordsMoved, snapshots: [mainOk, gap]});
  assert.deepEqual(gapDiff.business.regressedFeatures, []);
  assert.deepEqual(gapDiff.business.failedFeatures, []);
  assert.deepEqual(gapDiff.business.gapFeatures.map(f => f.id), ['f.edge']);
  assert.match(candidateDiffPanel(gapDiff), /业务保护缺口/);
  assert.ok(diff.business.regressedFeatures.some(f => f.id === 'f.core'));
  assert.ok(diff.affectedComponents.some(c => c.id === 'core'));
  assert.ok(diff.reviewItems.some(i => i.kind === 'removed'));
  const diffHtml = candidateDiffPanel(diff, {alternatives: [mainOk], selectedBaseId: mainOk.runId});
  assert.match(diffHtml, /\+1 \/ −1.*新增失败.*c\.ok.*核心交易保护/s);

  for (const hour of ['02','03','04']) {
    const reference = {...mainOk,startedAt:'2026-12-10T'+hour+':00:00.000Z'};
    const pair = candidateDiff(devRegressed,{...recordsMoved,snapshots:[devRegressed,reference]});
    assert.equal(pair.baseline,reference);
    assert.equal(pair.comparable,true);
    assert.equal(pair.chronological,hour === '02');
    assert.deepEqual(pair.business.failedFeatures.map(f=>f.id),['f.core']);
    assert.deepEqual(pair.business.regressedFeatures.map(f=>f.id),hour === '02' ? ['f.core'] : []);
    if (!pair.chronological) assert.match(candidateDiffPanel(pair),/业务保护退化.*依据不足.*核心交易保护 · 失败.*未推断业务保护退化/s);
  }

  // AC4: Missing remote mainline -> NOT zero diff, explains exact reason.
  const noBaseline = candidateDiff(devRegressed, {...recordsMoved, mainlines: []});
  assert.equal(noBaseline.comparable, false);
  assert.equal(noBaseline.addedCases, null);
  assert.equal(noBaseline.newFailures, null);
  assert.match(noBaseline.reason, /尚未核对/);
  const unavailHtml = candidateDiffPanel(noBaseline, {alternatives: []});
  assert.match(unavailHtml, /未计为零差异.*尚未核对/s);
});

test('AC5: 合入后待主线复核逐项校验、范围缩小/移除/缺整文件/截断/无映射保留待核实、无关失败不误判重现、多 PR 不提前整单归档与四阶段分离', () => {
  const beforeMain = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-before', headSha: SHA_A,
    startedAt: '2026-12-10T01:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
    catalogOpts: {defect: '#518'},
  });
  const candDelivery = {
    repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '501', attempt: 1,
    headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_C,
  };
  const candidatePass = makeSnapshot({
    repository: 'acme/alpha', runId: 'pr-cand-1', headSha: SHA_C,
    startedAt: '2026-12-10T03:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: candDelivery},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
    catalogOpts: {defect: '#518'},
  });
  const afterMainPass = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-after', headSha: SHA_M,
    startedAt: '2026-12-10T05:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
    catalogOpts: {defect: '#518'},
  });
  const mergedTask = makeDelivery({
    runId: 'merged-1', status: 'completed', step: 'merging',
    issue: 518, pr: 101, sha: SHA_B, baseSha: SHA_A, ciRunId: 501, ciAttempt: 1,
    mergeSha: SHA_M, mergeState: 'merged',
    finishedAt: '2026-12-10T04:00:00.000Z',
    scope: {caseIds: ['c.edge'], behaviorIds: ['b.edge'], baseSha: SHA_A},
    deploy: [{
      runId: 'dep-1', environment: 'staging', targetSha: SHA_M,
      deployStatus: 'deployed', verifyStatus: 'passed', updatedAt: '2026-12-10T05:30:00.000Z',
    }],
  });
  const baseRecords = {
    snapshots: [beforeMain, candidatePass, afterMainPass],
    deliveries: [bindDelivery(candidatePass, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T05:00:00.000Z', status: 'verified'}],
    businessBaselines: [makeBaseline('acme/alpha')],
    issues: [],
    work: {schemaVersion: 1, checkedAt: '2026-12-10T06:00:00.000Z', truncated: false, projects: [], deliveries: [mergedTask]},
  };

  // 1. Happy path: mainline covers mergeSha + verified pre-merge candidate + whole-file pass -> verified & archived.
  const okVer = verifyMergedDelivery(mergedTask, baseRecords);
  assert.equal(okVer.status, 'verified');
  assert.equal(okVer.archived, true);
  for (const [renamed, expected] of [[null,'verified'], ['c.edge','review'], ['c.ok','verified']]) {
    const baseline = makeBaseline();
    delete baseline.digest;
    baseline.features[1].requirements[0].defect = '#518';
    if (renamed) baseline.cases.find(c => c.id === renamed).name = 'prior name';
    const records = {...baseRecords, businessBaselines:[normalizeBusinessBaseline(baseline)]};
    const result = verifyMergedDelivery(mergedTask,records);
    assert.equal(result.status,expected,JSON.stringify(result));
    assert.equal(result.archived,expected === 'verified');
    assert.equal(governanceTrackingSummary(records,mergedTask.repository)?.pendingReviewCount ?? 0,Number(expected !== 'verified'));
    if (renamed === 'c.edge') assert.match(result.checks.find(c => c.kind === 'business').detail,/c.edge.*名称/);
  }
  for (const [enumerated, ambiguous, failed, expected, candidateCount, omitCount, currentCount] of [
    [2,false,false,'verified',3,false,3],
    [2,false,false,'review',3,true], [2,false,true,'reopened',3,true],
    [2,false,false,'verified',2,true], [2,false,false,'verified',undefined,true],
    [2,false,false,'review',3], [3,false,false,'review',2],
    [2,false,false,'verified',2], [2,false,true,'reopened',3],
    [2, false, false, 'verified'], [3, false, false, 'review'],
    [2, true, false, 'review'], [3, false, true, 'reopened'],
  ]) {
    const [before, candidate, after] = [beforeMain, candidatePass, afterMainPass].map(row => {
      const report = structuredClone(row);
      delete report.catalog.quality;
      return report;
    });
    before.files[0].enumerated = enumerated;
    if (omitCount) delete after.files[0].enumerated;
    if (currentCount) after.files[0].enumerated = currentCount;
    if (candidateCount) candidate.files[0].enumerated = candidateCount;
    else {
      candidate.files[0].wholeFile = false;
      delete candidate.files[0].enumerated;
    }
    if (ambiguous) {
      const selectors = after.governance.scan.testSelectors.files[0];
      selectors.ambiguous = [selectors.matched.pop()];
    }
    if (failed) {
      after.files[0].success = false;
      after.files[0].results[1].status = 'fail';
    }
    const snapshots = [before,candidate,after].map(row => normalizeSnapshot(row));
    const records = {...baseRecords,snapshots,deliveries:[bindDelivery(snapshots[1], ARTIFACT_DIGEST)]};
    const result = verifyMergedDelivery(mergedTask,records);
    assert.equal(result.status,expected,JSON.stringify(result));
    assert.equal(result.archived,expected === 'verified');
    assert.equal(governanceTrackingSummary(records,mergedTask.repository)?.pendingReviewCount ?? 0,Number(expected !== 'verified'));
    if (expected === 'review') {
      const check = result.checks.find(c => c.id === 'c.edge');
      assert.equal(check.status,'incomplete');
      assert.match(check.detail,ambiguous ? /选择器/ : /动态/);
    }
  }
  const conflict = structuredClone(afterMainPass);
  conflict.catalog.repository = 'Acme/Alpha';
  conflict.files[0].success = false;
  conflict.files[0].results[1].status = 'fail';
  for (const pair of [[conflict,afterMainPass],[afterMainPass,conflict]]) {
    const records = {...baseRecords, snapshots:[beforeMain,candidatePass,...pair]};
    assert.equal(verifyMergedDelivery(mergedTask,records).archived,false);
    assert.equal(governanceTrackingSummary(records,mergedTask.repository).pendingReviewCount,1);
  }
  const explicit = {...mergedTask, scope: {...mergedTask.scope, sourceRunId: beforeMain.runId}};
  assert.equal(verifyMergedDelivery(explicit, baseRecords).status, 'verified');
  const original = makeSnapshot({runId: 'actual-source', catalogOpts: {extraCases: [
    {id: 'c.gone', name: 'gone', level: 'L1', file: 'test/core.test.mjs', behaviorIds: ['b.edge']},
  ]}});
  const wrong = {...beforeMain, headSha: SHA_D};
  assert.equal(verifyMergedDelivery(explicit, {...baseRecords,
    snapshots: [original, wrong, candidatePass, afterMainPass]}).status, 'review');
  for (const patch of [{headSha: SHA_D}, {dirty: true}, {checkoutChanged: true},
    {round: {...beforeMain.round, branch: 'other'}}, {startedAt: candidatePass.startedAt},
    {catalog: {...beforeMain.catalog, repository: 'acme/other'}}]) {
    const records = {...baseRecords, snapshots: [{...beforeMain, ...patch}, candidatePass, afterMainPass]};
    assert.equal(verifyMergedDelivery(explicit, records).status, 'review', JSON.stringify(patch));
  }
  for (const patch of [{baseSha: SHA_D}, {scope: {...explicit.scope, baseSha: SHA_D}}]) {
    assert.equal(verifyMergedDelivery({...explicit, ...patch}, baseRecords).status, 'review');
  }
  for (const overrides of [{testedSha: SHA_D}, {testedBaseSha: SHA_D}, {ciPending: true}, {scope: {...mergedTask.scope, truncated: true}}]) {
    assert.equal(verifyMergedDelivery({...mergedTask, ...overrides}, baseRecords).archived, false);
  }
  const projects = [{repository: 'acme/alpha', status: 'ready'}, {repository: 'acme/beta', status: 'unavailable'}];
  for (const [rows, ready] of [[projects, true], [[], false], [projects.slice(0, 1), false], [projects.slice(1), false]]) {
    const records = {...baseRecords, monitor: {attempt: {projects: rows}}};
    assert.equal(verifyMergedDelivery(mergedTask, records).archived, ready);
    assert.equal(governanceTrackingSummary(records, mergedTask.repository)?.degraded ?? false, !ready);
    assert.equal(dataFreshness(records, 'acme/beta').degraded, true);
  }
  for (const wholeFile of [true, false]) {
    const records = structuredClone(baseRecords);
    const [before, candidate, after] = records.snapshots;
    for (const snap of records.snapshots) {
      snap.catalog.contracts = [{id: 'api', providerId: 'core', consumers: [], paths: []}];
      if (snap !== before) snap.catalog.behaviors[0].interfaces = ['api'];
      delete snap.catalog.behaviors[1].defect;
    }
    records.deliveries = [bindDelivery(candidate, ARTIFACT_DIGEST)];
    after.files[0].wholeFile = wholeFile;
    const result = verifyMergedDelivery({...mergedTask, scope: {findingIds: ['coverage.api.core']}}, records);
    assert.equal(result.archived, wholeFile, JSON.stringify(result));
  }
  for (const id of ['ambiguous.c_dedge', 'unconfirmed.c_dedge', 'recovery.driver.core', 'inventory.selectors', 'unmapped.b_dedge']) {
    const records = structuredClone(baseRecords);
    const [before, candidate, after] = records.snapshots;
    const selectors = before.governance.scan.testSelectors.files[0];
    for (const snap of records.snapshots) {
      delete snap.catalog.behaviors[1].defect;
      if (id.startsWith('recovery')) {
        snap.catalog.quality.templates = ['driver'];
        snap.catalog.components[0].type = 'driver';
        if (snap !== before) {
          snap.catalog.behaviors.push({...snap.catalog.behaviors[1], id: 'b.recover', variant: 'recovery'});
          snap.catalog.cases[1].behaviorIds.push('b.recover');
        }
      }
    }
    if (id.startsWith('ambiguous')) selectors.ambiguous.push('c.edge');
    if (id.startsWith('unconfirmed')) {
      selectors.matched.pop();
      before.files[0].results[1].status = 'skip';
    }
    if (id.startsWith('inventory') || id.startsWith('unmapped')) {
      selectors.matched.pop();
      before.catalog.cases.pop();
      before.files[0].results.pop();
    }
    records.deliveries = [bindDelivery(candidate, ARTIFACT_DIGEST)];
    for (const wholeFile of [true, false]) {
      after.files[0].wholeFile = wholeFile;
      const result = verifyMergedDelivery({...mergedTask, scope: {findingIds: [id]}}, records);
      assert.equal(result.archived, wholeFile, id + JSON.stringify(result));
    }
  }
  for (const terminal of [mergedTask, makeDelivery({status: 'cancelled'})]) {
    const records = {...baseRecords, work: {...baseRecords.work, deliveries: [terminal]}};
    const portfolio = issueTrackingPortfolio(records);
    assert.equal(portfolio.historyByRepo.get(terminal.repository).length, 1);
    assert.equal(portfolio.developingByRepo.has(terminal.repository), false,
      '已归档或取消的 PR 不得作为无归属开发轮次重复出现');
    assert.equal(governanceTrackingSummary(records, terminal.repository)?.developingCount ?? 0, 0);
  }

  for (const sourceRunId of [undefined, 'main-before', 'lost']) {
    const scoped = {...mergedTask, scope: {...mergedTask.scope, sourceRunId}};
    const snapshots = sourceRunId === 'lost' ? baseRecords.snapshots : [candidatePass, afterMainPass];
    const result = verifyMergedDelivery(scoped, {...baseRecords, snapshots});
    assert.equal(result.archived, false);
    assert.equal(result.status, 'review');
  }
  const gone = {id: 'c.gone', name: 'gone', file: 'test/core.test.mjs', level: 'L1', behaviorIds: ['b.edge']};
  const wider = makeSnapshot({runId: 'main-before', catalogOpts: {defect: '#518', extraCases: [gone]}});
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [wider, candidatePass, afterMainPass]}).archived, false);

  // 2. Scoped failure path: original issue case c.edge fails on mainline -> reopened (back to pending).
  const afterMainFail = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-after', headSha: SHA_M,
    startedAt: '2026-12-10T05:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'fail'},
    catalogOpts: {defect: '#518'},
  });
  const failVer = verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [beforeMain, candidatePass, afterMainFail]});
  assert.equal(failVer.status, 'reopened');
  assert.equal(failVer.archived, false);

  // 2b. Unrelated failure path: unrelated case c.ok fails on mainline while #518's c.edge passes -> NOT reopened!
  const afterMainUnrelatedFail = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-after', headSha: SHA_M,
    startedAt: '2026-12-10T05:00:00.000Z',
    statuses: {'c.ok': 'fail', 'c.edge': 'pass'},
    catalogOpts: {defect: '#518'},
  });
  const unrelatedVer = verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [beforeMain, candidatePass, afterMainUnrelatedFail]});
  assert.equal(unrelatedVer.status, 'review');
  assert.notEqual(unrelatedVer.status, 'reopened');
  assert.equal(unrelatedVer.archived, false);

  // 3. No mapping -> review (kept for verification, never auto-archived).
  const unmappedTask = {...mergedTask, issue: 999, scope: null};
  const unmappedVer = verifyMergedDelivery(unmappedTask, baseRecords);
  assert.equal(unmappedVer.status, 'review');
  assert.equal(unmappedVer.archived, false);
  assert.match(unmappedVer.reason, /验收映射/);

  // 4. Case removed / missing wholeFile / scan truncated / missing selectors / missing candidate / degraded work -> review (never archived).
  const removedCaseMain = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-after', headSha: SHA_M,
    startedAt: '2026-12-10T05:00:00.000Z',
    catalogOpts: {dropCaseId: 'c.edge', defect: '#518'},
    statuses: {'c.ok': 'pass'},
  });
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [beforeMain, candidatePass, removedCaseMain]}).status, 'review');
  const noWholeFileMain = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-after', headSha: SHA_M,
    startedAt: '2026-12-10T05:00:00.000Z',
    catalogOpts: {defect: '#518'},
    wholeFile: false,
  });
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [beforeMain, candidatePass, noWholeFileMain]}).status, 'review');
  const truncatedMain = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-after', headSha: SHA_M,
    startedAt: '2026-12-10T05:00:00.000Z',
    catalogOpts: {defect: '#518'},
    truncated: true,
  });
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [beforeMain, candidatePass, truncatedMain]}).status, 'review');
  const noSelectorsMain = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-after', headSha: SHA_M,
    startedAt: '2026-12-10T05:00:00.000Z',
    catalogOpts: {defect: '#518'},
    omitSelectors: true,
  });
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [beforeMain, candidatePass, noSelectorsMain]}).status, 'review');
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [beforeMain, afterMainPass]}).status, 'review'); // missing candidate
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, work: {...baseRecords.work, truncated: true}}).status, 'review'); // truncated work

  // 4b. Tracked finding mapped to issue without matching case -> review (never ignore unsupported tracked finding).
  const brokenTrackBase = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-before', headSha: SHA_A,
    startedAt: '2026-12-10T01:00:00.000Z',
    catalogOpts: {defect: '#518'},
  });
  brokenTrackBase.catalog.quality.tracking = [{id: 'test.deleted_case', ticket: '#518', owner: 'dev'}];
  assert.equal(verifyMergedDelivery(mergedTask, {...baseRecords, snapshots: [brokenTrackBase, candidatePass, afterMainPass]}).status, 'review');

  // 5. Multi-PR same issue: PR #101 passed verification, PR #102 still in-flight -> issue NOT archived early!
  const secondPr = makeDelivery({runId: 'in-flight-2', issue: 518, pr: 102, branch: 'xieshu/issue-518-p2', status: 'running'});
  const multiPortfolio = issueTrackingPortfolio({
    ...baseRecords,
    work: {...baseRecords.work, deliveries: [mergedTask, secondPr]},
  });
  const pending = multiPortfolio.pendingReviewByRepo.get('acme/alpha');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].archived, false);
  assert.equal(pending[0].multiPrPending, true);
  assert.equal(multiPortfolio.historyByRepo.get('acme/alpha'), undefined);

  // Render four separate stages (merge / mainline review / deploy / env verify) and non-auto-close note.
  const reviewHtml = postMergeReviewPanel(multiPortfolio, {offline: true});
  assert.match(reviewHtml, /1\. 合入.*2\. 主线复核.*部署.*环境验收/s);
  assert.match(reviewHtml, /staging.*已部署.*环境验收通过/s);
  assert.match(reviewHtml, /多 PR 关联同一 Issue.*整单暂不归档/s);
  assert.match(reviewHtml, /不自动关闭工单/);
});

test('AC6: 本地主线真实 Git 检出支持非 main 默认分支、同步/领先/落后/分叉/脏状态，独立任务工作树绝不冒充本地主线', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xieshu-local-main-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const repoDir = join(dir, 'repo');
  const taskWt = join(dir, 'task-wt');
  const centerDir = join(dir, 'center');
  await mkdir(repoDir, {recursive: true});
  await mkdir(centerDir, {recursive: true});

  git(repoDir, 'init', '-b', 'trunk');
  git(repoDir, 'config', 'user.email', 'test@example.com');
  git(repoDir, 'config', 'user.name', 'Test');
  git(repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/non-main.git');
  await writeFile(join(repoDir, 'a.txt'), 'v1\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'init');
  const sha1 = git(repoDir, 'rev-parse', 'HEAD');

  const marker = join(dir, 'monitor-ran');
  const monitor = join(dir, 'monitor');
  await writeFile(monitor, '#!/bin/sh\ntouch "' + marker + '"\n', {mode: 0o755});
  git(repoDir, 'config', 'core.fsmonitor', monitor);
  // 1. Synced on non-main default branch 'trunk'
  const synced = inspectLocalMainline(repoDir, {repository: 'acme/non-main', defaultBranch: 'trunk', remoteHeadSha: sha1});
  git(repoDir, 'config', '--unset', 'core.fsmonitor');
  await assert.rejects(readFile(marker), {code: 'ENOENT'});
  assert.equal(synced.checkoutRole, 'mainline-checkout');
  assert.equal(synced.syncStatus, 'synced');
  assert.equal(synced.dirty, false);
  assert.equal(synced.defaultBranch, 'trunk');

  // 2. Ahead on 'trunk' + dirty uncommitted modification
  await writeFile(join(repoDir, 'a.txt'), 'v2\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'local ahead');
  const sha2 = git(repoDir, 'rev-parse', 'HEAD');
  await writeFile(join(repoDir, 'dirty.txt'), 'wip\n');
  const aheadDirty = inspectLocalMainline(repoDir, {repository: 'acme/non-main', defaultBranch: 'trunk', remoteHeadSha: sha1});
  assert.equal(aheadDirty.syncStatus, 'ahead');
  assert.equal(aheadDirty.ahead, 1);
  assert.equal(aheadDirty.behind, 0);
  assert.equal(aheadDirty.dirty, true);
  assert.equal(aheadDirty.dirtyCount, 1);
  git(repoDir,'config','status.showUntrackedFiles','no');
  assert.equal(git(repoDir,'status','--porcelain'),'');
  const hidden = inspectLocalMainline(repoDir,{repository:'acme/non-main',defaultBranch:'trunk',remoteHeadSha:sha2});
  assert.equal(hidden.dirty,true);
  assert.equal(hidden.dirtyCount,1);
  await rm(join(repoDir, 'dirty.txt'));
  assert.equal(inspectLocalMainline(repoDir,{repository:'acme/non-main',defaultBranch:'trunk',remoteHeadSha:sha2}).dirty,false);
  git(repoDir,'config','--unset','status.showUntrackedFiles');

  // 3. Behind when remote is ahead (sha2) and local checked out at sha1 on trunk
  git(repoDir, 'branch', 'remote-tip', sha2);
  git(repoDir, 'reset', '--hard', sha1);
  const behind = inspectLocalMainline(repoDir, {repository: 'acme/non-main', defaultBranch: 'trunk', remoteHeadSha: sha2});
  assert.equal(behind.syncStatus, 'behind');
  assert.equal(behind.behind, 1);
  assert.equal(behind.ahead, 0);

  // Both endpoints exist in this genuine depth-one clone, but ancestry is cut.
  const shallow = join(dir,'shallow');
  git(dir,'clone','--depth=1','--no-single-branch','file://' + repoDir,shallow);
  git(shallow,'remote','set-url','origin','https://github.com/acme/non-main.git');
  assert.equal(git(shallow,'rev-parse','--is-shallow-repository'),'true');
  assert.equal(git(shallow,'cat-file','-t',sha2),'commit');
  assert.match(git(shallow,'rev-list','--left-right','--count',sha2 + '...' + sha1),/^1\s+1$/);
  const inspect = remoteHeadSha => inspectLocalMainline(shallow,{repository:'acme/non-main',defaultBranch:'trunk',remoteHeadSha});
  const partial = inspect(sha2);
  assert.deepEqual([partial.syncStatus,partial.ahead,partial.behind],['unknown',null,null]);
  assert.match(partial.reason,/浅克隆/);
  assert.equal(inspect(sha1).syncStatus,'synced');

  // 4. Diverged
  await writeFile(join(repoDir, 'b.txt'), 'diverge\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'diverge');
  const diverged = inspectLocalMainline(repoDir, {repository: 'acme/non-main', defaultBranch: 'trunk', remoteHeadSha: sha2});
  assert.equal(diverged.syncStatus, 'diverged');
  assert.equal(diverged.ahead, 1);
  assert.equal(diverged.behind, 1);

  // 5. Missing remote SHA in local objects -> unknown (never auto-fetch)
  const unknownMissing = inspectLocalMainline(repoDir, {repository: 'acme/non-main', defaultBranch: 'trunk', remoteHeadSha: 'f'.repeat(40)});
  assert.equal(unknownMissing.syncStatus, 'unknown');
  assert.match(unknownMissing.reason, /未自动拉取/);

  // 6. Linked task worktree must NEVER impersonate local mainline!
  git(repoDir, 'worktree', 'add', '-b', 'xieshu/issue-9', taskWt, sha1);
  const wtState = inspectLocalMainline(taskWt, {repository: 'acme/non-main', defaultBranch: 'trunk', remoteHeadSha: sha1});
  assert.equal(wtState.isLinkedWorktree, true);
  assert.equal(wtState.checkoutRole, 'task-worktree');
  assert.equal(wtState.syncStatus, 'unknown');
  assert.match(wtState.reason, /独立任务工作树/);

  // Persist via refreshCheckouts and pair with matching local test snapshot.
  await writeMainline(centerDir, {repository: 'acme/non-main', branch: 'trunk', headSha: sha2, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'});
  await refreshCheckouts({directory: centerDir}, [{repository: 'acme/non-main', root: repoDir}]);
  const stored = await readCheckouts(centerDir);
  assert.equal(stored.checkouts[0].syncStatus, 'diverged');
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Verify localMainlineList matches clean trunk snapshot and rejects task-worktree.
  const localHead = git(repoDir, 'rev-parse', 'HEAD');
  const localSnap = makeSnapshot({
    repository: 'acme/non-main', runId: 'local-trunk-1', headSha: localHead,
    round: {kind: 'development', branch: 'trunk'},
  });
  const rows = localMainlineList({
    snapshots: [localSnap],
    mainlines: [{repository: 'acme/non-main', branch: 'trunk', headSha: sha2, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'}],
    checkouts: {schemaVersion: 1, checkedAt: '2026-12-10T02:00:00.000Z', truncated: false, checkouts: [diverged]},
  });
  assert.equal(rows[0].matchedTest.snapshot.runId, 'local-trunk-1');
  const wtRows = localMainlineList({
    snapshots: [localSnap],
    checkouts: {schemaVersion: 1, checkedAt: '2026-12-10T02:00:00.000Z', truncated: false, checkouts: [wtState]},
  });
  assert.equal(wtRows[0].matchedTest, null);
  assert.match(localMainlinePanel({localMainlines: wtRows}), /独立任务工作树（非本地主线）/);
});

test('AC2/AC5/AC7: refreshTasks 从登记库同步普通交付、祖先核实与部署验收，且离线页与 DSH 宿主路由完整', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xieshu-work-sync-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const repoDir = join(dir, 'repo');
  const centerDir = join(dir, 'center');
  const registryPath = join(dir, 'registry.sqlite');
  await mkdir(repoDir, {recursive: true});
  await mkdir(centerDir, {recursive: true});

  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'test@example.com');
  git(repoDir, 'config', 'user.name', 'Test');
  git(repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/alpha.git');
  await writeFile(join(repoDir, 'f.txt'), '1\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'base');
  const baseSha = git(repoDir, 'rev-parse', 'HEAD');
  await writeFile(join(repoDir, 'f.txt'), '2\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'merge');
  const mergeSha = git(repoDir, 'rev-parse', 'HEAD');
  await writeFile(join(repoDir, 'f.txt'), '3\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'head');
  const headSha = git(repoDir, 'rev-parse', 'HEAD');

  const store = openProjectStore(registryPath);
  store.save({
    profile: {repository: 'acme/alpha', localPath: repoDir, baseBranch: 'main', defaultBranch: 'main'},
    state: 'active',
  });
  store.save({
    profile: {repository: 'acme/empty-enrolled', localPath: join(dir, 'none'), baseBranch: 'release', defaultBranch: 'release'},
    state: 'active',
  });
  // Merged regular delivery + matching deploy-verify run
  store.orchestrator.createRun({
    runId: 'reg-merged-1',
    flowType: 'single-pr-delivery',
    repository: 'acme/alpha',
    externalRef: 'issue:42',
    status: 'completed',
    currentStep: 'merging',
    context: {
      issue: 42, title: '普通交付修复', pr: 77, branch: 'xieshu/issue-42', baseBranch: 'main',
      sha: mergeSha, baseSha, mergeSha,
    },
    steps: [{stepId: 'merging', label: '合并', kind: 'action', status: 'completed', output: {mergeSha}}],
  });
  store.orchestrator.createRun({
    runId: 'dep-42',
    flowType: 'deploy-verify',
    repository: 'acme/alpha',
    externalRef: 'deploy:42',
    status: 'completed',
    currentStep: 'verify_staging',
    context: {targetSha: mergeSha, stagingEnv: 'staging', pr: 77},
    steps: [
      {stepId: 'deploy_staging', label: '部署', kind: 'action', status: 'completed', output: {deployedSha: mergeSha}},
      {stepId: 'verify_staging', label: '验收', kind: 'action', status: 'completed', output: {ok: true}},
    ],
  });
  // In-flight delivery in enrolled project with zero snapshots
  store.orchestrator.createRun({
    runId: 'empty-run-1',
    flowType: 'single-pr-delivery',
    repository: 'acme/empty-enrolled',
    externalRef: 'issue:10',
    status: 'running',
    currentStep: 'checking_ci',
    context: {issue: 10, title: '首单无快照交付', pr: 5, branch: 'xieshu/issue-10', baseBranch: 'release', sha: SHA_B},
  });
  store.close();

  await writeMainline(centerDir, {repository: 'acme/alpha', branch: 'main', headSha, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'});
  await refreshTasks({directory: centerDir, registry: registryPath}, [{repository: 'acme/alpha', root: repoDir, headSha}]);
  await refreshCheckouts({directory: centerDir, registry: registryPath}, [{repository: 'acme/alpha', root: repoDir}]);

  const work = await readWork(centerDir);
  assert.equal(work.projects.length, 2);
  const merged = work.deliveries.find(d => d.runId === 'reg-merged-1');
  assert.equal(merged.issue, 42);
  assert.equal(merged.mergeState, 'merged');
  assert.equal(merged.ancestorOf, headSha);
  assert.equal(merged.deploy.length, 1);
  assert.equal(merged.deploy[0].deployStatus, 'deployed');
  assert.equal(merged.deploy[0].verifyStatus, 'passed');
  // Never leak absolute local paths into public projections.
  assert.doesNotMatch(JSON.stringify(work), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Offline HTML renders with generatedAt timestamp and embedded issue-tracking modules.
  const records = await readQualityRecords(centerDir);
  const html = await renderOffline(records);
  assert.match(html, /"generatedAt":/);
  assert.match(html, /acme\/empty-enrolled/);

  // DSH host test: new assets served read-only, summary/projects expose tracking without breaking formal mainline verdict.
  const host = await startWorkbenchHost(qualityProfile);
  t.after(host.dispose);
  const hostCenter = join(host.repository, 'center');
  await mkdir(hostCenter, {recursive: true});
  await writeWork(hostCenter, {projects: work.projects, deliveries: work.deliveries});
  await writeCheckouts(hostCenter, (await readCheckouts(centerDir)).checkouts);
  const qualityUrl = host.origin + '/xieshu/quality/';
  for (const asset of ['issue-tracking.js', 'issue-tracking-ui.js']) {
    const res = await fetch(qualityUrl + asset);
    assert.equal(res.status, 200, asset);
    assert.equal((await fetch(qualityUrl + asset, {method: 'POST'})).status, 405);
  }
  const summary = await (await fetch(qualityUrl + 'api/summary?repository=acme%2Falpha')).json();
  assert.equal(summary.status, 'empty'); // formal conclusion remains remote-mainline only!
  assert.equal(summary.available, false);
  assert.equal(summary.runId, undefined);
  assert.equal(summary.tracking.pendingReviewCount, 1);
  assert.equal(summary.tracking.localStatus, 'synced');
  assert.equal(summary.tracking.localObservedAt,(await readCheckouts(hostCenter)).checkouts[0].observedAt);
  assert.equal(summary.tracking.checkedAt,(await readWork(hostCenter)).checkedAt);
  const projectsRes = await (await fetch(qualityUrl + 'api/projects')).json();
  const emptyProj = projectsRes.projects.find(p => p.repository === 'acme/empty-enrolled');
  assert.ok(emptyProj);
  assert.equal(emptyProj.hasReports, false);
  assert.equal(emptyProj.tracking.developingCount, 1);

  // Mount project-admin & experiment-workbench & orchestration-board -> context URLs appear and disappear on unload.
  const pageHtmlBefore = await (await fetch(qualityUrl)).text();
  assert.doesNotMatch(pageHtmlBefore, /data-issues-url|data-approvals-url|data-deliveries-url/);
  await host.mount('@xieshu-v2/project-admin');
  const pageHtmlMounted = await (await fetch(qualityUrl)).text();
  assert.match(pageHtmlMounted, /data-issues-url="\/xieshu\/projects\/issues"/);
  assert.match(pageHtmlMounted, /data-approvals-url="\/xieshu\/projects\/approvals"/);
  await host.fibers.get('@xieshu-v2/project-admin').dispose();
  const pageHtmlUnloaded = await (await fetch(qualityUrl)).text();
  assert.doesNotMatch(pageHtmlUnloaded, /data-issues-url|data-approvals-url/);
});

test('AC7: 历史记录按 Issue 回看已归档和已关闭任务，保留独立试验和未分类旧报告入口', () => {
  const expSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'exp-1', headSha: SHA_A,
    round: {kind: 'experiment', branch: 'exp/trial'},
  });
  const legacySnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'legacy-1', headSha: SHA_A,
    round: undefined,
  });
  delete legacySnap.round;
  const closedTask = makeDelivery({
    runId: 'closed-1', issue: 88, title: '已取消的旧方案', status: 'cancelled', step: 'coding',
    finishedAt: '2026-12-09T00:00:00.000Z',
  });
  const records = {
    snapshots: [expSnap, legacySnap],
    mainlines: [],
    issues: [],
    work: {schemaVersion: 1, checkedAt: '2026-12-10T01:00:00.000Z', truncated: false, projects: [], deliveries: [closedTask]},
  };
  const portfolio = issueTrackingPortfolio(records);
  assert.equal(portfolio.historyByRepo.get('acme/alpha').length, 1);
  const html = historyIssuesPanel(portfolio, {records, offline: true});
  assert.match(html, /#88 已取消的旧方案.*已关闭/s);
  assert.match(html, /独立试验 · 1.*未分类 · 1/s);
  assert.match(html, /exp-1.*legacy-1/s);
  const bar = viewModeBar('history', {mainline: 0, developing: 0, localMainline: 0, history: 3});
  assert.match(bar, /远程主线.*开发中.*本地主线.*历史记录 · 3/s);
});

test('AC3/AC7: 页面端到端交互——从顶部四项下钻、切开发中、进入 Issue 定位当前候选、切页签与用例详情保持一致', async t => {
  const listeners = {};
  const makeNode = (dataset = {}) => ({
    dataset,
    innerHTML: '',
    textContent: '',
    open: false,
    disabled: false,
    hidden: false,
    addEventListener(key, fn) { listeners[key] = fn; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    replaceChildren() { this.innerHTML = ''; },
  });
  const panel = makeNode();
  const dialog = makeNode();
  const scope = makeNode();
  const notices = makeNode();
  const reload = {...makeNode(), addEventListener() {}};
  const main = makeNode({
    governanceUrl: '/xieshu/repo-governance/',
    orchestrationUrl: '/xieshu/orchestration/',
    issuesUrl: '/xieshu/projects/issues',
    approvalsUrl: '/xieshu/projects/approvals',
    deliveriesUrl: '/xieshu/experiments/deliveries',
  });
  const doc = {
    querySelector(sel) {
      return sel === '#quality-snapshots' ? null
        : sel === '#panel' ? panel
        : sel === '#evidence' ? dialog
        : sel === '#scope' ? scope
        : sel === '#notices' ? notices
        : sel === '#reload' ? reload
        : sel === '#quality' || sel === 'main#quality' ? main
        : makeNode();
    },
  };
  const location = {search: '', hash: '', get href() { return 'http://127.0.0.1/xieshu/quality/' + this.search + this.hash; }};
  const win = {
    addEventListener(key, fn, opts) { if (!opts?.once) listeners[key] = fn; },
    scrollTo() {},
    history: {replaceState(_, __, url) {
      const u = new URL(url, location.href);
      location.search = u.search;
      location.hash = u.hash;
    }},
  };

  const mainSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'm-1', headSha: SHA_A,
    startedAt: '2026-12-10T01:00:00.000Z',
  });
  const prDelivery = {
    repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '501', attempt: 1,
    headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M,
  };
  const devSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'd-1', headSha: SHA_M,
    startedAt: '2026-12-10T02:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: prDelivery},
    statuses: {'c.ok': 'pass', 'c.edge': 'fail'},
  });
  const payload = {
    snapshots: [mainSnap, devSnap],
    deliveries: [bindDelivery(devSnap, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_A, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'}],
    businessBaselines: [makeBaseline('acme/alpha')],
    issues: [],
    work: {
      schemaVersion: 1,
      checkedAt: '2026-12-10T03:00:00.000Z',
      truncated: false,
      projects: [{repository: 'acme/alpha', baseBranch: 'main', state: 'active'}],
      deliveries: [
        makeDelivery({runId: 'task-518', issue: 518, pr: 101, branch: 'xieshu/issue-518-a', sha: SHA_B, ciRunId: 501, ciAttempt: 1}),
        makeDelivery({runId: 'waiting-518', issue: 518, pr: 102, branch: 'next', sha: null, ciRunId: null, ciAttempt: null}),
        makeDelivery({runId: 'old-518', issue: 518, pr: 103, branch: 'old', status: 'cancelled', title: '旧分支'}),
      ],
    },
  };
  const fetchMock = async () => ({ok: true, json: async () => payload});
  for (const [k, v] of Object.entries({document: doc, location, window: win, fetch: fetchMock})) {
    const before = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, {value: v, configurable: true});
    t.after(() => before ? Object.defineProperty(globalThis, k, before) : delete globalThis[k]);
  }
  await import('../packages/quality-center/client/quality.js?e2e=' + Date.now());
  const route = hash => { location.hash = hash.startsWith('#') ? hash : '#' + hash; listeners.hashchange(); };
  const click = (action, value = '') => {
    listeners.click({target: {closest: () => ({dataset: {action, value}})}});
    route(location.hash);
  };

  // Overview starts on remote mainline with 4 triage cards.
  assert.match(panel.innerHTML, /远程主线.*开发中.*本地主线.*历史记录/s);
  assert.match(panel.innerHTML, /主线异常.*开发测试失败.*待主线复核.*巡检异常/s);

  // Switch to developing view
  click('viewMode', 'developing');
  assert.match(panel.innerHTML, /#518 按 Issue 跟踪开发测试.*开发测试失败/s);

  // Enter Issue detail -> auto-locates current candidate run d-1, shows context bar, candidate match, and diff against mainline!
  click('openIssue', JSON.stringify({repo: 'acme/alpha', ticket: 518, workTask: 'task-518', branch: 'xieshu/issue-518-a'}));
  assert.match(panel.innerHTML, /data-issue-context.*#518 按 Issue 跟踪开发测试/s);
  assert.match(panel.innerHTML, /data-candidate-matched="true"/);
  assert.match(panel.innerHTML, /data-candidate-diff="ready".*新增失败.*c\.edge/s);

  // Switch to features tab & open case dialog -> consistent Issue, source, headSha, runId, candidate match!
  click('tab', 'features');
  assert.match(panel.innerHTML, /data-issue-context.*#518 按 Issue 跟踪开发测试/s);
  route(location.hash + '&case=c.edge');
  assert.equal(dialog.open, true);
  assert.match(dialog.innerHTML, /PR 验证.*#518 按 Issue 跟踪开发测试.*与当前候选一致.*eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.*d-1/s);

  // Clicking "开发中" from inside project detail returns to the project's developing Issue list (even when mainline exists).
  click('viewMode', 'developing');
  assert.match(panel.innerHTML, /开发中 · acme\/alpha.*#518 按 Issue 跟踪开发测试/s);

  // Governance tracking summary stays synchronized while formal verdict uses remote mainline.
  const govTrack = governanceTrackingSummary(payload, 'acme/alpha');
  assert.equal(govTrack.developingCount, 1);
  assert.equal(govTrack.failedDevCount, 1);
  click('openIssue', JSON.stringify({repo: 'acme/alpha', ticket: 518, workTask: 'waiting-518', branch: 'next'}));
  assert.match(panel.innerHTML, /暂无测试/);
  assert.doesNotMatch(panel.innerHTML, /data-candidate-diff|data-candidate-matched="true"|<code>m-1<\/code>/);
  click('openIssue', JSON.stringify({repo: 'acme/alpha', ticket: 518, workTask: 'old-518', branch: 'old'}));
  assert.match(panel.innerHTML, /data-issue-context.*旧分支/s);
  click('openReviewRepo', JSON.stringify({repo: 'acme/alpha', ticket: 518}));
  assert.match(panel.innerHTML, /<dt>运行号<\/dt><dd>m-1<\/dd>/);
  assert.doesNotMatch(panel.innerHTML, /data-candidate-diff/);
  // Jumping to mainline from developing or to a matched local run from local-mainline clears stale view mode.
  click('viewMode', 'developing');
  click('roundProject', JSON.stringify(['acme/alpha', 'mainline']));
  assert.match(panel.innerHTML, /<dt>运行号<\/dt><dd>m-1<\/dd>/);
  click('viewMode', 'local-mainline');
  click('portfolioRun', JSON.stringify(['acme/alpha', 'd-1']));
  assert.match(panel.innerHTML, /<dt>运行号<\/dt><dd>d-1<\/dd>/);
});

test('AC2/AC3: 候选绑定反例矩阵——control/retry/wrong-run/local-only/missing-head/failed-file/duplicate-pr/future-attempt 与冲突回执', () => {
  const repository = 'acme/alpha';
  const branch = 'dev';
  const runScenario = scenario => {
    const task = {
      repository, taskId: 'one', runId: 'one', issue: 518, pr: 3, sha: SHA_A, branch,
      ciRunId: 123, ciAttempt: 1, status: 'running',
    };
    const delivery = {
      repository, event: 'pull_request', pr: 3, headSha: SHA_A, baseSha: SHA_C,
      testedSha: SHA_B, runId: '123', attempt: 1,
    };
    const row = makeSnapshot({
      repository, runId: 'r1', headSha: SHA_B,
      startedAt: '2026-12-18T01:00:00.000Z',
      ci: {trigger: 'pull_request', shards: 1, delivery},
      statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
      fileSuccess: scenario !== 'failed-file',
    });
    const records = {
      snapshots: [row],
      work: {tasks: [task]},
      deliveries: [{repository, runId: row.runId, delivery}],
      issues: [],
      mainlines: [],
    };
    if (scenario === 'retry') task.ciAttempt = 2;
    if (scenario === 'future-attempt') delivery.attempt = 2;
    if (scenario === 'missing-run') task.ciRunId = null;
    if (scenario === 'missing-attempt') task.ciAttempt = null;
    if (scenario === 'newer-failed' || scenario === 'latest-passed') {
      const newer = {...delivery, attempt: 2};
      const rerun = makeSnapshot({repository, runId: 'r2', headSha: SHA_B,
        startedAt: '2026-12-18T01:05:00.000Z', ci: {...row.ci, delivery: newer},
        fileSuccess: scenario === 'latest-passed'});
      records.snapshots.push(rerun);
      records.deliveries.push({repository, runId: rerun.runId, delivery: newer});
      if (scenario === 'latest-passed') task.ciAttempt = 2;
    }
    if (scenario === 'wrong-run') task.ciRunId = 124;
    if (scenario === 'duplicate-pr') records.work.tasks.push({...task, taskId: 'two', runId: 'two', issue: 519, branch: 'other'});
    if (scenario === 'missing-head') task.sha = null;
    if (scenario === 'local-only') {
      delete row.ci;
      row.round = {kind: 'development', branch};
      row.headSha = SHA_A;
      records.deliveries = [];
    }
    if (scenario === 'duplicate-attempt') {
      const copy = {...row, runId: 'r2', startedAt: '2026-12-18T01:05:00.000Z'};
      records.snapshots.push(copy);
      records.deliveries.push({repository, runId: 'r2', delivery: {...delivery}});
    }
    if (scenario === 'wrong-tested-sha') {
      delivery.testedSha = SHA_D;
    }
    return {task, row, records, result: evaluateTaskCandidate(task, records.snapshots, records, {defaultBranch: 'main', branchTaskCounts: new Map([[branch, 1]])})};
  };

  const control = runScenario('control');
  assert.equal(control.result.validationStatus, 'passed');
  assert.equal(control.result.matched?.snapshot.runId, 'r1');

  assert.equal(runScenario('latest-passed').result.matched?.snapshot.runId, 'r2');
  for (const blocked of ['retry', 'wrong-run', 'local-only', 'missing-head', 'duplicate-pr', 'future-attempt',
      'duplicate-attempt', 'wrong-tested-sha', 'newer-failed', 'missing-run', 'missing-attempt']) {
    const out = runScenario(blocked);
    assert.notEqual(out.result.validationStatus, 'passed', `${blocked} must never report passed`);
    assert.equal(out.result.matched, null, `${blocked} must not bind authoritative matched candidate`);
    assert.ok(out.result.snapshots.length + out.result.unverifiedSnapshots.length >= 1, `${blocked} must preserve history`);
    // UI context bar must never display a green matched banner for blocked scenarios.
    const bar = issueContextBar({
      repository,
      group: {title: '#518 反例校验', issue: 518, items: []},
      selectedItem: {task: out.task, pr: out.task.pr, branch, candidate: out.result},
      current: out.row,
      offline: true,
    });
    assert.doesNotMatch(bar, /data-candidate-matched="true"/, `${blocked} banner must not show matched`);
  }

  assert.equal(runScenario('retry').result.validationStatus, 'stale-candidate');
  assert.equal(runScenario('failed-file').result.validationStatus, 'failed');
});

test('AC2/AC5: refreshTasks 同步 rechecking 重测回执 ciRunId/ciAttempt 与工单标题，并拦截旧尝试绿灯', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xieshu-recheck-sync-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const centerDir = join(dir, 'center');
  const registryPath = join(dir, 'registry.sqlite');
  await mkdir(centerDir, {recursive: true});

  const store = openProjectStore(registryPath);
  try {
    store.save({profile: {repository: 'acme/alpha', localPath: dir, baseBranch: 'main', defaultBranch: 'main'}, state: 'active'});
    store.orchestrator.createRun({
      runId: 'run-recheck-1',
      flowType: 'single-pr-delivery',
      repository: 'acme/alpha',
      externalRef: 'issue:518',
      context: {
        issue: 518,
        title: 'Issue #518',
        branch: 'xieshu/issue-518',
        baseBranch: 'main',
        pr: 101,
        sha: SHA_B,
        baseSha: SHA_A,
        ciRunId: 777,
        ciAttempt: 1,
        delivery: {workflowId: 'wf-518'},
      },
    });
    store.orchestrator.upsertStep({
      runId: 'run-recheck-1',
      stepId: 'opening',
      label: '建树并启动执行会话',
      stageGroup: 'coding',
      kind: 'agent',
      status: 'completed',
      pendingOpMeta: {
        plan: {repository: 'acme/alpha', issue: 518, workflowId: 'wf-518', displayName: '#518 真实工单标题'},
      },
    });
    store.orchestrator.upsertStep({
      runId: 'run-recheck-1',
      stepId: 'checking_ci',
      label: '首轮 CI 检查',
      stageGroup: 'ci',
      kind: 'action',
      status: 'completed',
      output: {verdict: 'passed', checks: {runId: 777, attempt: 1, status: 'passed'}},
    });
    store.orchestrator.upsertStep({
      runId: 'run-recheck-1',
      stepId: 'rechecking',
      label: '合并前最新基线重测',
      stageGroup: 'ci',
      kind: 'action',
      status: 'running',
      pendingOpKey: `rerun:run-recheck-1:101:${SHA_B}:2`,
      pendingOpMeta: {triggered: true, runId: 777, attempt: 2, baseSha: SHA_A},
    });
    store.orchestrator.updateRun('run-recheck-1', {status: 'running', currentStep: 'rechecking'});
  } finally {
    store.close();
  }

  await refreshTasks({directory: centerDir, registry: registryPath}, []);
  const work = await readWork(centerDir);
  const synced = work.deliveries.find(d => d.runId === 'run-recheck-1');
  assert.ok(synced);
  assert.equal(synced.title, '真实工单标题');
  assert.equal(synced.ciRunId, 777);
  assert.equal(synced.ciAttempt, 2);

  // Old attempt 1 green snapshot must NOT pass when synced task is on attempt 2.
  const attempt1Delivery = {
    repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '777', attempt: 1,
    headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M,
  };
  const attempt1Snap = makeSnapshot({
    repository: 'acme/alpha', runId: 'pr-att-1', headSha: SHA_M,
    startedAt: '2026-12-10T02:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: attempt1Delivery},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const eval1 = evaluateTaskCandidate(synced, [attempt1Snap], {
    snapshots: [attempt1Snap],
    deliveries: [bindDelivery(attempt1Snap, ARTIFACT_DIGEST)],
    work,
    issues: [],
    mainlines: [],
  }, {defaultBranch: 'main'});
  assert.equal(eval1.validationStatus, 'stale-candidate');
  assert.equal(eval1.matched, null);
});

test('AC7: 治理中心名册与详情同步展示开发与主线复核口径，正式质量结论仍只采信远程主线', async t => {
  const host = await startWorkbenchHost(qualityProfile);
  t.after(host.dispose);
  await host.mount('@xieshu-v2/repo-governance');
  const centerDir = join(host.repository, 'center');
  await mkdir(centerDir, {recursive: true});
  await writeWork(centerDir, {
    projects: [{repository: 'acme/alpha', baseBranch: 'main', state: 'active'}],
    deliveries: [
      makeDelivery({runId: 'dev-1', repository: 'acme/alpha', issue: 518, status: 'running', step: 'coding', sha: SHA_B}),
      makeDelivery({runId: 'merged-1', repository: 'acme/alpha', issue: 500, status: 'completed', step: 'merging', mergeSha: SHA_M, mergeState: 'merged', finishedAt: '2026-12-10T03:00:00.000Z'}),
    ],
  });
  const qualityUrl = host.origin + '/xieshu/quality/';
  const projects = await (await fetch(qualityUrl + 'api/projects')).json();
  const row = projects.projects.find(p => p.repository === 'acme/alpha');
  assert.equal(row.status, 'empty');
  assert.equal(row.runId, undefined);
  assert.equal(row.tracking.developingCount, 1);
  assert.equal(row.tracking.pendingReviewCount, 1);
  // Confirm repo-governance page renders data-quality-url while both centers are mounted.
  const govHtml = await (await fetch(host.origin + '/xieshu/repo-governance/')).text();
  assert.match(govHtml, /data-quality-url="\/xieshu\/quality\/"/);
  const govScript = await (await fetch(host.origin + '/xieshu/repo-governance/repo-governance.js')).text();
  assert.match(govScript, /正式结论以远程主线为准/);
  assert.match(govScript, /正式质量结论仍仅采信当前远程主线/);
});

test('R02: CI 失败与批准后重测失败打回返修后（含清空 pendingFeedback）禁止旧绿灯复活，换新 SHA 后恢复正常', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xieshu-r02-ci-reset-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const centerDir = join(dir, 'center');
  const registryPath = join(dir, 'registry.sqlite');
  await mkdir(centerDir, {recursive: true});

  const store = openProjectStore(registryPath);
  const seedRun = (runId, {ciRunId = null, ciAttempt = null, sha = SHA_B}) => {
    store.orchestrator.createRun({
      runId,
      flowType: 'single-pr-delivery',
      repository: 'acme/alpha',
      externalRef: 'issue:518',
      context: {
        issue: 518, title: 'R02 返修验证', branch: 'xieshu/issue-518', baseBranch: 'main',
        pr: 101, sha, publishedSha: sha, baseSha: SHA_A, ciRunId, ciAttempt,
        delivery: {workflowId: 'wf-r02'},
      },
    });
    for (const [stepId, status] of [['opening', 'completed'], ['coding', 'completed'], ['reviewing', 'completed'], ['publishing', 'completed'], ['checking_ci', ciRunId ? 'completed' : 'running'], ['awaiting_approval', ciRunId ? 'completed' : 'pending'], ['rechecking', ciRunId ? 'running' : 'pending'], ['merging', 'pending']]) {
      store.orchestrator.upsertStep({runId, stepId, label: stepId, stageGroup: 'ci', kind: 'action', status});
    }
    store.orchestrator.appendEvent({runId, stepId: 'coding', eventType: 'step.completed', summary: 'coding done', data: {output: {sha}}});
  };

  const applyTransition = (runId, stepId, output) => {
    const run = store.orchestrator.getRun(runId);
    const trans = singlePrDeliveryFlow.onTransition(run, [], [], {type: 'step.completed', stepId, output});
    store.orchestrator.updateRun(runId, {
      currentStep: 'coding',
      context: {...run.context, ...(trans.setContext ?? {})},
    });
    for (const s of trans.addSteps ?? []) {
      store.orchestrator.upsertStep({runId, ...s, output: null, pendingOpKey: null, pendingOpMeta: null});
    }
  };

  try {
    store.save({profile: {repository: 'acme/alpha', localPath: dir, baseBranch: 'main', defaultBranch: 'main'}, state: 'active'});

    // Case A: approved retest (rechecking) fails -> singlePrDeliveryFlow.onTransition resets steps to coding,
    // AND pendingFeedback has already been delivered & cleared.
    seedRun('run-rerun-fail', {ciRunId: 777, ciAttempt: 1, sha: SHA_B});
    // The failing receipt may follow more than one page of earlier events.
    store.orchestrator.transaction(() => {
      for (let i = 0; i < 500; i++) {
        store.orchestrator.appendEvent({runId: 'run-rerun-fail', stepId: 'rechecking', eventType: 'step.waiting', summary: 'waiting'});
      }
    });
    const recheckOut = {verdict: 'reject-to-author', reason: 'rerun-failed', checks: {runId: 777, attempt: 2, status: 'failed', failureSummary: 'c.edge failed', checks: []}};
    store.orchestrator.appendEvent({runId: 'run-rerun-fail', stepId: 'rechecking', eventType: 'step.completed', summary: 'rerun failed', data: {output: recheckOut}});
    applyTransition('run-rerun-fail', 'rechecking', recheckOut);
    // Simulate coder receiving feedback so pendingFeedback is cleared.
    const afterRerun = store.orchestrator.getRun('run-rerun-fail');
    store.orchestrator.updateRun('run-rerun-fail', {context: {...afterRerun.context, pendingFeedback: null}});

    // Case B: first-round checking_ci fails -> reset to coding without ctx.ciRunId/ctx.ciAttempt.
    seedRun('run-first-ci-fail', {ciRunId: null, ciAttempt: null, sha: SHA_C});
    const firstFailOut = {verdict: 'reject-to-author', reason: 'ci-failed', checks: {runId: 888, attempt: 1, status: 'failed', failureSummary: 'c.ok failed', checks: []}};
    store.orchestrator.appendEvent({runId: 'run-first-ci-fail', stepId: 'checking_ci', eventType: 'step.completed', summary: 'ci failed', data: {output: firstFailOut}});
    applyTransition('run-first-ci-fail', 'checking_ci', firstFailOut);
    const afterFirstFail = store.orchestrator.getRun('run-first-ci-fail');
    store.orchestrator.updateRun('run-first-ci-fail', {context: {...afterFirstFail.context, pendingFeedback: null}});
  } finally {
    store.close();
  }

  await refreshTasks({directory: centerDir, registry: registryPath}, []);
  const work = await readWork(centerDir);
  const rerunTask = work.deliveries.find(d => d.runId === 'run-rerun-fail');
  const firstFailTask = work.deliveries.find(d => d.runId === 'run-first-ci-fail');
  assert.equal(rerunTask.ciRunId, 777);
  assert.equal(rerunTask.ciAttempt, 2);
  assert.equal(rerunTask.ciFailure, 'rerun-failed');
  assert.equal(firstFailTask.ciRunId, 888);
  assert.equal(firstFailTask.ciAttempt, 1);
  assert.equal(firstFailTask.ciFailure, 'ci-failed');

  // Old attempt-1 green receipt MUST NOT pass for rerunTask (even before attempt-2 report arrives).
  const att1Green = makeSnapshot({
    repository: 'acme/alpha', runId: 'r-att1-green', headSha: SHA_M,
    startedAt: '2026-12-10T02:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: {repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '777', attempt: 1, headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M}},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const baseRecords = {snapshots: [att1Green], deliveries: [bindDelivery(att1Green, ARTIFACT_DIGEST)], mainlines: [], issues: [], work: {...work, deliveries: [rerunTask]}};
  assert.equal(evaluateTaskCandidate(firstFailTask, [], {...baseRecords, work: {...work, deliveries: [firstFailTask]}}, {defaultBranch: 'main'}).validationStatus, 'failed');
  const staleEval = evaluateTaskCandidate(rerunTask, [att1Green], baseRecords, {defaultBranch: 'main'});
  assert.equal(staleEval.validationStatus, 'failed');
  assert.equal(staleEval.matched, null);
  assert.equal(governanceTrackingSummary(baseRecords, 'acme/alpha').failedDevCount, 1);

  for (const records of [baseRecords, {...baseRecords, snapshots: [], deliveries: [], work: {...work, deliveries: [firstFailTask]}}]) {
    const tracking = issueTrackingPortfolio(records);
    const [failure] = tracking.triage.devFailures;
    assert.equal(tracking.triage.devFailures.length, 1);
    assert.equal(failure.runId, null);
    assert.equal(failure.failedCount, null);
    assert.match(triagePanel(tracking, 'dev-failed'), /CI #(777 \/ #2|888 \/ #1) 已失败，待导入失败报告/);
    assert.doesNotMatch(triagePanel(tracking, 'dev-failed'), /r-att1-green|轮次 null/);
  }

  // Once attempt-2 failing report arrives, rerunTask binds as failed and enters devFailures & governance summary.
  const att2Fail = makeSnapshot({
    repository: 'acme/alpha', runId: 'r-att2-fail', headSha: SHA_M,
    startedAt: '2026-12-10T02:10:00.000Z',
    ci: {trigger: 'approved_retest', shards: 1, delivery: {repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '777', attempt: 2, headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M}},
    statuses: {'c.ok': 'pass', 'c.edge': 'fail'},
  });
  const withAtt2 = {
    snapshots: [att1Green, att2Fail],
    deliveries: [bindDelivery(att1Green, ARTIFACT_DIGEST), bindDelivery(att2Fail, ARTIFACT_DIGEST)],
    mainlines: [], issues: [], work: {...work, deliveries: [rerunTask]},
  };
  const failEval = evaluateTaskCandidate(rerunTask, withAtt2.snapshots, withAtt2, {defaultBranch: 'main'});
  assert.equal(failEval.validationStatus, 'failed');
  assert.equal(failEval.matched?.snapshot.runId, 'r-att2-fail');
  assert.equal(issueTrackingPortfolio(withAtt2).triage.devFailures.length, 1);
  assert.equal(governanceTrackingSummary(withAtt2, 'acme/alpha').failedDevCount, 1);

  // In-memory projection WITHOUT events still blocks attempt-1 green on rerun-failed without guessing the failed attempt.
  const noEventRerun = deliveryFromRun({
    runId: 'mem-rerun', repository: 'acme/alpha', flowType: 'single-pr-delivery', status: 'running', currentStep: 'coding',
    externalRef: 'issue:518', createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T02:00:00.000Z',
    context: {issue: 518, pr: 101, sha: SHA_B, ciRunId: 777, ciAttempt: 1, repairHistory: [{sha: SHA_B, reason: 'rerun-failed'}]},
  }, {checkingCiStep: {status: 'pending'}, recheckingStep: {status: 'pending'}});
  assert.equal(noEventRerun.ciAttempt, null);
  assert.equal(noEventRerun.ciFailure, 'rerun-failed');
  assert.equal(evaluateTaskCandidate(noEventRerun, [att1Green], {...baseRecords, work: {...work, deliveries: [noEventRerun]}}, {defaultBranch: 'main'}).validationStatus, 'unverified');

  const noEventFirstFail = deliveryFromRun({
    runId: 'mem-ci-fail', repository: 'acme/alpha', flowType: 'single-pr-delivery', status: 'running', currentStep: 'coding',
    externalRef: 'issue:518', createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T02:00:00.000Z',
    context: {issue: 518, pr: 101, sha: SHA_C, ciRunId: null, ciAttempt: null, repairHistory: [{sha: SHA_C, reason: 'ci-failed'}]},
  }, {checkingCiStep: {status: 'pending'}, recheckingStep: {status: 'pending'}});
  const firstFailSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'r-first-fail', headSha: SHA_D,
    startedAt: '2026-12-10T02:15:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: {repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '888', attempt: 1, headSha: SHA_C, baseSha: SHA_A, testedSha: SHA_D}},
    statuses: {'c.ok': 'fail', 'c.edge': 'pass'},
  });
  const firstFailRecords = {snapshots: [firstFailSnap], deliveries: [bindDelivery(firstFailSnap, ARTIFACT_DIGEST)], mainlines: [], issues: []};
  assert.equal(evaluateTaskCandidate(noEventFirstFail, [firstFailSnap], firstFailRecords, {defaultBranch: 'main'}).validationStatus, 'unverified');

  // After moving to a NEW SHA (SHA_D), old failure and old CI runId/attempt do NOT carry over.
  const newShaRun = deliveryFromRun({
    runId: 'mem-rerun', repository: 'acme/alpha', flowType: 'single-pr-delivery', status: 'running', currentStep: 'checking_ci',
    externalRef: 'issue:518', createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T03:00:00.000Z',
    context: {issue: 518, pr: 101, sha: SHA_D, publishedSha: SHA_D, ciRunId: 777, ciAttempt: 1, repairHistory: [{sha: SHA_B, reason: 'rerun-failed'}]},
  }, {checkingCiStep: {status: 'running'}, recheckingStep: {status: 'pending'}});
  assert.equal(newShaRun.ciFailure, undefined);
  assert.equal(newShaRun.ciRunId, null);
  assert.equal(newShaRun.ciAttempt, null);
});

test('R03: deploy-verify 补偿回滚（compensated）准确呈现已回滚/回滚未核实，不残留在已部署/验收通过', () => {
  const baseRun = {
    runId: 'del-r03', repository: 'acme/alpha', flowType: 'single-pr-delivery', status: 'completed', currentStep: 'merging',
    externalRef: 'issue:518', createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T02:00:00.000Z', finishedAt: '2026-12-10T02:00:00.000Z',
    context: {issue: 518, pr: 101, sha: SHA_B, mergeSha: SHA_M, branch: 'feat/r03', baseBranch: 'main'},
  };
  const mergeStep = {status: 'completed', output: {mergeSha: SHA_M}};

  const context = {targetSha: SHA_M, previousSha: SHA_A, stagingEnv: 'staging', prodEnv: 'prod'};
  for (const [pr, expected] of [[101, 2], [999, 0], [null, 2]]) {
    const projected = deliveryFromRun(baseRun, {mergeStep, deployRuns: [{
      run: {runId: 'deploy-by-pr', repository: baseRun.repository, status: 'completed', updatedAt: baseRun.updatedAt,
        context: {...context, pr}},
      steps: [{stepId: 'deploy_staging', status: 'completed', output: {deployedSha: SHA_M}},
        {stepId: 'verify_staging', status: 'completed', output: {passed: true}}],
    }]});
    assert.equal(projected.deploy.length, expected);
  }
  const rejection = deployVerifyFlow.onTransition({...baseRun, context}, [], [], {
    type: 'wait.resolved', stepId: 'approve_prod', wait: {resolution: {action: 'reject'}},
  });
  assert.equal(rejection.triggerCompensate.failedStepId, 'deploy_staging');

  // 1. Confirmed rollback: scheduler saves compensate step with status === 'compensated' & output.restoredSha === previousSha.
  const compensatedDelivery = deliveryFromRun(baseRun, {
    mergeStep,
    deployRuns: [{
      run: {
        runId: 'dep-r03-ok', status: 'failed', updatedAt: '2026-12-10T02:30:00.000Z',
        context: {...context, ...rejection.setContext},
      },
      steps: [
        {stepId: 'deploy_staging', status: 'completed', output: {deployedSha: SHA_M}},
        {stepId: 'verify_staging', status: 'completed', output: {passed: true}},
        {stepId: 'rollback_staging', status: 'compensated', output: {environment: 'staging', restoredSha: SHA_A}},
      ],
    }],
  });
  assert.equal(compensatedDelivery.deploy.length, 2);
  assert.equal(compensatedDelivery.deploy[0].rollbackReason, 'prod-approval-rejected');
  assert.equal(compensatedDelivery.deploy[0].deployStatus, 'rolled-back');
  assert.equal(compensatedDelivery.deploy[0].verifyStatus, 'rolled-back');
  assert.equal(compensatedDelivery.deploy[0].restoredSha, SHA_A);
  assert.equal(compensatedDelivery.deploy[0].priorVerifyStatus, 'passed');

  const html = postMergeReviewPanel({
    pendingReviewByRepo: new Map([['acme/alpha', [{
      key: 'issue:acme/alpha#518', repository: 'acme/alpha', issue: 518, title: '#518 回滚验收',
      status: 'waiting', verifiedCount: 0, totalPrs: 1, multiPrPending: false, hasActiveBranches: false,
      items: [{task: compensatedDelivery, verification: {status: 'waiting', reason: '等待主线报告', checks: []}}],
    }]]]),
  });
  assert.match(html, /已回滚/);
  assert.match(html, /回滚后恢复/);
  assert.match(html, /恢复至 aaaaaaaaa/);
  assert.doesNotMatch(html, /已部署/);

  // 2. Unverified / failed rollback must NEVER show deployed/passed.
  const unverifiedRollback = deliveryFromRun(baseRun, {
    mergeStep,
    deployRuns: [{
      run: {
        runId: 'dep-r03-bad', status: 'failed', updatedAt: '2026-12-10T02:35:00.000Z',
        context: {targetSha: SHA_M, previousSha: SHA_A, stagingEnv: 'staging'},
      },
      steps: [
        {stepId: 'deploy_staging', status: 'completed', output: {deployedSha: SHA_M}},
        {stepId: 'verify_staging', status: 'completed', output: {passed: true}},
        {stepId: 'rollback_staging', status: 'failed', output: {error: 'timeout'}},
      ],
    }],
  });
  assert.equal(unverifiedRollback.deploy[0].deployStatus, 'rollback-unverified');
  assert.equal(unverifiedRollback.deploy[0].verifyStatus, 'unknown');
});

test('R05: 工单归属冲突（linkStatus=unverified）即使 PR/SHA/CI 全命中也不得显示当前通过，失败不隐藏', () => {
  const conflictedTask = deliveryFromRun({
    runId: 'conflict-518', repository: 'acme/alpha', flowType: 'single-pr-delivery', status: 'running', currentStep: 'checking_ci',
    externalRef: 'issue:518', createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T02:00:00.000Z',
    context: {issue: 519, pr: 101, sha: SHA_B, branch: 'feat/conflict', ciRunId: 501, ciAttempt: 1},
  });
  assert.equal(conflictedTask.linkStatus, 'unverified');
  assert.equal(conflictedTask.issue, null);

  const delivery = {repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '501', attempt: 1, headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M};
  const greenSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'r-green', headSha: SHA_M,
    startedAt: '2026-12-10T02:10:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const greenRecords = {snapshots: [greenSnap], deliveries: [bindDelivery(greenSnap, ARTIFACT_DIGEST)], mainlines: [], issues: []};
  const greenEval = evaluateTaskCandidate(conflictedTask, [greenSnap], greenRecords, {defaultBranch: 'main'});
  assert.equal(greenEval.validationStatus, 'unverified');
  assert.equal(greenEval.matched, null);
  assert.equal(greenEval.latest?.snapshot.runId, 'r-green');

  // Failing report on conflicted task is STILL reported as failed (never hidden).
  const failSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'r-fail', headSha: SHA_M,
    startedAt: '2026-12-10T02:15:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery},
    statuses: {'c.ok': 'pass', 'c.edge': 'fail'},
  });
  const failRecords = {snapshots: [failSnap], deliveries: [bindDelivery(failSnap, ARTIFACT_DIGEST)], mainlines: [], issues: []};
  assert.equal(evaluateTaskCandidate(conflictedTask, [failSnap], failRecords, {defaultBranch: 'main'}).validationStatus, 'failed');
});

test('R08/R09/R10: 整改任务核实真实候选与新增用例保护、仅 findingIds 验收要求整文件证据、多仓异常按仓隔离', () => {
  // --- R08: Remediation task must verify real pre-merge candidate & protectionChanged(candidate, current) ---
  const remTaskId = 'qc-' + 'a'.repeat(64);
  const srcMain = makeSnapshot({
    repository: 'acme/alpha', runId: 'rem-src', headSha: SHA_A,
    startedAt: '2026-12-10T01:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'fail'},
  });
  const extraCase = {id: 'c.added', name: 'added remediation case', level: 'L1', file: 'test/core.test.mjs', behaviorIds: ['b.edge']};
  const candDelivery = {repository: 'acme/alpha', event: 'pull_request', pr: 120, runId: '901', attempt: 1, headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_C};
  const remCand = makeSnapshot({
    repository: 'acme/alpha', runId: 'rem-cand', headSha: SHA_C,
    startedAt: '2026-12-10T02:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: candDelivery},
    catalogOpts: {extraCases: [extraCase]},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass', 'c.added': 'pass'},
  });
  // Mainline dropped the candidate-added case c.added, even though original c.edge passed!
  const mainDropped = makeSnapshot({
    repository: 'acme/alpha', runId: 'rem-main-drop', headSha: SHA_M,
    startedAt: '2026-12-10T04:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const mainComplete = makeSnapshot({
    repository: 'acme/alpha', runId: 'rem-main-ok', headSha: SHA_M,
    startedAt: '2026-12-10T04:00:00.000Z',
    catalogOpts: {extraCases: [extraCase]},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass', 'c.added': 'pass'},
  });
  const remEntry = {
    taskId: remTaskId, repository: 'acme/alpha', action: 'deliver', status: 'completed',
    groupId: 'test.c_dedge', findingIds: ['test.c_dedge'], sourceRunId: 'rem-src',
    headSha: SHA_A, catalogDigest: srcMain.catalogDigest, branch: 'main',
    issue: 518, pr: 120, sha: SHA_B, mergeSha: SHA_M,
    updatedAt: '2026-12-10T03:00:00.000Z', finishedAt: '2026-12-10T03:00:00.000Z',
  };
  const remWorkTask = makeDelivery({
    runId: remTaskId, kind: 'remediation', remediationTaskId: remTaskId, status: 'completed',
    issue: 518, pr: 120, sha: SHA_B, ciRunId: 901, ciAttempt: 1,
    mergeSha: SHA_M, mergeState: 'merged', finishedAt: '2026-12-10T03:00:00.000Z',
  });

  for (const [ambiguous, candidateShrink, omitCount] of [[true,false],[false,false],[false,true],[false,true,true]]) {
    const tested = structuredClone(remCand);
    const source = structuredClone(srcMain);
    const main = structuredClone(mainComplete);
    if (ambiguous) {
      const selectors = main.governance.scan.testSelectors.files[0];
      selectors.ambiguous = selectors.matched.splice(1,1);
    } else if (candidateShrink) tested.files[0].enumerated = 4;
    else source.files[0].enumerated = 4;
    if (omitCount) delete main.files[0].enumerated;
    const records = {snapshots:[source,tested,main], deliveries:[bindDelivery(tested,ARTIFACT_DIGEST)],
      mainlines:[{repository:remEntry.repository, branch:'main', headSha:SHA_M, observedAt:main.startedAt, status:'verified'}],
      remediation:{tasks:[remEntry]},work:{deliveries:[remWorkTask]},issues:[]};
    for (const result of [verifyMergedDelivery(remWorkTask,records),remediationBoard(records,remEntry.repository).tasks[0].verification]) {
      assert.equal(result.status,'review',JSON.stringify(result));
      assert.equal(result.checks[0].status,'incomplete');
      assert.match(result.checks[0].detail,ambiguous ? /选择器/ : /动态/);
    }
  }
  for (const [main, receipts, expected] of [
    [mainComplete, [], 'review'], [mainDropped, [remCand], 'review'], [mainComplete, [remCand], 'verified'],
  ]) {
    const records = {snapshots: [srcMain, ...receipts, main], deliveries: receipts.map(s => bindDelivery(s, ARTIFACT_DIGEST)),
      mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: main.startedAt, status: 'verified'}],
      remediation: {tasks: [remEntry]}, work: {deliveries: [remWorkTask]}, issues: []};
    assert.equal(remediationBoard(records, remEntry.repository).tasks[0].verification.status, expected);
    assert.equal(governanceTrackingSummary(records, remEntry.repository)?.pendingReviewCount ?? 0, Number(expected !== 'verified'));
  }
  for (const [ok, edge, status] of [['fail','pass','review'], ['pass','skip','review'], ['pass',null,'review'], ['pass','fail','reopened']]) {
    const main = structuredClone(mainComplete);
    main.files[0].results[0].status = ok;
    if (edge) main.files[0].results[1].status = edge;
    else main.files[0].results.splice(1, 1);
    main.files[0].success = ![ok, edge].includes('fail');
    const records = {snapshots: [srcMain, remCand, main], deliveries: [bindDelivery(remCand, ARTIFACT_DIGEST)],
      mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: main.startedAt, status: 'verified'}],
      remediation: {tasks: [remEntry]}, work: {deliveries: [remWorkTask]}, issues: []};
    for (const result of [remediationBoard(records, remEntry.repository).tasks[0].verification, verifyMergedDelivery(remWorkTask, records)]) {
      assert.equal(result.status, status, JSON.stringify(result));
      assert.equal(result.checks[0].status, status === 'review' ? 'incomplete' : 'failed');
    }
  }

  // R08-a: Missing pre-merge candidate -> review (NOT archived).
  const remNoCand = verifyMergedDelivery(remWorkTask, {
    snapshots: [srcMain, mainComplete], deliveries: [],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
    remediation: {tasks: [remEntry]}, issues: [],
  });
  assert.equal(remNoCand.status, 'review');
  assert.equal(remNoCand.archived, false);

  for (const receipts of [[], [bindDelivery(remCand, ARTIFACT_DIGEST)]]) {
    const main = structuredClone(mainComplete);
    if (receipts.length) main.files[0].wholeFile = false;
    const result = verifyMergedDelivery(remWorkTask, {
      snapshots: [srcMain, remCand, main], deliveries: receipts,
      mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
      remediation: {tasks: [remEntry]}, issues: [],
    });
    assert.equal(result.archived, false);
  }

  // R08-b: Candidate-added case dropped before mainline -> review (NOT archived).
  const remDrop = verifyMergedDelivery(remWorkTask, {
    snapshots: [srcMain, remCand, mainDropped], deliveries: [bindDelivery(remCand, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
    remediation: {tasks: [remEntry]}, issues: [],
  });
  assert.equal(remDrop.status, 'review');
  assert.equal(remDrop.archived, false);

  // R08-c: Valid clean candidate + all cases preserved -> verified & archived!
  const remOk = verifyMergedDelivery(remWorkTask, {
    snapshots: [srcMain, remCand, mainComplete], deliveries: [bindDelivery(remCand, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
    remediation: {tasks: [remEntry]}, issues: [],
  });
  assert.equal(remOk.status, 'verified');
  assert.equal(remOk.archived, true);
  assert.equal(remOk.candidateRunId, 'rem-cand');

  for (const [scope, expected, drop, failed] of [
    [{caseIds: ['c.ok'], behaviorIds: ['b.edge'], componentIds: ['core']}, 'verified'],
    [{caseIds: ['c.missing'], findingIds: ['test.nonexistent']}, 'review'],
    [{componentIds: ['missing']}, 'review'], [{behaviorIds: ['missing']}, 'review'],
    [{sourceRunId: 'other'}, 'review'], [{baseSha: SHA_D}, 'review'],
    [{}, 'review', true], [{caseIds: ['c.ok']}, 'reopened', false, true],
  ]) {
    const task = {...remWorkTask, scope};
    const candidate = structuredClone(remCand);
    const main = structuredClone(mainComplete);
    if (drop) {
      candidate.catalog.cases.splice(1, 1);
      candidate.files[0].results.splice(1, 1);
      candidate.files[0].enumerated--;
      candidate.governance.scan.testSelectors.files[0].matched.splice(1, 1);
      candidate.governance.scan.testSelectors.files[0].count--;
    }
    if (failed) {
      main.files[0].success = false;
      main.files[0].results[0].status = 'fail';
    }
    const records = {snapshots: [srcMain, candidate, main], deliveries: [bindDelivery(candidate, ARTIFACT_DIGEST)],
      mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: main.startedAt, status: 'verified'}],
      remediation: {tasks: [remEntry]}, work: {deliveries: [task]}, issues: []};
    const repo = task.repository;
    const view = issueTrackingPortfolio(records);
    const item = (view.pendingReviewByRepo.get(repo) ?? view.historyByRepo.get(repo))[0].items[0];
    for (const result of [verifyMergedDelivery(task, records), remediationBoard(records, repo).tasks[0].verification, item.verification]) {
      assert.equal(result.status, expected, JSON.stringify(result));
      assert.equal(result.archived, expected === 'verified');
      for (const id of ['test.c_dedge', ...Object.values(scope).filter(Array.isArray).flat()]) {
        assert.ok(result.checks.some(check => check.id === id), id);
      }
    }
    assert.equal(governanceTrackingSummary(records, repo)?.pendingReviewCount ?? 0, Number(expected !== 'verified'));
  }

  // --- R09: Ordinary delivery with ONLY scope.findingIds = ['test.c_dedge'] requires wholeFile === true ---
  const findingOnlyTask = makeDelivery({
    runId: 'find-only-518', status: 'completed', issue: 518, pr: 120, sha: SHA_B, ciRunId: 901, ciAttempt: 1,
    mergeSha: SHA_M, mergeState: 'merged', finishedAt: '2026-12-10T03:00:00.000Z',
    scope: {findingIds: ['test.c_dedge'], sourceRunId: 'rem-src'},
  });
  const ordCand = makeSnapshot({
    repository: 'acme/alpha', runId: 'ord-cand', headSha: SHA_C,
    startedAt: '2026-12-10T02:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: candDelivery},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const mainPartialFile = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-partial', headSha: SHA_M,
    startedAt: '2026-12-10T04:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'}, wholeFile: false,
  });
  const mainWholeFile = makeSnapshot({
    repository: 'acme/alpha', runId: 'main-whole', headSha: SHA_M,
    startedAt: '2026-12-10T04:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'}, wholeFile: true,
  });
  const r09Partial = verifyMergedDelivery(findingOnlyTask, {
    snapshots: [srcMain, ordCand, mainPartialFile], deliveries: [bindDelivery(ordCand, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
    issues: [],
  });
  assert.equal(r09Partial.status, 'review');
  assert.equal(r09Partial.archived, false);
  assert.match(r09Partial.checks[0].detail, /wholeFile/);

  const r09Whole = verifyMergedDelivery(findingOnlyTask, {
    snapshots: [srcMain, ordCand, mainWholeFile], deliveries: [bindDelivery(ordCand, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
    issues: [],
  });
  assert.equal(r09Whole.status, 'verified');
  assert.equal(r09Whole.archived, true);

  for (const [statuses, expected] of [
    [{'c.ok': 'fail', 'c.edge': 'pass'}, 'review'],
    [{'c.edge': 'unobserved'}, 'review'],
    [{'c.edge': 'fail'}, 'reopened'],
  ]) {
    const main = makeSnapshot({runId: 'after', headSha: SHA_M, startedAt: mainWholeFile.startedAt, statuses});
    const result = verifyMergedDelivery(findingOnlyTask, {
      snapshots: [srcMain, ordCand, main], deliveries: [bindDelivery(ordCand, ARTIFACT_DIGEST)],
      mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
      issues: [],
    });
    assert.equal(result.status, expected);
    assert.equal(result.checks[0].status === 'failed', expected === 'reopened');
  }

  // --- R10: Attributable corrupt record in Repo A must NOT block Repo B archive or degrade Repo B summary ---
  const betaSrc = makeSnapshot({repository: 'acme/beta', runId: 'b-src', headSha: SHA_A, startedAt: '2026-12-10T01:00:00.000Z', catalogOpts: {defect: '#518'}, statuses: {'c.ok': 'pass', 'c.edge': 'fail'}});
  const betaDel = {repository: 'acme/beta', event: 'pull_request', pr: 9, runId: '950', attempt: 1, headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_C};
  const betaCand = makeSnapshot({repository: 'acme/beta', runId: 'b-cand', headSha: SHA_C, startedAt: '2026-12-10T02:00:00.000Z', catalogOpts: {defect: '#518'}, ci: {trigger: 'pull_request', shards: 1, delivery: betaDel}, statuses: {'c.ok': 'pass', 'c.edge': 'pass'}});
  const betaMain = makeSnapshot({repository: 'acme/beta', runId: 'b-main', headSha: SHA_M, startedAt: '2026-12-10T04:00:00.000Z', catalogOpts: {defect: '#518'}, statuses: {'c.ok': 'pass', 'c.edge': 'pass'}});
  const betaTask = makeDelivery({
    runId: 'beta-518', repository: 'acme/beta', status: 'completed', issue: 518, pr: 9, sha: SHA_B, ciRunId: 950, ciAttempt: 1,
    mergeSha: SHA_M, mergeState: 'merged', finishedAt: '2026-12-10T03:00:00.000Z',
  });
  const isolatedRecords = {
    snapshots: [betaSrc, betaCand, betaMain],
    deliveries: [bindDelivery(betaCand, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/beta', branch: 'main', headSha: SHA_M, observedAt: '2026-12-10T04:05:00.000Z', status: 'verified'}],
    issues: ['corrupt-alpha.json'],
    issueRepositories: ['acme/alpha'],
    work: {schemaVersion: 1, checkedAt: '2026-12-10T04:10:00.000Z', truncated: false, projects: [{repository: 'acme/beta', baseBranch: 'main', state: 'active'}], deliveries: [betaTask]},
  };
  assert.equal(dataFreshness(isolatedRecords).degraded, true);
  assert.equal(dataFreshness(isolatedRecords, 'acme/alpha').degraded, true);
  assert.equal(dataFreshness(isolatedRecords, 'acme/beta').degraded, false);
  assert.equal(verifyMergedDelivery(betaTask, isolatedRecords).archived, true);
  const betaGov = governanceTrackingSummary(isolatedRecords, 'acme/beta');
  assert.equal(betaGov, null); // no active/pending/local/degraded -> clean!

  // Unknown-owner fault (issueRepositories[0] == null) stays conservatively degraded for every repo.
  const globalFaultRecords = {...isolatedRecords, issueRepositories: [null]};
  assert.equal(dataFreshness(globalFaultRecords, 'acme/beta').degraded, true);
  assert.equal(verifyMergedDelivery(betaTask, globalFaultRecords).archived, false);
  assert.equal(governanceTrackingSummary(globalFaultRecords, 'acme/beta').degraded, true);
});

test('R11/R12: 治理中心不借用任务工作树脏状态；部分装配时 contextLinks 保留未链接完整任务与交付标识', () => {
  // --- R11 ---
  const baseWork = {schemaVersion: 1, checkedAt: '2026-12-10T03:00:00.000Z', truncated: false, projects: [], deliveries: []};
  const taskWorktreeRecords = {
    snapshots: [], mainlines: [], issues: [], work: baseWork,
    checkouts: {
      schemaVersion: 1, checkedAt: '2026-12-10T03:00:00.000Z', truncated: false,
      checkouts: [
        {repository: 'acme/wt-dirty', defaultBranch: 'main', branch: 'feat/task', headSha: SHA_B, remoteHeadSha: SHA_A, dirty: true, dirtyCount: 4, isLinkedWorktree: true, checkoutRole: 'task-worktree', syncStatus: 'unknown', ahead: null, behind: null, observedAt: '2026-12-10T03:00:00.000Z'},
        {repository: 'acme/main-dirty', defaultBranch: 'main', branch: 'main', headSha: SHA_A, remoteHeadSha: SHA_A, dirty: true, dirtyCount: 2, isLinkedWorktree: false, checkoutRole: 'mainline-checkout', syncStatus: 'synced', ahead: 0, behind: 0, observedAt: '2026-12-10T03:00:00.000Z'},
      ],
    },
  };
  const wtSummary = governanceTrackingSummary(taskWorktreeRecords, 'acme/wt-dirty');
  assert.equal(wtSummary.localRole, 'task-worktree');
  assert.equal(wtSummary.localStatus, 'unknown');
  assert.equal(wtSummary.localBranch, null);
  assert.equal(wtSummary.localDirty, null);

  const mainDirtySummary = governanceTrackingSummary(taskWorktreeRecords, 'acme/main-dirty');
  assert.equal(mainDirtySummary.localRole, 'mainline-checkout');
  assert.equal(mainDirtySummary.localStatus, 'synced');
  assert.equal(mainDirtySummary.localBranch, 'main');
  assert.equal(mainDirtySummary.localDirty, true);

  const repository = 'acme/main-dirty';
  const checkout = normalizeCheckoutState(taskWorktreeRecords.checkouts.checkouts[1]);
  const syncTime = '2026-12-11T03:00:00.000Z';
  for (const work of [{...baseWork,checkedAt:syncTime},undefined]) {
    const summary = governanceTrackingSummary({snapshots:[],work,checkouts:{checkedAt:syncTime,checkouts:[checkout]}},repository);
    assert.equal(summary.localObservedAt,checkout.observedAt);
    assert.equal(summary.checkedAt,work ? syncTime : null);
    assert.equal(summary.localStatus,'synced');
  }
  const withoutCheckout = governanceTrackingSummary({snapshots:[],work:{...baseWork,deliveries:[makeDelivery({repository})]}},repository);
  assert.equal(withoutCheckout.localObservedAt,null);
  assert.equal(withoutCheckout.localStatus,'unknown');
  for (const branch of ['main', 'trunk']) {
    const changed = {...taskWorktreeRecords, snapshots: [makeSnapshot({repository})],
      mainlines: [{repository, branch, headSha: SHA_M, status: 'verified', observedAt: '2026-12-10T04:00:00.000Z'}]};
    const local = localMainlineList(changed).find(row => row.repository === repository);
    assert.equal(local.defaultBranch, branch);
    assert.equal(local.remoteHeadSha, SHA_M);
    assert.equal(local.syncStatus, 'unknown');
    assert.equal(local.ahead, null);
    const summary = governanceTrackingSummary(changed, repository);
    assert.equal(summary.localStatus, 'unknown');
    if (branch === 'trunk') {
      assert.equal(local.matchedTest, null);
      assert.equal(summary.localBranch, null);
      assert.equal(summary.localDirty, null);
    }
  }

  // --- R12 ---
  const partialNone = contextLinks({
    repository: 'acme/alpha', issue: 518, pr: 12, runId: 'run-518-full-id', deliveryWorkflowId: 'wf-518-full-id',
    links: {issues: '/xieshu/projects/issues'}, offline: false,
  });
  assert.match(partialNone, /GitHub #518/);
  assert.match(partialNone, /可核对标识 · 任务 run-518-full-id · 交付 wf-518-full-id/);

  const partialOnlyOrch = contextLinks({
    repository: 'acme/alpha', issue: 518, pr: 12, runId: 'run-518-full-id', deliveryWorkflowId: 'wf-518-full-id',
    links: {orchestration: '/xieshu/orchestration/'}, offline: false,
  });
  assert.match(partialOnlyOrch, /编排看板/);
  assert.match(partialOnlyOrch, /可核对标识 · 交付 wf-518-full-id/);
  assert.doesNotMatch(partialOnlyOrch, /可核对标识 · .*任务 run-518-full-id/);

  const partialOnlyDel = contextLinks({
    repository: 'acme/alpha', issue: 518, pr: 12, runId: 'run-518-full-id', deliveryWorkflowId: 'wf-518-full-id',
    links: {deliveries: '/xieshu/experiments/deliveries'}, offline: false,
  });
  assert.match(partialOnlyDel, /交付记录/);
  assert.match(partialOnlyDel, /可核对标识 · 任务 run-518-full-id/);

  const fullMount = contextLinks({
    repository: 'acme/alpha', issue: 518, pr: 12, runId: 'run-518-full-id', deliveryWorkflowId: 'wf-518-full-id',
    links: {issues: '/xieshu/projects/issues', orchestration: '/xieshu/orchestration/', approvals: '/xieshu/projects/approvals', deliveries: '/xieshu/experiments/deliveries'},
    offline: false,
  });
  assert.doesNotMatch(fullMount, /可核对标识/);

  const offlineLinks = contextLinks({
    repository: 'acme/alpha', issue: 518, pr: 12, runId: 'run-518-full-id', deliveryWorkflowId: 'wf-518-full-id',
    links: {orchestration: '/xieshu/orchestration/', deliveries: '/xieshu/experiments/deliveries'},
    offline: true,
  });
  assert.doesNotMatch(offlineLinks, /\/xieshu\//);
  assert.match(offlineLinks, /可核对标识 · 工单 #518 · PR #12 · 任务 run-518-full-id · 交付 wf-518-full-id/);
});

test('R01/R04/R06/R07: 页面交互——直达主线详情无报错、用例弹窗与候选横幅一致、仅接入缺证单列、跨页签不隐式锁定历史基准', async t => {
  const panel = {innerHTML: '', addEventListener() {}, querySelector: () => null, querySelectorAll: () => []};
  const notices = {innerHTML: ''};
  const scope = {textContent: ''};
  const reload = {hidden: false, disabled: false, addEventListener() {}};
  const dialog = {innerHTML: '', open: false, addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; }};
  const listeners = {};
  const root = {dataset: {approvalsUrl: '/xieshu/projects/approvals'}, addEventListener(type, fn) { listeners[type] = fn; }};
  const doc = {
    querySelector(sel) {
      if (sel === '#panel') return panel;
      if (sel === '#notices') return notices;
      if (sel === '#scope') return scope;
      if (sel === '#reload') return reload;
      if (sel === '#evidence') return dialog;
      if (sel === '#quality' || sel === 'main#quality') return root;
      return null;
    },
  };
  const location = {hash: '', search: '', href: 'http://127.0.0.1/xieshu/quality/'};
  const win = {
    addEventListener(type, fn) { listeners[type] = fn; },
    scrollTo() {},
    history: {replaceState(_s, _t, url) { if (String(url).startsWith('#')) location.hash = String(url); }},
  };
  const mainSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'm-1', headSha: SHA_A,
    startedAt: '2026-12-10T01:00:00.000Z',
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  // Earlier PR run (attempt 1) + newer PR run (attempt 1 on same SHA_B while task expects attempt 2!) + local dev run.
  const delAtt1 = {repository: 'acme/alpha', event: 'pull_request', pr: 101, runId: '777', attempt: 1, headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M};
  const prOldSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'd-0', headSha: SHA_M,
    startedAt: '2026-12-10T01:30:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: {...delAtt1, runId: '770'}},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const prAtt1Snap = makeSnapshot({
    repository: 'acme/alpha', runId: 'd-att1', headSha: SHA_M,
    startedAt: '2026-12-10T02:00:00.000Z',
    ci: {trigger: 'pull_request', shards: 1, delivery: delAtt1},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const localDevSnap = makeSnapshot({
    repository: 'acme/alpha', runId: 'd-local', headSha: SHA_B,
    startedAt: '2026-12-10T02:10:00.000Z',
    round: {kind: 'development', branch: 'xieshu/issue-518-r04'},
    statuses: {'c.ok': 'pass', 'c.edge': 'pass'},
  });
  const payload = {
    snapshots: [mainSnap, prOldSnap, prAtt1Snap, localDevSnap],
    deliveries: [bindDelivery(prOldSnap, ARTIFACT_DIGEST), bindDelivery(prAtt1Snap, ARTIFACT_DIGEST)],
    mainlines: [{repository: 'acme/alpha', branch: 'main', headSha: SHA_A, observedAt: '2026-12-10T01:00:00.000Z', status: 'verified'}],
    businessBaselines: [makeBaseline('acme/alpha')],
    issues: [],
    work: {
      schemaVersion: 1,
      checkedAt: '2026-12-10T03:00:00.000Z',
      truncated: false,
      projects: [
        {repository: 'acme/alpha', baseBranch: 'main', state: 'active'},
        {repository: 'acme/enrolled-only', baseBranch: 'main', state: 'active'},
      ],
      deliveries: [
        makeDelivery({runId: 'task-r04', issue: 518, pr: 101, branch: 'xieshu/issue-518-r04', sha: SHA_B, ciRunId: 777, ciAttempt: 2}),
      ],
    },
  };
  const fetchMock = async () => ({ok: true, json: async () => payload});
  for (const [k, v] of Object.entries({document: doc, location, window: win, fetch: fetchMock})) {
    const before = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, {value: v, configurable: true});
    t.after(() => before ? Object.defineProperty(globalThis, k, before) : delete globalThis[k]);
  }
  await import('../packages/quality-center/client/quality.js?r01467=' + Date.now());
  const route = hash => { location.hash = hash.startsWith('#') ? hash : '#' + hash; listeners.hashchange(); };
  const click = (action, value = '') => {
    listeners.click({target: {closest: () => ({dataset: {action, value}})}});
    route(location.hash);
  };

  // R06: Overview shows enrolled-only repo in missing section & triage count without polluting pass-rate denominator.
  assert.match(panel.innerHTML, /缺少主线证据 · 1 个项目.*acme\/enrolled-only/s);
  assert.match(panel.innerHTML, /已取得主线回执<\/span><strong>1 \/ 2<\/strong>/);

  // R01: Direct mainline project detail & switching back from developing succeed with zero ReferenceError.
  route('#repo=acme%2Falpha&kind=mainline');
  assert.match(panel.innerHTML, /<dt>运行号<\/dt><dd>m-1<\/dd>/);
  click('viewMode', 'developing');
  click('viewMode', 'mainline');
  assert.match(panel.innerHTML, /<dt>运行号<\/dt><dd>m-1<\/dd>/);

  // R04 & R07: Open Issue #518 (attempt-1 report while task expects attempt-2).
  click('openIssue', JSON.stringify({repo: 'acme/alpha', ticket: 518, workTask: 'task-r04', branch: 'xieshu/issue-518-r04', run: 'd-att1'}));
  assert.match(panel.innerHTML, /data-candidate-mismatch="true"/);
  assert.match(panel.innerHTML, /对照同仓已核实远程主线/);
  assert.equal(new URLSearchParams(location.hash.slice(1)).has('base'), false);

  // R07: Switch tab to features -> MUST NOT inject base=d-0 into hash, MUST stay comparing against remote mainline!
  click('tab', 'features');
  assert.equal(new URLSearchParams(location.hash.slice(1)).has('base'), false);
  assert.match(panel.innerHTML, /对照同仓已核实远程主线/);

  // R04: Open case dialog on stale attempt-1 report -> MUST NOT claim "与当前候选一致", and MUST show report CI #777 / #1 + task CI #777 / #2!
  click('case', 'c.ok');
  assert.equal(dialog.open, true);
  assert.equal(new URLSearchParams(location.hash.slice(1)).has('base'), false);
  assert.doesNotMatch(dialog.innerHTML, /与当前候选一致/);
  assert.match(dialog.innerHTML, /未绑定为当前候选权威依据/);
  assert.match(dialog.innerHTML, /报告 CI 运行 \/ 尝试<\/dt><dd>#777 \/ #1<\/dd>/);
  assert.match(dialog.innerHTML, /任务预期 CI<\/dt><dd>#777 \/ #2<\/dd>/);

  // R04: Same-SHA local development snapshot dialog ALSO refuses to claim matched!
  route('#repo=acme%2Falpha&view=developing&ticket=518&workTask=task-r04&branch=xieshu%2Fissue-518-r04&run=d-local&kind=development&case=c.ok');
  assert.equal(dialog.open, true);
  assert.doesNotMatch(dialog.innerHTML, /与当前候选一致/);
  assert.match(dialog.innerHTML, /未绑定为当前候选权威依据/);

  assert.doesNotMatch(panel.innerHTML, /wf-518|task-r04|data-candidate-matched|交付审批|交付记录 ↗/);
  route("#repo=acme%2Falpha&view=developing&branch=xieshu%2Fissue-518-r04");
  assert.doesNotMatch(panel.innerHTML, /wf-518|task-r04|data-candidate-matched|交付审批|交付记录 ↗/);
  // R07: Explicit manual base=d-0 IS preserved across tab switches and cleared by defaultBase.
  route('#repo=acme%2Falpha&view=developing&ticket=518&workTask=task-r04&run=d-att1&kind=pr&base=d-0');
  assert.match(panel.innerHTML, /手动对照同仓更早轮次/);
  click('tab', 'components');
  assert.equal(new URLSearchParams(location.hash.slice(1)).get('base'), 'd-0');
  assert.match(panel.innerHTML, /手动对照同仓更早轮次/);
  click('defaultBase', '');
  assert.equal(new URLSearchParams(location.hash.slice(1)).has('base'), false);
  assert.match(panel.innerHTML, /对照同仓已核实远程主线/);

  assert.match(panel.innerHTML, /候选 bbbbbbbbb · 实测 eeeeeeeee/);
  click('kind', 'mainline');
  assert.match(panel.innerHTML, /<dt>运行号<\/dt><dd>m-1<\/dd>/);
  assert.doesNotMatch(location.hash, /ticket|workTask|branch/);

  const task = payload.work.deliveries[0];
  task.ciAttempt = 1;
  const other = makeSnapshot({runId: 'other-519', headSha: SHA_M, startedAt: prAtt1Snap.startedAt,
    ci: {trigger: 'pull_request', shards: 1, delivery: {...delAtt1, pr: 102, runId: '778'}}});
  payload.snapshots.push(other);
  payload.deliveries.push(bindDelivery(other, ARTIFACT_DIGEST));
  payload.work.deliveries.push(makeDelivery({runId: 'task-other', issue: 519, title: '其他工单', pr: 102, ciRunId: 778, deliveryWorkflowId: 'wf-other'}));
  const detail = '#repo=acme%2Falpha&view=developing&ticket=518&workTask=task-r04&run=d-att1&kind=pr';
  const sibling = payload.work.deliveries[1];
  const oldBranch = sibling.branch;
  sibling.branch = task.branch;
  route('#repo=acme%2Falpha&view=developing&branch=' + encodeURIComponent(task.branch));
  assert.doesNotMatch(panel.innerHTML, /data-candidate-matched|wf-other|task-r04/);
  sibling.branch = oldBranch;
  route(detail);
  click('treeRun', JSON.stringify(['other-519', 'core']));
  assert.doesNotMatch(location.hash, /workTask|ticket/);
  assert.match(panel.innerHTML, /wf-other/);
  route(detail.replace('d-att1', 'other-519'));
  assert.match(panel.innerHTML, /wf-other/);
  assert.doesNotMatch(panel.innerHTML, /wf-518/);
  route(detail);
  click('run', 'd-0');
  click('case', 'c.ok');
  assert.match(dialog.innerHTML, /未绑定为当前候选权威依据/);
  assert.doesNotMatch(dialog.innerHTML, /全部通过|均与当前任务一致/);
  click('run', 'other-519');
  assert.match(panel.innerHTML, /#519 其他工单/);
  assert.doesNotMatch(panel.innerHTML, /task-r04|wf-518|#518 按 Issue/);

  const newer = makeSnapshot({runId: 'm-2', startedAt: '2026-12-10T03:00:00.000Z'});
  payload.snapshots.push(newer);
  route(detail);
  click('tab', 'history');
  assert.match(panel.innerHTML, /对照 [^<]*m-2/);
  assert.doesNotMatch(panel.innerHTML, /未选对照|暂无对照快照/);

  route(detail);
  click('taskLatest', '');
  assert.doesNotMatch(location.hash, /ticket|workTask|branch|view|run=/);
  assert.match(location.hash, /kind=mainline/);
  const pinned = payload.deliveries;
  payload.deliveries = [];
  const target = {repo: 'ACME/Alpha', ticket: 518, workTask: task.runId, branch: task.branch, run: 'd-att1'};
  click('openIssue', JSON.stringify(target));
  assert.match(panel.innerHTML, /data-issue-context/);
  assert.match(panel.innerHTML, /data-candidate-mismatch/);
  assert.match(panel.innerHTML, /#518/);
  assert.doesNotMatch(panel.innerHTML, /与当前候选一致/);
  click('case', 'c.ok');
  assert.match(dialog.innerHTML, /未绑定为当前候选权威依据/);
  for (const change of [{ticket: 519}, {workTask: 'task-other'}, {branch: 'other'}, {run: 'other-519'}]) {
    click('openIssue', JSON.stringify({...target, ...change}));
    assert.doesNotMatch(panel.innerHTML, /data-issue-context/);
  }
  route(detail.replace('acme', 'other'));
  assert.match(panel.innerHTML, /尚未接入/);
  payload.deliveries = pinned;
  route(detail.replace('acme', 'Acme'));
  assert.match(panel.innerHTML, /data-issue-context/);
  payload.deliveries = [];
  task.ciFailure = 'rerun-failed';
  task.ciAttempt = 2;
  click('openIssue', JSON.stringify({repo: task.repository, ticket: 518, workTask: task.runId, run: null}));
  assert.match(panel.innerHTML, /暂无对应失败报告/);
  assert.doesNotMatch(panel.innerHTML, /d-att1|d-0|candidate-diff/);
  delete task.ciFailure;
  task.ciAttempt = 1;
  payload.deliveries = pinned;

  const ticketLink = '#repo=acme%2Falpha&view=developing&ticket=518';
  // A later retry can be inspected before the controller confirms it.
  const retry = makeSnapshot({runId:'retry-red', headSha:SHA_M, startedAt:'2026-12-10T02:30:00.000Z',
    ci:{trigger:'approved_retest',shards:1,delivery:{...delAtt1,attempt:2}},statuses:{'c.edge':'fail'}});
  const stale = makeSnapshot({runId:'old-green', headSha:SHA_D, startedAt:'2026-12-10T03:00:00.000Z',
    ci:{trigger:'approved_retest',shards:1,delivery:{...delAtt1,attempt:2,runId:'760',headSha:SHA_C,testedSha:SHA_D}}});
  payload.snapshots.push(retry,stale);
  payload.deliveries = [...pinned,bindDelivery(retry,ARTIFACT_DIGEST),bindDelivery(stale,ARTIFACT_DIGEST)];
  route(ticketLink);
  assert.match(panel.innerHTML, /<dt>运行号<\/dt><dd>retry-red<\/dd>/);
  assert.match(panel.innerHTML, /候选 bbbbbbbbb · 实测 eeeeeeeee/);
  assert.doesNotMatch(panel.innerHTML, /data-candidate-matched/);
  route(ticketLink + '&kind=pr&run=old-green');
  assert.match(panel.innerHTML, /候选 ccccccccc · 实测 ddddddddd/);
  // The old SHA has a pinned receipt, the current SHA has only the project's own report.
  payload.deliveries = [bindDelivery(stale,ARTIFACT_DIGEST)];
  task.ciAttempt = 2;
  for (const hour of ['02','03']) {
    const time = '2026-12-10T' + hour + ':30:00.000Z';
    mainSnap.startedAt = time;
    route(ticketLink + '&tab=business');
    assert.match(panel.innerHTML, /测试运行号<\/small> <code>retry-red<\/code>/);
    assert.match(panel.innerHTML, /项目自报.*不能作为当前候选通过依据/s);
    assert.doesNotMatch(panel.innerHTML, /data-candidate-matched/);
    assert.match(panel.innerHTML, /业务保护退化.*依据不足/s);
    assert.match(panel.innerHTML, /对照轮次须早于本轮，未推断退化/);
    assert.doesNotMatch(panel.innerHTML, /同一预期在对照轮次通过，本轮失败/);
  }
  task.ciAttempt = 1;
  mainSnap.startedAt = '2026-12-10T01:00:00.000Z';
  payload.snapshots.splice(-2,2);

  payload.deliveries = [];
  for (const status of ['pass','fail']) {
    prAtt1Snap.files[0].success = status === 'pass';
    prAtt1Snap.files[0].results[0].status = status;
    route(ticketLink);
    assert.match(panel.innerHTML, /data-issue-context/);
    assert.match(panel.innerHTML, /task-r04/);
    assert.match(panel.innerHTML, /data-candidate-mismatch/);
    assert.doesNotMatch(panel.innerHTML, /data-candidate-matched/);
    click('tab', 'features');
    assert.match(panel.innerHTML, /task-r04/);
  }
  prAtt1Snap.files[0].success = true;
  prAtt1Snap.files[0].results[0].status = 'pass';
  payload.deliveries = pinned;
  const saved = structuredClone(task);
  const after = makeSnapshot({runId: 'after', headSha: SHA_C, startedAt: '2026-12-10T06:00:00.000Z'});
  payload.snapshots.push(after);
  Object.assign(task, {status: 'completed', mergeState: 'merged', mergeSha: SHA_C,
    finishedAt: '2026-12-10T05:00:00.000Z', scope: {caseIds: ['c.ok']}});
  for (const state of ['pending','archived','closed']) {
    if (state === 'archived') Object.assign(payload.mainlines[0], {headSha: SHA_C, observedAt: after.startedAt});
    if (state === 'closed') Object.assign(task, {status: 'cancelled', mergeState: 'none', mergeSha: null});
    const view = issueTrackingPortfolio(payload);
    const groups = state === 'pending' ? view.pendingReviewByRepo : view.historyByRepo;
    assert.ok(groups.get(task.repository)?.some(g => g.issue === 518 && (state !== 'archived' || g.archived)), state);
    route(ticketLink);
    assert.match(panel.innerHTML, /d-att1/);
    assert.doesNotMatch(panel.innerHTML, /暂无测试，请等待/);
  }
  sibling.issue = 518;
  route(ticketLink);
  assert.match(panel.innerHTML, /多个任务/);
  assert.doesNotMatch(panel.innerHTML, /data-candidate-matched|交付审批/);
  click('openIssue', JSON.stringify({repo: task.repository, ticket: 518, workTask: task.runId}));
  assert.match(panel.innerHTML, /d-att1/);
  sibling.issue = 519;
  payload.snapshots.pop();
  payload.work.deliveries[0] = saved;

  // A prior PR run is still available when the verified pointer disappears.
  payload.mainlines.length = 0;
  route('#repo=acme%2Falpha&view=developing&ticket=518&workTask=task-r04&run=d-att1&kind=pr');
  for (const [action, value] of [['tab', 'features'], ['case', 'c.ok']]) {
    click(action, value);
    assert.equal(new URLSearchParams(location.hash.slice(1)).has('base'), false);
    assert.match(panel.innerHTML, /远程主线尚未核对/);
  }
});

test('第二轮：显式范围上限、回滚诊断隔离和损坏任务按仓隔离', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tracking-boundaries-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const run = {...makeDelivery(), currentStep: 'coding', context: {issue: 518, sha: SHA_B, pr: 101}};
  for (const [key, limit] of Object.entries({caseIds: 128, behaviorIds: 128, componentIds: 64, findingIds: 64})) {
    for (const length of [limit, limit + 1]) {
      const qualityScope = {[key]: Array.from({length}, (_, i) => 'id-' + i)};
      const delivery = deliveryFromRun({...run, configSnapshot: {qualityScope}});
      await writeWork(directory, {deliveries: [delivery]});
      const [stored] = (await readWork(directory)).deliveries;
      assert.equal(stored.scope[key].length, limit);
      assert.equal(Boolean(stored.scope.truncated), length > limit);
      if (length > limit) {
        const result = verifyMergedDelivery(stored, {snapshots: [], issues: []});
        assert.equal(result.archived, false);
        assert.match(result.reason, /截断/);
      }
    }
  }
  const context = {targetSha: SHA_M, previousSha: SHA_A, stagingEnv: 'staging'};
  const failure = deployVerifyFlow.onTransition({...run, context}, [], [], {
    type: 'step.failed', stepId: 'verify_staging', error: {message: 'private-diagnostic-marker'},
  });
  const delivery = deliveryFromRun({...run, status: 'completed', context: {...run.context, mergeSha: SHA_M}}, {
    mergeStep: {status: 'completed', output: {mergeSha: SHA_M}},
    deployRuns: [{run: {...run, context: {...context, ...failure.setContext}},
      steps: [{stepId: 'rollback_staging', status: 'compensated', output: {restoredSha: SHA_A, environment: 'staging'}}]}],
  });
  assert.equal(delivery.deploy[0].deployStatus, 'rolled-back');
  assert.doesNotMatch(JSON.stringify(delivery), /private-diagnostic-marker/);
  delivery.deploy[0].rollbackReason = 'private-diagnostic-marker';
  await writeWork(directory, {deliveries: [delivery, makeDelivery({repository: 'acme/beta', runId: 'bad', status: 'broken'})]});
  const records = await readQualityRecords(directory);
  assert.equal(records.work.deliveries.length, 1);
  assert.doesNotMatch(await renderOffline(records), /private-diagnostic-marker/);
  assert.equal(dataFreshness(records).degraded, true);
  assert.equal(dataFreshness(records, 'acme/beta').degraded, true);
  assert.equal(dataFreshness(records, 'acme/alpha').degraded, false);
  await writeWork(directory, {deliveries: [null]});
  assert.equal(dataFreshness(await readQualityRecords(directory), 'acme/alpha').degraded, true);
});

test('第二轮：同名分支本地失败独立展示，文件失败不算用例修复', () => {
  const local = makeSnapshot({runId: 'local-fail', headSha: SHA_D, round: {kind: 'development', branch: 'shared'},
    startedAt: '2026-12-10T05:00:00.000Z', fileSuccess: false});
  const main = makeSnapshot({statuses: {'c.edge': 'fail'}});
  const records = {snapshots: [local, main], issues: [], mainlines: [
    {repository: 'acme/alpha', branch: 'main', status: 'verified', headSha: SHA_A, observedAt: main.startedAt},
  ]};
  for (const count of [0, 1, 2]) {
    const deliveries = Array.from({length: count}, (_, i) => makeDelivery({
      runId: 'work-' + i, issue: 518 + i, pr: 101 + i, branch: 'shared',
    }));
    const tracking = issueTrackingPortfolio({...records, work: {deliveries}});
    assert.equal(tracking.triage.devFailures.length, 1);
    assert.equal(tracking.triage.devFailures[0].runId, 'local-fail');
    assert.equal(tracking.triage.devFailures[0].taskId, null);
    for (const group of tracking.developingByRepo.get('acme/alpha').groups) {
      if (group.issue) assert.equal(group.primary.latestSnapshot, null);
    }
  }
  const persistent = candidateDiff(local, records);
  assert.deepEqual(persistent.fixedCases, []);
  assert.deepEqual(persistent.persistentFailedFiles, ['test/core.test.mjs']);
  assert.match(candidateDiffPanel(persistent), /持续失败文件/);
  main.files[0].success = true;
  const diff = candidateDiff(local, records);
  assert.deepEqual(diff.fixedCases, []);
  assert.deepEqual(diff.newFailedFiles, ['test/core.test.mjs']);
  assert.match(candidateDiffPanel(diff), /新增失败文件.*test\/core.test.mjs/s);
  const clean = structuredClone(local);
  clean.files[0].success = true;
  assert.deepEqual(candidateDiff(clean, records).fixedCases.map(c => c.id), ['c.edge']);
});

test('第三轮：托管失败、重测意图和实测提交按控制端证据判定', async () => {
  const repository = 'acme/alpha';
  const profile = {repository, baseBranch: 'main', workflow: 'check.yml', job: 'delivery-checks', allowedPaths: ['src/']};
  const project = {profile, state: 'active', repositoryId: 19, workflowBlob: 'f'.repeat(40)};
  const session = {handleId: 'worker', workspaceKey: 'isolated', worktreePath: '/fixture', branch: 'topic'};
  const registry = {get: () => project, orchestrator: {listAgentSessions: () => [session]}};
  const context = {...session, coderHandleId: 'worker', pr: 101, sha: SHA_B, issue: 518, baseBranch: 'main',
    delivery: {profile, managed: project}, pathPolicy: {mode: 'strict', digest: SHA_A}, ciRunId: 777, ciAttempt: 1};
  const run = {...makeDelivery(), currentStep: 'checking_ci', externalRef: 'issue:518', context};
  const delivery = {repository, event: 'pull_request', pr: 101, runId: '777', attempt: 1, headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_M};
  const reports = [1, 2].map(attempt => makeSnapshot({runId: 'pr-' + attempt, headSha: SHA_M,
    ci: {trigger: attempt === 1 ? 'pull_request' : 'approved_retest', shards: 1, delivery: {...delivery, attempt}}}));
  const data = snapshots => ({snapshots, deliveries: snapshots.map(s => bindDelivery(s, ARTIFACT_DIGEST)), issues: []});
  const evaluate = (task, snapshots) => evaluateTaskCandidate(task, snapshots, data(snapshots));
  for (const testedSha of [SHA_M, SHA_C]) {
    const checks = {runId: 777, attempt: 1, verification: {...delivery, runId: 777, testedSha}};
    const task = deliveryFromRun(run, {checkingCiStep: {status: 'completed', output: {checks}}});
    assert.equal(task.testedSha, testedSha);
    assert.equal(evaluate(task, reports.slice(0, 1)).validationStatus, testedSha === SHA_M ? 'passed' : 'unverified');
  }
  for (const triggered of [true, false, undefined]) {
    const task = deliveryFromRun({...run, currentStep: 'rechecking'}, {recheckingStep: {
      status: 'running', pendingOpKey: 'rerun', pendingOpMeta: {runId: 777, attempt: 2, triggered}}});
    assert.equal(evaluate(task, reports).validationStatus, triggered ? 'passed' : 'unverified');
    assert.notEqual(evaluate(task, reports.slice(0, 1)).validationStatus, 'passed');
  }
  for (const baseSha of [SHA_A, SHA_D]) {
    const task = deliveryFromRun({...run, currentStep: 'rechecking'}, {recheckingStep: {
      status: 'running', pendingOpKey: 'rerun', pendingOpMeta: {runId: 777, attempt: 2, triggered: true, baseSha}}});
    assert.equal(task.testedBaseSha, baseSha);
    assert.equal(evaluate(task, reports).validationStatus, baseSha === SHA_A ? 'passed' : 'unverified');
  }
  for (const pinned of [false, true]) {
    const red = makeSnapshot({runId: 'red', headSha: SHA_M, statuses: {'c.ok': 'fail'},
      ci: {trigger: 'pull_request', shards: 1, delivery}});
    for (const [ciRunId, ciAttempt] of [[null,null],[777,null],[777,1],[777,2]]) {
      const task = makeDelivery({ciRunId, ciAttempt});
      const records = {...data([red]), work: {deliveries: [task]}};
      if (!pinned) records.deliveries = [];
      const failures = issueTrackingPortfolio(records).triage.devFailures;
      assert.equal(failures.length, ciAttempt === 2 ? 0 : 1);
      if (failures.length) assert.equal(Boolean(failures[0].taskId), pinned && ciAttempt === 1);
    }
  }
  for (const [stepId, reason] of [['checking_ci', 'ci-failed'], ['rechecking', 'rerun-failed']]) {
    const inspect = () => readCandidateCheck({repository, branch: 'topic', base: 'main', pr: 101, sha: SHA_B, workflow: 'check.yml'},
      {}, async () => ({workflow_runs: [{id: 777, run_attempt: stepId === 'checking_ci' ? 1 : 2, head_sha: SHA_B,
        head_repository: {full_name: repository}, head_branch: 'topic', event: 'pull_request', status: 'completed',
        conclusion: 'failure', name: 'checks'}]}), {requireVerification: true});
    const github = managedGitHub(registry, {activitiesFor: () => ({inspectCandidate: inspect, inspectVerificationRerun: inspect})});
    const checks = await github.forRun({...run, currentStep: stepId}, {stepId}).readChecks({});
    assert.equal(checks.status, 'failed');
    assert.equal(checks.runId, undefined);
    const output = {verdict: 'reject-to-author', reason, checks};
    const transition = singlePrDeliveryFlow.onTransition(run, [], [], {type: 'step.completed', stepId, output});
    const task = deliveryFromRun({...run, currentStep: 'coding', context: {...context, ...transition.setContext, pendingFeedback: null}},
      {events: [{eventType: 'step.completed', stepId: 'coding', data: {output: {sha: SHA_B}}},
        {eventType: 'step.completed', stepId, data: {output}}]});
    assert.equal(task.ciFailure, reason);
    assert.equal(task.ciRunId, null);
    assert.equal(evaluate(task, reports).matched, null);
    const records = {...data(reports), work: {deliveries: [task]}};
    assert.equal(issueTrackingPortfolio(records).triage.devFailures.length, 1);
    assert.equal(governanceTrackingSummary(records, repository).failedDevCount, 1);
    const red = ['501','502'].map(runId => normalizedReport({runId:'report-' + runId, headSha:SHA_M,
      statuses:{'c.edge':'fail'},ci:{trigger:'pull_request',shards:1,delivery:{...delivery,runId}}}));
    const newer = normalizedReport({runId:'rerun-501',headSha:SHA_M,ci:{trigger:'approved_retest',shards:1,
      delivery:{...delivery,runId:'501',attempt:2}}});
    const old = normalizedReport({runId:'old',headSha:SHA_M,statuses:{'c.edge':'fail'},
      ci:{trigger:'pull_request',shards:1,delivery:{...delivery,headSha:SHA_D}}});
    const historical = issueTrackingPortfolio({...data([old,red[0],newer]),work:{deliveries:[task]}});
    assert.deepEqual(historical.triage.devFailures.map(f=>f.runId),[null]);
    for (const [owner, rows] of [[task,red.slice(0,1)],[task,red],[{...task,ciRunId:501,ciAttempt:1},red]]) {
      const view = issueTrackingPortfolio({...data(rows),work:{deliveries:[owner]}});
      const failures = view.triage.devFailures;
      assert.deepEqual(failures.map(f => f.runId).sort(), rows.map(row => row.runId));
      assert.equal(view.triage.unidentifiedFailures.length,Number(!owner.ciRunId));
      for (const item of failures) {
        assert.equal(item.taskId,owner.ciRunId && item.runId === 'report-501' ? owner.runId : null);
        assert.equal(item.failedCases[0].id,'c.edge');
        assert.ok(triagePanel(view,'dev-failed').includes(item.runId));
        assert.ok(developingView(view).includes(item.runId));
      }
      if (!owner.ciRunId) assert.match(triagePanel(view,'dev-failed'),/CI 已失败，运行号或尝试号待核对/);
    }
  }
});

test('第三轮：巡检身份、差异前态、上游截断和检出证据', () => {
  const before = makeSnapshot();
  const after = makeSnapshot({runId: 'later', headSha: SHA_C, startedAt: '2026-12-10T05:00:00.000Z'});
  const repository = before.catalog.repository;
  after.catalog.cases[0].name = 'renamed';
  const records = {snapshots: [before, after], issues: [], mainlines: [
    {repository, status: 'verified', branch: 'main', headSha: SHA_C, observedAt: after.startedAt}]};
  assert.match(issueTrackingPortfolio(records).triage.patrolAlerts[0].message, /用例身份变化/);
  const failed = makeSnapshot({runId: 'failed', round: {kind: 'development', branch: 'topic'},
    startedAt: '2026-12-10T07:00:00.000Z', statuses: {'c.edge': 'fail'}});
  for (const [status, label] of [['pass','通过'], ['skip','跳过'], ['todo','待办'], [null,'未取证']]) {
    if (status) after.files[0].results[1].status = status;
    else after.files[0].results.pop();
    assert.ok(candidateDiffPanel(candidateDiff(failed, records)).includes('由' + label + '变为失败'), label);
  }
  const run = {...makeDelivery(), currentStep: 'coding', context: {issue: 518, sha: SHA_B, pr: 101}};
  for (const qualityScope of [{caseIds: ['c.edge'], truncated: true}, {truncated: true}]) {
    assert.equal(deliveryFromRun({...run, configSnapshot: {qualityScope}}).scope.truncated, true);
  }
  for (const key of ['caseIds','componentIds','behaviorIds','findingIds']) {
    const qualityScope = {[key]: ['valid', 'invalid id']};
    const projected = deliveryFromRun({...run, configSnapshot: {qualityScope}});
    assert.deepEqual(projected.scope[key], ['valid']);
    assert.equal(projected.scope.truncated, true);
    assert.equal(verifyMergedDelivery(projected, records).status, 'review');
  }
  assert.equal(deliveryFromRun(run, {artifacts: [{kind: 'checklist', payload: {items: [{caseIds: ['ok', null]}]}}]}).scope.truncated, true);
  const checkout = {repository, branch: 'trunk', defaultBranch: 'trunk', checkoutRole: 'mainline-checkout',
    observedAt: after.startedAt, syncStatus: 'synced', headSha: SHA_A, remoteHeadSha: SHA_A, ahead: 0, behind: 0};
  assert.equal(normalizeCheckoutState(checkout).syncStatus, 'synced');
  const main = makeSnapshot({repository});
  const view = {snapshots: [main], mainlines: [{repository, branch: 'main', status: 'verified', headSha: SHA_A,
    observedAt: main.startedAt}], checkouts: {checkouts: [{...checkout, branch: 'main', defaultBranch: 'main'}]}};
  assert.equal(localMainlineList(view)[0].syncStatus, 'synced');
  const older = view.mainlines[0];
  const newer = {...older, repository: repository.toUpperCase(), headSha: SHA_C, observedAt: '2026-12-10T09:00:00.000Z'};
  for (const mainlines of [[older,newer],[newer,older]]) {
    const records = {...view, mainlines};
    assert.equal(selectQualityRuns(records,repository).status,'incomplete');
    assert.equal(localMainlineList(records)[0].syncStatus,'unknown');
    assert.equal(governanceTrackingSummary(records,repository).localStatus,'unknown');
    assert.equal(dataFreshness(records,repository).degraded,true);
    assert.equal(dataFreshness(records,'other/project').degraded,false);
  }
  view.snapshots.push(makeSnapshot({repository, runId: 'newer', headSha: SHA_C, startedAt: '2026-12-10T05:00:00.000Z'}));
  assert.equal(localMainlineList(view)[0].syncStatus, 'unknown');
  assert.equal(governanceTrackingSummary(view, repository).degraded, true);
  assert.equal(dataFreshness(view, 'other/project').degraded, false);
  for (const patch of [{headSha: null}, {remoteHeadSha: SHA_C}, {ahead: 1}, {behind: null}, {syncStatus: 'diverged'}]) {
    const row = {...checkout, ...patch};
    assert.equal(normalizeCheckoutState(row).syncStatus, 'unknown');
    assert.equal(localMainlineList({checkouts: {checkouts: [row]}})[0].syncStatus, 'unknown');
  }
});

test('第三轮：工单标题、父任务阶段、实时交付定位与独立开发失败摘要', async t => {
  const repository = 'acme/alpha';
  const delivery = {workflowId: 'issue-518', reviewCard: {url: 'https://github.com/acme/alpha/issues/518', title: '固定标题'}};
  const context = {issue: 518, title: 'Issue #518', delivery};
  const run = {...makeDelivery(), currentStep: 'coding', externalRef: 'issue:518', context};
  const task = deliveryFromRun(run, {openingStep: {status: 'completed', pendingOpMeta: null}});
  assert.equal(task.title, '固定标题');
  const title = row => issueTrackingPortfolio({snapshots: [], issues: [], work: {deliveries: [row]}})
    .developingByRepo.get(repository).groups[0].title;
  assert.equal(title(task), '#518 固定标题');
  delivery.reviewCard.url += '1';
  assert.equal(title(deliveryFromRun(run)), '#518');
  for (const currentStep of ['plan', 'fork_children', 'join_children', 'aggregate', 'planning', 'forking', 'joining', 'summarizing']) {
    const parent = deliveryFromRun({...run, flowType: 'parent-multi-agent', currentStep});
    assert.equal(parent.step, currentStep);
    assert.match(taskStageLabel(parent), /规划|并行|汇聚|汇总/);
  }
  const completed = deliveryFromRun({...run,flowType:'parent-multi-agent',currentStep:'aggregate',status:'completed'});
  assert.equal(completed.mergeState,'none');
  const records = {snapshots:[],issues:[],work:{deliveries:[completed]}};
  const portfolio = issueTrackingPortfolio(records);
  assert.equal(portfolio.historyByRepo.get(repository)[0].archived,false);
  assert.equal(portfolio.pendingReviewByRepo.size,0);
  assert.equal(portfolio.developingByRepo.size,0);
  const history = historyIssuesPanel(portfolio,{records,offline:true});
  assert.match(history,/#518.*已关闭 .*未合入/s);
  assert.doesNotMatch(history,/主线复核通过|合入提交/);
  const dir = await mkdtemp(join(tmpdir(), 'quality-live-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const statePath = join(dir, 'temp.sqlite');
  const store = openProjectStore(statePath);
  t.after(() => store.close());
  const source = createLiveDeliverySource({statePath});
  t.after(() => source.close());
  const links = {deliveries: '/xieshu/experiments/deliveries'};
  for (const runId of ['ordinary-live', 'qc-' + 'a'.repeat(64)]) {
    store.orchestrator.createRun({runId, repository, flowType: 'single-pr-delivery', context,
      configSnapshot: runId.startsWith('qc-') ? {qualityTask: {repository, issue: 518}} : {}});
    const work = deliveryFromRun(store.orchestrator.getRun(runId));
    const target = contextLinks({...work, links}).match(/delivery=([^"&]+)/)[1];
    assert.equal((await source.list()).find(s => s.workflowId === target)?.runId, runId);
  }
  assert.match(contextLinks({repository, links, deliveryWorkflowId: 'legacy'}), /delivery=legacy/);
  assert.doesNotMatch(contextLinks({repository, links: {...links, approvals: '/xieshu/projects/approvals'}}), /交付审批|交付记录 ↗/);

  const host = await startWorkbenchHost(qualityProfile);
  t.after(host.dispose);
  const centerDir = join(host.repository, 'center');
  await mkdir(centerDir, {recursive: true});
  const local = makeSnapshot({runId: 'topic', round: {kind: 'development', branch: 'topic'}, statuses: {'c.ok': 'fail'}});
  delete local.catalog.quality;
  await writeFile(join(centerDir, qualityRecordFile(repository, local.runId)), JSON.stringify(local));
  const api = host.origin + '/xieshu/quality/api/';
  const projects = await (await fetch(api + 'projects')).json();
  const row = projects.projects.find(p => p.repository === repository);
  const detail = await (await fetch(api + 'summary?repository=acme%2Falpha')).json();
  for (const item of [row, detail]) {
    assert.equal(item?.tracking?.failedDevCount, 1, JSON.stringify(item ?? projects));
    assert.equal(item.tracking.mainlineVerdict, '缺证');
  }
  await rm(join(centerDir, qualityRecordFile(repository, local.runId)));
  const red = makeSnapshot({repository, statuses: {'c.ok': 'fail'}});
  delete red.catalog.quality;
  await writeFile(join(centerDir, qualityRecordFile(repository, red.runId)), JSON.stringify(red));
  await writeMainline(centerDir, {repository, branch: 'main', status: 'verified', headSha: SHA_A, observedAt: red.startedAt});
  const list = await (await fetch(api + 'projects')).json();
  const summary = await (await fetch(api + 'summary?repository=Acme%2FAlpha')).json();
  for (const item of [list.projects.find(p => p.repository === repository), summary]) {
    assert.equal(item?.tracking?.mainlineVerdict, '失败');
    assert.equal(item.tracking.failedDevCount, 0);
  }
});

test('第四轮：文件失败与逐项结果独立，仓库名大小写不影响同仓定位', () => {
  const repository = 'Acme/Alpha';
  const mainline = {repository: 'ACME/alpha', branch: 'main', status: 'verified',
    observedAt: '2026-12-10T01:00:00.000Z', headSha: SHA_A};
  for (const status of ['skip', 'todo', 'unobserved', 'incomplete', 'ambiguous', 'pass', 'fail']) {
    const main = makeSnapshot({repository, statuses: {'c.ok': 'fail', 'c.edge': status}});
    const delivery = {repository, event: 'pull_request', pr: 101, runId: '501', attempt: 1,
      headSha: SHA_B, baseSha: SHA_A, testedSha: SHA_C};
    const candidate = makeSnapshot({repository, runId: 'candidate', headSha: SHA_C,
      startedAt: '2026-12-10T03:00:00.000Z', ci: {trigger: 'pull_request', shards: 1, delivery},
      statuses: {'c.ok': 'pass', 'c.edge': 'fail'}});
    const records = {snapshots: [main, candidate], issues: [], mainlines: [mainline], deliveries: [bindDelivery(candidate, ARTIFACT_DIGEST)],
      work: {deliveries: [makeDelivery()], projects: [{repository: 'acme/alpha', state: 'active'}]}};
    const view = issueTrackingPortfolio(records);
    assert.deepEqual(view.repositories, [repository]);
    assert.equal(view.triage.mainlineAlerts.length, 1);
    assert.equal(view.triage.mainlineAlerts[0].failedCount, status === 'fail' ? 2 : 1);
    assert.equal(view.triage.mainlineAlerts[0].failedFiles, 1);
    assert.equal(view.triage.devFailures.length, 1);
    assert.deepEqual(view.triage.devFailures[0].failedCases.map(c => c.id), ['c.edge']);
    assert.equal(governanceTrackingSummary(records, 'acme/alpha').failedDevCount, 1);
    const diff = candidateDiff(candidate, records);
    assert.equal(diff.newFailures.length, status === 'fail' ? 0 : 1);
    assert.equal(diff.persistentFailures.length, status === 'fail' ? 1 : 0);
    if (status !== 'fail') assert.equal(diff.newFailures[0].fromStatus, status === 'pass' ? 'file-failed' : status);
    assert.deepEqual(diff.fixedCases, []);
    candidate.files[0].results[1].status = status;
    const dev = issueTrackingPortfolio(records).triage.devFailures[0];
    assert.equal(dev.failedCount, Number(status === 'fail'));
    assert.equal(dev.failedFiles, 1);
    assert.equal(candidateDiff(candidate, records).fixedCases.length, 0);
  }
});

test('第四轮：检出坏行按仓隔离，部署截断保留近期失败及回滚告警', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tracking-limit-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const repository = 'acme/alpha';
  const row = {repository, observedAt: makeDelivery().updatedAt};
  for (const bad of [{repository: 'acme/beta', observedAt: 'broken'}, {repository: 2}]) {
    await writeCheckouts(directory, [row, bad]);
    const checkouts = await readCheckouts(directory);
    assert.equal(checkouts.checkouts.length, 1);
    assert.equal(dataFreshness({checkouts}).degraded, true);
    assert.equal(dataFreshness({checkouts}, 'acme/beta').degraded, true);
    assert.equal(dataFreshness({checkouts}, repository).degraded, bad.repository === 2);
  }
  const run = {...makeDelivery(), status: 'completed', currentStep: 'merging', externalRef: 'issue:518',
    context: {issue: 518, pr: 101, sha: SHA_B, mergeSha: SHA_M}, finishedAt: makeDelivery().updatedAt};
  const mergeStep = {status: 'completed', output: {mergeSha: SHA_M}};
  const deployRuns = Array.from({length: 10}, (_, i) => ({
    run: {runId: 'dep-' + i, repository, status: 'completed', updatedAt: '2026-12-10T03:0' + i + ':00.000Z',
      context: {targetSha: SHA_M, pr: i === 9 ? 999 : 101, previousSha: SHA_A, stagingEnv: 'staging', prodEnv: 'prod'}},
    steps: [{stepId: 'deploy_staging', status: 'completed', output: {deployedSha: SHA_M}},
      {stepId: 'verify_staging', status: [0, 8].includes(i) ? 'failed' : 'completed'},
      ...(i === 0 ? [{stepId: 'rollback_staging', status: 'compensated', output: {environment: 'staging', restoredSha: SHA_A}}] : [])],
  }));
  for (const [deploy,verify,expected] of [
    [{}, {}, ['deployed','passed']],
    [{environment:'staging'}, {environment:'staging'}, ['deployed','passed']],
    [{environment:'other'}, {environment:'other'}, ['unknown','unknown']],
    [{deployedSha:SHA_D}, {}, ['unknown','unknown']],
    [{}, {environment:'other'}, ['deployed','unknown']],
    [{}, {deployedSha:SHA_D}, ['deployed','unknown']],
  ]) {
    const receipt = {run: deployRuns[1].run, steps: [
      {stepId:'deploy_staging',status:'completed',output:{deployedSha:SHA_M,...deploy}},
      {stepId:'verify_staging',status:'completed',output:verify},
    ]};
    const [row] = deliveryFromRun(run, {mergeStep,deployRuns:[receipt]}).deploy;
    assert.deepEqual([row.deployStatus,row.verifyStatus],expected);
  }
  const task = deliveryFromRun(run, {mergeStep, deployRuns});
  assert.equal(task.deployTruncated, true);
  assert.equal(task.deploy.length, 16);
  assert.equal(task.omittedRollbacks, 1);
  assert.equal(task.omittedFailures, 1);
  assert.ok(task.deploy.some(d => d.verifyStatus === 'failed' && d.runId === 'dep-8'));
  assert.ok(task.deploy.every(d => d.runId !== 'dep-9'));
  const complete = deliveryFromRun(run, {mergeStep, deployRuns: deployRuns.slice(1)});
  assert.equal(complete.deployTruncated, undefined);
  await writeWork(directory, {deliveries: [{...complete, deploy: [{...complete.deploy[0], targetSha: SHA_D}]}]});
  const invalid = await readWork(directory);
  assert.equal(invalid.deliveries.length, 0);
  assert.equal(dataFreshness({work: invalid}, repository).degraded, true);
  assert.equal(dataFreshness({work: invalid}, 'acme/beta').degraded, false);
  const first = deliveryFromRun(run, {mergeStep, deployRuns: deployRuns.slice(0, 1)});
  for (const value of [task, {...complete, deploy: [...first.deploy, ...complete.deploy]}]) {
    await writeWork(directory, {deliveries: [value]});
    const work = await readWork(directory);
    assert.deepEqual(work.deliveries[0], task);
    assert.equal(dataFreshness({work}, 'acme/beta').degraded, false);
    assert.equal(dataFreshness({work}, repository).degraded, true);
    assert.equal(dataFreshness({work}).degraded, true);
    const tracking = issueTrackingPortfolio({work, snapshots: [], issues: []});
    assert.match(postMergeReviewPanel(tracking), /记录已截断.*未展示失败 1 条.*未展示回滚 1 条.*环境验收失败/s);
  }
});

function normalizedReport(options) {
  const report = makeSnapshot(options);
  delete report.catalog.quality;
  return normalizeSnapshot(report);
}

test('第五轮：同候选独立 CI 失败与无工单托管任务标题', () => {
  const repository = 'acme/alpha';
  const report = (runId, attempt, status, headSha = SHA_B) => normalizedReport({
    runId: 'report-' + runId + '-' + attempt, headSha: SHA_M, statuses: {'c.edge': status},
    startedAt: status === 'pass' ? '2026-12-10T02:00:00.000Z' : '2026-12-10T03:00:00.000Z',
    ci: {trigger: attempt === 1 ? 'pull_request' : 'approved_retest', shards: 1, delivery: {repository, event: 'pull_request', pr: 101,
      runId, attempt, headSha, testedSha: SHA_M, baseSha: SHA_A}},
  });
  const red = report('502', 1, 'fail');
  const green = report('501', 1, 'pass');
  for (const snapshots of [[green,red], [red,green], [green], [red], [report('501',1,'fail')],
    [green,report('502',1,'fail',SHA_C)], [report('501',2,'pass'),report('501',1,'fail')]]) {
    const task = makeDelivery({ciAttempt: snapshots[0].ci.delivery.attempt});
    const records = {snapshots, deliveries: snapshots.map(s => bindDelivery(s, ARTIFACT_DIGEST)), work: {deliveries:[task]}};
    const expected = snapshots.includes(red) ? [red.runId] : snapshots[0].files[0].success ? [] : [snapshots[0].runId];
    const view = issueTrackingPortfolio(records);
    assert.deepEqual(view.triage.devFailures.map(f => f.runId), expected);
    assert.equal(governanceTrackingSummary(records, repository).failedDevCount, expected.length);
    if (snapshots.includes(red)) assert.equal(view.triage.devFailures[0].taskId, null);
    if (snapshots.includes(green)) assert.ok(view.developingByRepo.get(repository).groups.some(g => g.validationStatus === 'passed'));
  }
  const first = report('501',1,'fail');
  const later = report('502',1,'pass');
  later.startedAt = '2026-12-10T04:00:00.000Z';
  const conflict = [makeDelivery(),makeDelivery({runId:'peer',rootRunId:'peer',issue:519})];
  for (const tasks of [[],conflict,[makeDelivery({ciRunId:502})]]) {
    for (const reports of [[first,later],[later,first],[first,red],[first,report('501',2,'pass')]]) {
      const records = {snapshots:reports, deliveries:reports.map(s => bindDelivery(s,ARTIFACT_DIGEST)),work:{deliveries:tasks}};
      const expected = reports.includes(red) ? [first.runId,red.runId] : reports.includes(later) ? [first.runId] : [];
      assert.deepEqual(issueTrackingPortfolio(records).triage.devFailures.map(f=>f.runId).sort(),expected);
      assert.equal(governanceTrackingSummary(records,repository).failedDevCount,expected.length);
    }
  }
  for (const pinned of [false,true]) {
    const task = makeDelivery({ciFailure:'ci-failed'});
    const records = {snapshots:[first],deliveries:pinned ? [bindDelivery(first,ARTIFACT_DIGEST)] : [],work:{deliveries:[task]}};
    const failures = issueTrackingPortfolio(records).triage.devFailures;
    assert.deepEqual(failures.map(f=>[f.runId,f.taskId]),[[first.runId,pinned ? task.runId : null]]);
    assert.equal(governanceTrackingSummary(records,repository).failedDevCount,1);
  }
  const old = report('500',2,'pass',SHA_C);
  old.startedAt = later.startedAt;
  for (const reports of [[first,old],[old,first]]) {
    const task = makeDelivery({ciRunId:null,ciAttempt:null});
    const candidate = evaluateTaskCandidate(task,reports,{deliveries:reports.map(s=>bindDelivery(s,ARTIFACT_DIGEST))});
    assert.equal(candidate.latest.snapshot.runId,first.runId);
    assert.equal(candidate.matched,null);
    assert.equal(candidate.validationStatus,'unverified');
  }
  for (const status of ['cancelled','failed']) {
    const history = makeDelivery({runId:'former',rootRunId:'former',status,sha:SHA_C,ciRunId:500});
    const reports = [first,report('500',1,'fail',SHA_C)];
    for (const tasks of [[history,makeDelivery()],[makeDelivery(),history],[history]]) {
      const records = {snapshots:reports,deliveries:reports.map(s=>bindDelivery(s,ARTIFACT_DIGEST)),work:{deliveries:tasks}};
      const expected = tasks.length === 2 ? [[first.runId,null]] : [];
      if (tasks.length === 2) {
        const html = historyIssuesPanel(issueTrackingPortfolio(records),{records,offline:true});
        assert.match(html,/openIssue.*report-500-1/);
        assert.doesNotMatch(html,/report-501-1/);
      }
      assert.deepEqual(issueTrackingPortfolio(records).triage.devFailures.map(f=>[f.runId,f.taskId]),expected);
      assert.equal(governanceTrackingSummary(records,repository)?.failedDevCount ?? 0,expected.length);
    }
  }
  // Receipt provenance, candidate and CI identity must all agree before a failure retires.
  for (const head of [SHA_B,SHA_C]) for (const pinned of [true,false]) {
    const next = report('502',2,'pass',head);
    next.headSha = next.ci.delivery.testedSha = SHA_D;
    const deliveries = (pinned ? [red,next] : [red]).map(r=>bindDelivery(r,ARTIFACT_DIGEST));
    for (const tasks of [[],conflict,[makeDelivery()]]) for (const reports of [[red,next],[next,red]]) {
      const records = {snapshots:reports,deliveries,work:{deliveries:tasks}};
      const expected = pinned && head === SHA_B ? [] : [red.runId];
      const view = issueTrackingPortfolio(records);
      assert.deepEqual(view.triage.devFailures.map(f=>f.runId),expected);
      assert.equal(governanceTrackingSummary(records,repository).failedDevCount,expected.length);
      if (expected.length) assert.match(triagePanel(view,'dev-failed'),/openIssueCase.*report-502-1/);
    }
  }
  for (const status of ['cancelled','failed']) {
    for (const ciRunId of [null,500,502]) {
      const history = normalizeDeliveryWork(makeDelivery({status,runId:'former',issue:520,ciRunId,ciAttempt:ciRunId ? 1 : null}));
      const current = normalizeDeliveryWork(makeDelivery());
      for (const tasks of [[history,current],[current,history]]) {
        const records = {snapshots:[green,red],deliveries:[green,red].map(r=>bindDelivery(r,ARTIFACT_DIGEST)),work:{deliveries:tasks}};
        const view = issueTrackingPortfolio(records);
        const expected = ciRunId === 502 ? [] : [[red.runId,null]];
        assert.deepEqual(view.triage.devFailures.map(f=>[f.runId,f.taskId]),expected);
        assert.equal(governanceTrackingSummary(records,repository).failedDevCount,expected.length);
        assert.equal(historyIssuesPanel(view,{records,offline:true}).includes(red.runId),ciRunId === 502);
        const active = view.developingByRepo.get(repository).groups.find(g=>g.issue===518).primary;
        assert.equal(active.candidate.matched,null);
        assert.equal(defaultCandidateReport(active),null);
      }
    }
  }
  for (const ciRunId of [null,501,502]) {
    const task = makeDelivery({ciFailure:'ci-failed',ciRunId,ciAttempt:ciRunId ? 1 : null});
    const history = makeDelivery({runId:'former',issue:520,status:'cancelled',ciRunId:null,ciAttempt:null});
    const records = {snapshots:[first],deliveries:[bindDelivery(first,ARTIFACT_DIGEST)],work:{deliveries:[task,history]}};
    const view = issueTrackingPortfolio(records);
    assert.equal(view.triage.devFailures.length,ciRunId === 502 ? 2 : 1);
    assert.equal(view.triage.unidentifiedFailures.length,ciRunId === 502 ? 0 : 1);
    assert.equal(governanceTrackingSummary(records,repository).failedDevCount,view.triage.devFailures.length);
  }
  const retry = report('501',2,'fail');
  retry.startedAt = '2026-12-10T01:59:00.000Z';
  for (const reports of [[green,retry,red,old],[old,red,retry,green]]) {
    for (const ciAttempt of [1,2]) {
      const task = normalizeDeliveryWork(makeDelivery({ciAttempt}));
      const records = {snapshots:reports,deliveries:reports.map(r=>bindDelivery(r,ARTIFACT_DIGEST)),work:{deliveries:[task]}};
      const view = issueTrackingPortfolio(records);
      const item = view.developingByRepo.get(repository).groups.find(g=>g.issue===518).primary;
      assert.equal(defaultCandidateReport(item),retry);
      assert.equal(item.candidate.validationStatus,ciAttempt === 1 ? 'unverified' : 'failed');
      assert.equal(item.candidate.matched?.snapshot ?? null,ciAttempt === 1 ? null : retry);
      assert.deepEqual(view.triage.devFailures.map(f=>f.runId).sort(),[retry.runId,red.runId]);
    }
  }
  const snapshots = [green, red, report('503',1,'fail')];
  const view = issueTrackingPortfolio({snapshots, deliveries: snapshots.map(s => bindDelivery(s, ARTIFACT_DIGEST)),
    work: {deliveries:[makeDelivery()]}});
  assert.deepEqual(view.triage.devFailures.map(f => f.runId).sort(), [red.runId,'report-503-1']);
  for (const title of ['Sort by upload date', undefined]) {
    const context = {title, branch: 'feat/sort', sha: SHA_B};
    const task = deliveryFromRun({...makeDelivery(), currentStep: 'checking_ci', context},
      {artifacts: [{kind: 'pr', payload: {pr: 101, branch: context.branch, sha: SHA_B}}]});
    const view = issueTrackingPortfolio({snapshots: [], work: {deliveries: [task]}});
    assert.equal(view.developingByRepo.get(repository).groups[0].title, 'PR #101 · ' + (title ?? context.branch));
  }
});

test('第五轮：同仓别名下的运行号与业务基线冲突', async t => {
  const repository = 'acme/alpha', alias = 'Acme/alpha';
  const directory = await mkdtemp(join(tmpdir(), 'alias-reports-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const green = normalizedReport({repository, runId: 'daily'});
  const red = normalizedReport({repository: alias, runId: 'daily', statuses: {'c.edge':'fail'}});
  const head = {repository, headSha: SHA_A, branch: 'main', status: 'verified', observedAt: green.startedAt};
  await writeMainline(directory, head);
  for (const snapshot of [green,red]) {
    await writeFile(join(directory, qualityRecordFile(snapshot.catalog.repository, snapshot.runId)), JSON.stringify(snapshot));
  }
  const stored = await readQualityRecords(directory);
  assert.equal(stored.snapshots.length, 0);
  for (const records of [stored, ...[[red,green],[green,red]].map(snapshots => ({snapshots,mainlines:[head]}))]) {
    assert.equal(selectQualityRuns(records,repository).status, 'incomplete');
    assert.equal(governanceTrackingSummary(records,alias).mainlineVerdict, '缺证');
    assert.equal(dataFreshness(records,repository).degraded, true);
    assert.equal(dataFreshness(records,'acme/beta').degraded, false);
  }
  const full = makeBaseline(repository);
  delete full.digest;
  const narrow = {...full,repository: alias,features: full.features.slice(0,1),cases: full.cases.slice(0,1)};
  const next = normalizedReport({repository, runId: 'next', startedAt: '2026-12-10T03:00:00.000Z',
    headSha: SHA_B, round:{kind:'development',branch:'topic'}, statuses:{'c.edge':'fail'}});
  for (const rows of [[full,narrow],[narrow,full],[full,{...full,repository:alias}],[full]]) {
    const index = businessBaselineIndex();
    for (const row of rows) index.add('fixture.json',row);
    const records = {snapshots:[green,next],mainlines:[head],businessBaselines:index.rows()};
    assert.equal(dataFreshness(records,repository).degraded, rows.includes(narrow));
    assert.equal(dataFreshness(records,'acme/beta').degraded, false);
    const diff = candidateDiff(next,records);
    if (rows.includes(narrow)) {
      assert.equal(diff.comparable,false);
      assert.match(candidateDiff(next,records,{baseRun:green}).business.reason,/冲突/);
    } else assert.deepEqual(diff.business.regressedFeatures.map(f=>f.id),['f.edge']);
  }
});
