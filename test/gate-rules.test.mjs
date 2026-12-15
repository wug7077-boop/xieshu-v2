// 门禁规则索引的验收：每条规则按真实交付 Run 的证据给出状态，首屏汇总定位当前阻断或等待。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { deliveryGateEvidence } from '../packages/experiment-records/src/delivery-gates.mjs';
import {
  deliverySummary, originalWorktree, originalWorktreeNote, phaseLabel, policyRecord, projectEntries, rules, stages,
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
  gitHooks, gitHooksError = null, deliveries = {status: 'available', runs: []}} = {}) {
  return {
    project: selected, trees, treesError, ...(gitHooks !== undefined && {gitHooks}), ...(gitHooksError && {gitHooksError}),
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
  // 三条本地规则随项目级安装归入项目规则；只有交卷自检仍按工作树核对。
  assert.deepEqual(rules.filter(rule => rule.scope === 'worktree').map(rule => rule.id), ['agent-stop-guard']);
  assert.deepEqual(rules.filter(rule => rule.scope === 'candidate').map(rule => rule.id), ['merge-approval']);
  const projects = projectEntries(rules, stateFor({run: null}));
  assert.deepEqual(projects.map(entry => entry.rule.id),
    ['staged-diff', 'sensitive-hint', 'block-direct-push', 'sensitive-path', 'allowed-paths', 'required-ci']);
  assert.deepEqual(projects.map(entry => entry.stage), ['提交前', '提交前', '候选推送前', '候选推送前', '候选推送前', '合并前']);
  assert.deepEqual(projects.filter(entry => entry.rule.edit === 'hooks').map(entry => entry.rule.id),
    ['staged-diff', 'sensitive-hint', 'block-direct-push']);
});

