// 门禁规则索引的验收：每条规则按真实交付 Run 的证据给出状态，首屏汇总定位当前阻断或等待。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { deliveryGateEvidence } from '../packages/experiment-records/src/delivery-gates.mjs';
import {
  deliverySummary, originalWorktree, originalWorktreeNote, phaseLabel, policyRecord, projectEntries, rules, stages,
  worktreeEntries,
} from '../packages/precommit-workbench/client/gate-rules.js';

const repository = 'example/intake-trial';
const pr = 'https://github.com/example/intake-trial/pull/37';
const profileDigest = '2db6235b1f48d6efc7ea2f20ed90baab4166d1f5225172811a26261aad8a57f4';
const ordinary = {
  runId: '01a212c1-1ea1-7217-885d-0e341158345e',
  digest: 'b0eafe89a678dab68249c92378faad342a9a171209d92519313a438c73566e61',
  version: 'e51ac42c29a66c998400c4978f86a63855ac9f097b4b9f88d786bd3d13b7ce9b',
  repaired: 'ac90487389148b6bc74348096ed89fb1d10fd5a5',
  accepted: '4606c6ebbe38afe849e0f59ee70f95bc73bced0a',
};
const strict = {
  runId: '01a212bf-fb84-78f9-aa68-616bd7399721',
  digest: '9c4102e98ecf17ce53f8d7f4a17641be543ae77bad7c653ac121a68c15165347',
  allowlist: ['backend/main.mjs', 'test/new.test.mjs'],
  published: '8bb3bb43eb8bfb034b98904c2af3be4785be9156',
  rejected: 'fd0ebdc19f72a16918a2ac8d46832e5f8868cf96',
};
const legacy = {
  runId: '01a212c2-6768-7697-ad98-ff64a281dca5',
  rejected: '85ed2886b49c88e22768ad6eea022595484f3f4d',
};
const mergeSha = 'a1b2c3d4'.repeat(5);

const fixtures = new Map();
function fixture(name) {
  if (!fixtures.has(name)) {
    fixtures.set(name, JSON.parse(readFileSync(new URL('./fixtures/gate-runs/' + name + '.json', import.meta.url), 'utf8')));
  }
  return fixtures.get(name);
}

function decode(value) {
  return JSON.parse(Buffer.from(value.payloads[0].data, 'base64').toString('utf8'));
}

function startOf(name) {
  const history = fixture(name);
  return decode(history.events[0].workflowExecutionStartedEventAttributes.input);
}

const fingerprint = identity => createHash('sha256').update(identity).digest('hex').slice(0, 12);

/** 把真实历史截到某个事件号，按该 Run 当时可见的证据组装门禁路由的返回对象。 */
function runFrom(name, {until, candidateSha, pull = pr, mergeSha: merged = null, phase = null,
  executionStatus = 'RUNNING', evidenceSource = 'history', issue = 17} = {}) {
  const history = fixture(name);
  const start = startOf(name);
  const sliced = until ? {events: history.events.filter(event => Number(event.eventId) <= until)} : history;
  return {
    status: 'available', workflowId: start.workflowId, runId: name === 'ordinary-checking-ci' ? ordinary.runId
      : name === 'strict-rejected' ? strict.runId : legacy.runId,
    issue, evidenceSource, candidateSha, pr: pull, phase, executionStatus,
    gateEvidence: deliveryGateEvidence(sliced, {repository, candidateSha, pr: pull, mergeSha: merged}),
    binding: {branch: start.branch, workspaceFingerprint: fingerprint(start.workspaceIdentity)},
  };
}

const project = {
  repository, registry: '/tmp/xieshu-project-registry.sqlite', workflow: 'check.yml', job: 'delivery-checks',
  profileDigest, pathPolicy: null, pathAllowlist: {enabled: false, paths: ['backend/main.mjs', 'test/new.test.mjs', 'docs/']},
  allowedPaths: ['backend/main.mjs', 'test/new.test.mjs', 'docs/'], tasks: [],
};

