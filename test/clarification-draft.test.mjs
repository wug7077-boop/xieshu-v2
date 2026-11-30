import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createClarificationDraft,
  DEFAULT_GRILLING_GUIDE,
  extractOpenQuestions,
  formatClarificationDraft,
  validateInvestigationScope,
} from '../src/domain/clarification-draft.mjs';

const minimal = () => createClarificationDraft({title: '需求澄清', items: [{text: '是否支持旧格式？'}]});

const investigation = {
  objective: '查明旧格式的实际使用范围',
  permissions: ['只读仓库代码'],
  questions: ['仓库中是否有旧格式调用？'],
};

const readback = {context: '旧接口迁移场景', goal: '完成旧接口迁移', boundaries: ['仅核对仓库内调用'], examples: ['有调用时由用户决定是否扩大范围']};

test('宿主权限实跑在草稿中显式回读，旧草稿和无效模式不扩大权限', () => {
  const input = {title: '需求澄清', ...readback, investigation};
  const legacy = createClarificationDraft(input);
  assert.deepEqual(legacy.investigation, investigation);
  const host = createClarificationDraft({...input, investigation: {...investigation, executionMode: 'host-permissions'}});
  assert.equal(host.investigation.executionMode, 'host-permissions');
  assert.equal(validateInvestigationScope(host).allowed, true);
  assert.match(formatClarificationDraft(host), /执行方式为宿主权限实跑.*工作树及共享状态.*凭据.*本机或外部服务/);
  assert.throws(() => createClarificationDraft({...input, investigation: {...investigation, executionMode: 'other'}}),
    /investigation\.executionMode/);
});

test('默认会话指引携带 grilling 的分轮提问、依赖、建议、冲突追问及整版回读规则', () => {
  assert.match(DEFAULT_GRILLING_GUIDE, /设计树分轮/);
  assert.match(DEFAULT_GRILLING_GUIDE, /依赖未决答案/);
  assert.match(DEFAULT_GRILLING_GUIDE, /回答“是”即可接受建议/);
  assert.match(DEFAULT_GRILLING_GUIDE, /说法冲突时说明差异与影响/);
  assert.match(DEFAULT_GRILLING_GUIDE, /Q1/);
  assert.match(DEFAULT_GRILLING_GUIDE, /Q2/);
  assert.match(DEFAULT_GRILLING_GUIDE, /整版明确放行/);
  assert.match(DEFAULT_GRILLING_GUIDE, /在 A 按权限有限只读查证/);
  assert.match(DEFAULT_GRILLING_GUIDE, /唯一协调写入者/);
  assert.match(DEFAULT_GRILLING_GUIDE, /我已回读目标、边界、关键例子和调查问题/);
});

test('最小草稿仅用标题和一条目即可创建、格式化和回读', () => {
  const draft = minimal();
  assert.equal(draft.items[0].id, 'D1');
  assert.equal(draft.items[0].status, 'open');
  assert.equal(Object.hasOwn(draft.items[0], 'userDecision'), false);
  assert.match(formatClarificationDraft(draft), /# 需求澄清/);
  assert.match(formatClarificationDraft(draft), /是否支持旧格式？/);
  assert.match(formatClarificationDraft(draft), /## 用户、场景与当前困难/);
  assert.match(formatClarificationDraft(draft), /## 产品目标/);
  assert.match(formatClarificationDraft(draft), /## 调查边界/);
  assert.match(formatClarificationDraft(draft), /## 关键例子/);
  assert.equal(validateInvestigationScope(draft).allowed, false);
});

test('创建时校验存储形状，但允许目标、边界和例子暂空', () => {
  assert.deepEqual(createClarificationDraft({title: '草稿', ...readback}).boundaries, readback.boundaries);
  assert.throws(() => createClarificationDraft({title: 3}), /title 必须是字符串/);
  assert.throws(() => createClarificationDraft({boundaries: '非数组'}), /boundaries 必须是字符串数组/);
  assert.throws(() => createClarificationDraft({items: [{id: 'bad id', text: 'x'}]}), /唯一的条目编号/);
  assert.throws(() => createClarificationDraft({items: [{id: 'D1'}, {id: 'D1'}]}), /唯一的条目编号/);
  assert.throws(() => createClarificationDraft({items: [{status: 'pending'}]}), /未知：pending/);
  assert.throws(() => createClarificationDraft({recordingMode: 'sometimes'}), /recordingMode 未知/);
  assert.throws(() => createClarificationDraft({investigation: {questions: [1]}}), /字符串数组/);
});

test('调查范围校验要求 B 简报独立字段完整', () => {
  const draft = minimal();
  draft.items[0].scopeAffecting = false;
  const result = validateInvestigationScope(draft);
  assert.equal(result.allowed, false);
  assert.deepEqual(result.blockers.map(blocker => blocker.path), [
    'goal', 'boundaries', 'examples',
    'investigation.objective', 'investigation.permissions', 'investigation.questions',
  ]);
});

test('Q1 阻断影响边界的纯产品未决', () => {
  const draft = createClarificationDraft({
    title: '需求澄清',
    items: [{text: '是否覆盖移动端？', kind: 'product', scopeAffecting: true}],
    investigation,
    ...readback,
  });
  const result = validateInvestigationScope(draft);
  assert.equal(result.allowed, false);
  assert.ok(result.blockers.some(blocker => blocker.reason.includes('纯产品取舍必须先由用户决定')));
});

test('Q1 允许事实依赖型未决仅在目标、权限、问题、分叉和具体用户决定齐全时通过', () => {
  const item = {
    text: '是否纳入旧格式兼容？',
    kind: 'fact-dependent',
    scopeAffecting: true,
    branches: [
      {when: '没有旧格式调用', meaning: '保持当前迁移范围'},
      {when: '存在旧格式调用', meaning: '评估额外迁移工作量'},
    ],
    userDecision: '若存在旧调用，由用户决定是否扩大迁移范围',
  };
  const draft = createClarificationDraft({title: '需求澄清', items: [item], investigation, ...readback});
  assert.deepEqual(validateInvestigationScope(draft), {allowed: true, blockers: []});
  assert.match(formatClarificationDraft(draft), /目标：查明旧格式的实际使用范围/);
  assert.match(formatClarificationDraft(draft), /权限：只读仓库代码/);
  assert.match(formatClarificationDraft(draft), /待查问题：\n- 仓库中是否有旧格式调用/);
  assert.match(formatClarificationDraft(draft), /留给用户的决定：若存在旧调用/);

  const missingDecision = createClarificationDraft({title: '需求澄清', items: [{...item, userDecision: undefined}], investigation, ...readback});
  assert.ok(validateInvestigationScope(missingDecision).blockers.some(blocker => blocker.path === 'items[0].userDecision'));
});

test('未决问题提取同时返回澄清条目和 B 待查问题', () => {
  const draft = createClarificationDraft({title: '需求澄清', items: [{text: '是否支持旧格式？'}], investigation});
  assert.deepEqual(extractOpenQuestions(draft).map(question => [question.id, question.source]), [
    ['D1', 'item'], ['I1', 'investigation'],
  ]);
});

test('记录方式可随时切换并反映在 Markdown 草稿中', () => {
  const draft = createClarificationDraft({title: '需求澄清', items: [{text: '范围？'}], recordingMode: 'whole-round'});
  assert.match(formatClarificationDraft(draft), /整轮汇总（可切换为逐条记录）/);
  draft.recordingMode = 'per-item';
  assert.match(formatClarificationDraft(draft), /逐条记录（可切换为整轮汇总）/);
});
