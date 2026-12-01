const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim().length > 0;
const itemId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const HOST_PERMISSIONS_MODE = 'host-permissions';
export const HOST_PERMISSIONS_NOTICE = '使用 Worker 在当前宿主上的现有权限，可能读写工作树及共享状态、读取宿主凭据、访问本机或外部服务。按本次批准的范围执行。';
const validInvestigationMode = mode => mode === undefined || mode === 'read-only' || mode === HOST_PERMISSIONS_MODE;
const invalidInvestigationMode = `investigation.executionMode 必须为 read-only 或 ${HOST_PERMISSIONS_MODE}`;

export const DEFAULT_GRILLING_GUIDE = `## A 阶段 grilling 会话指引

按设计树分轮访谈：把前提已明确的问题放在同一轮，依赖未决答案的问题留到后续轮。每个问题给出建议，并写成用户回答“是”即可接受建议的形式。清晰输入直接整理回读；说法冲突时说明差异与影响，提出区分性追问和建议。用例子与反例核对理解，仓库可查事实由 Agent 查证。

❓ **Q1** - **调查边界**：这个未决点是否会改变本次调查的目标或权限？

➡️ 建议：影响边界的纯产品取舍留在 A 由用户决定。主 Agent 可在 A 按权限有限只读查证。若需要限范围 B，先写明目标、权限、问题、结果分叉和留给用户的具体决定，再按 Q2 放行。

---

❓ **Q2** - **整版明确放行**：我已回读目标、边界、关键例子和调查问题；你是否同意按这版进入调查？

➡️ 建议：只有明确同意才放行本版。“这条确定”只更新原条目并简短回读。逐条记录与整轮汇总可随时切换；整轮汇总时保留未选方案。保存草稿不构成放行。

主 Agent 是主题草稿的唯一协调写入者；其他调查者只读固定草稿并回报证据。`;

// Draft shape: {title, context, goal, boundaries, examples, items, investigation, recordingMode}.
// Each item: {id, status, kind, scopeAffecting, text, branches?, userDecision?}.
// Investigation: {objective, permissions: string[], questions: string[], executionMode?}.
export function createClarificationDraft(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('草稿必须是对象');
  const string = (value, path, fallback = '') => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string') throw new TypeError(`${path} 必须是字符串`);
    return value;
  };
  const strings = (value, path) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new TypeError(`${path} 必须是字符串数组`);
    return [...value];
  };
  if (input.investigation !== undefined && (!input.investigation || typeof input.investigation !== 'object' || Array.isArray(input.investigation))) {
    throw new TypeError('investigation 必须是对象');
  }
  const executionMode = input.investigation?.executionMode;
  if (!validInvestigationMode(executionMode)) throw new TypeError(invalidInvestigationMode);
  const items = input.items === undefined ? [] : input.items;
  if (!Array.isArray(items)) throw new TypeError('items 必须是数组');
  const ids = new Set();
  const recordingMode = string(input.recordingMode, 'recordingMode', 'per-item');
  if (!['per-item', 'whole-round'].includes(recordingMode)) throw new TypeError(`recordingMode 未知：${recordingMode}`);
  return {
    title: string(input.title, 'title'),
    context: string(input.context, 'context'),
    goal: string(input.goal, 'goal'),
    boundaries: strings(input.boundaries, 'boundaries'),
    examples: strings(input.examples, 'examples'),
    items: items.map((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError(`items[${index}] 必须是对象`);
      const id = item.id === undefined ? `D${index + 1}` : string(item.id, `items[${index}].id`);
      if (!itemId.test(id) || ids.has(id)) throw new TypeError(`items[${index}].id 必须是有效且唯一的条目编号`);
      ids.add(id);
      const status = string(item.status, `items[${index}].status`, 'open');
      if (!['open', 'confirmed'].includes(status)) throw new TypeError(`items[${index}].status 未知：${status}`);
      const result = {
        id,
        status,
        text: string(item.text, `items[${index}].text`),
      };
      if (item.kind !== undefined) {
        result.kind = string(item.kind, `items[${index}].kind`);
        if (!['product', 'fact-dependent'].includes(result.kind)) throw new TypeError(`items[${index}].kind 未知：${result.kind}`);
      }
      if (item.scopeAffecting !== undefined) {
        if (typeof item.scopeAffecting !== 'boolean') throw new TypeError(`items[${index}].scopeAffecting 必须是布尔值`);
        result.scopeAffecting = item.scopeAffecting;
      }
      if (item.branches !== undefined) {
        if (!Array.isArray(item.branches)) throw new TypeError(`items[${index}].branches 必须是数组`);
        result.branches = item.branches.map((branch, branchIndex) => {
          if (!branch || typeof branch !== 'object' || Array.isArray(branch)) throw new TypeError(`items[${index}].branches[${branchIndex}] 必须是对象`);
          return {
            when: string(branch.when, `items[${index}].branches[${branchIndex}].when`),
            meaning: string(branch.meaning, `items[${index}].branches[${branchIndex}].meaning`),
          };
        });
      }
      if (item.userDecision !== undefined) result.userDecision = string(item.userDecision, `items[${index}].userDecision`);
      return result;
    }),
    investigation: {
      objective: string(input.investigation?.objective, 'investigation.objective'),
      permissions: strings(input.investigation?.permissions, 'investigation.permissions'),
      questions: strings(input.investigation?.questions, 'investigation.questions'),
      ...(executionMode !== undefined && {executionMode}),
    },
    recordingMode,
  };
}

