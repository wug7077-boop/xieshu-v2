import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectArchitectureFacts,
  generateArchitectureHtml,
  verifyArchitectureModel,
} from '../scripts/generate-architecture-html.mjs';
import { auditHookClosure } from '../scripts/hook-closure.mjs';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const model = JSON.parse(readFileSync(path.join(rootDir, 'docs/explanation/design/architecture-model.json'), 'utf8'));

test('collectArchitectureFacts extracts exact real counts from current codebase', async () => {
  const facts = await collectArchitectureFacts(rootDir);

  assert.equal(facts.storage.registry.count, 50);
  assert.equal(facts.storage.registry.kernelCount, 7);
  assert.ok(facts.storage.registry.tables.includes('planning_publications'));
  assert.ok(facts.storage.registry.tables.includes('planning_publication_issues'));
  assert.ok(facts.storage.registry.tables.includes('code_governance_bindings'));
  assert.ok(facts.storage.registry.tables.includes('code_governance_waivers'));
  assert.ok(facts.storage.registry.tables.includes('runs'));
  assert.ok(facts.storage.registry.tables.includes('resource_locks'));
  assert.equal(facts.storage.writerClaims.count, 4);
  assert.ok(facts.storage.writerClaims.tables.includes('readonly_workspaces'));
  assert.equal(facts.storage.imConnector.count, 5);
  assert.equal(facts.storage.nativeTurns.count, 6);
  assert.ok(facts.storage.nativeTurns.tables.includes('native_launch_instances'));
  assert.equal(facts.refreshCadences.length, 3);
  assert.ok(facts.refreshCadences.every(item => item.verified));
  assert.ok(!facts.agents.acceptanceCapabilities.includes('code-write'));
  assert.ok(!facts.agents.acceptanceCapabilities.includes('writer-claim'));
  assert.ok(!facts.agents.acceptanceCapabilities.includes('pr-merge'));

  assert.equal(facts.packages.total, 20);
  assert.equal(facts.packages.dshBundles.length, 15);
  assert.equal(facts.packages.sharedLibraries.length, 5);
  assert.ok(facts.packages.sharedLibraries.some(pkg => pkg.name === '@xieshu-v2/quality-runtime'));
  assert.equal(facts.routes.length, 20);
  assert.ok(facts.routes.some(route => route.href === '/xieshu/quality/' && route.label === '测试中心'));
  assert.equal(facts.workbenchCommands.length, 5);

  assert.equal(facts.workflows.topLevel.length, 4);
  assert.equal(facts.workflows.helpers.length, 0);

  assert.deepEqual(
    facts.agents.managed.map(item => [item.id, item.supportsPreToolGuard, item.supportsObserverCli]),
    [
      ['claude', true, true],
      ['codex', true, true],
      ['antigravity', true, true],
    ],
  );

  const byEntry = new Map(facts.hooks.entries.map(item => [item.entry, item]));
  assert.equal(byEntry.get('bin/communication-hook.mjs')?.usesNetwork, true);
  for (const entry of [
    'bin/clarification-hook.mjs',
    'bin/pretool-guard-hook.mjs',
    'bin/stop-guard-hook.mjs',
    'src/agents/git-hook-check.mjs',
  ]) {
    assert.equal(byEntry.get(entry)?.usesNetwork, false, `${entry} must remain network-free`);
  }
  assert.equal(facts.hooks.gitHookZeroNpm, true);
});

test('verifyArchitectureModel catches dead paths, false edge claims, and unmapped engine files', async () => {
  const facts = await collectArchitectureFacts(rootDir);
  const clean = verifyArchitectureModel(model, facts, rootDir);
  assert.equal(clean.ok, true, clean.errors.join('\n'));
  assert.equal(Object.keys(clean.edgeEvidence).length, model.edges.length);

  const deadPathModel = structuredClone(model);
  deadPathModel.nodes[0].codePaths.push('src/does-not-exist.mjs');
  const deadResult = verifyArchitectureModel(deadPathModel, facts, rootDir);
  assert.equal(deadResult.ok, false);
  assert.match(deadResult.errors[0], /does-not-exist\.mjs/);

  const badEdgeModel = structuredClone(model);
  badEdgeModel.edges[0].evidence = { file: 'bin/xieshu.mjs', pattern: 'NON_EXISTENT_SYMBOL_XYZ' };
  const badEdgeResult = verifyArchitectureModel(badEdgeModel, facts, rootDir);
  assert.equal(badEdgeResult.ok, false);
  assert.match(badEdgeResult.errors[0], /证据模式未在/);

  const driftedFacts = structuredClone(facts);
  driftedFacts.workflows.files.push('src/control/orchestrator/flows/unregistered-flow.mjs');
  const unmappedResult = verifyArchitectureModel(model, driftedFacts, rootDir);
  assert.equal(unmappedResult.ok, false);
  assert.match(unmappedResult.errors[0], /unregistered-flow\.mjs/);
});

