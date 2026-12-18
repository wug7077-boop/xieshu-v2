/**
 * C0 pure contracts for the 6-primitive micro-orchestrator kernel.
 * Zero I/O: shared by domain kernel, RunStore, flows, 4330 HTTP API, and 4328 dashboard.
 */

export const SHA_PATTERN = /^[a-f0-9]{40}$/;

export const RUN_STATUSES = Object.freeze([
  'queued', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled',
]);
export const TERMINAL_RUN_STATUSES = Object.freeze(new Set(['completed', 'failed', 'cancelled']));

export const STEP_KINDS = Object.freeze(['action', 'wait', 'fork', 'join', 'agent', 'compensate']);

export const WAIT_KINDS = Object.freeze([
  'approval', 'review_risk', 'review_protocol_error', 'user_input', 'children_join', 'agent_reply', 'resource_lock', 'timer', 'external_signal',
]);

export const ARTIFACT_KINDS = Object.freeze([
  'checklist', 'pr', 'review', 'deploy', 'media', 'log', 'decision_card', 'data',
]);


export const JOIN_POLICIES = Object.freeze(['all', 'any', 'settle_all']);

export const CHECKLIST_ITEM_STATUSES = Object.freeze(['pass', 'fail', 'pending', 'waived']);
export const CHECKLIST_SOURCES = Object.freeze(['auto', 'agent', 'human']);

export function worktreeLockKey(realpath) {
  if (typeof realpath !== 'string' || !realpath.trim()) throw new TypeError('worktree 锁键需要非空路径');
  return 'worktree:' + realpath.trim();
}

export function envLockKey(repository, environment) {
  if (typeof repository !== 'string' || !repository.trim()) throw new TypeError('环境锁需要仓库名');
  if (typeof environment !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(environment)) {
    throw new TypeError('环境名仅允许字母数字与 ._-');
  }
  return `env:${repository.trim().toLowerCase()}:${environment.toLowerCase()}`;
}

function assertObject(value, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(message);
}

function assertNonEmptyString(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(message);
}