// Checks Q1 scope choices and the Q2 readback fields. `allowed` means the draft
// is complete enough for review; it does not represent user approval.
export function validateInvestigationScope(draft) {
  const blockers = [];
  const block = (path, reason) => blockers.push({path, reason});
  if (!text(draft?.title)) block('title', '草稿标题不能为空');
  if (!text(draft?.goal)) block('goal', '整版放行前必须明确产品目标');
  if (!Array.isArray(draft?.boundaries) || !draft.boundaries.some(text)) block('boundaries', '整版放行前必须明确调查边界');
  if (!Array.isArray(draft?.examples) || !draft.examples.some(text)) block('examples', '整版放行前必须提供关键例子');
  if (!Array.isArray(draft?.items)) block('items', '澄清条目必须是列表');

  const investigation = draft?.investigation;
  if (!validInvestigationMode(investigation?.executionMode)) block('investigation.executionMode', invalidInvestigationMode);
  if (!text(investigation?.objective)) block('investigation.objective', '调查目标必须明确');
  if (!Array.isArray(investigation?.permissions) || !investigation.permissions.length
    || investigation.permissions.some(permission => !text(permission))) {
    block('investigation.permissions', '调查权限必须明确列出');
  }
  if (!Array.isArray(investigation?.questions) || !investigation.questions.length
    || investigation.questions.some(question => !text(question))) {
    block('investigation.questions', '待查问题必须明确列出');
  }

  for (const [index, item] of list(draft?.items).entries()) {
    const path = `items[${index}]`;
    if (!text(item?.text)) block(path + '.text', '条目内容不能为空');
    if (item?.status === 'confirmed') continue;
    if (item?.status !== 'open') {
      block(path + '.status', '条目状态必须是 open 或 confirmed');
      continue;
    }
    if (item?.scopeAffecting === false) continue;
    if (item?.scopeAffecting !== true) {
      block(path + '.scopeAffecting', '必须明确该未决项是否影响调查边界');
      continue;
    }
    if (item.kind === 'product') {
      block(path, '影响调查边界的纯产品取舍必须先由用户决定');
      continue;
    }
    if (item.kind !== 'fact-dependent') {
      block(path + '.kind', '边界未决项必须标明 product 或 fact-dependent');
      continue;
    }
    if (!Array.isArray(item.branches) || item.branches.length < 2
      || item.branches.some(branch => !text(branch?.when) || !text(branch?.meaning))) {
      block(path + '.branches', '事实依赖型取舍需要至少两个完整的结果分叉');
    }
    if (!text(item.userDecision)) block(path + '.userDecision', '必须写明调查后留给用户决定的具体事项');
  }
  return {allowed: blockers.length === 0, blockers};
}

export function investigationQuestions(scope) {
  return list(scope?.questions).filter(text).map((question, index) => ({
    id: `I${index + 1}`, text: question, source: 'investigation',
  }));
}

export function extractOpenQuestions(draft) {
  return [
    ...list(draft?.items).filter(item => item.status === 'open').map(item => ({
      id: item.id,
      text: item.text,
      kind: item.kind,
      scopeAffecting: item.scopeAffecting,
      ...(item.branches ? {branches: item.branches} : {}),
      ...(item.userDecision !== undefined ? {userDecision: item.userDecision} : {}),
      source: 'item',
    })),
    ...investigationQuestions(draft?.investigation),
  ];
}

export function formatClarificationDraft(draft) {
  const executionMode = draft?.investigation?.executionMode;
  const lines = [
    '# ' + (draft?.title || '（未命名草稿）'),
    '',
    '## 用户、场景与当前困难',
    draft?.context || '（待补充）',
    '',
    '## 产品目标',
    draft?.goal || '（待明确）',
    '',
    '## 调查边界',
    ...(list(draft?.boundaries).length ? list(draft.boundaries).map(boundary => '- ' + boundary) : ['- （待明确）']),
    '',
    '## 关键例子',
    ...(list(draft?.examples).length ? list(draft.examples).map(example => '- ' + example) : ['- （待补充）']),
    '',
    '## 澄清条目',
    ...(list(draft?.items).length ? list(draft.items).flatMap(item => [
      `### ${item.id ?? '未编号'} · ${item.status === 'confirmed' ? '已确认' : '未决'}`,
      item.text || '（待补充）',
      ...(item.kind ? ['类型：' + item.kind] : []),
      ...(typeof item.scopeAffecting === 'boolean' ? ['影响调查边界：' + (item.scopeAffecting ? '是' : '否')] : []),
      ...(list(item.branches).length ? ['结果分叉：', ...item.branches.map(branch => `- ${branch.when} → ${branch.meaning}`)] : []),
      ...(text(item.userDecision) ? ['留给用户的决定：' + item.userDecision] : []),
      '',
    ]) : ['- （暂无）']),
    '## 调查简报草稿',
    '- 目标：' + (draft?.investigation?.objective || '（待明确）'),
    ...(executionMode === 'read-only' ? ['- 执行方式为只读。'] : []),
    ...(executionMode === HOST_PERMISSIONS_MODE ? ['- 执行方式为宿主权限实跑。' + HOST_PERMISSIONS_NOTICE] : []),
    '- 权限：' + (list(draft?.investigation?.permissions).join('；') || '（待明确）'),
    '- 待查问题：',
    ...(list(draft?.investigation?.questions).length ? list(draft.investigation.questions).map(question => '- ' + question) : ['- （待明确）']),
    '',
    '## 记录方式',
    draft?.recordingMode === 'whole-round' ? '整轮汇总（可切换为逐条记录）' : '逐条记录（可切换为整轮汇总）',
    '',
    '条目确认和保存草稿都不构成整版调查放行。',
  ];
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