function taskPolicy({mode = 'open', version = ordinary.version, digest = ordinary.digest, allowlist = []} = {}) {
  return {state: 'pinned', mode, version, digest, allowlist, rules: [], exceptions: []};
}

function stateFor({run, policy = taskPolicy(), project: selected = project, trees = null, treesError = null,
  hook = null, deliveries = {status: 'available', runs: []}} = {}) {
  return {
    project: selected, trees, treesError, hook,
    task: run ? {workflowId: run.workflowId, runId: run.runId, issue: run.issue, policy} : null,
    run, deliveries,
  };
}

const entryOf = (summary, id) => summary.entries.find(entry => entry.rule.id === id);
const factsOf = entry => Object.fromEntries(entry.facts.map(([key, value]) => [key, value]));
const statusesOf = summary => Object.fromEntries(summary.entries.map(entry => [entry.rule.id, entry.status?.label]));

test('规则目录覆盖交付和交卷前规则，各视图只取自己的作用域', () => {
  assert.deepEqual(rules.map(rule => [rule.id, rule.stage]), [
    ['staged-diff', 'commit'], ['sensitive-hint', 'commit'], ['agent-stop-guard', 'submit'], ['block-direct-push', 'publish'],
    ['sensitive-path', 'publish'], ['allowed-paths', 'publish'], ['required-ci', 'merge'], ['merge-approval', 'merge'],
  ]);
  assert.deepEqual(Object.values(stages), ['提交前', '交卷前', '候选推送前', '合并前']);
  for (const rule of rules) {
    assert.ok(rule.name && rule.purpose && rule.effect[0] && rule.timing && rule.records && rule.source, rule.id);
    assert.ok(['worktree', 'project', 'candidate'].includes(rule.scope), rule.id);
  }
  const worktrees = worktreeEntries(rules, stateFor({run: null}));
  assert.deepEqual(worktrees.map(entry => entry.rule.id), ['staged-diff', 'sensitive-hint', 'agent-stop-guard', 'block-direct-push']);
  // Stop Hook 独立于提交和推送两个 Git Hook 时机。
  assert.deepEqual(worktrees.map(entry => entry.stage), ['提交前', '提交前', '交卷前', '候选推送前']);
  const projects = projectEntries(rules, stateFor({run: null}));
  assert.deepEqual(projects.map(entry => entry.rule.id), ['sensitive-path', 'allowed-paths', 'required-ci']);
});

test('阶段与执行状态词表沿用真实交付页', () => {
  const source = readFileSync(new URL('../packages/experiment-workbench/client/deliveries.js', import.meta.url), 'utf8');
  const phaseNames = runInNewContext('({' + source.match(/const phaseNames = \{([\s\S]*?)\};/)[1] + '})');
  const executionNames = runInNewContext('({' + source.match(/const executionNames = \{([\s\S]*?)\};/)[1] + '})');
  assert.ok(Object.keys(phaseNames).length > 20);
  for (const [phase, label] of Object.entries(phaseNames)) {
    assert.equal(phaseLabel({status: 'available', phase, evidenceSource: 'live', executionStatus: 'RUNNING'}), label, phase);
  }
  for (const [executionStatus, label] of Object.entries(executionNames)) {
    // 在线 Run 还没回读到阶段时沿用真实交付页的说法：执行状态之外不猜阶段。
    assert.equal(phaseLabel({status: 'available', phase: null, evidenceSource: 'live', executionStatus}),
      executionStatus === 'RUNNING' ? '状态暂不可用' : label);
  }
  assert.equal(phaseLabel({status: 'available', phase: null, evidenceSource: 'live', executionStatus: 'RUNNING'}), '状态暂不可用');
  assert.equal(phaseLabel({status: 'available', phase: null, evidenceSource: 'index', executionStatus: null}), '已签收');
});

