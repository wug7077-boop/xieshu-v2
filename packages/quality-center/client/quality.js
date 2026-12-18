import { registrationPlan, remediationDraft, auditProject, qualityPortfolio, assemblyView } from './governance.js';
import { esc, when, badge, button, select, empty, table, short, runLabel, toolbar, stat,
  tabs, navigation, governanceLink, caseRuleLinks, ruleLinksPanel, selectedRuleLinks, ruleRetest, roundSelect, mainlineNote, missingRound, capacityNotice, servicePanel, monitorPanel, overviewPanel, businessPanel, businessRetest, auditPanel, draftPanel, registrationPanel, servicesPanel } from './portfolio.js';
import { qualityTree } from './tree.js';
import { remediationSummary, taskDraft } from './remediation-plan.js';
import { remediationPanel, previewCommand } from './remediation-ui.js';
import { defaultCandidateReport, remediationBoard, allRepositories, candidateDiff, dataFreshness, describeRunCandidateMatch, issueTrackingPortfolio, taskStageLabel } from './issue-tracking.js';
import { candidateDiffPanel, developingView, freshnessBanner, historyIssuesPanel, issueContextBar, localMainlinePanel, postMergeReviewPanel, triagePanel, viewModeBar } from './issue-tracking-ui.js';
import { businessProtection, businessSummary, regressionPlan } from './impact.js';
import {sameRepository, deliveryFor, recordIssues, roundKind, roundLabels, selectQualityRuns, scopedSnapshots, projectSnapshot, featureRows, dependencyInventory, matrixCell, matrixInterfaces, versionLabel, historyEvidence } from './projection.js';

const panel = document.querySelector('#panel');
const notices = document.querySelector('#notices');
const scope = document.querySelector('#scope');
const dialog = document.querySelector('#evidence');
const offline = document.querySelector('#quality-snapshots');
const reload = document.querySelector('#reload');
const mainDataset = document.querySelector('main#quality')?.dataset ?? {};
const governancePath = offline ? null : mainDataset.governanceUrl;
const boardPath = offline ? null : mainDataset.orchestrationUrl;
const hostLinks = offline ? {} : {
  governance: mainDataset.governanceUrl ?? null,
  orchestration: mainDataset.orchestrationUrl ?? null,
  issues: mainDataset.issuesUrl ?? null,
  approvals: mainDataset.approvalsUrl ?? null,
  deliveries: mainDataset.deliveriesUrl ?? null,
};
const variants = {technical: '技术回归', normal: '正常', boundary: '边界', error: '异常', recovery: '恢复'};
const statusNames = {
  pass: '通过', skip: '跳过', todo: '待办', fail: '失败', unobserved: '未取证', ambiguous: '同名歧义', incomplete: '执行不完整',
  first: '首次观测', unchanged: '未见变化', 'version-only': '仅版本变化', changed: '接口变化',
  missing: '依赖项缺失', failed: '采集失败', unknown: '未观测',
  added: '新增', moved: '迁移', modified: '修改', removed: '删除',
  observed: '对照一致', gap: '保护缺失', review: '需复核', unavailable: '证据不可用',
};
const tone = code => ['pass','observed','added'].includes(code) ? 'good'
  : ['fail','gap','missing','removed'].includes(code) ? 'bad'
    : ['skip','todo','unobserved','ambiguous','incomplete','failed','review','unavailable','changed','modified'].includes(code) ? 'warn'
      : ['first','version-only','moved'].includes(code) ? 'blue' : '';
const state = code => badge(statusNames[code] ?? code, tone(code));
const caseState = item => state(item.status) + (item.fileFailed ? ' ' + badge('文件失败','bad') : '');
const evidence = item => '<button type="button" class="link evidence" data-action="case" data-value="' +
  esc(item.id) + '"><code>' + esc(item.id) + '</code>' + caseState(item) + '</button>';
const fields = rows => '<dl>' + rows.map(([label, value]) => '<dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd>').join('') + '</dl>';
const matches = (...values) => values.join(' ').toLowerCase().includes((params.get('q') ?? '').trim().toLowerCase());
const search = (hint = '搜索名称、行为或 ID') => '<input type="search" aria-label="搜索" placeholder="' +
  esc(hint) + '" value="' + esc(params.get('q')) + '">';
let records, params, current, prior, view, runs, repo, protection, selection, isOverview, tracking, activeIssueContext;
const roundName = run => roundLabels[roundKind(run)];
const roundDescription = run => roundName(run) + ' · ' + runLabel(run);
const dependencyScope = () => dependencyInventory(scopedSnapshots(records,selection.kind),current);
const peerScope = () => selection.kind === 'mainline' ? '其他项目仅取已核对的远程主线回执。' :
  '其他项目取“' + roundLabels[selection.kind] + '”范围内最近一轮。';
const componentName = id => view.components.find(row => row.id === id)?.title ?? id;
const componentLink = id => button('component', id, componentName(id), 'chip');
const compSelect = () => select('component','组件', [['','全部组件'], ...view.components.map(row =>
  [row.id, row.title])], params.get('component') ?? '');

const treeModes = {feature: '功能树', component: '组件树', dependency: '依赖树'};
const treePoints = {feature: '功能', component: '组件', dependency: '依赖', project: '项目', case: '用例', reference: '依赖', interface:'接口',
  section:'分组', field:'资料', service:'服务', assembly:'装配', scenario:'场景', internal:'组件依赖'};

function treeCount(row) {
  if (row.kind === 'section') {
    if (row.section === 'info') return '';
    if (row.section !== 'tests') return badge(row.children.length + ' 项');
    const gaps = row.behaviors.filter(b => !b.cases.length).length;
    return badge(row.behaviors.length + ' 个场景' + (gaps ? ' · ' + gaps + ' 待映射' : ''), gaps ? 'warn' : '');
  }
  if (row.kind === 'assembly') {
    return badge(row.statusLabel,row.member.status === 'loaded' ? 'good' : row.member.status === 'failed' ? 'bad' : '');
  }
  if (row.kind === 'field' || row.kind === 'internal') return '';
  if (row.kind === 'service') return badge(row.consumer.optional ? '可选' : '必需');
  if (row.kind === 'scenario' && row.cases.length === 1) return caseState(row.cases[0]);
  if (row.kind === 'interface') return state(row.probe.status);
  if (row.kind === 'reference') return badge(row.group.kind + ' ↗', 'blue');
  if (row.kind === 'dependency') return badge(row.children.length + ' 个项目', row.group.divergent ? 'warn' : 'blue');
  if (row.kind === 'case') return caseState(row.cases[0]);
  if (!row.cases.length) return badge('待映射','warn');
  const passed = row.cases.filter(c => c.status === 'pass' && !c.fileFailed).length;
  const gap = row.behaviors.some(b => !b.cases.length);
  const failed = row.cases.some(c => c.status === 'fail' || c.fileFailed);
  return badge(passed + ' / ' + row.cases.length + (gap ? ' · 缺映射' : ''),
    failed ? 'bad' : gap || passed !== row.cases.length ? 'warn' : 'good');
}

function treeChoice(row, active) {
  const action = row.kind === 'case' ? 'treeCase' : row.kind === 'reference' ? 'treeRef' : 'node';
  const value = action === 'treeCase' ? row.cases[0].id : action === 'treeRef' ? row.group.key : row.key;
  const target = row.project ? ' data-repo="' + esc(row.project.repository) + '" data-run="' + esc(row.project.runId) + '"' : '';
  const label = ['section','field','scenario','assembly','service'].includes(row.kind) ? '' :
    '<small>' + esc(row.kind === 'dependency' ? row.group.kind : treePoints[row.kind]) + '</small>';
  const details = row.kind === 'field' ? '<span class="field-value">' + esc(row.value) + '</span>' : '';
  return '<button type="button" class="tree-choice tree-' + row.kind + '" data-action="' + action + '" data-value="' + esc(value) + '"' +
    target + (row.key === active?.key ? ' aria-current="true"' : '') + '><span>' +
    label + esc(row.title) + details + '</span>' + treeCount(row) + '</button>';
}

function treeList(rows, active) {
  return '<ul>' + rows.map(row => {
    const branch = row.visible.length > 0;
    const toggle = branch ? '<button type="button" class="disclosure" data-action="disclosure" aria-label="' +
      esc('展开或收起 ' + row.title) + '" aria-expanded="' + row.expanded + '"></button>' : '<i></i>';
    return '<li><div class="tree-line">' + toggle + treeChoice(row, active) + '</div>' +
      (branch ? treeList(row.visible, active) : '') + '</li>';
  }).join('') + '</ul>';
}

function interfaceIds(component) {
  const contracts = (current.catalog.contracts ?? []).filter(row => !component || row.providerId === component.id ||
    row.consumers.some(c => c.componentId === component.id));
  return new Set([...contracts, ...(component ?? view).interfaces].map(item => item.id));
}

function componentGovernance(component) {
  const roles = [];
  for (const row of current.catalog.contracts ?? []) {
    if (row.providerId === component.id) roles.push(button('contract', row.id, '提供 · ' + row.id, 'chip'));
    if (row.consumers.some(c => c.componentId === component.id)) {
      roles.push(button('contract', row.id, '消费 · ' + row.id, 'chip'));
    }
  }
  const meta = [];
  if (component.responsibility) meta.push(['组件职责', component.responsibility]);
  if (component.architectureLayer) meta.push(['架构层', component.architectureLayer]);
  return (meta.length ? fields(meta) : '') + (roles.length ? '<div class="flex">' + roles.join('') + '</div>' : '');
}

function componentDetails(component) {
  const {type, version, attributes, sourcePaths, dependsOn, consumers} = component;
  const meta = [['组件 ID', component.id], ...(type ? [['类型', type]] : []),
    ...(version ? [['版本', version]] : []), ...Object.entries(attributes ?? {})];
  const external = dependencyInventory([current], current).filter(g => g.projects[0].components.has(component.id));
  const links = (label, items) => items.length ? '<div class="flex">' + label + items.join('') + '</div>' : '';
  return '<div class="detail">' + fields(meta) + componentGovernance(component) +
    links('内部依赖', dependsOn.map(id => button('treeComponent', id, componentName(id), 'chip'))) +
    links('上游关联', consumers.map(id => button('treeComponent', id, componentName(id), 'chip'))) +
    links('外部依赖', external.map(g => button('treeRef', g.key, g.name + ' · ' +
      ([...g.projects[0].versions].join('、') || '未知版本') + ' ↗', 'chip'))) +
    (sourcePaths.length ? '<details><summary>源码位置 · ' + sourcePaths.length + '</summary><pre>' +
      esc(sourcePaths.join('\n')) + '</pre></details>' : '') + '</div>';
}

function componentHistory(component) {
  const history = runs.map(run => {
    const saved = run.catalog.components.find(item => item.id === component.id) ??
      run.architecture?.nodes.find(item => item.id === component.id);
    const selected = run === current;
    return '<div class="topline">' + (selected ? badge('当前轮次', 'blue') : button('treeRun', JSON.stringify([run.runId, component.id]), '查看该轮')) +
      '<span>' + esc(saved ? [saved.title, versionLabel(saved)].filter(Boolean).join(' · ') : '未登记') + '</span>' +
      '<span class="sub">' + esc(roundDescription(run)) + '</span></div>';
  });
  const paths = component.paths;
  const change = view.changes?.find(c => c.kind === 'components' && c.id === component.id);
  return '<details class="detail"><summary>组件历史 · ' + runs.length + ' 个轮次</summary>' +
    (change ? state(change.change) + ' 登记内容' : '') +
    '<p>' + (paths == null ? '没有可比较的源码记录' : '对照轮次至当前轮次，共 ' + paths.length + ' 个登记文件变化') +
    '</p>' + (paths?.length ? '<pre>' + esc(paths.join('\n')) + '</pre>' : '') + history.join('') + '</details>';
}

