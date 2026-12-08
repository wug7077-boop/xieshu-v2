import { existsSync } from 'node:fs';
import { orcaAgentCatalogProvider } from '../agents/agent-catalog.mjs';
import { validThreadId } from '../domain/communication.mjs';
import { isValidRepository } from '../domain/project.mjs';
import {
  AGENT_ROLE_CATALOG,
  DEFAULT_AGENT,
  MANAGED_AGENTS,
  agentProfileError,
  agentRoleDescriptor,
  effortsForRole,
  isAgentAllowedForRole,
  isAgentEffortAllowedForRole,
  isManagedAgent,
  normalizeAgentProfilePatch,
  resolveAgentProfile,
  scopeKind,
} from '../platform/contracts/agent-profiles.mjs';
import { isConfigAuthoritative } from './config-authority.mjs';
import { openProjectStore, projectStorePath, repositoryKey } from './project-store.mjs';

const REVIEW_PLUGIN = 'issue-review';
const repoScope = repository => 'repository:' + repositoryKey(repository);
const reviewFields = ['agent', 'model', 'effort'];

function requireRepository(store, repository) {
  if (!isValidRepository(repository)) {
    throw agentProfileError(422, 'invalid-repository', '仓库须为有效的 owner/repo');
  }
  const project = store?.get(repository);
  if (!project || project.state === 'removed') {
    throw agentProfileError(422, 'repository-not-registered', '目标仓库必须已登记');
  }
}

async function withProfileStore(filename, store, read) {
  if (store) return store.readSnapshot(() => read(store));
  const storePath = filename ?? await projectStorePath({ required: false });
  if (!storePath || !existsSync(storePath)) return read(null);
  const registry = openProjectStore(storePath, { readOnly: true });
  try {
    return registry.readSnapshot(() => read(registry));
  } finally {
    registry.close();
  }
}

async function checkRepository({ filename, repository, store }) {
  if (repository !== undefined) {
    await withProfileStore(filename, store, registry => requireRepository(registry, repository));
  }
}

export async function agentCatalog({ filename, repository, store, provider = orcaAgentCatalogProvider } = {}) {
  await checkRepository({ filename, repository, store });
  let installed;
  try { installed = await provider.listInstalledAgents({ repository }); }
  catch { installed = { status: 'unavailable', agents: [] }; }
  const ids = new Set(installed.agents.map(agent => agent.id));
  return {
    roles: AGENT_ROLE_CATALOG,
    agents: MANAGED_AGENTS.map(agent => ({
      ...agent,
      installed: installed.status === 'available' ? ids.has(agent.id) : null,
    })),
    installed: { status: installed.status, agents: installed.agents },
  };
}

export async function listRoleAgentModels({
  filename, repository, store, agent, role, refresh, provider = orcaAgentCatalogProvider,
} = {}) {
  if (!isManagedAgent(agent)) throw agentProfileError(422, 'invalid-agent-type', '模型目录需要指定受管 Agent');
  const descriptor = role === undefined ? null : requireRole(role);
  if (descriptor && !isAgentAllowedForRole(role, agent)) {
    throw agentProfileError(422, 'invalid-agent-type', `角色「${descriptor.name}」仅支持 Agent：${descriptor.allowedAgents.join('、')}`);
  }
  await checkRepository({ filename, repository, store });
  let catalog;
  try { catalog = await provider.listModels(repository, agent, { refresh }); }
  catch { catalog = { agent, source: 'unavailable', models: [], fetchedAt: null }; }
  if (!descriptor) return catalog;
  return { ...catalog, models: catalog.models.map(model => ({
    ...model,
    efforts: effortsForRole(model, role, agent),
    ...(!descriptor.supportsChatEfforts && {
      chatEfforts: [],
      defaultEffort: isAgentEffortAllowedForRole(role, model.defaultEffort, agent) ? model.defaultEffort : null,
    }),
  })) };
}

function legacyReviewOverride(store, repository) {
  if (!repository || isConfigAuthoritative(store?.configAuthorityPhase?.())) return null;
  const scope = repoScope(repository);
  const stored = store?.flowPlugin?.(REVIEW_PLUGIN, scope);
  if (!stored || !reviewFields.some(field => Object.hasOwn(stored, field))) return null;
  return {
    role: 'review', scope, agent: stored.agent ?? DEFAULT_AGENT, model: stored.model ?? null,
    effort: stored.effort ?? null, updatedAt: stored.updatedAt ?? null,
  };
}

function legacyObserverOverride(store, threadId) {
  const config = store?.observerConfig?.(threadId);
  if (!config?.agent?.id) return null;
  return {
    scope: 'thread:' + threadId, role: 'observer', agent: config.agent.id,
    model: config.model ?? null, effort: config.effort ?? null,
  };
}

export function resolveRoleAgentProfile(store, role, { repository, threadId, env = process.env, strictEnv } = {}) {
  function resolve() {
    const scopes = ['global', ...(repository ? [repoScope(repository)] : [])];
    const read = (scope, id) => store?.agentProfile?.(scope, id);
    const records = scopes.flatMap(scope => role === 'default' ? [read(scope, role)] : [read(scope, role), read(scope, 'default')]);
    if (threadId && agentRoleDescriptor(role)?.scopes.includes('thread')) {
      records.push(read('thread:' + threadId, role) ?? legacyObserverOverride(store, threadId));
    }
    return resolveAgentProfile({
      role, repository, threadId, records, envAgent: env.XIESHU_ORCA_AGENT, strictEnv,
      legacyRecord: role === 'review' ? legacyReviewOverride(store, repository) : null,
    });
  }
  return store?.readSnapshot ? store.readSnapshot(resolve) : resolve();
}

