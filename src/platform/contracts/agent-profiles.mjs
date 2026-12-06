export const DEFAULT_AGENT = 'claude';

export const MANAGED_AGENTS = Object.freeze([
  Object.freeze({
    id: 'claude',
    label: 'Claude',
    supportsPreToolGuard: true,
    supportsObserverCli: true,
    supportsChatEfforts: true,
  }),
  Object.freeze({
    id: 'codex',
    label: 'Codex',
    supportsPreToolGuard: true,
    supportsObserverCli: true,
    supportsChatEfforts: false,
  }),
  Object.freeze({
    id: 'antigravity',
    label: 'Antigravity',
    supportsPreToolGuard: false,
    supportsObserverCli: false,
    supportsChatEfforts: false,
  }),
]);

export const MANAGED_AGENT_IDS = Object.freeze(MANAGED_AGENTS.map(item => item.id));
const managedAgentSet = new Set(MANAGED_AGENT_IDS);
const managedAgentById = new Map(MANAGED_AGENTS.map(item => [item.id, item]));

export const GLOBAL_PROFILE_SCOPE = 'global';
export const REPOSITORY_PROFILE_SCOPE = 'repository';
export const THREAD_PROFILE_SCOPE = 'thread';

export const AGENT_EFFORT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CHAT_ONLY_EFFORTS = new Set(['ultracode']);
const claudeCliEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const observerCliEfforts = new Map([
  ['claude', claudeCliEfforts],
  ['codex', [...claudeCliEfforts, 'ultra']],
]);

export const AGENT_ROLE_CATALOG = Object.freeze([
  Object.freeze({
    id: 'default',
    name: '默认执行配置',
    description: '未单独配置具体角色时，各受管角色继承的默认 Agent、模型与思维强度。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: MANAGED_AGENT_IDS,
    executionMode: 'orca-chat',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: null,
  }),
  Object.freeze({
    id: 'delivery',
    name: '单工单交付实施',
    description: '普通单 PR 工单在独立工作树中实施代码改动与交卷的主执行 Agent。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: MANAGED_AGENT_IDS,
    executionMode: 'orca-chat',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: null,
  }),
  Object.freeze({
    id: 'worker',
    name: '普通工单委托 / 双候选 Worker',
    description: '主 Agent 经工单委托或双候选轮次派发的独立工作树 Worker。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: MANAGED_AGENT_IDS,
    executionMode: 'orca-worker',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: null,
  }),
  Object.freeze({
    id: 'review',
    name: '候选独立审查',
    description: '交付候选交卷后自动或手动派发的只读独立审查 Agent。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: MANAGED_AGENT_IDS,
    executionMode: 'orca-worker',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: null,
  }),
  Object.freeze({
    id: 'investigation',
    name: '需求澄清调查（A→B）',
    description: '需求澄清草稿获批后派发到独立工作树核查事实的调查 Agent。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: MANAGED_AGENT_IDS,
    executionMode: 'orca-worker',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: null,
  }),
  Object.freeze({
    id: 'acceptance',
    name: '只读验收',
    description: '以 --accept read-only 启动的只读验收会话，依赖 PreToolUse 护栏拦截写入。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: Object.freeze(['claude', 'codex']),
    executionMode: 'orca-chat',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: '只读验收需要 PreToolUse 护栏，仅允许 claude 或 codex',
  }),
  Object.freeze({
    id: 'slice',
    name: '多切片实施',
    description: '父任务并行多切片收集模式中，各切片工作树的执行 Agent。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: MANAGED_AGENT_IDS,
    executionMode: 'orca-chat',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: null,
  }),
  Object.freeze({
    id: 'governance',
    name: '文档治理',
    description: '文档治理工作流在独立治理树中执行迁移与复查的 Agent。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE]),
    allowedAgents: MANAGED_AGENT_IDS,
    executionMode: 'orca-chat',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: true,
    constraint: null,
  }),
  Object.freeze({
    id: 'observer',
    name: '观察者核对',
    description: '独立于对话主会话的一次性无工具只读核对 Agent（支持按单覆盖）。',
    scopes: Object.freeze([GLOBAL_PROFILE_SCOPE, REPOSITORY_PROFILE_SCOPE, THREAD_PROFILE_SCOPE]),
    allowedAgents: Object.freeze(['claude', 'codex']),
    executionMode: 'ephemeral-readonly-cli',
    supportsModel: true,
    supportsEffort: true,
    supportsChatEfforts: false,
    constraint: '观察者使用本机无工具只读执行器，仅允许 claude 或 codex（不支持 Chat 专属档位）',
  }),
]);