function componentSection(row) {
  const {section, component, children} = row;
  const heading = '<h3>' + button('node', row.key, row.title) + '</h3>';
  if (section === 'info') {
    const [version, responsibility, sources] = children;
    const meta = [['版本', version.value], ['职责定义', responsibility.value]];
    if (component.architectureLayer) meta.push(['架构层', component.architectureLayer]);
    return '<div class="detail">' + heading + fields(meta) +
      '<details><summary>源代码位置 · ' + component.sourcePaths.length + '</summary><pre>' +
      esc(sources.value) + '</pre></details></div>';
  }
  if (section === 'tests') {
    const gaps = row.behaviors.filter(b => !b.cases.length).length;
    const summary = row.behaviors.length + ' 个场景 · ' + row.cases.length + ' 条去重用例' +
      (gaps ? ' · ' + gaps + ' 项待映射' : '');
    return '<div class="detail">' + heading + '<p>' + esc(summary) + '</p>' +
      row.behaviors.map(b => '<div class="scenario-row"><div>' +
        badge(variants[b.variant]) + ' <strong>' + esc(b.title ?? b.expect) + '</strong>' +
        (b.title ? '<p>' + esc(b.expect) + '</p>' : '') + '</div><div>' +
        (b.cases.map(evidence).join('') || badge('待映射', 'warn')) + '</div></div>').join('') + '</div>';
  }
  const emptyText = section === 'hosts' ? '本轮未登记该组件的宿主组合。' : '本轮未登记使用的接口或依赖。';
  return '<div class="detail">' + heading + (children.map(relationship).join('') || '<p>' + emptyText + '</p>') + '</div>';
}

function relationship(row) {
  const {assembly, member, contract, consumer} = row;
  if (assembly) {
    const config = assembly.configured === true ? '已找到装配文件' : assembly.configured === false ? '配置或成员缺失' : '配置待核对';
    return '<div class="relation-item"><div class="flex">' + button('node',row.key,row.title) +
      '<span class="sub">实际加载状态</span>' + treeCount(row) + '</div><p>' + esc(config) + ' · ' + esc(assembly.paths.join('、') || '未登记装配来源') +
      '</p>' + (member.observedAt ? '<p>' + esc(when(member.observedAt)) + ' · ' + esc(member.evidence) + '</p>' : '') + '</div>';
  }
  if (contract) {
    const provider = contract.providerId ? button('treeComponent',contract.providerId,componentName(contract.providerId)) :
      (contract.external ? '外部提供' : '待确认');
    return '<div class="relation-item"><div class="flex">' + button('node',row.key,row.title) +
      badge(consumer.optional ? '可选' : '必需') + (contract.version ? badge(contract.version) : '') +
      '</div><p>接口 ' + button('contract',contract.id,contract.id) + ' · 提供方 ' + provider +
      ' · 消费方 ' + esc(componentName(consumer.componentId)) + '</p></div>';
  }
  return treeChoice(row);
}

// A targeted experiment has its own inputs, clock and outcome. It must never
// contribute to the passed-case count of the selected project snapshot.
function verificationEvidence(componentId) {
  const entries = (records.verifications ?? []).filter(item => sameRepository(item.repository,repo) &&
    (!componentId || item.componentIds.includes(componentId)));
  const status = {matched:'符合约定',missing:'缺少字段','type-changed':'类型变化',passed:'对照通过',
    detected:'检出变异',survived:'未拦住变异','not-reached':'未触达变异路径'};
  const labels = {control:'原样对照','store-exact':'存储层 · 精确断言','store-weak':'存储层 · 宽松断言',
    'service-existing':'服务层 · 原有断言','service-late':'服务层 · 补充旧修订断言','service-restored':'恢复实现'};
  const source = {'local-git-archive':'隔离副本实跑',fixture:'模拟响应',recorded:'已录制响应'};
  if (!entries.length) return '';
  return '<div class="detail verification"><h3>断言与接口验证 · ' + entries.length + '</h3>' +
    '<p>独立取证，按仓库和版本列出，不计入本轮通过数。</p>' + entries.map(item => {
      const contract = item.mode === 'response-contract';
      const matches = !current.dirty && !current.checkoutChanged && current.headSha === item.headSha;
      const title = contract ? (item.verdict === 'matched' ? '字段匹配' : '字段不符') :
        (item.verdict === 'reproduced' ? '已复现保护缺口' : '与预期不符');
      const inputs = contract ? [['提供方版本',item.providerVersion],['约定版本',item.contractVersion],
        ['约定摘要',item.contractDigest],['响应摘要',item.receiptDigest]] :
        [['运行时',item.node],['测试摘要',item.testDigest],['变异','409 → 400']];
      return '<details class="relation-item"><summary>' + badge(source[item.source]) + ' ' +
        esc(item.interfaceId) + ' · ' + esc(short(item.headSha)) + ' ' + badge(matches ? (item.catalogDigest === current.catalogDigest ? '同提交与清单' : '同提交 · 独立清单') : '独立版本') +
        ' ' + badge(title,item.verdict === 'matched' ? 'good' : 'warn') + '</summary>' +
        fields([['受测提交',item.headSha],['运行号',item.runId],['验证时间',when(item.startedAt)],
          ['关联组件',item.componentIds.map(componentName).join('、')],['复测用例',item.retestIds.join('、') || '未登记'],
          ['清单摘要',item.catalogDigest], ...inputs]) +
        item.checks.map(check => '<p>' + esc(contract ? check.field + ' · 期望 ' + check.expected + ' · 实际 ' +
          (check.actual ?? '缺失') : (labels[check.id] ?? check.id) + ' · 触达 ' + check.hits + ' 次') + ' ' +
          badge(status[check.status] ?? check.status,['matched','passed','detected'].includes(check.status) ? 'good' : 'warn') +
          '</p>').join('') + '</details>';
    }).join('') + '</div>';
}

function branchDetails(row) {
  if (row.kind === 'section') return componentSection(row);
  if (row.kind === 'field') return '<div class="detail"><pre>' + esc(row.value) + '</pre></div>';
  if (row.kind === 'service' || row.kind === 'assembly') {
    const extra = row.contract ? [
      ['版本', row.contract.version ?? '未登记'], ['使用约定', row.consumer.version ?? '未登记'],
      ['接口文件', row.contract.paths?.join('、') || '未登记'],
    ] : [];
    return '<div class="detail">' + relationship(row) + fields([...row.children.map(c => [c.title,c.value]),...extra]) +
      (row.cases.length ? '<h3>关联用例</h3>' + row.cases.map(evidence).join('') : '') +
      (row.contract ? button('contract',row.contract.id,'查看接口与复测建议 →') : button('tab','services','查看全部装配 →')) + '</div>';
  }
  if (row.kind === 'internal') return '<div class="detail">' + button('treeComponent',row.targetId,'查看依赖组件 →') + '</div>';
  if (row.kind === 'component' && row.children.some(c => c.kind === 'section')) {
    const more = row.parent?.kind === 'feature' ? button('treeComponent',row.component.id,'查看组件全部功能 →') : '';
    const meta = row.component;
    return '<div class="detail"><div class="flex">' + (meta.type ? badge(meta.type) : '') +
      '<code>' + esc(meta.id) + '</code>' + more + '</div></div>' +
      row.children.map(componentSection).join('') + verificationEvidence(meta.id) +
      '<details class="detail"><summary>组件属性与上下游</summary>' + componentDetails(meta) + '</details>' +
      componentHistory(meta) + (meta.interfaces.length ? '<details class="detail"><summary>接口观测 · ' +
        meta.interfaces.length + '</summary>' + meta.interfaces.map(interfaceEntry).join('') + '</details>' : '');
  }
  return '';
}

function treeDetails(row) {
  const context = row.parent?.kind === 'reference' ? button('treeRef', row.parent.group.key, row.parent.title + '　/')
    : row.parent ? button('node', row.parent.key, row.parent.title + '　/') : '';
  const title = '<div class="topline"><div class="flex">' + context + badge(treePoints[row.kind]) +
    '<h2>' + esc(row.title) + '</h2></div>' + treeCount(row) + '</div>';
  if (row.kind === 'interface') {
    return title + '<div class="detail">' + button('treeComponent', row.component.id, row.component.title + ' →') +
      '<p>用例来自当前项目中明确登记此接口的行为。</p></div>' + interfaceEntry(row.probe, true);
  }
  if (row.kind === 'dependency') {
    return title + '<div class="detail"><div class="flex">' + badge(row.group.kind) +
      (row.group.divergent ? badge('存在多个版本', 'warn') : '') +
      button('impact', row.group.key, '查看依赖影响 →') + '</div><p>按使用项目分别统计，点击项目可切换到对应轮次。版本差异需要结合实际调用复核。</p></div>' +
      row.children.map(child => '<div class="detail">' + treeChoice(child) +
      '<p>' + esc([...child.project.versions].join('、') || '版本待确认') +
      ' · ' + child.children.length + ' 个已关联组件</p>' + child.children.map(c => treeChoice(c)).join('') +
      '<details><summary>查看声明与观测依据</summary><pre>' + esc(child.project.sources.join('\n')) + '</pre></details></div>').join('');
  }
  if (row.project && row.project.repository !== repo) {
    return title + '<div class="detail">该节点属于其他项目，请切换到相应快照。' + treeChoice(row) + '</div>';
  }
  const detail = branchDetails(row);
  if (detail) return title + detail;
  const linked = row.children.filter(c => ['component','feature'].includes(c.kind));
  const component = row.kind === 'component' ? row.component : null;
  const intro = component ? componentDetails(component) : '';
  const scopeHint = component && row.parent?.kind === 'feature'
    ? '<p>用例与行为按所选功能筛选。' + button('treeComponent', component.id, '查看组件全部用例 →') + '</p>' : '';
  const behaviorList = row.behaviors.map(b => '<div class="behavior">' + badge(variants[b.variant]) +
    '<div><strong>' + esc(b.expect) + '</strong><p>' + esc(b.feature) + ' · <code>' + esc(b.id) +
    '</code></p></div>' + (b.cases.length ? badge(b.cases.length + ' 条') : badge('未映射用例', 'warn')) + '</div>').join('');
  return title + intro + (linked.length ? '<div class="detail"><div class="flex">' +
      linked.map(child => button('node', child.key, child.title + ' · ' + child.cases.length + ' 条', 'chip')).join('') + '</div>' : '') +
    '<div class="detail"><h3>关联用例 · ' + row.cases.length + '</h3>' + scopeHint +
      (row.cases.map(evidence).join('') || '<p>尚无明确映射的用例。</p>') + '</div>' +
    (behaviorList ? '<div class="detail"><h3>关联行为 · ' + row.behaviors.length + '</h3>' + behaviorList + '</div>' : '') +
    (component ? componentHistory(component) + (component.interfaces.length ?
      '<div class="topline"><h3>组件接口 · ' + component.interfaces.length + '</h3></div>' +
      component.interfaces.map(interfaceEntry).join('') : '') : '');
}

function regressionAdvice(contract) {
  if (!prior && !contract) return '<p class="advice">未选对照轮次，暂不能按变化推荐复测范围。</p>';
  const plan = regressionPlan(current, prior, {contract});
  const suggestions = view.cases.filter(item => plan.caseIds.includes(item.id));
  const notes = [...plan.unknown, ...plan.unmapped.map(id => '未映射行为 · ' + id)];
  const source = contract ? '包含所选接口及相关组件，也会列出本轮异常和已选对照中的变化。' : '根据所选两轮的变化推算。';
  return '<details class="surface advice"' + (contract ? ' open' : '') + '><summary>本项目建议复测 · ' +
    plan.componentIds.length + ' 个组件 · ' +
    suggestions.length + ' 条用例' + (notes.length ? '　' + badge(notes.length + ' 项待核对', 'warn') : '') + '</summary>' +
    '<p>' + source + '下列状态来自当前轮次，点击查看已有证据。</p>' +
    (plan.reasons.length ? '<div class="reasons">' + plan.reasons.map(row => '<div>' +
      componentLink(row.componentId) + ' ' + esc(row.reason) + '</div>').join('') + '</div>' : '') +
    (notes.length ? '<pre>' + esc(notes.join('\n')) + '</pre>' : '') +
    suggestions.map(item => button('treeCase', item.id, item.id + ' · ' + statusNames[item.status], 'chip')).join(' ') + '</details>';
}