/** Validate payloads for the 6 standard renderable artifact kinds + generic data. */
export function validateArtifactPayload(kind, payload) {
  if (!ARTIFACT_KINDS.includes(kind)) throw new TypeError(`不支持的产物类型：${kind}`);
  assertObject(payload, `产物 ${kind} 的载荷须为对象`);

  if (kind === 'checklist') {
    if (!Array.isArray(payload.items)) throw new TypeError('checklist 产物缺少 items 数组');
    for (const item of payload.items) {
      assertObject(item, 'checklist 条目须为对象');
      assertNonEmptyString(item.id, 'checklist 条目缺少 id');
      assertNonEmptyString(item.title, 'checklist 条目缺少 title');
      if (!CHECKLIST_ITEM_STATUSES.includes(item.status)) {
        throw new TypeError(`checklist 条目 ${item.id} 状态无效：${item.status}`);
      }
      if (!CHECKLIST_SOURCES.includes(item.source)) {
        throw new TypeError(`checklist 条目 ${item.id} 来源无效：${item.source}`);
      }
    }
    return payload;
  }

  if (kind === 'pr') {
    assertNonEmptyString(payload.repository, 'pr 产物缺少 repository');
    if (!Number.isSafeInteger(payload.pr) || payload.pr <= 0) throw new TypeError('pr 产物缺少正整数 pr');
    assertNonEmptyString(payload.branch, 'pr 产物缺少 branch');
    if (!SHA_PATTERN.test(String(payload.sha ?? '').toLowerCase())) throw new TypeError('pr 产物 sha 须为 40 位十六进制');
    if (payload.baseSha != null && !SHA_PATTERN.test(String(payload.baseSha).toLowerCase())) {
      throw new TypeError('pr 产物 baseSha 须为 40 位十六进制');
    }
    return payload;
  }

  if (kind === 'review') {
    if (payload.status === 'pending' && payload.code) {
      if (payload.round != null || !Number.isSafeInteger(payload.failureCount) || payload.failureCount < 1) {
        throw new TypeError('审查回执异常须记录故障次数，不能计作有效审查轮次');
      }
    } else if (!Number.isSafeInteger(payload.round) || payload.round < 1) {
      throw new TypeError('review 产物 round 须为正整数');
    }
    if (!Number.isSafeInteger(payload.maxRounds) || payload.maxRounds < 1) throw new TypeError('review 产物 maxRounds 须为正整数');
    if (!Array.isArray(payload.blocking) || !Array.isArray(payload.advisory)) {
      throw new TypeError('review 产物缺少 blocking 或 advisory 数组');
    }
    return payload;
  }

  if (kind === 'deploy') {
    assertNonEmptyString(payload.environment, 'deploy 产物缺少 environment');
    if (!SHA_PATTERN.test(String(payload.targetSha ?? '').toLowerCase())) {
      throw new TypeError('deploy 产物 targetSha 须为 40 位十六进制');
    }
    assertNonEmptyString(payload.status, 'deploy 产物缺少 status');
    return payload;
  }

  if (kind === 'media' || kind === 'log') {
    assertNonEmptyString(payload.mimeType, `${kind} 产物缺少 mimeType`);
    assertNonEmptyString(payload.artifactPath, `${kind} 产物缺少 artifactPath`);
    if (payload.sha256 != null && !/^[a-f0-9]{64}$/i.test(String(payload.sha256))) {
      throw new TypeError(`${kind} 产物 sha256 须为 64 位十六进制`);
    }
    return payload;
  }

  if (kind === 'decision_card') {
    assertNonEmptyString(payload.waitId, 'decision_card 缺少 waitId');
    assertNonEmptyString(payload.title, 'decision_card 缺少 title');
    if (!Array.isArray(payload.actions) || payload.actions.length === 0) {
      throw new TypeError('decision_card 至少需要一个 action');
    }
    for (const action of payload.actions) {
      assertObject(action, 'decision_card action 须为对象');
      assertNonEmptyString(action.id, 'decision_card action 缺少 id');
      assertNonEmptyString(action.label, 'decision_card action 缺少 label');
    }
    return payload;
  }

  return payload;
}

// Before protocol faults had their own kind, a reason replaced the round
// number on malformed/aborted review waits. Never waive such a missing report.
export function isReviewProtocolError(wait) {
  return wait.kind === 'review_protocol_error' ||
    (wait.kind === 'review_risk' && wait.binding?.reason != null && wait.binding.round == null);
}

export function reviewProtocolWait(binding) {
  const { repository, sha, reason } = binding;
  return {
    kind: 'review_protocol_error', binding,
    card: {
      title: '独立审查回执异常',
      summary: reason + '。请排除故障后重新审查当前候选，或取消交付。',
      binding: { repository, sha },
      actions: [
        { id: 'retry', label: '修复后重新派审', style: 'primary' },
        { id: 'cancel', label: '取消交付', style: 'danger' },
      ],
    },
  };
}

