// 唯一能力目录（纯数据 C0 契约）：集中声明能力展示名称与该能力允许的用户操作。
export const CAPABILITY_CATALOG = Object.freeze({
  'communication-thread': Object.freeze({
    label: '任务对话',
    actions: Object.freeze(['answer']),
  }),
  'code-write': Object.freeze({
    label: '代码派工',
    actions: Object.freeze(['investigation-approval']),
  }),
  'writer-claim': Object.freeze({
    label: '工作树写入权',
    actions: Object.freeze([]),
  }),
  'pr-merge': Object.freeze({
    label: 'PR 合并',
    actions: Object.freeze(['merge-approval', 'review-risk-acceptance']),
  }),
  'read-only-workspace': Object.freeze({
    label: '只读工作树',
    actions: Object.freeze([]),
  }),
  'acceptance-report': Object.freeze({
    label: '验收报告',
    actions: Object.freeze([]),
  }),
});

// WAITING_HUMAN 等待类型到候选用户操作的映射。
export const WAITING_KIND_ACTIONS = Object.freeze({
  request: Object.freeze(['answer']),
  'investigation-approval': Object.freeze(['investigation-approval']),
  'merge-approval': Object.freeze(['merge-approval']),
  'review-risk-decision': Object.freeze(['review-risk-acceptance']),
});

export function declareCapabilities(ids) {
  if (!Array.isArray(ids)) throw new TypeError('能力清单须为数组');
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !Object.hasOwn(CAPABILITY_CATALOG, id)) {
      throw new TypeError(`能力目录中不存在能力 ${String(id)}`);
    }
    if (seen.has(id)) throw new TypeError(`能力清单包含重复能力 ${id}`);
    seen.add(id);
  }
  return Object.freeze([...ids]);
}

export function capabilityLabelsFor(capabilities) {
  const labels = {};
  for (const id of capabilities ?? []) {
    if (typeof id === 'string' && Object.hasOwn(CAPABILITY_CATALOG, id)) {
      labels[id] = CAPABILITY_CATALOG[id].label;
    }
  }
  return labels;
}

export function capabilityActionsFor(capabilities) {
  const actions = [];
  const seen = new Set();
  for (const id of capabilities ?? []) {
    if (typeof id !== 'string' || !Object.hasOwn(CAPABILITY_CATALOG, id)) continue;
    for (const action of CAPABILITY_CATALOG[id].actions) {
      if (!seen.has(action)) {
        seen.add(action);
        actions.push(action);
      }
    }
  }
  return actions;
}

export function waitingActionsFor(waitingKind) {
  return typeof waitingKind === 'string' && Object.hasOwn(WAITING_KIND_ACTIONS, waitingKind)
    ? WAITING_KIND_ACTIONS[waitingKind]
    : [];
}

export function catalogActions() {
  return capabilityActionsFor(Object.keys(CAPABILITY_CATALOG));
}