function tree() {
  const mode = Object.hasOwn(treeModes, params.get('tree')) ? params.get('tree')
    : view.behaviors.length ? 'feature' : view.components.length ? 'component' : 'dependency';
  const groups = dependencyScope();
  const views = new Map([[repo, view]]);
  const projectView = project => {
    if (!views.has(project.repository)) {
      const row = records.snapshots.find(r => r.catalog.repository === project.repository && r.runId === project.runId);
      views.set(project.repository, projectSnapshot(row));
    }
    return views.get(project.repository);
  };
  const {roots, active, missing} = qualityTree({mode, view, groups, projectView, repository: repo,
    contracts:current.catalog.contracts, assemblies:assemblyView(current),
    query: params.get('q') ?? '', selected: params.get('node')});
  const switches = '<div class="tree-modes" role="group" aria-label="树形视图">' +
    Object.entries(treeModes).map(([key, name]) => '<button type="button" data-action="tree" data-value="' +
      key + '" aria-pressed="' + (mode === key) + '">' + name + '</button>').join('') + '</div>';
  const project = mode === 'dependency' ? '' : '<div class="tree-project">' +
    '<small>项目</small> <strong>' + esc(current.catalog.title ?? repo) + '</strong></div>';
  const controls = '<div class="tree-controls">' + switches + search() + '</div>' + project;
  const hint = mode === 'dependency' ? '所选项目使用当前轮次。' + peerScope() : '数量为通过数 / 登记用例数。';
  return regressionAdvice() + '<div class="tree-layout"><nav class="surface tree-nav" aria-label="质量目录">' +
    controls + '<p>' + hint + '</p>' + (roots.length ? '<div class="tree-scroll">' + treeList(roots, active) + '</div>' : '') +
    '</nav><section class="surface tree-inspector" aria-label="节点详情">' +
    (missing ? '<div class="note warn">该节点已不在当前视图中。</div>' : '') +
    (active ? treeDetails(active) : '<div class="empty">没有符合条件的记录。</div>') + '</section></div>';
}

function features() {
  const variant = params.get('variant'), level = params.get('level');
  const items = featureRows(view,current.catalog,{
    component:params.get('component'),variant,level,query:params.get('q') ?? '',
  });
  const groups = Map.groupBy(items, item => item.feature);
  let html = toolbar('功能与行为', compSelect() + select('variant','行为类型', [['','全部类型'],
    ...Object.entries(variants)], variant ?? '') + select('level','测试层级', [
      ['','全部层级'],['L0','L0 静态'],['L1','L1 进程内'],['L2','L2 实包'],['L3','L3 专项'],
    ],level ?? '') + search('查接口、路径、缺陷或版本'));
  for (const [name, group] of groups) {
    const count = new Set(group.flatMap(b => b.cases.map(item => item.id))).size;
    html += '<section class="surface"><div class="topline"><h3>' + esc(name) + '</h3><span class="sub">' +
      group.length + ' 项行为 · ' + count + ' 条用例</span></div>' + group.map(b =>
      '<div class="item"><div>' + badge(variants[b.variant], b.variant === 'error' ? 'warn' : 'blue') +
      '</div><div><strong>' + esc(b.title ?? b.expect) + '</strong>' + (b.title ? '<p>' + esc(b.expect) + '</p>' : '') +
      '<p><code>' + esc(b.id) + '@' + b.version +
      '</code></p>' + (b.defect ? '<p>缺陷来源 · ' + esc(b.defect) + '</p>' : '') +
      b.componentIds.map(componentLink).join('') + '</div><div>' +
      (b.cases.map(evidence).join('') || badge('未映射用例', 'warn')) + '</div></div>').join('') + '</section>';
  }
  return html + (items.length ? '' : empty('没有符合筛选条件的行为。'));
}

function interfaceEntry(item, expanded) {
  const start = '<details class="detail"' + (expanded === true ? ' open' : '') + '><summary>';
  const cases = view.cases.filter(c => item.caseIds.includes(c.id));
  if (!item.observedAt && !item.previousAt) {
    return start + state(item.status) + '　' + esc(item.id) + '</summary>' +
      '<p>来自项目行为登记，尚无独立接口观测。</p>' + cases.map(evidence).join('') + '</details>';
  }
  return start + state(item.status) + '　' + esc(item.id) + '　' +
    esc(item.version ?? '') + '</summary>' + fields([
      ['当前观测', when(item.observedAt)], ['对照观测', when(item.previousAt)], ['版本对比',
        (item.previousVersion ?? '未知') + ' → ' + (item.version ?? '未知')],
      ['当前用法', item.usage || '无有效观测'], ['原用法', item.previousUsage || '无有效观测'],
      ['参数清单', item.flags.join(' ') || '—'], ['使用的参数', item.required.join(' ') || '—'],
      ['新增 / 移除', (item.added.join(' ') || '—') + ' / ' + (item.removed.join(' ') || '—')],
      ['未见依赖项', item.missing.join(' ') || '—'], ['原帮助摘要', item.previousHelpDigest ?? '未取证'],
      ['帮助摘要', item.helpDigest ?? '未取证'],
    ]) + '<div class="flex">' + item.componentIds.map(componentLink).join('') + '</div>' +
    (cases.map(evidence).join('') || '<p>尚无明确关联的用例。</p>') +
    '<p>命令帮助只说明暴露的参数。模拟契约与真实环境兼容性需要分别取证。</p></details>';
}

function matrixSelection(component, axis, column) {
  const {behaviors, cases, gaps, passed, failed, unobserved, direction} =
    matrixCell(component, axis, column, current.catalog.contracts);
  const title = component.title + ' · ' + (axis === 'variant' ? variants[column] ?? '未映射行为' : column);
  const describe = row => '<p>' + badge(variants[row.variant]) + ' ' + esc(row.feature) + ' · ' +
    button('matrixBehavior', JSON.stringify([row.feature, component.id, 'scenario', row.id]), row.title ?? row.expect) + '</p>';
  const role = direction === 'consumer' ? button('contract', column, '查看消费关系 →') :
    direction === 'unconfirmed' ? badge('方向待确认','warn') : '';
  return '<section class="surface matrix-selection"><div class="topline"><h3>' + esc(title) + '</h3>' +
    role + button('component', component.id, '查看整个组件') + '</div><div class="detail">' +
    (behaviors.length ? esc(behaviors.length + ' 项行为 · ' + cases.length + ' 条去重用例 · ' +
      passed + ' 通过 · ' + failed + ' 失败 · ' + unobserved + ' 未取证 · ' + gaps.length + ' 项待映射')
      : direction === 'consumer' ? '已登记消费关系，尚未关联该组件的具体行为。' : '当前格没有相应行为或用例。') + '</div>' +
    cases.map(item => '<div class="detail">' + evidence(item) +
      '<p>' + esc(item.level + ' · ' + item.name) + (item.fileFailed ? ' ' + badge('文件失败','bad') : '') + '</p>' +
      behaviors.filter(row => item.behaviorIds.includes(row.id)).map(describe).join('') + '</div>').join('') +
    (gaps.length ? '<div class="detail">' + badge('待映射','warn') + gaps.map(describe).join('') + '</div>' : '') +
    '</section>';
}

function components() {
  const selected = params.get('component');
  const component = view.components.find(c => c.id === selected);
  const kind = ['variant','interface'].includes(params.get('axis')) ? params.get('axis') : 'level';
  const column = params.get('cell');
  const rows = view.components.filter(c => (!selected || c.id === selected) &&
    matches(c.id, c.title, c.type, c.version, c.responsibility, c.architectureLayer, ...interfaceIds(c))).sort((a, b) =>
    Number(!!b.paths?.length) - Number(!!a.paths?.length) || b.cases.length - a.cases.length);
  let columns = kind === 'variant' ? Object.keys(variants) : ['L0','L1','L2','L3'];
  let picker = '';
  if (kind === 'interface') {
    const confirmed = new Set(), pending = new Set();
    for (const row of rows) {
      for (const [id, direction] of matrixInterfaces(row, current.catalog.contracts)) {
        (direction === 'consumer' ? confirmed : pending).add(id);
      }
    }
    const ids = [...new Set([...confirmed, ...pending])];
    const target = column || params.get('interfaceGroup') || ids.find(id => matches(id));
    const start = Math.floor(Math.max(0, ids.indexOf(target)) / 4) * 4;
    columns = ids.slice(start, start + 4);
    if (ids.length > 4) {
      const groups = ids.filter((_, i) => i % 4 === 0).map((id, i) =>
        [id, (4 * i + 1) + '–' + Math.min(4 * i + 4, ids.length) + ' · ' + id]);
      picker = select('interfaceGroup','接口分组',groups,ids[start]);
    }
  }
  let html = toolbar('组件测试矩阵', compSelect() + select('axis', '列维度',
    [['level','测试层级'],['variant','行为类型'],['interface','消费接口']], kind) + picker + search());
  if (!rows.length) return html + empty('没有符合条件的组件。');
  html += '<p>通过数 / 关联用例数。明确失败单列，跳过、结果不完整或缺少整文件成功证据计入未取证。待映射按行为计数。点击单元格查看详情。</p>';
  if (kind === 'interface') html += columns.length ?
    '<p>仅统计明确登记的消费方。未确认方向的行为接口另作标记，单纯提供方不计入消费。横线表示该组件没有对应关联。</p>' :
    '<p>当前范围没有登记消费接口或待确认方向的行为接口。</p>';
  html += '<div class="matrix-table">' + table(['组件', ...columns.map(c => kind === 'variant' ? variants[c] : c),
    '未映射行为', '接口', '源码变化'], rows.map(c => {
    const cells = columns.map(col => {
      const {behaviors, cases, passed, failed, unobserved, gaps, direction} = matrixCell(c, kind, col, current.catalog.contracts);
      if (!behaviors.length && !direction) return '—';
      const label = [cases.length && passed + ' / ' + cases.length, failed && failed + ' 失败',
        unobserved && unobserved + ' 未取证', gaps.length && gaps.length + ' 待映射',
        !behaviors.length && '待关联行为', direction === 'unconfirmed' && '方向待确认'].filter(Boolean).join(' · ');
      const ok = cases.length && !gaps.length && passed === cases.length && direction !== 'unconfirmed';
      return button('matrixCell', JSON.stringify([c.id,col]), label, 'chip ' + (failed ? 'bad' : ok ? 'good' : 'warn') +
        (component === c && column === col ? ' active-cell' : ''));
    });
    const missing = c.behaviors.filter(b => !b.cases.length).length;
    const risks = c.interfaces.filter(i => ['changed', 'missing', 'failed', 'version-only'].includes(i.status)).length;
    return [button('component', c.id, c.title) + '<p><code>' + esc(c.id) + '</code></p>' +
      (versionLabel(c) ? '<p>' + esc(versionLabel(c)) + '</p>' : ''), ...cells,
      missing ? button('matrixMissing', c.id, missing + ' 项', 'chip warn') : c.behaviors.length ? '0' : badge('待关联行为'),
      risks ? button('component', c.id, risks + ' 项提示', 'chip warn') : interfaceIds(c).size,
      c.paths === null ? '未对比' : c.paths.length ? badge(c.paths.length + ' 个文件', 'blue') : '未见变化'];
  })) + '</div>';
  if (!component) return html;
  if (column && (columns.includes(column) || (kind === 'variant' && column === 'unmapped'))) {
    return html + matrixSelection(component, kind, column);
  }
  const deps = dependencyInventory([current], current).filter(row =>
    row.projects[0].components.has(component.id));
  html += '<section class="surface"><div class="topline"><h3>' + esc(component.title) + '</h3>' +
    '<div class="flex">' + button('treeComponent',component.id, '查看组件全景') +
    button('component','', '返回全部组件') + '</div></div><div class="detail">' +
    componentGovernance(component) + '<p>源码只比较架构模型登记的文件。关联边可用于排查影响范围。</p>' +
    (component.paths?.length ? '<pre>' + esc(component.paths.join('\n')) + '</pre>' : '') +
    (component.consumers.length ? '<div class="flex">上游关联　' + component.consumers.map(componentLink).join('') + '</div>' : '') +
    (deps.length ? '<div class="flex">外部依赖　' + deps.map(row =>
      button('impact', row.key, row.name + ' ↗', 'chip')).join('') + '</div>' : '') +
    button('featureOf', component.id, '查看 ' + component.behaviors.length + ' 项关联行为 →') +
    component.cases.map(evidence).join('') + '</div><div class="topline"><h3>行为接口与独立观测</h3></div>' +
    (component.interfaces.map(interfaceEntry).join('') || '<div class="detail">暂无行为接口或独立观测。</div>') + '</section>';
  return html;
}