test('阶段与执行状态词表沿用真实交付页', () => {
  const source = readFileSync(new URL('../packages/experiment-workbench/client/deliveries.js', import.meta.url), 'utf8');
  const phaseNames = runInNewContext('({' + source.match(/const phaseNames = \{([\s\S]*?)\};/)[1] + '})');
  const executionNames = runInNewContext('({' + source.match(/const executionNames = \{([\s\S]*?)\};/)[1] + '})');
  assert.ok(Object.keys(phaseNames).length > 20);
  assert.equal(phaseNames.coordinating, '父单协调中');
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
  assert.equal(facts['本工单已授权扩窗'], '暂无授权条目。');
  const state = stateFor({run, policy: taskPolicy({mode: 'strict', digest: strict.digest, allowlist: strict.allowlist})});
  state.task.scopeExtensions = [{path: 'test/new/', authorizedAt: '2026-04-05T01:02:03Z', authorizedBy: 'operator'}];
  const withGrant = entryOf(deliverySummary(rules, state), 'allowed-paths');
  assert.equal(factsOf(withGrant)['本工单已授权扩窗'], 'test/new/ · 2026-04-05T01:02:03Z · operator');
  assert.deepEqual(withGrant.events, [68], 'new grants do not reinterpret old rejection evidence');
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
  assert.deepEqual(projects.map(entry => entry.rule.id),
    ['staged-diff', 'sensitive-hint', 'block-direct-push', 'sensitive-path', 'allowed-paths', 'required-ci', 'future-gate']);
  for (const entry of projects) {
    const facts = factsOf(entry);
    assert.ok(facts['策略来源'], entry.rule.id);
    assert.ok(facts['已有配置操作'], entry.rule.id);
    assert.equal(entry.summary.length > 0, true);
  }
  assert.equal(projects.find(entry => entry.rule.id === 'allowed-paths').rule.edit, undefined);
  assert.equal(projects.find(entry => entry.rule.id === 'required-ci').rule.edit, undefined);
  assert.equal(projects.find(entry => entry.rule.id === 'sensitive-path').rule.edit, undefined);
  assert.match(factsOf(projects.find(entry => entry.rule.id === 'allowed-paths'))['已有配置操作'], /不提供该规则的编辑入口/);
  assert.match(factsOf(projects.find(entry => entry.rule.id === 'future-gate'))['已有配置操作'], /不提供该规则的编辑入口/);
  // 交付检查同样按目录收录，无专用投影的规则按声明显示且不标通过。
  const summary = deliverySummary(catalog, states);
  const declaredEntry = entryOf(summary, 'future-gate');
  assert.equal(declaredEntry.status.label, '无证据');
  assert.equal(declaredEntry.status.kind, 'none');
  assert.equal(factsOf(declaredEntry)['命中后果'], '阻断合并。');
  assert.equal(factsOf(declaredEntry)['记录落点'], '待接入的证据来源。');
  assert.equal(entryOf(summary, 'future-gate').events.length, 0);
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

test('项目规则里的三条本地规则共用项目级钩子的安装状态', () => {
  const local = ['staged-diff', 'sensitive-hint', 'block-direct-push'];
  const directory = '/sources/demo/.git/xieshu-v2/git-hooks';
  const installed = {status: 'pass', reason: null, sourceRepo: '/sources/demo', hooksPath: directory, hooksPathSetting: directory,
    existingHooks: [], files: [{path: 'pre-commit', status: 'match'}]};
  const cards = (gitHooks, gitHooksError) => Object.fromEntries(projectEntries(rules, stateFor({run: null, gitHooks, gitHooksError}))
    .filter(entry => local.includes(entry.rule.id)).map(entry => [entry.rule.id, {summary: entry.summary, facts: factsOf(entry)}]));
  const ready = cards(installed);
  // 已安装：三条规则同为一个安装，摘要与安装事实都来自控制端对源仓公共目录的核对。
  for (const id of local) {
    assert.deepEqual(ready[id].summary, ['已安装', 'ok'], id);
    assert.equal(ready[id].facts['当前状态'], '已安装');
    assert.equal(ready[id].facts['钩子目录'], directory);
    assert.equal(ready[id].facts['执行记录'], '无执行记录。钩子只将检查结果写入本次 Git 命令输出。');
    assert.match(ready[id].facts['作用范围'], /只拦带任务绑定的受管任务树/);
    assert.match(ready[id].facts['绑定对象'], /项目级/);
    assert.match(ready[id].facts['策略来源'], id === 'sensitive-hint' ? /同一套项目级安装.*writer claim 的任务绑定/
      : /源仓 Git 公共目录 xieshu-v2\/git-hooks/);
    assert.match(ready[id].facts['已有配置操作'], /在本页「项目级 Git 钩子」卡片安装、恢复或卸载/);
  }
  assert.match(ready['staged-diff'].facts['命中后果'], /行尾空白或冲突标记时拒绝提交，HEAD 与暂存区保持原样/);
  assert.match(ready['sensitive-hint'].facts['命中后果'], /输出 JSON 提示，提交照常完成/);
  assert.match(ready['block-direct-push'].facts['命中后果'], /直接 git push 被拒绝，远端零写入/);
  // 未安装、需恢复、冲突与已停用各有摘要；控制端给出的原因原样带到「当前状态」。
  for (const [status, summary] of [['missing', ['未安装']], ['drifted', ['需恢复', 'warn']],
    ['conflict', ['冲突', 'warn']], ['disabled', ['已停用']]]) {
    const reason = {missing: '尚未安装项目级 Git 钩子', drifted: '协枢钩子目录或其中的文件缺失，Git 会静默放行所有提交与推送',
      conflict: '检测到已有 hook 或 core.hooksPath，无法接管：源仓 .git/hooks 中已有非样例钩子（commit-msg）',
      disabled: '项目级 Git 钩子开关已停用'}[status];
    const view = cards({...installed, status, reason});
    for (const id of local) {
      assert.deepEqual(view[id].summary, summary, id + ' ' + status);
      assert.equal(view[id].facts['当前状态'], summary[0] + ' · ' + reason);
      assert.equal(view[id].facts['钩子目录'], directory);
    }
  }
  // 控制端还没给出状态或读取失败时如实标为待核实、不可用，不沿用上一次的安装事实。
  assert.deepEqual(cards(undefined)['block-direct-push'].summary, ['待核实']);
  assert.equal(cards(undefined)['staged-diff'].facts['钩子目录'], '—');
  assert.equal(cards(undefined)['sensitive-hint'].facts['当前状态'], '待核实');
  const failed = cards(null, '读取失败：控制端暂不可用');
  for (const id of local) {
    assert.deepEqual(failed[id].summary, ['不可用', 'warn']);
    assert.equal(failed[id].facts['钩子目录'], '—');
  }
  // 交付检查不重复安装状态：只说明原工作树，并指向项目规则。
  const run = runFrom('ordinary-checking-ci', {until: 194, candidateSha: ordinary.repaired, phase: 'checking-ci'});
  const entry = entryOf(deliverySummary(rules, stateFor({run, gitHooks: installed})), 'staged-diff');
  assert.equal(entry.status.label, '无执行记录');
  assert.match(factsOf(entry)['说明'], /当前安装状态在「项目规则」查看/);
  assert.equal(factsOf(entry)['原工作树'], '正在读取本项目的可选工作树…');
});

test('证据或策略字段缺省时，门禁推导与聚焦均安全降级不崩溃', () => {
  const missingEvidence = {
    status: 'available', workflowId: 'wf-partial', runId: 'run-partial', issue: 99,
    evidenceSource: 'history', candidateSha: ordinary.repaired, pr, phase: 'merged', executionStatus: 'COMPLETED',
    gateEvidence: undefined,
  };
  const partialPolicy = {state: 'pinned', mode: 'strict', version: ordinary.version, digest: ordinary.digest};
  const partialProject = {...project, pathAllowlist: undefined};
  const state = stateFor({run: missingEvidence, policy: partialPolicy, project: partialProject});

  const summary = deliverySummary(rules, state);
  assert.equal(summary.kind, 'none');
  const projects = projectEntries(rules, state);
  assert.deepEqual(projects.find(entry => entry.rule.id === 'allowed-paths').summary, ['关闭 · 0 条路径']);

  // 各规则 focus 在缺 blocks/scopeRejections/gateEvidence 时均安全返回 null，不抛异常。
  const sensitive = rules.find(rule => rule.id === 'sensitive-path');
  const allowed = rules.find(rule => rule.id === 'allowed-paths');
  const ci = rules.find(rule => rule.id === 'required-ci');
  const approval = rules.find(rule => rule.id === 'merge-approval');
  assert.equal(sensitive.focus({...state, run: {...missingEvidence, gateEvidence: {pathPolicyDigest: ordinary.digest}}}), null);
  assert.equal(allowed.focus(state), null);
  assert.equal(ci.focus(state), null);
  assert.ok(approval.focus(state));
});