test('verifyArchitectureModel enforces control authority invariants, read-only acceptance, and mandatory critical evidence', async () => {
  const facts = await collectArchitectureFacts(rootDir);

  // 1) 错误 e1：把 e1 终点改指向观察者 agObs，或在 e1 混入英文/中文合并批准
  const e1ToObserver = structuredClone(model);
  e1ToObserver.edges.find(e => e.id === 'e1').to = 'agObs';
  assert.equal(verifyArchitectureModel(e1ToObserver, facts, rootDir).ok, false);

  for (const mixedLabel of ['启动工单 / delivery approve', '启动工单及合并批准']) {
    const e1MixedApprove = structuredClone(model);
    e1MixedApprove.edges.find(e => e.id === 'e1').lbl = mixedLabel;
    assert.equal(verifyArchitectureModel(e1MixedApprove, facts, rootDir).ok, false, mixedLabel);
  }

  // 2) 删除、反向、篡改机制或弱化/替换证据 e39 续办 Update
  const missingE39 = structuredClone(model);
  missingE39.edges = missingE39.edges.filter(e => e.id !== 'e39');
  assert.equal(verifyArchitectureModel(missingE39, facts, rootDir).ok, false);

  const reversedE39 = structuredClone(model);
  const e39 = reversedE39.edges.find(e => e.id === 'e39');
  [e39.from, e39.to] = [e39.to, e39.from];
  assert.equal(verifyArchitectureModel(reversedE39, facts, rootDir).ok, false);

  const activityE39 = structuredClone(model);
  activityE39.edges.find(e => e.id === 'e39').mechanism = 'activity';
  assert.equal(verifyArchitectureModel(activityE39, facts, rootDir).ok, false);

  const falseEvidenceE39 = structuredClone(model);
  falseEvidenceE39.edges.find(e => e.id === 'e39').evidence = { file: 'README.md', pattern: '协枢' };
  assert.equal(verifyArchitectureModel(falseEvidenceE39, facts, rootDir).ok, false);

  // 3) 错误 e18、e35 指向主库、e41 反向或声称可写入、e12 指向观察者
  const wrongE18 = structuredClone(model);
  const e18 = wrongE18.edges.find(e => e.id === 'e18');
  e18.from = 'wakegw';
  e18.to = 'orcaRun';
  assert.equal(verifyArchitectureModel(wrongE18, facts, rootDir).ok, false);

  const e35MainDb = structuredClone(model);
  e35MainDb.edges.find(e => e.id === 'e35').to = 'dbMain';
  assert.equal(verifyArchitectureModel(e35MainDb, facts, rootDir).ok, false);


  const e41Write = structuredClone(model);
  e41Write.edges.find(e => e.id === 'e41').lbl = '工作台可批准合并并写入编排库';
  assert.equal(verifyArchitectureModel(e41Write, facts, rootDir).ok, false);

  const retiredTemporalNode = structuredClone(model);
  retiredTemporalNode.nodes.find(n => n.id === 'kernel').id = 'temporal';
  assert.equal(verifyArchitectureModel(retiredTemporalNode, facts, rootDir).ok, false);

  const e12WrongTarget = structuredClone(model);
  e12WrongTarget.edges.find(e => e.id === 'e12').to = 'agObs';
  assert.equal(verifyArchitectureModel(e12WrongTarget, facts, rootDir).ok, false);

  // 4) 授予只读验收提交权（模型权限、能力集、可见边标签与节点副标题均拦截）
  const grantAcceptanceCommit = structuredClone(model);
  grantAcceptanceCommit.rolePermissions.acceptance.canCommitSha = true;
  assert.equal(verifyArchitectureModel(grantAcceptanceCommit, facts, rootDir).ok, false);

  const grantAcceptanceCap = structuredClone(facts);
  grantAcceptanceCap.agents.acceptanceCapabilities.push('code-write');
  assert.equal(verifyArchitectureModel(model, grantAcceptanceCap, rootDir).ok, false);

  const e11ReadOnlyCommit = structuredClone(model);
  e11ReadOnlyCommit.edges.find(e => e.id === 'e11').lbl = '实施、切片及只读验收均可提交完整 SHA';
  assert.equal(verifyArchitectureModel(e11ReadOnlyCommit, facts, rootDir).ok, false);

  const nodeReadOnlyCommit = structuredClone(model);
  nodeReadOnlyCommit.nodes.find(n => n.id === 'agImpl').sub2 = '只读验收可以提交完整 SHA';
  assert.equal(verifyArchitectureModel(nodeReadOnlyCommit, facts, rootDir).ok, false);

  // 5) 删除关键证据字段必须失败（不能跳过校验）
  for (const criticalId of ['e1', 'e11', 'e18', 'e28', 'e39', 'e44', 'e49']) {
    const droppedEvidence = structuredClone(model);
    delete droppedEvidence.edges.find(e => e.id === criticalId).evidence;
    const result = verifyArchitectureModel(droppedEvidence, facts, rootDir);
    assert.equal(result.ok, false, `deleting evidence on ${criticalId} must fail`);
    assert.match(result.errors.join('\n'), new RegExp(criticalId));
  }

  // 6) Workflow 外部调用边必须显式标注 mechanism='activity'，且 Hook 越界依赖必须被模型校验拒绝
  const directActivity = structuredClone(model);
  directActivity.edges.find(e => e.id === 'e12').mechanism = 'direct';
  assert.equal(verifyArchitectureModel(directActivity, facts, rootDir).ok, false);

  const violatedHookFacts = structuredClone(facts);
  violatedHookFacts.hooks.entries[1].violations = [{ from: 'bin/pretool-guard-hook.mjs', resolved: 'src/control/config-authority.mjs', chain: [] }];
  assert.equal(verifyArchitectureModel(model, violatedHookFacts, rootDir).ok, false);

  // 7) 共享 Hook 闭包遍历：未审 helper 不会截断真实实际可达统计与网络检测（含环防死循环）
  const rootHook = 'bin/pretool-guard-hook.mjs';
  const unreviewed = 'src/control/review-helper.mjs';
  const edge = (resolved, coreModule = false) => ({ resolved, coreModule, module: coreModule ? 'node:' + resolved : resolved });
  const graph = new Map([
    [rootHook, { source: rootHook, dependencies: [edge(unreviewed)] }],
    [unreviewed, { source: unreviewed, dependencies: [edge('https', true), edge(rootHook)] }],
  ]);
  const unreviewedReport = auditHookClosure(graph, rootHook, { local: [], builtins: [], packages: [] });
  assert.equal(unreviewedReport.actualLocalCount, 2);
  assert.deepEqual(unreviewedReport.actualBuiltins, ['https']);
  assert.equal(unreviewedReport.usesNetwork, true);
  assert.deepEqual(unreviewedReport.violations.map(item => item.resolved), [unreviewed]);
});