function dependencies() {
  const groups = dependencyScope();
  const list = groups.filter(g => matches(g.name, ...g.projects.flatMap(p => [p.repository, ...p.components])) &&
    (params.get('shared') !== 'yes' || g.projects.length > 1));
  const active = list.find(g => g.key === params.get('dep')) ?? list[0];
  let html = toolbar('跨项目依赖影响', select('shared','项目范围',[['','全部依赖'],['yes','多项目共用']],
    params.get('shared') ?? '') + search());
  html += '<p>当前仓库使用所选轮次。' + esc(peerScope()) + '依赖取项目声明及版本记录，CLI 取帮助观测。版本不同需要核对兼容范围。</p>';
  if (!active) return html + empty('暂无符合条件的依赖记录。需在导入时提供对应项目检出或接口观测。');
  const actions = active.projects.map(project => {
    const snapshot = records.snapshots.find(s => s.catalog.repository === project.repository && s.runId === project.runId);
    const related = projectSnapshot(snapshot);
    const consumers = related.components.filter(c => project.components.has(c.id));
    const links = consumers.map(c => button('consumer', JSON.stringify([project.repository, project.runId, c.id]),
      c.title + ' · ' + c.cases.length + ' 条关联用例 →', 'chip')).join('');
    return '<div class="detail"><div class="topline"><strong>' + esc(project.repository) + '</strong>' +
      badge([...project.versions].join('、') || '未锁定', 'blue') + '</div><p>' + esc(roundDescription(snapshot)) + '</p>' +
      '<div class="flex">' + (links || badge('组件待映射')) + '</div><details><summary>查看 ' +
      project.sources.length + ' 处来源</summary><pre>' + esc(project.sources.join('\n')) + '</pre></details></div>';
  });
  html += '<section class="surface"><div class="topline"><h3>' + esc(active.name) + '</h3>' +
    (active.divergent ? badge('存在多个版本','warn') : badge(active.kind)) + '</div>' + actions.join('') +
    '<p class="detail">组件用例是建议复测范围。直接关联接口的用例请在组件详情中核对。</p></section>';
  html += table(['依赖 · ' + list.length, '类型','项目数','版本记录','状态'],list.map(g => [
    button('dep',g.key,g.name),esc(g.kind),g.projects.length,
    esc([...new Set(g.projects.flatMap(p => [...p.versions]))].join('、') || '未知'),
    g.divergent ? badge('多个版本','warn') : g.projects.length > 1 ? badge('共用','blue') : '—',
  ]));
  return html;
}

function evidenceHistory() {
  const {dependencies, interfaces, files} = historyEvidence(current, prior);
  const participants = ids => ids.map(id => view.components.some(c => c.id === id)
    ? componentLink(id) : badge(id + ' · 本轮未登记')).join(' ') || badge('待映射');
  const dependency = row => row
    ? esc((row.declared ?? '未提供范围') + ' → ' + (row.version ?? '未锁定')) +
      '<p>' + esc(row.componentIds.join('、') || '未登记使用方') + '</p>'
    : '无记录';
  let html = '';
  if (dependencies.length) {
    html += toolbar('依赖记录变化') + table(['依赖与来源','变化','对照轮次','当前轮次','关联组件'],
      dependencies.map(row => [
        (row.to ? button('impact',row.id,row.id) : esc(row.id)) + '<p>' + esc(row.source + ' · ' + row.kind) + '</p>',
        row.to ? state(row.change) : badge('本轮无记录','warn'), dependency(row.from), dependency(row.to),
        participants(row.componentIds),
      ]), true);
  }
  if (interfaces.length) {
    html += toolbar('接口观测变化与待核对项') + '<section class="surface">' +
      interfaces.map(item => interfaceEntry(item)).join('') + '</section>';
  }
  if (files.length) {
    html += toolbar('接口与装配文件变化') + '<p>对比两轮共同登记路径下的 Git 文件摘要。缺少快照时保留未取证状态。</p>' +
      table(['来源文件','变化','对照轮次','当前轮次','关联组件'], files.map(row => [
        (row.kind === 'contracts' ? button('contract',row.id,'接口 · ' + row.id) :
          button('tab','services','装配 · ' + row.id)) + '<p>' + esc(row.path) + '</p>',
        row.change === 'unknown' ? badge('未取证','warn') : state(row.change),
        esc(row.from ?? '无记录'), esc(row.to ?? '无记录'), participants(row.componentIds),
      ]), true);
  }
  return html ? '<div class="history-evidence">' + html + '</div>' : '';
}

function history() {
  const max = Math.max(1, ...runs.map(row => row.catalog.cases.length));
  const bars = runs.slice().reverse().map(row => {
    const count = row.catalog.cases.length;
    const height = 54 * count / max;
    return '<button type="button" data-action="run" data-value="' + esc(row.runId) + '" title="' +
      esc(roundDescription(row)) + '"><strong>' + count + ' 条</strong><svg viewBox="0 0 90 60" aria-hidden="true">' +
      '<rect x="0" y="' + (60 - height) + '" width="85" height="' + height + '" rx="4" fill="' +
      (row === current ? '#28745c' : '#a0c6b7') + '"/></svg><code>' + esc(short(row.headSha)) +
      '</code><small>' + esc(when(row.startedAt)) + '</small></button>';
  });
  let html = toolbar('登记用例趋势') + '<p>当前范围为“' + esc(roundLabels[selection.kind]) + '”。每列对应一次采集。重复运行不累加。点选某一列可切换查看轮次。</p>' +
    '<div class="surface trend">' + bars.join('') + '</div>';
  if (!prior) return html + empty('暂无对照快照。首次登记仅记录存量，不计作新增。');
  const kinds = {cases: '用例', behaviors: '行为', components: '组件登记', contracts: '接口', assemblies: '装配'};
  const label = item => item ? [item.name, item.file, item.level, item.title, item.feature, item.expect,
    item.variant && variants[item.variant], item.version && 'v' + item.version, ...item.behaviorIds ?? [],
    ...item.componentIds ?? [], ...item.interfaces ?? [], item.type, ...item.dependsOn ?? [], ...item.paths ?? [],
    item.responsibility, item.architectureLayer, item.host, item.profile, item.sharedKey,
    item.providerId && '提供方 ' + item.providerId, item.external && '外部提供',
    ...(item.consumers ?? []).map(c => '消费方 ' + c.componentId + (c.optional ? ' 可选' : ' 必需') + ' ' + (c.version ?? '')),
    ...Object.entries(item.attributes ?? {}).map(([k,v]) => k + '=' + v)].filter(Boolean).join(' · ') : '—';
  html += toolbar('登记变化', select('change','变化类别',[['','全部变化'],...['added','removed','modified','moved']
    .map(key => [key,statusNames[key]])],params.get('change') ?? ''));
  const rows = view.changes.filter(c => !params.get('change') || c.change === params.get('change'));
  html += rows.length ? table(['对象','类别','对照版本','当前版本'],rows.map(c => [
    kinds[c.kind] + ' · ' + (c.kind === 'cases' && c.to ? button('case', c.id, c.id) :
      c.kind === 'contracts' && c.to ? button('contract', c.id, c.id) : esc(c.id)),
    state(c.change), esc(label(c.from)),esc(label(c.to)),
  ])) : empty('没有符合条件的登记变化。');
  const changed = view.components.filter(c => c.paths?.length);
  if (changed.length) html += toolbar('组件源码变化') + table(['组件','变更文件','上游关联'],
    changed.map(c => [componentLink(c.id),esc(c.paths.join('、')),c.consumers.map(componentLink).join(' ') || '—']));
  return html + evidenceHistory();
}

function candidateProtection() {
  const shadows = (records.shadows ?? []).filter(row => sameRepository(row.repository,repo) && row.headSha === current.headSha);
  const heading = toolbar('当前提交的独立核对');
  if (!shadows.length) return heading + empty('当前提交尚无独立核对回执。');
  return heading + shadows.map(row => {
    const watched = row.watched.filter(item => item.baselineDigest !== item.candidateDigest);
    const groups = [['应保护', row.expected], ['发现', row.discovered], ['选中', row.selected],
      ['执行', row.executed], ['通过', row.passed]];
    const details = [['受测提交', row.headSha], ['独立基准', row.baselineSha], ['清单摘要', row.baselineDigest],
      ['运行号', row.runId], ...groups.map(([key, ids]) => [key, ids?.join('、') || (ids ? '无' : '未取证')]),
      ['监测文件', row.watched.map(item => item.file + (watched.includes(item) ? ' · 变化' : ' · 一致')).join('、') || '无']];
    return '<div class="surface pad shadow"><div class="topline"><strong>' +
      groups.map(([title, ids]) => title + ' ' + (ids?.length ?? '未知')).join(' · ') +
      '</strong>' + state(row.verdict) + '</div><p>独立运行 · ' + esc(when(row.startedAt)) +
      ' · 按仓库与完整提交匹配，单独核对受保护的用例。此记录不代表合并批准。</p>' +
      row.findings.map(item => '<p>' + esc(item.code + ' ' + (item.file ?? item.id ?? '')) + '</p>').join('') +
      watched.map(item => '<p>监测文件变化 · ' + esc(item.file) + '</p>').join('') +
      (row.retestIds.length ? '<p>建议复测 · ' + row.retestIds.map(id =>
        view.cases.some(item => item.id === id) ? button('case', id, id, 'chip') : badge(id, 'warn')).join(' ') + '</p>' : '') +
      '<details><summary>查看五组用例与来源</summary>' + fields(details) + '</details></div>';
  }).join('');
}