export async function listAgentProfiles({ filename, repository, store, env = process.env } = {}) {
  return withProfileStore(filename, store, registry => {
    if (repository !== undefined) requireRepository(registry, repository);
    const scope = repository ? repoScope(repository) : 'global';
    const globalRecords = registry?.agentProfiles('global') ?? [];
    const scopeRecords = repository ? (registry?.agentProfiles(scope) ?? []) : globalRecords;
    const records = repository ? [...globalRecords, ...scopeRecords] : globalRecords;
    const overrides = new Map(scopeRecords.map(record => [record.role, record]));
    const legacy = legacyReviewOverride(registry, repository);
    const profiles = AGENT_ROLE_CATALOG.map(descriptor => {
      const role = descriptor.id;
      const legacyRecord = role === 'review' ? legacy : null;
      return {
        role, descriptor, override: overrides.get(role) ?? legacyRecord,
        effective: resolveAgentProfile({ role, repository, records, legacyRecord, envAgent: env.XIESHU_ORCA_AGENT }),
      };
    });
    return { scope, ...(repository && { repository: repositoryKey(repository) }), profiles };
  });
}

function requireRole(role) {
  const descriptor = agentRoleDescriptor(role);
  if (!descriptor) throw agentProfileError(422, 'invalid-agent-role', '未知 Agent 角色：' + String(role ?? ''));
  return descriptor;
}

function mutationScope(scope, repository, descriptor) {
  if (repository !== undefined && !isValidRepository(repository)) {
    throw agentProfileError(422, 'invalid-repository', '仓库须为有效的 owner/repo');
  }
  const repo = repository && repoScope(repository);
  if (scope === undefined) scope = repo ?? 'global';
  if (scope === 'repository' && repo) scope = repo;
  const kind = scopeKind(scope);
  if (!descriptor.scopes.includes(kind) || (kind === 'global' && repo) ||
      (kind === 'repository' && (!repo || scope.toLowerCase() !== repo)) ||
      (kind === 'thread' && (!repo || !validThreadId(scope.slice('thread:'.length))))) {
    throw agentProfileError(422, 'invalid-agent-scope', 'Agent 配置作用域与角色或仓库不匹配');
  }
  return kind === 'repository' ? repo : scope;
}

function mirrorReviewProfile(store, scope, record, now) {
  const stored = store.flowPlugin(REVIEW_PLUGIN, scope);
  if (!record && (!stored || !reviewFields.some(field => Object.hasOwn(stored, field)))) return;
  const { agent, model, effort, ...other } = stored ?? {};
  store.putFlowPlugin({
    id: REVIEW_PLUGIN, scope, enabled: true, ...other,
    updatedAt: record?.updatedAt ?? now(),
    ...(record && { agent: record.agent, model: record.model, ...(record.effort && { effort: record.effort }) }),
  });
}

export function prepareAgentProfileMutation(
  { scope, repository, role, agent, model, effort, reset = false },
  { now = () => new Date().toISOString(), env = process.env } = {},
) {
  const targetScope = mutationScope(scope, repository, requireRole(role));
  if (typeof reset !== 'boolean') throw agentProfileError(422, 'invalid-agent-profile', 'reset 须为布尔值');
  if (reset && [agent, model, effort].some(value => value !== undefined)) {
    throw agentProfileError(422, 'invalid-agent-profile', '恢复继承不能同时设置 Agent、模型或思维强度');
  }
  const threadId = scopeKind(targetScope) === 'thread' ? targetScope.slice('thread:'.length) : undefined;
  const mirror = role === 'review' && scopeKind(targetScope) === 'repository';
  return store => {
    if (repository !== undefined) requireRepository(store, repository);
    if (threadId && store.communicationThread(threadId)?.repository !== repositoryKey(repository)) {
      throw agentProfileError(422, 'invalid-agent-scope', '事项未绑定到目标仓库');
    }
    let override = null;
    const resolve = () => resolveRoleAgentProfile(store, role, { repository, threadId, env });
    if (reset) {
      store.deleteAgentProfile(targetScope, role);
      // Earlier observers kept the selected Agent in the enablement record.
      const config = threadId && store.observerConfig(threadId);
      if (config?.agent) {
        const { agent: selection, model, effort, ...enabled } = config;
        store.putObserverConfig(threadId, { ...enabled, selection });
      }
    } else {
      const legacy = mirror ? legacyReviewOverride(store, repository) : threadId && legacyObserverOverride(store, threadId);
      const previous = store.agentProfile(targetScope, role) ?? legacy ?? null;
      override = normalizeAgentProfilePatch({ role, agent, model, effort }, {
        scope: targetScope, previous, inheritedAgent: resolve().agent, now,
      });
      store.putAgentProfile(override);
    }
    if (mirror && !isConfigAuthoritative(store.configAuthorityPhase?.())) {
      mirrorReviewProfile(store, targetScope, override, now);
    }
    return { role, scope: targetScope, override, effective: resolve() };
  };
}

export async function setAgentProfile(input, { filename, ...options } = {}) {
  const apply = prepareAgentProfileMutation(input, options);
  const store = openProjectStore(filename ?? await projectStorePath());
  try {
    return store.transaction(() => apply(store));
  } finally {
    store.close();
  }
}

export function resetAgentProfile(input, options) {
  return setAgentProfile({ ...input, reset: true }, options);
}