test('交付检查按真实历史定位当前等待：候选已发布，检查尚未回读', () => {
  const run = runFrom('ordinary-checking-ci', {until: 194, candidateSha: ordinary.repaired, phase: 'checking-ci'});
  const summary = deliverySummary(rules, stateFor({run}));
  assert.deepEqual(statusesOf(summary), {
    'staged-diff': '无执行记录', 'sensitive-hint': '无执行记录', 'agent-stop-guard': '无执行记录', 'block-direct-push': '无执行记录',
    'sensitive-path': '已通过', 'allowed-paths': '不适用', 'required-ci': '检查中', 'merge-approval': '待核实',
  });
  assert.equal(summary.kind, 'wait');
  assert.equal(summary.rule.rule.id, 'required-ci');
  assert.equal(summary.title, '必需 CI 检查 · 检查中');
  assert.equal(summary.event.eventId, 190);
  assert.match(summary.reason, /ac90487389148b6bc74348096ed89fb1d10fd5a5/);
  assert.deepEqual(summary.others, []);
  // 首屏只定位一条，其余规则仍带完整事实，可逐条展开核对。
  for (const entry of summary.entries) {
    assert.ok(entry.facts.length >= 4, entry.rule.id);
    assert.equal(entry.facts[0][0], '绑定对象');
    assert.equal(entry.facts[1][0], '执行时机');
    assert.ok(entry.status === null || ['block', 'wait', 'pass', 'none', 'na'].includes(entry.status.kind), entry.rule.id);
  }
  const facts = factsOf(entryOf(summary, 'sensitive-path'));
  assert.match(facts['发布执行记录'], /Run 01a212c1-1ea1-7217-885d-0e341158345e/);
  assert.match(facts['发布执行记录'], /事件 #190/);
  assert.deepEqual(entryOf(summary, 'sensitive-path').events, [28, 70, 161, 190]);
  assert.match(factsOf(entryOf(summary, 'allowed-paths'))['本单范围'], /不核对路径白名单/);
});

test('交付检查定位真实 CI 未通过，并把未进入的合并批准排在后面', () => {
  const run = runFrom('ordinary-checking-ci', {until: 141, candidateSha: ordinary.accepted, phase: 'checking-ci'});
  const summary = deliverySummary(rules, stateFor({run}));
  assert.equal(statusesOf(summary)['required-ci'], '未通过');
  assert.equal(statusesOf(summary)['merge-approval'], '未进入');
  assert.equal(summary.kind, 'block');
  assert.equal(summary.rule.rule.id, 'required-ci');
  assert.equal(summary.title, '必需 CI 检查 · 未通过');
  assert.equal(summary.event.eventId, 130);
  assert.match(summary.reason, /check\.yml · delivery-checks/);
  assert.match(summary.event.next, /返修/);
});

test('交付检查定位严格白名单拒绝，原因来自原 Run 的失败事件', () => {
  const run = runFrom('strict-rejected', {until: 72, candidateSha: strict.rejected});
  const summary = deliverySummary(rules, stateFor({run, policy: taskPolicy({mode: 'strict', digest: strict.digest, allowlist: strict.allowlist})}));
  assert.equal(statusesOf(summary)['allowed-paths'], '已拦截');
  assert.equal(statusesOf(summary)['sensitive-path'], '尚未执行');
  assert.equal(summary.kind, 'block');
  assert.equal(summary.rule.rule.id, 'allowed-paths');
  assert.equal(summary.title, '路径范围检查拦截 · 候选推送前');
  assert.equal(summary.event.eventId, 68);
  assert.match(summary.reason, /fd0ebdc19f72a16918a2ac8d46832e5f8868cf96/);
  assert.match(summary.event.detail, /超出开工时固定的路径白名单/);
  const facts = factsOf(entryOf(summary, 'allowed-paths'));
  assert.match(facts['发布执行记录'], /publishCandidate/);
  assert.match(facts['发布执行记录'], /超出开工时固定的路径白名单/);
  assert.deepEqual(entryOf(summary, 'allowed-paths').events, [68]);
});

test('交付检查定位模式引入前登记的清单拒绝', () => {
  const run = runFrom('legacy-rejected', {until: 19, candidateSha: legacy.rejected, pull: null});
  const summary = deliverySummary(rules, stateFor({run, policy: {state: 'off'}}));
  assert.equal(statusesOf(summary)['allowed-paths'], '已拦截');
  assert.equal(statusesOf(summary)['sensitive-path'], '不适用');
  assert.equal(statusesOf(summary)['required-ci'], '未进入');
  assert.equal(summary.kind, 'block');
  assert.equal(summary.event.eventId, 15);
  assert.match(summary.event.detail, /超出受信任 allowlist/);
  const facts = factsOf(entryOf(summary, 'allowed-paths'));
  assert.match(facts['工单开工时固定的设置'], /模式引入前登记：未固定路径策略/);
  assert.match(facts['本单范围'], /backend\/main\.mjs/);
  assert.match(facts['所选 Run 的实际路径模式'], /启动时未固定路径模式，按原判断执行/);
});

test('严格白名单的已发布候选在发布后未再被拒时标为通过', () => {
  const run = runFrom('strict-rejected', {until: 50, candidateSha: strict.published, phase: 'awaiting-approval'});
  const summary = deliverySummary(rules, stateFor({run, policy: taskPolicy({mode: 'strict', digest: strict.digest, allowlist: strict.allowlist})}));
  assert.equal(statusesOf(summary)['sensitive-path'], '已通过');
  assert.equal(statusesOf(summary)['allowed-paths'], '已通过');
  assert.equal(statusesOf(summary)['required-ci'], '未通过');
  assert.equal(summary.kind, 'block');
  assert.equal(summary.rule.rule.id, 'required-ci');
  const facts = factsOf(entryOf(summary, 'allowed-paths'));
  assert.match(facts['工单开工时固定的设置'], /严格白名单 开启 · 2 条路径[\s\S]*backend\/main\.mjs/);
  assert.match(facts['发布执行记录'], /候选 8bb3bb43eb8bfb034b98904c2af3be4785be9156/);
});

test('CI 通过后首屏等待操作员批准', () => {
  const run = runFrom('ordinary-checking-ci', {until: 194, candidateSha: ordinary.repaired, phase: 'awaiting-approval'});
  run.gateEvidence = {...run.gateEvidence,
    ci: {eventId: 195, status: 'passed', checkUrl: 'https://github.com/example/intake-trial/actions/runs/42'}};
  const summary = deliverySummary(rules, stateFor({run}));
  assert.equal(statusesOf(summary)['required-ci'], '已通过');
  assert.equal(statusesOf(summary)['merge-approval'], '等待批准');
  assert.equal(summary.kind, 'wait');
  assert.equal(summary.rule.rule.id, 'merge-approval');
  assert.equal(summary.title, '合并批准 · 等待操作员批准');
  assert.equal(summary.event.eventId, 195);
});

test('已合并的 Run 首屏给出通过回执，证据链接指向原 Run 的事件', () => {
  const run = runFrom('ordinary-checking-ci', {until: 194, candidateSha: ordinary.repaired, phase: 'merged',
    executionStatus: 'COMPLETED', mergeSha});
  run.gateEvidence = {...run.gateEvidence, approval: {eventId: 196, decisionId: 'decision-17'},
    merge: {eventId: 197, sha: mergeSha}};
  const summary = deliverySummary(rules, stateFor({run}));
  assert.equal(statusesOf(summary)['merge-approval'], '已批准 · 已合并');
  assert.equal(summary.kind, 'pass');
  // 通过态没有需要处理的门禁，规则位留空，回执事件指向合并且与批准同一 PR 和候选。
  assert.equal(summary.rule, null);
  assert.equal(summary.title, '候选已合并');
  assert.equal(summary.event.eventId, 197);
  assert.equal(summary.phase, '已合并');
  assert.deepEqual(entryOf(summary, 'merge-approval').events, [196, 197]);
  const facts = factsOf(entryOf(summary, 'merge-approval'));
  assert.match(facts['合并回执'], /Run 01a212c1-1ea1-7217-885d-0e341158345e/);
  assert.match(facts['合并回执'], /事件 #197/);
  assert.match(facts['合并回执'], new RegExp(mergeSha));
  assert.match(facts['批准记录'], /事件 #196[\s\S]*decision-17/);
});

test('签收索引缺少执行事件时不把任何规则标成通过', () => {
  const run = {...runFrom('ordinary-checking-ci', {candidateSha: ordinary.repaired, phase: 'merged', evidenceSource: 'index',
    executionStatus: null}), gateEvidence: {blocks: [], scopeRejections: [], publication: null, ci: null, approval: null, merge: null}};
  const summary = deliverySummary(rules, stateFor({run}));
  assert.equal(summary.kind, 'none');
  assert.equal(summary.title, '已签收合并，执行事件未保留');
  assert.ok(summary.entries.every(entry => entry.status?.kind !== 'pass'));
  assert.equal(statusesOf(summary)['required-ci'], '待核实');
  assert.equal(statusesOf(summary)['merge-approval'], '待核实');
  assert.equal(statusesOf(summary)['sensitive-path'], '待核实');
  assert.match(factsOf(entryOf(summary, 'required-ci'))['执行记录'], /签收索引缺少可核对此 PR 和候选的检查事件/);
});

test('Run 读不到或不属于当前项目时如实说明，不猜测结果', () => {
  const missing = deliverySummary(rules, stateFor({run: {status: 'missing', reason: '未找到该任务及 Run 的执行证据'}}));
  assert.equal(missing.kind, 'unavailable');
  assert.equal(missing.title, '所选 Run 没有可核对的执行证据');
  assert.equal(missing.reason, '未找到该任务及 Run 的执行证据');
  const offline = deliverySummary(rules, {...stateFor({run: null}),
    task: {workflowId: 'issue-17', policy: {state: 'off'}}, deliveries: {status: 'unavailable', reason: 'Temporal 暂不可用'}});
  assert.equal(offline.kind, 'unavailable');
  assert.equal(offline.reason, 'Temporal 暂不可用');
  const empty = deliverySummary(rules, {project, task: null, run: null, deliveries: {status: 'missing', runs: []}});
  assert.equal(empty.kind, 'empty');
  assert.equal(empty.title, '尚未选择工单或交付 Run');
  assert.equal(empty.reason, '该项目当前没有交付记录。');
});

test('原工作树只按分支与指纹唯一核对，两个 Run 互不串用', () => {
  const first = runFrom('ordinary-checking-ci', {until: 194, candidateSha: ordinary.repaired, phase: 'checking-ci'});
  const second = {...runFrom('strict-rejected', {until: 72, candidateSha: strict.rejected}),
    binding: {branch: first.binding.branch, workspaceFingerprint: 'beef f7f0 5b12'.replaceAll(' ', '')}};
  const trees = [
    {identity: 'wt2:local:first', name: '第一个工单工作树', branch: first.binding.branch, workspaceFingerprint: first.binding.workspaceFingerprint},
    {identity: 'wt2:local:second', name: '第二个工单工作树', branch: second.binding.branch, workspaceFingerprint: second.binding.workspaceFingerprint},
  ];
  assert.equal(originalWorktree(stateFor({run: first, trees})).identity, 'wt2:local:first');
  assert.equal(originalWorktree(stateFor({run: second, trees})).identity, 'wt2:local:second');
  // 只按分支相同不能算核实到原工作树。
  const branchOnly = [{...trees[0], workspaceFingerprint: 'ffffffffffff'}];
  assert.equal(originalWorktree(stateFor({run: first, trees: branchOnly})), null);
  assert.match(originalWorktreeNote(stateFor({run: first, trees: branchOnly})), /已清理/);
  // 同一指纹出现两棵时无法唯一核对，保持空选。
  assert.equal(originalWorktree(stateFor({run: first, trees: [trees[0], {...trees[0], identity: 'wt2:local:copy'}]})), null);
  // 工作树列表读不到、尚未读完或原 Run 没保留绑定时分别说明原因。
  assert.match(originalWorktreeNote(stateFor({run: first, trees: null, treesError: '控制端暂不可用'})), /暂不可读/);
  assert.match(originalWorktreeNote(stateFor({run: first, trees: null})), /正在读取/);
  const unbound = {...first, binding: undefined};
  assert.match(originalWorktreeNote(stateFor({run: unbound, trees})), /没有保留工作树绑定/);
  assert.match(originalWorktreeNote(stateFor({run: {status: 'missing'}})), /选择交付 Run/);
});

test('项目规则逐条平级显示，编辑能力决定入口，夹具规则不需要专用页面', () => {
  const future = {
    id: 'future-gate', stage: 'merge', scope: 'project', name: 'Future Gate · 夹具规则', title: '夹具规则',
    purpose: '验证新规则进入真实目录后按声明显示。', effect: ['阻断合并', 'bad'], timing: '合并前复核时',
    records: '待接入的证据来源。', source: '夹具目录声明。',
  };
  const catalog = [...rules, future];
  const states = stateFor({run: runFrom('ordinary-checking-ci', {until: 194, candidateSha: ordinary.repaired, phase: 'checking-ci'})});
  const projects = projectEntries(catalog, states);
  assert.deepEqual(projects.map(entry => entry.rule.id), ['sensitive-path', 'allowed-paths', 'required-ci', 'future-gate']);
  for (const entry of projects) {
    const facts = factsOf(entry);
    assert.ok(facts['策略来源'], entry.rule.id);
    assert.ok(facts['已有配置操作'], entry.rule.id);
    assert.equal(entry.summary.length > 0, true);
  }
  assert.equal(projects.find(entry => entry.rule.id === 'allowed-paths').rule.edit, 'allowlist');
  assert.equal(projects.find(entry => entry.rule.id === 'required-ci').rule.edit, undefined);
  assert.equal(projects.find(entry => entry.rule.id === 'sensitive-path').rule.edit, undefined);
  assert.match(factsOf(projects.find(entry => entry.rule.id === 'allowed-paths'))['已有配置操作'], /编辑路径白名单/);
  assert.match(factsOf(projects.find(entry => entry.rule.id === 'future-gate'))['已有配置操作'], /不提供该规则的编辑入口/);
  // 交付检查同样按目录收录，无专用投影的规则按声明显示且不标通过。
  const summary = deliverySummary(catalog, states);
  const declaredEntry = entryOf(summary, 'future-gate');
  assert.equal(declaredEntry.status.label, '无证据');
  assert.equal(declaredEntry.status.kind, 'none');
  assert.equal(factsOf(declaredEntry)['命中后果'], '阻断合并。');
  assert.equal(factsOf(declaredEntry)['记录落点'], '待接入的证据来源。');
  assert.equal(entryOf(summary, 'future-gate').events.length, 0);
  assert.equal(worktreeEntries(catalog, states).some(entry => entry.rule.id === 'future-gate'), false);
  // 项目规则没有工作树或 Run 选择：条目只按项目当前设置与规则声明生成。
  assert.equal(projects.every(entry => entry.facts.every(([, value]) => typeof value === 'string')), true);
});

test('项目当前设置与已登记工单的固定范围分开显示', () => {
  const edited = {...project, pathAllowlist: {enabled: false, paths: ['frontend/main.mjs']},
    pathPolicy: {version: ordinary.version, rules: [{id: 'project.path', path: 'private/*'}], exceptions: []}};
  const run = runFrom('strict-rejected', {until: 72, candidateSha: strict.rejected});
  const state = stateFor({run, project: edited,
    policy: taskPolicy({mode: 'strict', digest: strict.digest, allowlist: strict.allowlist})});
  const projects = projectEntries(rules, state);
  assert.deepEqual(projects.find(entry => entry.rule.id === 'allowed-paths').summary, ['关闭 · 1 条路径']);
  assert.match(factsOf(projects.find(entry => entry.rule.id === 'sensitive-path'))['当前设置'], /开启 · 版本/);
  const summary = deliverySummary(rules, state);
  const facts = factsOf(entryOf(summary, 'allowed-paths'));
  assert.equal(facts['本工单是否适用'], '适用');
  assert.match(facts['工单开工时固定的设置'], /严格白名单 开启 · 2 条路径[\s\S]*backend\/main\.mjs[\s\S]*test\/new\.test\.mjs/);
  assert.doesNotMatch(facts['工单开工时固定的设置'], /frontend\/main\.mjs/);
  assert.equal(policyRecord(state), '工单开工时固定 · 严格白名单 开启 · 2 条路径');
  // 另一次登记（模式引入前）的记录不受当前白名单与敏感路径设置影响。
  const legacyState = stateFor({run: runFrom('legacy-rejected', {until: 19, candidateSha: legacy.rejected, pull: null}),
    project: edited, policy: {state: 'off'}});
  assert.equal(policyRecord(legacyState), '未固定路径策略');
  assert.equal(factsOf(entryOf(deliverySummary(rules, legacyState), 'sensitive-path'))['本工单是否适用'], '不适用');
});

test('并行切片沿用收集时冻结的范围', () => {
  const run = {...runFrom('ordinary-checking-ci', {until: 194, candidateSha: ordinary.repaired, phase: 'checking-ci'}),
    slicePrChild: true, mode: 'split', sourceWorkflowId: 'slice-collection-1', sourceRunId: '01a212c0-e88f-7c5b-82ba-3d2472de1829',
    sourceSlices: [{id: 'slice-a', sha: ordinary.repaired}], slicePathScope: 'frozen',
    frozenPaths: [{id: 'slice-a', candidateEventId: 46, allowedPaths: ['packages/slice-a/']}]};
  const summary = deliverySummary(rules, stateFor({run}));
  const facts = factsOf(entryOf(summary, 'allowed-paths'));
  assert.equal(facts['本工单是否适用'], '适用');
  assert.match(facts['工单开工时固定的设置'], /并行切片沿用收集时冻结的允许路径/);
  assert.match(facts['本单范围'], /收集事件 #46[\s\S]*packages\/slice-a\//);
  assert.match(facts['本单范围'], /分开发布 · 核对候选与收集回执的绑定/);
  assert.equal(statusesOf(summary)['sensitive-path'], '不适用');
});

test('工作树 Git Hook 按所选工作树显示提交和推送规则', () => {
  const task = {workflowId: 'issue-17-00991b7f496b1733b7c072a0', issue: 17, policy: {
    version: ordinary.version, rules: [{id: 'project.path', path: 'private/*'}],
    exceptions: [{rule: 'project.path', path: 'private/approved.yml', taskId: 'issue-17-00991b7f496b1733b7c072a0'}],
  }};
  const enabled = {effective: 'enabled', intended: 'enabled', canEnable: true, reason: null,
    check: 'staged-diff, sensitive-paths', configFile: '.git/config.worktree', managedHookFile: '.git/hooks/pre-commit',
    managedPolicyFile: '.git/xieshu-precommit/path-policy.json',
    pathPolicy: {taskId: task.workflowId, version: ordinary.version, digest: ordinary.digest}};
  const selected = {...project, tasks: [task]};
  const gitRules = rules.filter(rule => rule.id !== 'agent-stop-guard');
  const entries = worktreeEntries(gitRules, stateFor({run: null, project: selected, hook: enabled}));
  assert.deepEqual(entries.map(entry => entry.status.label), ['已启用', '已启用', '已启用']);
  assert.match(factsOf(entries[0])['配置落盘'], /config\.worktree/);
  assert.match(factsOf(entries[1])['工作树绑定的策略'], /issue-17-00991b7f496b1733b7c072a0/);
  assert.match(factsOf(entries[1])['绑定的项目规则及例外'], /project\.path · private\/\*[\s\S]*例外 · project\.path/);
  // 工作树没绑定策略或 Hook 状态未知时如实显示。
  const unbound = worktreeEntries(gitRules, stateFor({run: null, project: selected, hook: {...enabled, pathPolicy: null}}));
  assert.deepEqual(unbound.map(entry => entry.status.label), ['已启用', '不适用', '已启用']);
  const unknown = worktreeEntries(gitRules, stateFor({run: null, project: selected, hook: null}));
  assert.deepEqual(unknown.map(entry => entry.status.label), ['待核实', '待核实', '待核实']);
  const unavailable = worktreeEntries(gitRules, stateFor({run: null, project: selected, hook: {effective: 'unavailable', canEnable: false, reason: '控制端不可用'}}));
  assert.deepEqual(unavailable.map(entry => entry.status.label), ['不可用', '不可用', '不可用']);
  // 两条本地规则各自启停：分规则状态优先于整棵 Hook 的状态。
  const states = (staged, push) => ({...enabled, effective: staged.effective, intended: staged.intended,
    hooksPath: '.git/worktrees/target/xieshu-precommit', reason: 'pre-push 放行令牌（push-token）缺失或为空，受控推送也会被阻断',
    rules: {'staged-diff': staged, 'block-direct-push': push}});
  const split = hook => worktreeEntries(gitRules, stateFor({run: null, project: selected, hook}));
  const broken = split(states({intended: 'uninstalled', effective: 'uninstalled'}, {intended: 'enabled', effective: 'unavailable'}));
  assert.deepEqual(broken.map(entry => entry.status.label), ['未安装', '未安装', '不可用']);
  assert.match(factsOf(broken[2])['工作树状态'], /push-token.*缺失或为空/);
  assert.match(factsOf(broken[2])['配置落盘'], /config\.worktree[\s\S]*xieshu-precommit/);
  // 规则自身正常时不显示另一条规则的原因。
  const quiet = split(states({intended: 'uninstalled', effective: 'uninstalled'}, {intended: 'disabled', effective: 'disabled'}));
  assert.deepEqual(quiet.map(entry => entry.status.label), ['未安装', '未安装', '已禁用']);
  assert.equal(factsOf(quiet[2])['工作树状态'], '已禁用');
});

test('单边故障时卡片只在本规则失效时显示控制端给出的原因', () => {
  const task = {workflowId: 'issue-17-00991b7f496b1733b7c072a0', issue: 17,
    policy: {version: ordinary.version, rules: [], exceptions: []}};
  const selected = {...project, tasks: [task]};
  const on = {intended: 'enabled', effective: 'enabled'};
  // 控制端只给一个树级 reason，取整棵 Hook 最先发现的问题；两条规则的实际状态各自独立。
  const gitRules = rules.filter(rule => rule.id !== 'agent-stop-guard');
  const cards = (staged, push, reason, canEnable = true) => worktreeEntries(gitRules, stateFor({run: null, project: selected,
    hook: {effective: staged.effective, intended: staged.intended, canEnable, reason,
      pathPolicy: {taskId: task.workflowId, version: ordinary.version, digest: ordinary.digest},
      rules: {'staged-diff': staged, 'block-direct-push': push}}}));
  const shown = entries => Object.fromEntries(entries.map(entry => [entry.rule.id, factsOf(entry)['工作树状态']]));
  // 暂存差异检查正常启用，推送阻断缺少放行令牌：令牌原因只出现在直接推送阻断的卡片上。
  const token = 'pre-push 放行令牌（push-token）缺失或为空，受控推送也会被阻断';
  const pushBroken = cards(on, {intended: 'enabled', effective: 'unavailable'}, token);
  assert.deepEqual(pushBroken.map(entry => entry.status.label), ['已启用', '已启用', '不可用']);
  assert.deepEqual(shown(pushBroken), {'staged-diff': '已启用', 'sensitive-hint': '已启用', 'block-direct-push': token});
  // 暂存差异检查失效，推送阻断正常：不一致的原因只出现在共用 pre-commit 的两张卡片上。
  const drift = '门禁路径、规则或脚本与安装状态不一致';
  const stagedBroken = cards({intended: 'enabled', effective: 'unavailable'}, on, drift);
  assert.deepEqual(stagedBroken.map(entry => entry.status.label), ['不可用', '不可用', '已启用']);
  assert.deepEqual(shown(stagedBroken), {'staged-diff': drift, 'sensitive-hint': drift, 'block-direct-push': '已启用'});
  // 因工作树不可启用而未安装的规则同样失效：不能启用的原因对三条规则都成立。
  const conflict = '检测到已有 hook 或 core.hooksPath，无法接管';
  const off = {intended: 'uninstalled', effective: 'uninstalled'};
  assert.deepEqual(shown(cards(off, off, conflict, false)),
    {'staged-diff': conflict, 'sensitive-hint': conflict, 'block-direct-push': conflict});
});