function baseline() {
  const trials = records.experiments.filter(row => sameRepository(row.repository,repo));
  const names = {control:'原样对照',removed:'同时删除测试与清单',missing:'删除测试文件',remapped:'同 ID 替换行为',
    weakened:'放宽断言',moved:'保留 ID 改名','no-evidence':'原定位器未命中','invalid-source':'错误基线摘要',
    skipped:'跳过受保护用例',incomplete:'子例跳过',failed:'断言失败','behavior-changed':'同一行为 ID 改写预期',
    filtered:'清单漏选','missing-shard':'模拟丢失文件回执','stale-run':'模拟混入旧轮次',
    'wrong-head':'模拟实测提交不符',interrupted:'模拟执行环境中断'};
  const heading = (current ? candidateProtection() + verificationEvidence() : '') + toolbar('独立保护基线 · 旁路试验') +
    '<p>独立副本中的故障注入。下表使用试验自己的候选与基准，不参与当前轮次的合并判定。通过数仅表示原 ID 被运行器报告为通过。</p>';
  if (!trials.length) return heading + empty('这个仓库没有导入独立基线试验。');
  return heading + trials.map(trial => '<div class="surface pad"><strong>' + trial.checks.length +
    ' 个场景 · ' + Math.max(...trial.checks.map(row => row.expected.length)) + ' 条基准用例</strong>　固定基准　<code>' + esc(trial.baselineSha) +
    '</code></div>' + table(['试验场景','通过 / 预期','保护结论','原始依据'], trial.checks.map(row => [
      esc(names[row.scenario] ?? row.scenario), row.expected.length ? row.passed.length + ' / ' + row.expected.length : '—',
      state(row.verdict), '<details><summary>' + (row.findings.length ? row.findings.length + ' 项发现' : '对照信息') +
      '</summary>' + fields([['候选',row.headSha],['运行号',row.runId],['预期',row.expected.join('、')],
        ...(row.selected ? [['发现', row.discovered?.join('、') || (row.discovered ? '无' : '未取证')],
          ['选中', row.selected.join('、') || '无'], ['执行', row.executed.join('、') || '无']] : []),
        ['通过',row.passed.join('、') || '无'],...(row.retestIds ? [['建议复测',row.retestIds.join('、') || '无']] : []),['发现',row.findings.map(f => f.code + ' ' + (f.id || f.file || '')).join('、') || '无']]) + '</details>',
    ]))).join('');
}

function showCase(id,defects) {
  const item = view.cases.find(row => row.id === id);
  if (!item) return;
  const linked = view.behaviors.filter(b => b.cases.includes(item));
  const history = defects.filter(d=>d.cases.some(c=>c.id===id && c.available));
  const url = 'https://github.com/' + repo + '/blob/' + current.headSha + '/' + item.file +
    (item.line ? '#L' + item.line : '');
  const source = current.dirty || current.checkoutChanged ? '查看 HEAD 源码，工作树有差异' : '查看此提交的测试源码 ↗';
  const packed = current.packed;
  const proof = !packed ? [] : packed.caseId === item.id ?
    [['执行来源','DSH 实包浏览器回归'],['实包运行号',packed.packedRunId],['实包开始',when(packed.packedStartedAt)],
      ['实包结束',when(packed.packedFinishedAt)],['实包报告摘要',packed.packedDigest],['主包摘要',packed.packageDigest]] :
    [['执行来源','本地测试'],['本地运行号',packed.localRunId],['本地开始',when(packed.localStartedAt)],['本地报告摘要',packed.localDigest]];
  const ctxTask = activeIssueContext?.item?.task ?? null;
  const ctxTitle = activeIssueContext?.group?.title ?? (ctxTask?.issue ? '#' + ctxTask.issue + (ctxTask.title ? ' ' + ctxTask.title : '') : null);
  const matchInfo = activeIssueContext ? describeRunCandidateMatch(activeIssueContext.item, current, records) : null;
  const currentDelivery = deliveryFor(current, records);
  const reportCiRunId = matchInfo?.reportCiRunId ?? (currentDelivery?.runId ?? current.ci?.delivery?.runId ?? null);
  const reportCiAttempt = matchInfo?.reportCiAttempt ?? (currentDelivery?.attempt ?? current.ci?.delivery?.attempt ?? null);
  const reportDeliverySource = currentDelivery?.source === 'pinned' ? '已核对交付摘要'
    : currentDelivery?.source === 'project' ? '项目自报（未核对）' : null;
  const taskCiExpected = ctxTask && (ctxTask.ciRunId || ctxTask.ciAttempt)
    ? (ctxTask.ciRunId ? '#' + ctxTask.ciRunId : '待确认') + (ctxTask.ciAttempt ? ' / #' + ctxTask.ciAttempt : '')
    : null;
  dialog.innerHTML = '<article><div class="topline"><h2 id="detail-title">用例证据</h2>' +
    button('close','','关闭','toggle') + '</div>' + caseState(item) + '<h3>' + esc(item.name) + '</h3>' +
    fields([['用例 ID', item.id],['层级',item.level],['仓库',repo],['轮次类别',roundName(current)],
      ...(ctxTitle ? [['Issue / 上下文', ctxTitle]] : []),
      ...(ctxTask ? [['任务阶段', taskStageLabel(ctxTask)], ['编排任务', ctxTask.runId]] : []),
      ...(matchInfo ? [['候选匹配', matchInfo.shortText]] : []),
      ...(reportDeliverySource ? [['交付来源', reportDeliverySource]] : []),
      ...(reportCiRunId != null ? [['报告 CI 运行 / 尝试', '#' + reportCiRunId + (reportCiAttempt != null ? ' / #' + reportCiAttempt : '')]] : []),
      ...(taskCiExpected ? [['任务预期 CI', taskCiExpected]] : []),
      ...(current.catalog.version ? [['产品版本', current.catalog.version]] : []), ['检出提交',current.headSha],
      [packed ? '汇总运行号' : '运行号',current.runId],[packed ? '汇总时间' : '开始时间',when(current.startedAt)],...proof,['运行环境',current.runtime ?? current.node],
      ...(current.ci ? [['CI 触发',current.ci.trigger],['汇总分片',current.ci.shards]] : []),
      ['采集来源',packed ? '同提交分层汇总' : current.mode === 'project-report' ? '项目导入' : '本地 Node 诊断'],
      ...(item.fileFailed ? [['单例事件',statusNames[item.status] ?? item.status]] : []),
      ['用例位置',item.file + (item.line ? '#' + item.line : '')],['耗时',item.durationMs == null ? '未取证' : item.durationMs.toFixed(1) + ' ms'],
      ['清单摘要',current.catalogDigest]]) +
    caseRuleLinks(protection,selectedRuleLinks(records,protection),id,governancePath) + governanceLink(repo,governancePath) +
    (repo.startsWith('local/') ? '' : '<a href="' + esc(url) + '" target="_blank" rel="noreferrer">' + source + '</a>') +
    history.map(d=>'<p>' + button('businessDefect',d.id,'查看缺陷 ' + d.id + ' 的关联功能与回归用例 →') + '</p>').join('') +
    (item.children ? '<pre>' + esc(item.children.map(c => c.name + ' · ' + c.status).join('\n')) + '</pre>' : '') +
    linked.map(b => '<div class="surface pad"><strong>' + esc([b.feature, b.title, b.id + '@' + b.version].filter(Boolean).join(' · ')) +
      '</strong><p>' + esc(b.expect) + '</p>' + (b.defect ? '<p>缺陷来源 · ' + esc(b.defect) + '</p>' : '') +
      '<p>' + esc(b.interfaces.join(' · ')) + '</p><div class="flex">' +
      b.componentIds.map(componentLink).join('') + '</div></div>').join('') +
    '<p>本地诊断。通过结果仅适用于该用例与该轮输入。外部接口可能使用替身。</p></article>';
  if (!dialog.open) dialog.showModal();
}

function overviewCounts(repository = null) {
  const devGroups = repository
    ? (tracking.developingByRepo.get(repository)?.groups ?? [])
    : [...tracking.developingByRepo.values()].flatMap(e => e.groups);
  const reviewGroups = repository
    ? (tracking.pendingReviewByRepo.get(repository) ?? [])
    : [...tracking.pendingReviewByRepo.values()].flat();
  const histGroups = repository
    ? (tracking.historyByRepo.get(repository) ?? [])
    : [...tracking.historyByRepo.values()].flat();
  const localRows = repository
    ? tracking.localMainlines.filter(r => r.repository.toLowerCase() === repository.toLowerCase())
    : tracking.localMainlines;
  const mainlineCount = repository
    ? (selectQualityRuns(records, repository).reference ? 1 : 0)
    : scopedSnapshots(records, 'mainline').length;
  const legacyRuns = (records.snapshots ?? []).filter(s => (!repository || sameRepository(s.catalog.repository,repository)) &&
    ['experiment', 'legacy'].includes(roundKind(s))).length;
  return {
    mainline: mainlineCount,
    developing: devGroups.length + reviewGroups.length,
    localMainline: localRows.filter(r => r.observedAt).length,
    history: histGroups.length + legacyRuns,
  };
}

function activeViewMode() {
  const explicit = params.get('view');
  if (['mainline', 'developing', 'local-mainline', 'history'].includes(explicit)) return explicit;
  if (params.has('ticket') || params.has('workTask') || params.has('branch')) return 'developing';
  const kind = params.get('kind');
  if (kind === 'experiment' || kind === 'legacy' || kind === 'all') return 'history';
  return 'mainline';
}

function resolveIssueContext(repository, activeRun) {
  const devGroups = tracking.developingByRepo.get(repository)?.groups ?? [];
  const reviewGroups = tracking.pendingReviewByRepo.get(repository) ?? [];
  const histGroups = tracking.historyByRepo.get(repository) ?? [];
  const allGroups = [...devGroups, ...reviewGroups, ...histGroups];
  // A URL may carry a stale ticket across history navigation. Select the
  // owner of the pinned report before consulting any URL hints.
  if (activeRun) {
    const kind = roundKind(activeRun);
    if (!['pr', 'development'].includes(kind)) return null;
    const orphan = allGroups.flatMap(group => group.items.filter(item => !item.task &&
      item.candidate?.unverifiedSnapshots?.some(s => s.snapshot === activeRun)).map(item => ({group,item})))[0];
    const owners = allGroups.flatMap(group => group.items
      .filter(item => item.task && item.candidate?.snapshots?.some(s => s.snapshot === activeRun))
      .map(item => ({group, item})));
    if (owners.length === 1 && (!orphan || owners[0].item.task.runId === params.get('workTask'))) return owners[0];
    if (kind === 'pr' && !owners.length && params.has('workTask')) {
      // An explicit task can provide context for its own unpinned PR, never provenance.
      const hints = allGroups.flatMap(group => group.items.filter(item =>
        item.task?.runId === params.get('workTask') && item.task.linkStatus === 'verified' &&
        (!params.has('ticket') || String(group.issue) === params.get('ticket')) &&
        (!params.has('branch') || item.branch === params.get('branch')) &&
        item.candidate?.unverifiedSnapshots?.some(s => s.snapshot === activeRun && s.linkKind === 'project-pr'))
        .map(item => ({group,item})));
      if (hints.length === 1) return hints[0];
    }
    return orphan ?? null;
  }
  const ticketRaw = params.get('ticket');
  const ticketNum = ticketRaw && /^[1-9]\d*$/.test(ticketRaw) ? Number(ticketRaw) : null;
  const taskParam = params.get('workTask');
  const branchParam = params.get('branch');

  let group = null;
  let item = null;
  if (taskParam) {
    group = allGroups.find(g => (ticketNum === null || g.issue === ticketNum) &&
      g.items.some(i => i.task?.runId === taskParam)) ?? null;
    if (!group) return null;
  } else if (ticketNum !== null) {
    const groups = allGroups.filter(g => g.issue === ticketNum);
    if (!groups.length) return null;
    const items = groups.flatMap(g => g.items);
    group = {...groups[0], items, primary: items.length === 1 ? items[0] : null};
  }
  if (branchParam) {
    const matches = (group ? [group] : allGroups).flatMap(g => g.items.filter(i =>
      i.branch === branchParam && (taskParam ? i.task?.runId === taskParam : !i.task))
      .map(item => ({group:g,item})));
    return matches.length === 1 ? matches[0] : null;
  }
  if (group) item = taskParam ? group.items.find(i => i.task?.runId === taskParam) : group.primary;
  return group ? {group, item} : null;
}