const roleById = new Map(AGENT_ROLE_CATALOG.map(entry => [entry.id, entry]));

export function agentProfileError(status, code, message, detail) {
  return Object.assign(new Error(message), { status, code, ...(detail && { detail }) });
}

export function isManagedAgent(value) {
  return typeof value === 'string' && managedAgentSet.has(value);
}

export function managedAgentInfo(id) {
  return managedAgentById.get(id) ?? null;
}

export function isValidAgentRole(role) {
  return typeof role === 'string' && roleById.has(role);
}

export function agentRoleDescriptor(role) {
  return roleById.get(role) ?? null;
}

export function isAgentAllowedForRole(role, agent) {
  const descriptor = agentRoleDescriptor(role);
  return Boolean(descriptor && isManagedAgent(agent) && descriptor.allowedAgents.includes(agent));
}

export function isAgentModelId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    !/[\s\p{C}]/u.test(value) && !value.startsWith('-');
}

export function isAgentEffort(value) {
  return typeof value === 'string' && AGENT_EFFORT_PATTERN.test(value);
}

export function isAgentEffortAllowedForRole(role, value, agent) {
  const descriptor = agentRoleDescriptor(role);
  if (!descriptor?.supportsEffort || !isAgentEffort(value)) return false;
  if (descriptor.executionMode === 'ephemeral-readonly-cli') {
    return observerCliEfforts.get(agent)?.includes(value) ?? false;
  }
  return descriptor.supportsChatEfforts || !CHAT_ONLY_EFFORTS.has(value);
}

export function scopeKind(scope) {
  if (scope === GLOBAL_PROFILE_SCOPE) return GLOBAL_PROFILE_SCOPE;
  if (typeof scope === 'string' && scope.startsWith('repository:') && scope.length > 'repository:'.length) {
    return REPOSITORY_PROFILE_SCOPE;
  }
  if (typeof scope === 'string' && scope.startsWith('thread:') && scope.length > 'thread:'.length) {
    return THREAD_PROFILE_SCOPE;
  }
  return null;
}

export function normalizeEffortChoice(row) {
  if (!row || typeof row !== 'object' || !isAgentEffort(row.value)) return null;
  const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim().slice(0, 64) : row.value;
  const description = typeof row.description === 'string' && row.description.trim()
    ? row.description.trim().slice(0, 200) : undefined;
  return { value: row.value, label, ...(description && { description }) };
}

export function normalizeModelCatalogEntry(row) {
  if (!row || typeof row !== 'object' || !isAgentModelId(row.id)) return null;
  const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim().slice(0, 180) : row.id;
  const description = typeof row.description === 'string' && row.description.trim()
    ? row.description.trim().slice(0, 400) : undefined;
  const dedupeEfforts = items => {
    if (!Array.isArray(items)) return [];
    const seen = new Map();
    for (const item of items) {
      const choice = normalizeEffortChoice(item);
      if (choice && !seen.has(choice.value)) seen.set(choice.value, choice);
    }
    return [...seen.values()];
  };
  const choices = dedupeEfforts(row.efforts);
  const efforts = choices.filter(item => !CHAT_ONLY_EFFORTS.has(item.value));
  const chatEfforts = dedupeEfforts([
    ...choices.filter(item => CHAT_ONLY_EFFORTS.has(item.value)),
    ...(Array.isArray(row.chatEfforts) ? row.chatEfforts : []),
  ]).filter(item => !efforts.some(base => base.value === item.value));
  const defaultEffort = isAgentEffort(row.defaultEffort) ? row.defaultEffort : null;
  return {
    id: row.id,
    label,
    ...(description && { description }),
    isDefault: row.isDefault === true,
    efforts,
    chatEfforts,
    defaultEffort,
  };
}

