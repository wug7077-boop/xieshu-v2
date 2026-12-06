import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DEFAULT_AGENT,
  isManagedAgent,
  normalizeModelCatalogEntry,
} from '../platform/contracts/agent-profiles.mjs';
import { check, command, orca, sourceRepo } from './native-orca.mjs';

const require = createRequire(import.meta.url);
const bundledClient = '/opt/Orca/resources/app.asar.unpacked/out/cli/runtime/client.js';
const DEFAULT_CACHE_TTL_MS = 20_000;
const MAX_CACHED_CATALOGS = 128;
const modelCache = new Map();

export function clearAgentModelCache() {
  modelCache.clear();
}

function runtimeClientPath(env = process.env) {
  return env.XIESHU_ORCA_RUNTIME_CLIENT ?? (process.platform === 'linux' ? bundledClient : '');
}

async function resolveWorktreeSelector({ repository, worktreeIdentity, worktreePath, run }) {
  if (worktreeIdentity) return 'identity:' + worktreeIdentity;
  if (worktreePath && path.isAbsolute(worktreePath)) return 'path:' + worktreePath;
  if (repository) {
    const source = await sourceRepo(repository, (exe, args, cwd) => run(exe, args, cwd, { timeout: 4000 }));
    return 'path:' + source.path;
  }
  return null;
}

/** Query installed agents from Orca on the target worktree or local host. */
export async function readInstalledOrcaAgents({
  repository,
  worktreeIdentity,
  worktreePath,
  run = command,
} = {}) {
  const read = (program, args, cwd) => run(program, args, cwd, { timeout: 5000 });
  const args = ['agent', 'installed'];
  try {
    const selector = await resolveWorktreeSelector({ repository, worktreeIdentity, worktreePath, run });
    if (selector) args.push('--worktree', selector);
    const { result: { agents } } = await orca(read, args);
    check(
      Array.isArray(agents) &&
        agents.every(agent => typeof agent?.id === 'string' && /^[\w.-]{1,80}$/.test(agent.id) &&
          typeof agent.name === 'string' && agent.name.trim() && agent.name.length <= 120) &&
        new Set(agents.map(agent => agent.id)).size === agents.length,
      'Orca 返回的已安装 Agent 列表无效',
    );
    return {
      status: 'available',
      agents: agents.map(({ id, name, default: isDefault }) => ({
        id,
        name: name.trim(),
        default: isDefault === true,
        managed: isManagedAgent(id),
      })),
    };
  } catch (error) {
    return {
      status: 'unavailable',
      agents: [],
      detail: error?.message ?? 'Orca 已安装 Agent 列表读取失败',
    };
  }
}

/** Query live model + reasoning effort catalog from Orca RuntimeClient. */
export async function readOrcaModelCatalog(
  repository,
  agent = DEFAULT_AGENT,
  {
    worktreePath,
    env = process.env,
    run = command,
    ttlMs = DEFAULT_CACHE_TTL_MS,
    refresh = false,
    now = Date.now,
    loadRuntimeClient,
    cache = run === command && env === process.env && !loadRuntimeClient ? modelCache : null,
  } = {},
) {
  const unavailable = { agent, source: 'unavailable', models: [], fetchedAt: null };
  if (!isManagedAgent(agent)) return unavailable;

  const filename = runtimeClientPath(env);
  if (!loadRuntimeClient && !path.isAbsolute(filename)) return unavailable;
  const canCache = ttlMs > 0 && now === Date.now && cache;
  const cacheKey = `${filename}\0${(repository ?? '').toLowerCase()}\0${worktreePath ?? ''}\0${agent}`;
  let pending;
  if (canCache) {
    const cached = cache.get(cacheKey);
    const age = now() - cached?.at;
    if (!refresh && cached?.value && age >= 0 && age < ttlMs) return cached.value;
    cache.delete(cacheKey);
    if (cache.size >= MAX_CACHED_CATALOGS) cache.delete(cache.keys().next().value);
    // A later probe, refresh or eviction replaces this probe's right to fill the cache.
    pending = {};
    cache.set(cacheKey, pending);
  }

  try {
    const RuntimeClient = loadRuntimeClient ? await loadRuntimeClient() : require(filename).RuntimeClient;
    const worktree = await resolveWorktreeSelector({ repository, worktreePath, run });
    const client = new RuntimeClient(undefined, 7000);
    const params = { agent, waitForListing: true, ...(worktree && { worktree }) };
    const { result } = await client.call('agentSession.modelCatalog', params, { timeoutMs: 7000 });
    if (!['probe', 'live-session'].includes(result?.origin) || !Array.isArray(result.models)) return unavailable;

    const choices = new Map();
    for (const row of result.models) {
      const normalized = normalizeModelCatalogEntry(row);
      if (!normalized || choices.has(normalized.id)) continue;
      choices.set(normalized.id, normalized);
    }
    if (!choices.size) return unavailable;
    const fetchedAt = typeof result.fetchedAt === 'string' || typeof result.fetchedAt === 'number'
      ? result.fetchedAt
      : new Date(now()).toISOString();
    const payload = {
      agent,
      source: 'orca',
      origin: result.origin,
      models: [...choices.values()],
      fetchedAt,
    };
    if (canCache && cache.get(cacheKey) === pending) {
      cache.set(cacheKey, { at: now(), value: payload });
    }
    return payload;
  } catch {
    return unavailable;
  } finally {
    if (canCache && cache.get(cacheKey) === pending) cache.delete(cacheKey);
  }
}

export const orcaAgentCatalogProvider = Object.freeze({
  id: 'orca',
  listInstalledAgents: readInstalledOrcaAgents,
  listModels: readOrcaModelCatalog,
});