function overview() {
  const viewMode = activeViewMode();
  const modeBar = viewModeBar(viewMode, overviewCounts()) + freshnessBanner(tracking.freshness, {offline: Boolean(offline)});
  if (viewMode === 'developing') {
    return modeBar +
      developingView(tracking, {links: hostLinks, offline: Boolean(offline)}) +
      postMergeReviewPanel(tracking, {links: hostLinks, offline: Boolean(offline)});
  }
  if (viewMode === 'local-mainline') {
    return modeBar + localMainlinePanel(tracking);
  }
  if (viewMode === 'history' && params.get('view') === 'history') {
    return modeBar + historyIssuesPanel(tracking, {records, links: hostLinks, offline: Boolean(offline)});
  }
  const kind = selection.kind;
  const portfolio = qualityPortfolio(records,kind);
  if (kind === 'mainline') {
    const seen = new Set([
      ...portfolio.projects.map(p => p.snapshot.catalog.repository.toLowerCase()),
      ...portfolio.missing.map(m => m.repository.toLowerCase()),
    ]);
    for (const p of records.work?.projects ?? []) {
      if (!p?.repository || (p.state && p.state !== 'active') || p.repository.startsWith('local/')) continue;
      const key = p.repository.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      portfolio.missing.push({
        repository: p.repository,
        status: 'unverified',
        mainline: null,
        counts: {mainline: 0, development: 0, pr: 0, experiment: 0, legacy: 0},
      });
    }
  }
  for (const project of portfolio.projects) {
    project.business = businessSummary(project.snapshot,records);
    if (kind==='mainline') project.remediation=remediationSummary(project.snapshot,project.audit,records.remediation);
    project.roundLabel = roundName(project.snapshot);
  }
  const reviewShortcut = kind === 'mainline' && tracking.triage.pendingReviews.length
    ? postMergeReviewPanel(tracking, {links: hostLinks, offline: Boolean(offline)}) : '';
  return modeBar +
    (kind === 'mainline' ? triagePanel(tracking, params.get('triage') ?? '') : '') +
    overviewPanel({...portfolio,kind,labels:roundLabels,capacity:records.capacity,monitor:records.monitor,service:records.service,offline:Boolean(offline),changed:records.changed}) +
    reviewShortcut;
}

function roundControls(repos) {
  const {kind,counts,filtered} = selection;
  const projects = repos.map(name => {
    const title = records.snapshots.find(r => sameRepository(r.catalog.repository,name))?.catalog.title;
    return [name, title ? title + ' · ' + name : name];
  });
  const options = filtered.map(run => [run.runId,kind === 'all' ? roundDescription(run) : runLabel(run)]);
  if (!current) options.unshift(['',filtered.length ? '请手动选择历史轮次' : '暂无对应轮次']);
  return '<div class="controls round-controls">' + select('repo','项目',projects,repo) +
    roundSelect(roundLabels,kind,counts) + select('run','查看轮次',options,current?.runId ?? '') + '</div>';
}

function roundContext() {
  const {mainline,reference,alternatives} = selection;
  const isReference = current === reference;
  const label = isReference ? '远程主线基准' : roundKind(current) === 'mainline' ?
    '历史主线 · 仅供对照' : roundName(current) + ' · 仅供对照';
  const branch = current.round?.branch;
  const evidence = deliveryFor(current,records);
  const proof = evidence?.source === 'pinned' ?
    [['交付来源','已核对报告摘要 · 仅用于追溯'],['交付事件',evidence.pr ? 'PR #'+evidence.pr : '合并队列'],
     ['CI 运行号',evidence.runId],['尝试次数',String(evidence.attempt)],['候选提交',evidence.headSha],
     ['目标基点',evidence.baseSha],['实测提交',evidence.testedSha],['运行环境',current.runtime],
     ['清单摘要',current.catalogDigest],['报告摘要',evidence.artifactDigest]] :
    evidence ? [['交付来源','项目自报 · 尚未核对交付原件']] : [];
  const context = [['轮次类别',roundName(current)],['运行号',current.runId],['受测提交',current.headSha],
    ['采集开始',when(current.startedAt)],...(branch ? [['检出分支',branch]] : []),
    ...(current.ci ? [['CI 触发',current.ci.trigger]] : []),...proof,
    ...(mainline?.headSha ? [['主线提交',mainline.headSha]] : [])];
  const compare = !isReference && reference && alternatives.includes(reference) && prior !== reference ?
    button('base',reference.runId,'与主线对比','toggle') : '';
  const back = isReference ? '' : button('kind','mainline',reference ? '查看主线基准' : '查看主线状态');
  const tested = isReference ? '' : esc([branch,short(current.headSha)].filter(Boolean).join(' · ')) + '　';
  const remote = mainline ? (isReference ? '' : '主线 ') + mainlineNote(mainline) :
    repo.startsWith('local/') ? '本地项目' : '尚未核对远程主线';
  return '<div class="topline round-context"><details><summary>' +
    badge(label,isReference ? 'good' : 'blue') + ' ' + tested + remote +
    '</summary>' + fields(context) + '</details><div class="flex">' + compare + back + '</div></div>';
}

function plan() {
  const draft = params.has('issue') ? remediationDraft(current,prior,params.get('issue')) : null;
  return (params.has('issue') ? draftPanel(draft) : '') + registrationPanel(registrationPlan(current,prior),params,draft);
}

function download(kind,documentData,markdown=false) {
  if (!documentData) return;
  const blob = new Blob([(markdown ? documentData : JSON.stringify(documentData,null,2))+'\n'],
    {type:markdown?'text/markdown;charset=utf-8':'application/json'});
  const link = document.createElement('a');
  link.download = 'quality-' + kind + '-' + current.runId + (markdown?'.md':'.json');
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href),1000);
}

function audit() {
  return auditPanel(auditProject(current, prior), params, prior);
}

function remediation() {
  return postMergeReviewPanel(tracking, {repository: repo, links: hostLinks, offline: Boolean(offline)}) +
    remediationPanel(remediationBoard(records,repo),params,{
      historical:Boolean(current && current!==selection.reference),offline:Boolean(offline),boardPath,
    });
}

function services() {
  const {assemblies} = auditProject(current, prior);
  return servicesPanel(current.catalog, assemblies, params.get('contract'), regressionAdvice);
}

// Drop the old query selector on a deliberate project change. Leaving it in
// the address would make a legitimate switch look like a conflicting link.
function clearLegacyRepository() {
  if (!new URLSearchParams(location.search).has('repository')) return;
  const url = new URL(location.href);
  url.searchParams.delete('repository');
  window.history.replaceState(null,'',url);
}