export function effortsForRole(modelEntry, role, agent) {
  if (!modelEntry) return [];
  const descriptor = agentRoleDescriptor(role);
  if (!descriptor?.supportsEffort) return [];
  const base = Array.isArray(modelEntry.efforts) ? modelEntry.efforts : [];
  const choices = descriptor.supportsChatEfforts && Array.isArray(modelEntry.chatEfforts)
    ? [...base, ...modelEntry.chatEfforts] : base;
  const seen = new Map();
  for (const item of choices) {
    if (isAgentEffortAllowedForRole(role, item?.value, agent) && !seen.has(item.value)) seen.set(item.value, item);
  }
  return [...seen.values()];
}

function normalizeOptionalString(value, fieldLabel) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') throw agentProfileError(422, 'invalid-agent-profile', `${fieldLabel}须为字符串或 null`);
  return value.trim();
}

export function normalizeAgentProfilePatch(
  { role, agent, model, effort },
  { scope, previous = null, inheritedAgent = null, now = () => new Date().toISOString() } = {},
) {
  const descriptor = agentRoleDescriptor(role);
  if (!descriptor) throw agentProfileError(422, 'invalid-agent-role', '未知 Agent 角色：' + String(role ?? ''));
  const kind = scopeKind(scope);
  if (!kind || !descriptor.scopes.includes(kind)) {
    throw agentProfileError(422, 'invalid-agent-scope', `角色「${descriptor.name}」不支持作用域 ${String(scope ?? '')}`);
  }
  if (agent === undefined && model === undefined && effort === undefined) {
    throw agentProfileError(422, 'invalid-agent-profile', '至少设置 Agent、模型或思维强度中的一项');
  }
  if (agent !== undefined && !isAgentAllowedForRole(role, agent)) {
    throw agentProfileError(
      422,
      'invalid-agent-type',
      `角色「${descriptor.name}」仅支持 Agent：${descriptor.allowedAgents.join('、')}`,
    );
  }
  const nextAgent = agent ?? previous?.agent ?? (isAgentAllowedForRole(role, inheritedAgent) ? inheritedAgent : null);
  if (!nextAgent) {
    throw agentProfileError(422, 'invalid-agent-type', `首次配置角色「${descriptor.name}」时须指定 Agent`);
  }
  if (!isAgentAllowedForRole(role, nextAgent)) {
    throw agentProfileError(
      422,
      'invalid-agent-type',
      `角色「${descriptor.name}」仅支持 Agent：${descriptor.allowedAgents.join('、')}`,
    );
  }

  const rawModel = normalizeOptionalString(model, '模型');
  const rawEffort = normalizeOptionalString(effort, '思维强度');
  const agentChanged = Boolean(previous && previous.agent !== nextAgent);

  let nextModel;
  if (rawModel === undefined) {
    nextModel = agentChanged ? null : (previous?.model ?? null);
  } else if (rawModel === '') {
    nextModel = null;
  } else {
    if (!descriptor.supportsModel) {
      throw agentProfileError(422, 'model-unsupported', `角色「${descriptor.name}」暂不支持指定模型`);
    }
    if (!isAgentModelId(rawModel)) {
      throw agentProfileError(422, 'invalid-agent-model', '模型须为 128 字符以内的非空白模型 ID，留空使用默认模型');
    }
    nextModel = rawModel;
  }

  const modelChanged = Boolean(previous && previous.model !== nextModel);
  let nextEffort;
  if (rawEffort === undefined) {
    nextEffort = !agentChanged && !modelChanged && nextModel && isAgentEffortAllowedForRole(role, previous?.effort, nextAgent)
      ? previous.effort : null;
  } else if (rawEffort === '') {
    nextEffort = null;
  } else {
    if (!descriptor.supportsEffort) {
      throw agentProfileError(422, 'effort-unsupported', `角色「${descriptor.name}」暂不支持指定思维强度`);
    }
    if (!nextModel) {
      throw agentProfileError(422, 'effort-requires-model', '设置思维强度前必须先指定模型（Orca 与客户端均要求 --effort 配合 --model 使用）');
    }
    if (!isAgentEffort(rawEffort)) {
      throw agentProfileError(422, 'invalid-agent-effort', '思维强度须为 1–32 位小写字母、数字、连字符或下划线标识');
    }
    if (!isAgentEffortAllowedForRole(role, rawEffort, nextAgent)) {
      throw agentProfileError(422, 'invalid-agent-effort', `角色「${descriptor.name}」的 ${nextAgent} 不支持思维强度 ${rawEffort}`);
    }
    nextEffort = rawEffort;
  }

  return {
    role,
    scope,
    agent: nextAgent,
    model: nextModel,
    effort: nextEffort,
    updatedAt: now(),
  };
}