/** Validate approval against the fields bound by the flow, including the deployment environment. */
export function validateWaitResolution(wait, resolution) {
  assertObject(wait, '缺少等待记录');
  assertObject(resolution, '裁决载荷须为对象');
  if (wait.status !== 'open') {
    return { valid: false, reason: `等待项当前状态为 ${wait.status}，无法重复裁决` };
  }
  if (wait.kind === 'children_join' || wait.kind === 'resource_lock') {
    return { valid: false, reason: '子任务汇聚与资源锁只能由内核按实际状态结算' };
  }
  const binding = wait.binding ?? {};

  if (wait.kind === 'approval') {
    if (typeof resolution.action !== 'string' || !['approve', 'reject'].includes(resolution.action)) {
      return { valid: false, reason: '批准决定须指定 action: approve 或 reject' };
    }
    if (binding.topic != null && (!binding.scopeDigest || !Number.isSafeInteger(binding.draftVersion) ||
        resolution.repository !== binding.repository || resolution.topic !== binding.topic ||
        resolution.draftVersion !== binding.draftVersion || resolution.scopeDigest !== binding.scopeDigest)) {
      return { valid: false, reason: '调查仓库、主题、草稿版本或范围与当前绑定不符' };
    }
    if (binding.environment != null && resolution.environment !== binding.environment) {
      return { valid: false, reason: '裁决环境与当前绑定不符' };
    }
    if (resolution.action === 'approve') {
      if (binding.repository && String(resolution.repository ?? '').toLowerCase() !== String(binding.repository).toLowerCase()) {
        return { valid: false, reason: '批准仓库与当前绑定不符' };
      }
      if (binding.pr != null && resolution.pr !== binding.pr) {
        return { valid: false, reason: '批准 PR 编号与当前绑定不符' };
      }
      if (binding.sha && String(resolution.sha ?? '').toLowerCase() !== String(binding.sha).toLowerCase()) {
        return { valid: false, reason: '批准 SHA 与当前候选 40 位 SHA 不符' };
      }
      if (typeof resolution.decisionId !== 'string' || !resolution.decisionId.trim()) {
        return { valid: false, reason: '批准决定缺少 decisionId' };
      }
    }
    return { valid: true };
  }

  if (isReviewProtocolError(wait)) {
    if (resolution.action === 'cancel') return { valid: true };
    if (resolution.action !== 'retry') return { valid: false, reason: '审查回执异常只能重新派审或取消交付' };
    if (typeof binding.repository !== 'string' || !binding.repository || typeof resolution.repository !== 'string' ||
        resolution.repository.toLowerCase() !== binding.repository.toLowerCase() ||
        typeof resolution.sha !== 'string' || !SHA_PATTERN.test(resolution.sha.toLowerCase()) ||
        resolution.sha.toLowerCase() !== binding.sha) {
      return { valid: false, reason: '重新派审的仓库或完整候选 SHA 与等待绑定不符' };
    }
    return { valid: true };
  }

  if (wait.kind === 'review_risk') {
    if (!['accept', 'reject', 'cancel'].includes(resolution.action)) {
      return { valid: false, reason: '审查停损裁决须指定 action: accept | reject | cancel' };
    }
    if (resolution.action === 'accept') {
      if (binding.repository && String(resolution.repository ?? '').toLowerCase() !== String(binding.repository).toLowerCase()) {
        return { valid: false, reason: '风险接受仓库与当前绑定不符' };
      }
      if (binding.sha && String(resolution.sha ?? '').toLowerCase() !== String(binding.sha).toLowerCase()) {
        return { valid: false, reason: '风险接受 SHA 与当前熔断候选不符' };
      }
      if (typeof resolution.reason !== 'string' || !resolution.reason.trim()) {
        return { valid: false, reason: '风险接受必须写明理由 reason' };
      }
      if (typeof resolution.decisionId !== 'string' || !resolution.decisionId.trim()) {
        return { valid: false, reason: '风险接受缺少 decisionId' };
      }
    }
    return { valid: true };
  }

  return { valid: true };
}

export function childrenWithinRepository(repository, children) {
  const pending = [...children];
  while (pending.length) {
    const child = pending.pop();
    if (child?.repository != null &&
        (typeof child.repository !== 'string' || child.repository.toLowerCase() !== repository.toLowerCase())) return false;
    if (child?.flowType === 'parent-multi-agent' && Array.isArray(child.input?.children)) {
      for (const descendant of child.input.children) pending.push(descendant);
    }
  }
  return true;
}

export function validateFlowDefinition(flow) {
  assertObject(flow, 'Flow 定义须为对象');
  assertNonEmptyString(flow.type, 'Flow 缺少 type');
  if (!Number.isSafeInteger(flow.version) || flow.version < 1) throw new TypeError(`Flow ${flow.type} 缺少正整数 version`);
  if (typeof flow.initialPlan !== 'function') throw new TypeError(`Flow ${flow.type} 缺少 initialPlan()`);
  if (typeof flow.onTransition !== 'function') throw new TypeError(`Flow ${flow.type} 缺少 onTransition()`);
  if (typeof flow.executeStep !== 'function') throw new TypeError(`Flow ${flow.type} 缺少 executeStep()`);
  return flow;
}