function render() {
  if (!records) return;
  if (dialog.open) dialog.close();
  params = new URLSearchParams(location.hash.slice(1));
  tracking = issueTrackingPortfolio(records);
  activeIssueContext = null;
  const repos = allRepositories(records);
  const messages = [];
  const noteIssues = issues => {
    if (issues.length) messages.push(issues.length + ' 份记录未加载，请核对格式、大小和重复的运行号。');
  };
  const renderNotices = () => notices.innerHTML = messages.map(text => '<div class="note warn">' + esc(text) + '</div>').join('');
  const stamp = offline && records.generatedAt ? ' · 离线快照 ' + when(records.generatedAt)
    : records.work?.checkedAt ? ' · 任务同步 ' + when(records.work.checkedAt) : '';
  scope.textContent = (offline ? '离线快照' : '本地只读') + ' · ' + repos.length + ' 个项目 · ' +
    records.snapshots.length + ' 个轮次' + stamp;
  const legacy = new URLSearchParams(location.search).getAll('repository');
  const projects = params.getAll('repo');
  if (legacy.length > 1 || projects.length > 1 ||
      (legacy.length && projects.length && !sameRepository(legacy[0],projects[0]))) {
    current = null;
    renderNotices();
    panel.innerHTML = empty('链接中的项目参数重复或冲突，请重新选择。') + button('reset','','返回质量总览');
    return;
  }
  const requestedRepo = projects[0] ?? legacy[0] ?? null;
  const target = repos.find(name => sameRepository(name,requestedRepo)) ?? requestedRepo;
  const linked = target == null && params.has('run') ?
    records.snapshots.filter(row => row.runId === params.get('run')) : [];
  if (!repos.length || (target != null && !repos.includes(target)) || linked.length > 1) {
    noteIssues(target == null ? records.issues : recordIssues(records,target));
    renderNotices();
    current = null;
    const reason = linked.length > 1 ? '多个项目使用相同运行号，请先指定项目。' :
      messages.length ? messages.join(' ') + '当前无法确认所选项目或轮次的采集情况。' :
      target != null ? '尚未接入测试中心或没有可用快照。请先在项目内确认质量清单，再导入首轮回执。' :
      '还没有测试快照。请先使用 scripts/quality/center.mjs 导入本地报告。';
    panel.innerHTML = (!target && !repos.length ? freshnessBanner(tracking.freshness, {offline: Boolean(offline)}) + capacityNotice(records.capacity)+servicePanel(records.service,Boolean(offline),records.changed)+monitorPanel(records.monitor,new Set(),Boolean(records.service)) : '') + empty((target ? target + ' · ' : '') + reason) + '<div class="flex">' +
      (repos.length ? button('reset','','返回质量总览') : '') + (target ? governanceLink(target,governancePath) : '') + '</div>';
    return;
  }
  const requested = Object.hasOwn(tabs, params.get('tab')) ? params.get('tab') : null;
  const defaultProject = !target && !params.has('run') && requested && requested !== 'overview' ?
    scopedSnapshots(records,params.get('kind') ?? 'mainline')[0]?.catalog.repository : undefined;
  repo = target ?? linked[0]?.catalog.repository ?? defaultProject ?? repos[0];
  const viewMode = activeViewMode();
  const explicitIssue = params.has('ticket') || params.has('workTask') || params.has('branch');
  // When entering from an Issue without an explicit runId, auto-locate the latest trusted run for that candidate.
  let effectiveParams = params;
  if (explicitIssue && !params.has('run') && viewMode === 'developing' && params.get('kind') !== 'mainline') {
    const provisional = resolveIssueContext(repo, null);
    const defaultRun = defaultCandidateReport(provisional?.item);
    if (defaultRun) {
      // Preserve the unique task selected by the ticket link when opening its self-reported PR.
      if (provisional.item.task && !params.has('workTask')) params.set('workTask', provisional.item.task.runId);
      effectiveParams = new URLSearchParams(params);
      effectiveParams.set('run', defaultRun.runId);
      effectiveParams.set('kind', roundKind(defaultRun));
    } else {
      current = prior = selection = null;
      isOverview = false;
      noteIssues(recordIssues(records, repo));
      activeIssueContext = provisional;
      const message = provisional && !provisional.item ? '该工单有多个任务，请先选择分支或任务。' : provisional?.item?.task?.ciFailure ? '暂无对应失败报告。' + provisional.item.candidate.matchNote : provisional ? '暂无测试，请等待该任务的测试报告。' : '未找到匹配的任务，请核对工单与任务编号。';
      panel.innerHTML = navigation(requested ?? 'business') +
        viewModeBar(viewMode, overviewCounts(repo)) + freshnessBanner(dataFreshness(records, repo), {offline: Boolean(offline)}) +
        (provisional ? issueContextBar({repository: repo, group: provisional.group,
          selectedItem: provisional.item, current, records, links: hostLinks, offline: Boolean(offline)}) : '') +
        empty(message) + button('viewMode', 'developing', '返回开发中');
      renderNotices();
      return;
    }
  }
  selection = selectQualityRuns(records,repo,effectiveParams);
  ({filtered:runs,current,prior} = selection);
  const {alternatives,invalidBase,status} = selection;
  if (invalidBase) messages.push('对照轮次须早于本轮且属于同一仓库。链接中的对照不可用，已取消对比。');
  isOverview = status !== 'invalid' && (requested === 'overview' || (!requested && !target && !params.has('run')));
  noteIssues(isOverview ? records.issues : recordIssues(records,repo));
  if (isOverview) {
    renderNotices();
    panel.innerHTML = navigation('overview') + overview();
    return;
  }

  activeIssueContext = current ? resolveIssueContext(repo, current) : null;
  const controls = roundControls(repos);
  const repoModeBar = viewModeBar(viewMode, overviewCounts(repo)) + freshnessBanner(dataFreshness(records, repo), {offline: Boolean(offline)});
  const issueBanner = activeIssueContext
    ? issueContextBar({
        repository: repo,
        group: activeIssueContext.group,
        selectedItem: activeIssueContext.item,
        current,
        records,
        links: hostLinks,
        offline: Boolean(offline),
      })
    : '';

  // Project-level developing / local-mainline / history top-mode views when not inspecting a specific snapshot.
  const explicitModePage = (viewMode === 'local-mainline') ||
    (viewMode === 'history' && params.get('view') === 'history' && !params.has('run')) ||
    (viewMode === 'developing' && params.get('view') === 'developing' && !explicitIssue && !params.has('run'));
  if (explicitModePage) {
    renderNotices();
    const tab = requested && requested !== 'overview' ? requested : 'business';
    let body = '';
    if (viewMode === 'local-mainline') body = localMainlinePanel(tracking, {repository: repo});
    else if (viewMode === 'history') body = historyIssuesPanel(tracking, {repository: repo, records, links: hostLinks, offline: Boolean(offline)});
    else body = developingView(tracking, {repository: repo, links: hostLinks, offline: Boolean(offline)}) +
      postMergeReviewPanel(tracking, {repository: repo, links: hostLinks, offline: Boolean(offline)});
    panel.innerHTML = navigation(tab) + repoModeBar + controls + issueBanner + body + governanceLink(repo, governancePath);
    return;
  }

  if (!current) {
    renderNotices();
    const tab = requested && requested !== 'overview' ? requested : 'business';
    const trials = status !== 'invalid' && records.experiments?.some(row => sameRepository(row.repository,repo));
    const trialReports = !trials ? '' : tab === 'baseline' ? baseline() :
      '<p>' + button('tab','baseline','查看独立保护基线试验 →') + '</p>';
    panel.innerHTML = navigation(tab) + repoModeBar + controls + issueBanner + missingRound(repo,selection,roundLabels) +
      governanceLink(repo,governancePath) + trialReports +
      (tab==='remediation' && status!=='invalid' ? remediation() : '');
    return;
  }
  const isCandidateRound = ['development', 'pr'].includes(roundKind(current)) || Boolean(activeIssueContext);
  const manualBase = Boolean(params.get('base') && prior && !invalidBase);
  const comparisonDisabled = params.has('base') && !manualBase;
  const diff = isCandidateRound && !comparisonDisabled
    ? candidateDiff(current, records, {baseRun: manualBase ? prior : null}) : null;
  if (diff) prior = diff.baseline;
  protection = !requested || requested === 'business' || params.has('case') ?
    businessProtection(current,records.businessBaselines ?? [],prior,{shadows:records.shadows,verifiedReference:selection.reference}) : null;
  const tab = requested ?? (protection.baseline || new URLSearchParams(location.search).has('repository') ? 'business' : 'tree');
  const historical = roundKind(current) === 'mainline' ? current !== selection.reference : current !== runs[0];
  const business = () => ruleLinksPanel(protection,selectedRuleLinks(records,protection),params,governancePath) +
    businessPanel(protection,current.catalog,params,historical,records.assessments);
  view = projectSnapshot(current, prior);
  for (const item of current.unresolvedDependencies ?? []) {
    messages.push('依赖映射待复核，未在 ' + item.source + ' 找到 ' + item.name + ' 的声明。');
  }
  if (current.dirty || current.checkoutChanged) messages.push('采集时工作树有改动或版本发生变化。源码链接仅供定位。');
  if (view.failedFiles.length) messages.push('运行器报告失败　' + view.failedFiles.join('、'));
  if (params.get('case') && !view.cases.some(c => c.id === params.get('case'))) messages.push('本轮找不到链接中的用例。');
  renderNotices();
  const count = type => view.changes?.filter(row => row.kind === 'cases' && row.change === type).length;
  const passed = view.cases.filter(row => row.status === 'pass' && !row.fileFailed).length;
  const mapped = view.components.filter(c => c.cases.length).length;
  const labels = alternatives.map(row => [row.runId,roundDescription(row)]);
  const cards = stat('登记用例', view.cases.length, prior ? '新增 ' + count('added') + ' · 删除 ' +
    count('removed') + ' · 迁移 ' + count('moved') + ' · 修改 ' + count('modified') : '暂无对照轮次') +
    stat('本轮通过', passed + ' / ' + view.cases.length, '未通过或未取证 ' + (view.cases.length - passed) + ' 条') +
    stat('登记行为', view.behaviors.length, '未映射用例 ' + view.unmapped.length + ' 项') +
    stat('已关联用例的组件', mapped + ' / ' + view.components.length, '关联接口 ' + interfaceIds().size + ' 个');
  const compare = prior ? '对照 ' + roundName(prior) + ' · ' + short(prior.headSha) + ' · ' + prior.runId.slice(0,6) : '未选对照';
  const diffHtml = diff
    ? candidateDiffPanel(diff, {
        alternatives,
        selectedBaseId: prior?.runId ?? '',
        isManual: manualBase,
      })
    : isCandidateRound ? button('defaultBase', '', '恢复默认与主线对比', 'link') : '';
  const summary = repoModeBar + controls + issueBanner + roundContext() + diffHtml +
    '<div class="topline scope-options"><details><summary>' + esc(compare) +
    ' · 调整对照与查看统计</summary>' +
    select('base','仅可选择同仓更早轮次',[['',prior && !alternatives.includes(prior) ? '默认对照远程主线' : '不对比'],...labels],prior?.runId ?? '') +
    '<div class="summary">' + cards + '</div></details>' + governanceLink(repo,governancePath) + '</div>';
  panel.innerHTML = navigation(tab) + summary +
    ({business, tree, audit, plan, remediation, features, components, services, dependencies, history, baseline})[tab]() +
    '<p class="foot">仅展示登记样本。用例总数按项目内稳定 ID 去重。未映射不代表没有测试，结果不用于批准合并。</p>';
  const choice = panel.querySelector('.tree-scroll [aria-current]');
  const scroll = choice?.closest('.tree-scroll');
  if (scroll) {
    const delta = choice.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    if (delta + choice.offsetHeight > scroll.clientHeight) scroll.scrollTop = delta - scroll.clientHeight / 3;
  }
  if (params.get('case')) showCase(params.get('case'),protection.defects);
}

function navigate(changes, clear = [], replace = false) {
  if (changes.repo) clearLegacyRepository();
  const next = new URLSearchParams(params);
  if (current && !isOverview) {
    next.set('kind',selection.kind);
    next.set('repo', repo);
    next.set('run', current.runId);
    if (params.has('base')) next.set('base', params.get('base'));
  }
  const changedRepo = changes.repo && !sameRepository(changes.repo,repo);
  const changedRun = changes.run && changes.run !== current?.runId;
  if (changedRepo || changedRun || (changes.kind && changes.kind !== selection?.kind)) {
    const sameTask = !changedRepo && changes.run && activeIssueContext?.item?.candidate?.snapshots
      ?.some(s => s.snapshot.runId === changes.run);
    if (!sameTask) for (const key of issueParams) next.delete(key);
    if (changes.run && !changes.kind && (changedRepo || changedRun)) {
      const target = records.snapshots.find(s => sameRepository(s.catalog.repository,changes.repo ?? repo) && s.runId === changes.run);
      if (target && (changedRepo || selection?.kind !== 'all')) next.set('kind', roundKind(target));
    }
  }
  for (const name of clear) next.delete(name);
  for (const [key, value] of Object.entries(changes)) {
    if (value == null) next.delete(key);
    else next.set(key, value);
  }
  if (replace) {
    historyReplace(next);
    render();
  } else {
    if ((changes.tab && changes.tab !== params.get('tab')) || changes.repo || changes.run || changes.kind || changes.view) window.scrollTo(0,0);
    location.hash = next.toString();
  }
}
function historyReplace(next) {
  window.history.replaceState(null, '', '#' + next.toString());
}
const issueParams = ['ticket', 'workTask', 'branch', 'view', 'triage'];
const filters = ['route','taskGroup','taskView','task','rule','mapping','issue','fromAudit','auditQuery','businessFilter','businessDefect','group','page','node', 'tree', 'component','variant','level','q','change','dep','shared','axis','cell','interfaceGroup','case','category','finding','contract'];
function change(key, value) {
  if (key === 'repo') navigate({repo:value,kind:'mainline'}, ['run','base',...issueParams,...filters]);
  else if (key === 'kind') navigate({kind:value}, ['run','base',...issueParams,...filters]);
  else if (key === 'candidateBase') navigate(value ? {base:value} : {}, ['base']);
  else if (key === 'businessDefect') {
    const scroll = ()=>panel.querySelector('.business-list')?.scrollIntoView();
    const from = location.hash;
    navigate(value ? {tab:'business',businessDefect:value} : {tab:'business'},filters);
    if (from === location.hash) scroll();
    else window.addEventListener('hashchange',scroll,{once:true});
  }
  else if (key === 'run') navigate(value ? {run:value} : {}, ['run','base', ...filters]);
  else if (key === 'route') navigate({route:value},['taskGroup']);
  else if (key === 'group') navigate({group:value},['q','page','case']);
  else if (key === 'page') {
    window.addEventListener('hashchange', () => panel.querySelector('.registration-list')?.scrollIntoView(), {once:true});
    navigate({page:value},['case']);
  }
  else if (key === 'axis' || key === 'component' || key === 'interfaceGroup') navigate({[key]: value}, ['cell','interfaceGroup']);
  else navigate({[key]: value}, key === 'shared' ? ['dep'] : []);
}