function normalizeCandidateRecord(record, role, source, scope) {
  if (!record || !isAgentAllowedForRole(role, record.agent)) return null;
  const descriptor = agentRoleDescriptor(role);
  const model = descriptor.supportsModel && isAgentModelId(record.model) ? record.model : null;
  const effort = model && isAgentEffortAllowedForRole(role, record.effort, record.agent) ? record.effort : null;
  return {
    role,
    agent: record.agent,
    model,
    effort,
    source,
    scope,
    updatedAt: record.updatedAt ?? null,
  };
}

/**
 * Pure inheritance resolver:
 * 1. thread:<id> role override (observer)
 * 2. repository:<owner/repo> role override
 * 3. legacyRecord (e.g. legacy flow_plugins issue-review row)
 * 4. global role override
 * 5. repository:<owner/repo> default role
 * 6. global default role
 * 7. envAgent (XIESHU_ORCA_AGENT)
 * 8. built-in fallback (DEFAULT_AGENT)
 */
export function resolveAgentProfile({
  role,
  repository = null,
  threadId = null,
  records = [],
  legacyRecord = null,
  envAgent = null,
  strictEnv = false,
} = {}) {
  const descriptor = agentRoleDescriptor(role);
  if (!descriptor) throw agentProfileError(422, 'invalid-agent-role', '未知 Agent 角色：' + String(role ?? ''));

  const repoScope = repository ? `${REPOSITORY_PROFILE_SCOPE}:${repository.toLowerCase()}` : null;
  const threadScope = threadId ? `${THREAD_PROFILE_SCOPE}:${threadId}` : null;
  const byKey = new Map();
  for (const row of records) {
    if (row && typeof row.scope === 'string' && typeof row.role === 'string') {
      byKey.set(`${row.scope}\0${row.role}`, row);
    }
  }

  const layers = [];
  if (threadScope && descriptor.scopes.includes(THREAD_PROFILE_SCOPE)) {
    layers.push([byKey.get(`${threadScope}\0${role}`), 'thread', threadScope]);
  }
  if (repoScope && descriptor.scopes.includes(REPOSITORY_PROFILE_SCOPE)) {
    layers.push([byKey.get(`${repoScope}\0${role}`), 'repository', repoScope]);
  }
  if (legacyRecord && repoScope) {
    layers.push([legacyRecord, 'legacy-flow-plugin', repoScope]);
  }
  layers.push([byKey.get(`${GLOBAL_PROFILE_SCOPE}\0${role}`), 'global', GLOBAL_PROFILE_SCOPE]);
  if (role !== 'default') {
    if (repoScope) layers.push([byKey.get(`${repoScope}\0default`), 'repository-default', repoScope]);
    layers.push([byKey.get(`${GLOBAL_PROFILE_SCOPE}\0default`), 'global-default', GLOBAL_PROFILE_SCOPE]);
  }

  for (const [candidate, source, scope] of layers) {
    const resolved = normalizeCandidateRecord(candidate, role, source, scope);
    if (resolved) return resolved;
  }

  const trimmedEnv = typeof envAgent === 'string' ? envAgent.trim() : '';
  if (trimmedEnv) {
    if (!isManagedAgent(trimmedEnv)) {
      if (strictEnv) throw agentProfileError(422, 'invalid-agent-type', '不支持的 Orca 执行 Agent：' + trimmedEnv);
    } else if (!descriptor.allowedAgents.includes(trimmedEnv)) {
      if (strictEnv) {
        throw agentProfileError(422, 'invalid-agent-type',
          `${descriptor.constraint ?? `角色「${descriptor.name}」不支持当前 Agent`}，当前 Agent 为 ${trimmedEnv}`);
      }
    } else {
      return { role, agent: trimmedEnv, model: null, effort: null, source: 'env', scope: null, updatedAt: null };
    }
  }

  const fallbackAgent = descriptor.allowedAgents.includes(DEFAULT_AGENT) ? DEFAULT_AGENT : descriptor.allowedAgents[0];
  return { role, agent: fallbackAgent, model: null, effort: null, source: 'builtin-default', scope: null, updatedAt: null };
}