test('generated 协枢组件架构.html stays byte-identical to model + live code facts and avoids label/node overlap per flow view', async () => {
  const result = await generateArchitectureHtml({ rootDir, check: true });
  assert.equal(result.upToDate, true);
  assert.ok(!/\{\{[a-zA-Z0-9_]+\}\}/.test(result.html), 'must not contain unresolved placeholders');
  assert.match(result.html, /AUTO-GENERATED FILE - DO NOT EDIT DIRECTLY/);
  assert.match(result.html, /4330 直启观察者 CLI/);
  assert.doesNotMatch(result.html, /scope-extensions\.sqlite/);
  assert.doesNotMatch(result.html, /顶层 Temporal Workflow|只读连 Temporal|Temporal 交付历史/);
  assert.ok(!model.nodes.some(n => n.id === 'temporal'));
  assert.match(result.html, /经 Activity 执行/);

  // 校验区域标题/副标题防连线遮挡：绘于连线之后、节点与边标签之前，具不透明背景描边（浅深色共用 --zone-bg）且不拦截交互。
  const svgTemplate = result.html.slice(result.html.indexOf('svg.innerHTML ='), result.html.indexOf('svg.querySelectorAll(".e-lbl")'));
  const zoneBoxPos = svgTemplate.indexOf('class="z-box"');
  const edgePos = svgTemplate.indexOf('class="c-edge');
  const captionPos = svgTemplate.indexOf('class="z-captions"');
  const nodePos = svgTemplate.indexOf('class="c-node');
  const edgeLabelPos = svgTemplate.indexOf('class="e-lbl');
  assert.ok(zoneBoxPos >= 0 && edgePos > zoneBoxPos && captionPos > edgePos && nodePos > captionPos && edgeLabelPos > nodePos,
    'SVG 分层顺序须为 z-box < c-edge < z-captions < c-node < e-lbl');
  assert.match(result.html, /\.z-captions\s*\{\s*pointer-events:\s*none;\s*\}/);
  assert.match(result.html, /\.z-box\s*\{[^}]*fill:\s*var\(--zone-bg\)/);
  assert.match(result.html, /\.z-lbl,\s*\.z-sub\s*\{[^}]*paint-order:\s*stroke fill;[^}]*stroke:\s*var\(--zone-bg\);/s);
  assert.doesNotMatch(result.html, /\.z-sub\s*\{[^}]*opacity:/, 'z-sub 不得使用元素级 opacity 导致背景描边半透明');

  // 校验两份历史快照页面已显式标注适用版本与现行入口
  for (const legacyFile of ['协枢平台架构.html', '全项目构件全景与解耦.html']) {
    const html = readFileSync(path.join(rootDir, 'docs/explanation/design', legacyFile), 'utf8');
    assert.match(html, /历史版本适用说明.*ADR-0003/s, legacyFile);
    assert.match(html, /协枢组件架构\.html/, legacyFile);
  }

  // 校验 5 条链路视图中可见边标签与节点框及同视图其他边标签零重叠（确保 1500x900 浏览器可读性）
  const estimateLabelWidth = text => {
    let px = 0;
    for (const ch of text) px += ch.charCodeAt(0) > 127 ? 9.8 : 6.0;
    return Math.max(66, Math.ceil(px) + 14);
  };
  const labelBox = edge => {
    const w = estimateLabelWidth(edge.lbl);
    const cx = Math.min(1316 - w / 2, Math.max(4 + w / 2, edge.lx));
    return { id: edge.id, x1: cx - w / 2, y1: edge.ly - 9, x2: cx + w / 2, y2: edge.ly + 9 };
  };
  const overlaps = (a, b) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
  const allBoxes = model.edges.map(edge => ({ edge, box: labelBox(edge) }));

  // 校验全部边标签不压住任何节点框，且同链路视图或聚焦任意节点（共享端点）时标签两两零重叠
  for (const { edge, box } of allBoxes) {
    for (const node of model.nodes) {
      const nodeBox = { x1: node.x, y1: node.y, x2: node.x + node.w, y2: node.y + node.h };
      assert.equal(overlaps(box, nodeBox), false, `label ${edge.id} overlaps node ${node.id}`);
    }
  }
  for (let i = 0; i < allBoxes.length; i++) {
    for (let j = i + 1; j < allBoxes.length; j++) {
      const e = allBoxes[i].edge;
      const f = allBoxes[j].edge;
      const shownTogether = [f.from, f.to].includes(e.from)
        || [f.from, f.to].includes(e.to)
        || f.flows.some(flowId => e.flows.includes(flowId));
      if (shownTogether) {
        assert.equal(
          overlaps(allBoxes[i].box, allBoxes[j].box),
          false,
          `labels ${e.id} and ${f.id} overlap when shown together`,
        );
      }
    }
  }

  // 校验所有边首尾端点精准贴合对应起止节点边框（误差 <= 3px）
  const nodeById = new Map(model.nodes.map(n => [n.id, n]));
  const distToNode = (node, x, y) => Math.hypot(
    Math.max(node.x - x, x - node.x - node.w, 0),
    Math.max(node.y - y, y - node.y - node.h, 0),
  );
  for (const edge of model.edges) {
    const coords = [...edge.d.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)]
      .map(match => [Number(match[1]), Number(match[2])]);
    assert.ok(coords.length >= 2, edge.id);
    const [sx, sy] = coords[0];
    const [ex, ey] = coords.at(-1);
    assert.ok(distToNode(nodeById.get(edge.from), sx, sy) <= 3, `${edge.id} start detached from ${edge.from}`);
    assert.ok(distToNode(nodeById.get(edge.to), ex, ey) <= 3, `${edge.id} end detached from ${edge.to}`);
  }
});