panel.addEventListener('change', event => {
  if (event.target.dataset.monitorFilter!==undefined) {
    const value=event.target.value;
    for (const item of panel.querySelectorAll('.monitor-project')) {
      item.hidden=value==='changed' ? item.dataset.changed!=='true' : value==='pending' && item.dataset.state==='ready';
    }
    panel.querySelector('[data-monitor-empty]').hidden=Boolean(panel.querySelector('.monitor-project:not([hidden])'));
    return;
  }
  if (event.target.dataset.key) change(event.target.dataset.key, event.target.value);
});
panel.addEventListener('input', event => {
  if (event.target.dataset.taskIssue!==undefined) {
    const id=panel.querySelector('[data-action=saveTask]').dataset.value;
    panel.querySelector('[data-issue-preview]').textContent=previewCommand(repo,id,event.target.value.trim())||
      '输入有效工单号后生成预览命令';
    return;
  }
  if (event.target.type !== 'search' || event.isComposing) return;
  const {value, selectionStart} = event.target;
  navigate({q: value}, ['dep', 'node','page','taskGroup'], true);
  const input = panel.querySelector('input[type=search]');
  input.focus({preventScroll:true});
  input.setSelectionRange(selectionStart, selectionStart);
});
document.querySelector('#quality').addEventListener('click', event => {
  const el = event.target.closest('button[data-action]');
  if (!el) return;
  const {action, value} = el.dataset;
  if (action === 'close') dialog.close();
  else if (action === 'reloadRecords' && !reload.disabled) loadRecords();
  else if (action === 'viewMode') {
    if (isOverview) {
      navigate(value === 'mainline' ? {tab: 'overview', kind: 'mainline'} : {tab: 'overview', view: value},
        ['kind', 'run', 'base', ...issueParams, ...filters]);
    } else if (value === 'mainline') {
      navigate({repo, kind: 'mainline'}, ['run', 'base', ...issueParams, ...filters]);
    } else {
      navigate({repo, view: value}, ['run', 'base', 'kind', ...issueParams, ...filters]);
    }
  }
  else if (action === 'triage') {
    navigate(value ? {tab: 'overview', triage: value} : {tab: 'overview'}, ['triage'], true);
  }
  else if (action === 'openIssue' || action === 'openIssueCase' || action === 'openIssueComponent') {
    const payload = JSON.parse(value);
    const snap = payload.run && records.snapshots.find(s => sameRepository(s.catalog.repository,payload.repo) && s.runId === payload.run);
    const next = {
      repo: payload.repo,
      view: 'developing',
      tab: payload.tab ?? (action === 'openIssueCase' ? 'features' : action === 'openIssueComponent' ? 'components' : 'business'),
      ...(payload.ticket != null && {ticket: String(payload.ticket)}),
      ...(payload.workTask && {workTask: payload.workTask}),
      ...(payload.branch && {branch: payload.branch}),
      ...(snap && {run: snap.runId, kind: roundKind(snap)}),
      ...(payload.caseId && {case: payload.caseId}),
      ...(payload.component && {component: payload.component}),
    };
    navigate(next, ['run', 'base', 'kind', ...issueParams, ...filters]);
  }
  else if (action === 'openReviewRepo') {
    const payload = JSON.parse(value);
    navigate({repo: payload.repo, tab: 'remediation', view: 'mainline', kind: 'mainline', ...(payload.ticket != null && {ticket: String(payload.ticket)})},
      ['run', 'base', ...issueParams, ...filters]);
  }
  else if (action === 'clearIssueContext') {
    navigate({repo, kind: 'mainline'}, ['run', 'base', ...issueParams, ...filters]);
  }
  else if (action === 'defaultBase') {
    navigate({}, ['base']);
  }
  else if (action === 'legacyKind') {
    const [targetRepo, targetKind] = JSON.parse(value);
    if (targetRepo) navigate({repo: targetRepo, kind: targetKind, tab: 'history'}, ['run', 'base', ...issueParams, ...filters]);
    else navigate({tab: 'overview', kind: targetKind}, ['run', 'base', ...issueParams, ...filters]);
  }
  else if (action === 'openRunHistory') {
    const [targetRepo, targetRun] = JSON.parse(value);
    const snap = records.snapshots.find(s => sameRepository(s.catalog.repository,targetRepo) && s.runId === targetRun);
    navigate({repo: targetRepo, run: targetRun, ...(snap && {kind: roundKind(snap)}), tab: 'history'}, ['base', ...issueParams, ...filters]);
  }
  else if (action === 'defectList') {
    navigate({tab:'business'},filters,true);
    panel.querySelector('.defect-list')?.scrollIntoView();
  }
  else if (action === 'exportPlan') download('plan',registrationPlan(current,prior));
  else if (action === 'exportDraft') download('remediation',remediationDraft(current,prior,params.get('issue')));
  else if (action==='taskView') navigate({taskView:value},filters);
  else if (action==='taskGroup') {
    navigate({taskGroup:value},[],true);
    const detail=panel.querySelector('.task-detail');
    detail?.focus({preventScroll:true});
    if (window.innerWidth<=850) detail?.scrollIntoView({block:'start'});
  }
  else if (action==='taskLatest') navigate({repo,tab:'remediation',kind:'mainline'},['run','base',...issueParams,...filters]);
  else if (action==='taskFinding') {
    const group=remediationBoard(records,repo).groups.find(g=>g.findings.some(f=>f.id===value));
    navigate({tab:'remediation',taskGroup:group?.id??value},filters);
  }
  else if (action==='taskProgress' || action==='taskAcceptance') {
    navigate({taskView:action==='taskProgress'?'progress':'acceptance',task:value},filters);
  }
  else if (action==='allTasks') navigate({},['task','q']);
  else if (action==='taskOrigin') {
    const [id,groupId,sourceRunId]=JSON.parse(value);
    navigate({repo,kind:'mainline',run:id,tab:'audit',q:groupId,...(sourceRunId!==id?{base:sourceRunId}:{})},['base',...filters]);
  }
  else if ((action==='saveTask'||action==='saveIssue') && current && current===selection.reference) {
    const draft=taskDraft(remediationBoard(records,repo),value);
    if (action==='saveTask') download('task',draft);
    else if (draft?.canDeliver) download('issue',draft.issueBody,true);
  }
  else if (action === 'exportRuleRetest') download('rule-retest',ruleRetest(protection,selectedRuleLinks(records,protection),params));
  else if (action === 'clearRule') navigate({},['rule','mapping']);
  else if (action === 'exportRetest') download('retest',businessRetest(protection,current.catalog,params));
  else if (action === 'reset' || (action === 'tab' && value === 'overview')) {
    clearLegacyRepository();
    const first = scopedSnapshots(records)[0]?.catalog.repository ??
      records.snapshots[0]?.catalog.repository ?? records.mainlines?.[0]?.repository ?? allRepositories(records)[0];
    location.hash = new URLSearchParams({tab:'overview',...(first && {repo:action === 'reset' ? first : repo})});
  }
  else if (action === 'latest') navigate({repo,tab:'business',kind:'mainline'},['run','base',...filters]);
  else if (action === 'roundHistory') {
    const run = selectQualityRuns(records,value).filtered[0];
    if (run) navigate({repo:value,kind:'mainline',run:run.runId,tab:'business'},['base',...filters]);
  }
  else if (action === 'roundProject') {
    const [repository,kind] = JSON.parse(value);
    navigate({repo:repository,kind,tab:'business'},['run','base',...issueParams,...filters]);
  }
  else if (current && (action === 'planFinding' || (action === 'tab' && value === 'plan' && params.get('tab') === 'audit'))) {
    const issue = action === 'planFinding' ? value : panel.querySelector('[data-action=planFinding]')?.dataset.value;
    const draft = issue && remediationDraft(current,prior,issue);
    const next = {tab:'plan',fromAudit:'1'};
    if (params.has('q')) next.auditQuery = params.get('q');
    if (draft) {
      next.issue = issue;
      if (draft.registration.group) next.group = draft.registration.group;
      if (draft.registration.query) next.q = draft.registration.query;
    } else if (params.has('category')) next.group = params.get('category');
    navigate(next,['q','page','group','issue']);
  }
  else if (action === 'backToAudit' || (action === 'tab' && value === 'audit' && params.has('fromAudit'))) {
    const next = {tab:'audit'};
    if (params.has('auditQuery')) next.q = params.get('auditQuery');
    const issue = params.get('issue');
    if (issue) window.addEventListener('hashchange',() => {
      panel.querySelector('[data-finding="' + CSS.escape(issue) + '"]')?.scrollIntoView({block:'center'});
    },{once:true});
    navigate(next,['q','group','page','issue','auditQuery','fromAudit']);
  }
  else if (action === 'tab') navigate({tab: value}, filters);
  else if (action === 'contract') navigate({tab:'services', contract:value}, filters);
  else if (['portfolioRun','portfolioCase','portfolioPlan','portfolioBusiness','portfolioTasks'].includes(action)) {
    const [repo, run, id] = JSON.parse(value);
    const snap = records.snapshots.find(s => sameRepository(s.catalog.repository,repo) && s.runId === run);
    const tab = {portfolioRun:'audit',portfolioCase:'features',portfolioPlan:'plan',portfolioBusiness:'business',portfolioTasks:'remediation'}[action];
    navigate({repo, run, ...(snap && {kind: roundKind(snap)}), tab, ...(id ? {case:id} : {})}, ['base', 'kind', ...issueParams, ...filters]);
  } else if (action === 'disclosure') {
    el.setAttribute('aria-expanded', String(el.getAttribute('aria-expanded') !== 'true'));
  } else if (action === 'treeRun') {
    const [run, component] = JSON.parse(value);
    navigate({run, tab:'tree', tree:'component', node:JSON.stringify([component])}, ['base', ...filters]);
  } else if (action === 'tree') navigate({tab:'tree', tree:value}, filters);
  else if (action === 'treeCase') navigate({case:value});
  else if (action === 'treeRef') navigate({tab:'tree', tree:'dependency', node:JSON.stringify([value])}, filters);
  else if (action === 'treeComponent') navigate({tab:'tree', tree:'component', node:JSON.stringify([value])}, filters);
  else if (action === 'node' && el.dataset.repo && !sameRepository(el.dataset.repo,repo)) {
    navigate({repo:el.dataset.repo, run:el.dataset.run, tab:'tree', tree:'dependency', node:value}, ['base', ...filters]);
  } else if (action === 'node' && el.closest('.tree-inspector')) navigate({node:value}, ['q']);
  else if (action === 'impact') navigate({tab: 'dependencies', dep: value}, filters);
  else if (action === 'featureOf') navigate({tab:'features', component:value}, filters);
  else if (action === 'matrixBehavior') navigate({tab:'tree', tree:'feature', node:value}, filters);
  else if (action === 'matrixMissing') navigate({component:value, axis:'variant', cell:'unmapped'}, filters);
  else if (action === 'matrixCell') {
    const [component, cell] = JSON.parse(value);
    navigate({component, cell}, ['q','case','interfaceGroup']);
  } else if (action === 'component') navigate({tab:'components', component:value}, ['q','case','variant','level','cell','interfaceGroup']);
  else if (action === 'consumer') {
    const [repo, run, component] = JSON.parse(value);
    navigate({repo, run, component, tab:'components'}, ['base', ...issueParams, ...filters]);
  } else change(action, value);
});
dialog.addEventListener('close', () => {
  if (!dialog.open && params.has('case')) {
    params.delete('case');
    historyReplace(params);
  }
});
// A new run never silently replaces the evidence a user is reading. Poll only
// the bounded health snapshot and offer an explicit refresh for project data.
let checkingService=false;
async function updateService() {
  const node=panel.querySelector('[data-quality-service]');
  if (!node || document.hidden || checkingService || reload.disabled || !records) return;
  checkingService=true;
  let service,changed=records.changed;
  try {
    const r=await fetch('api/patrol',{cache:'no-store',signal:AbortSignal.timeout(8000)});
    if (!r.ok) throw new Error();
    const status=await r.json();
    service=status.service;
    changed=status.finishedAt!==records.monitor?.history?.[0]?.finishedAt ||
      status.attemptedAt!==records.monitor?.attempt?.attemptedAt;
  } catch {
    service={unreachable:true};
  } finally { checkingService=false; }
  if (!node.isConnected || reload.disabled || !records) return;
  if (JSON.stringify(service)===JSON.stringify(records.service) && Boolean(changed)===Boolean(records.changed)) return;
  Object.assign(records,{service,changed});
  const open=node.querySelector('details')?.open;
  const focus=node.contains(document.activeElement)?document.activeElement.localName:null;
  const wrapper=document.createElement('div');
  wrapper.innerHTML=servicePanel(service,false,changed);
  if (open) wrapper.querySelector('details')?.setAttribute('open','');
  node.replaceWith(wrapper.firstElementChild);
  if (focus) panel.querySelector('[data-quality-service] '+focus)?.focus({preventScroll:true});
}
if (!offline && document.visibilityState) {
  window.setInterval(updateService,10000);
  document.addEventListener('visibilitychange', updateService);
}

async function loadRecords() {
  reload.disabled = true;
  try {
    if (offline) records = JSON.parse(offline.textContent);
    else {
      const response = await fetch('api/records', {cache:'no-store'});
      if (!response.ok) throw new Error();
      records = await response.json();
    }
    render();
  } catch {
    records = null;
    scope.textContent = '读取失败';
    panel.innerHTML = empty('测试记录读取失败，请核对报告目录与格式。');
    notices.replaceChildren();
  } finally {
    reload.disabled = false;
  }
}
reload.hidden = !!offline;
reload.addEventListener('click', loadRecords);
window.addEventListener('hashchange', render);
loadRecords();
