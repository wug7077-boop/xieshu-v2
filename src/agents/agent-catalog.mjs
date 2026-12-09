import path from 'node:path';
import {
  DEFAULT_AGENT,
  isManagedAgent,
  normalizeModelCatalogEntry,
} from '../platform/contracts/agent-profiles.mjs';
import { check, command, orca, sourceRepo } from './native-orca.mjs';

const DEFAULT_CACHE_TTL_MS = 20_000;
const MODEL_CATALOG_TIMEOUT_MS = 10_000;
const MAX_CACHED_CATALOGS = 128;
const modelCache = new Map();

export function clearAgentModelCache() {
  modelCache.clear();
}

function orcaCli(env = process.env) {
  return env?.ORCA_CLI_COMMAND || (process.platform === 'linux' ? 'orca-ide' : 'orca');
}

function scopedRun(run, env, timeout) {
  return (program, args, cwd) => {
    const target = env === process.env || program === 'git' ? program : orcaCli(env);
    return run(target, args, cwd, env === process.env ? { timeout } : { timeout, environment: env });
  };
}

async function resolveWorktreeSelector({ repository, worktreeIdentity, worktreePath, run, env = process.env }) {
  const hasRepository = repository !== undefined && repository !== null;
  const hasIdentity = worktreeIdentity !== undefined && worktreeIdentity !== null;
  const hasPath = worktreePath !== undefined && worktreePath !== null;
  if (hasIdentity) {
    check(!hasRepository && !hasPath, '不能同时指定 worktreeIdentity 与 repository 或 worktreePath');
    check(typeof worktreeIdentity === 'string' && worktreeIdentity.length > 0 && !/[\s\p{C}]/u.test(worktreeIdentity), '工作树标识无效');
    return 'identity:' + worktreeIdentity;
  }
  if (hasPath) {
    check(typeof worktreePath === 'string' && path.isAbsolute(worktreePath) && !/[\r\n\0]/.test(worktreePath), '工作树路径须为绝对路径');
    if (hasRepository) {
      check(typeof repository === 'string' && repository.length > 0, '仓库标识无效');
      const read = scopedRun(run, env, 4000);
      await sourceRepo(repository, read);
      const origin = (await read('git', ['remote', 'get-url', 'origin'], worktreePath)).trim();
      const match = /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/(?:[^/@]+@)?github\.com\/|(?:git@)?github\.com:)([^/?#]+\/[^/?#]+?)(?:\.git)?$/i.exec(origin);
      check(match?.[1].toLowerCase() === repository.toLowerCase(), '工作树与目标仓库的 Git origin 不一致');
    }
    return 'path:' + worktreePath;
  }
  if (hasRepository) {
    check(typeof repository === 'string' && repository.length > 0, '仓库标识无效');
    const source = await sourceRepo(repository, scopedRun(run, env, 4000));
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

/** Query live model + reasoning effort catalog from the public Orca CLI. */
export async function readOrcaModelCatalog(
  repository,
  agent = DEFAULT_AGENT,
  {
    worktreeIdentity,
    worktreePath,
    env = process.env,
    run = command,
    ttlMs = DEFAULT_CACHE_TTL_MS,
    refresh = false,
    now = Date.now,
    cache = run === command && env === process.env ? modelCache : null,
  } = {},
) {
  const unavailable = { agent, source: 'unavailable', models: [], fetchedAt: null };
  if (!isManagedAgent(agent)) return unavailable;
  if (repository !== undefined && repository !== null && (typeof repository !== 'string' || !repository)) return unavailable;
  if (
    worktreeIdentity !== undefined &&
    worktreeIdentity !== null &&
    (typeof worktreeIdentity !== 'string' || !worktreeIdentity || /[\s\p{C}]/u.test(worktreeIdentity))
  ) {
    return unavailable;
  }
  if (
    worktreePath !== undefined &&
    worktreePath !== null &&
    (typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath) || /[\r\n\0]/.test(worktreePath))
  ) {
    return unavailable;
  }
  if (worktreeIdentity != null && (repository != null || worktreePath != null)) return unavailable;

  const cliTarget = `${orcaCli(env)}\0${env?.ORCA_USER_DATA_PATH ?? ''}`;
  const canCache = ttlMs > 0 && now === Date.now && cache;
  const cacheKey = `${cliTarget}\0${(repository ?? '').toLowerCase()}\0${worktreeIdentity ?? ''}\0${worktreePath ?? ''}\0${agent}`;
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
    const worktree = await resolveWorktreeSelector({ repository, worktreeIdentity, worktreePath, run, env });
    const args = ['agent', 'models', '--agent', agent, ...(worktree ? ['--worktree', worktree] : [])];
    const { result } = await orca(scopedRun(run, env, MODEL_CATALOG_TIMEOUT_MS), args);
    if (
      !result ||
      typeof result !== 'object' ||
      (result.agent !== undefined && result.agent !== agent) ||
      !['probe', 'live-session'].includes(result.origin) ||
      !Array.isArray(result.models)
    ) {
      return unavailable;
    }

    const choices = new Map();
    for (const row of result.models) {
      const normalized = normalizeModelCatalogEntry(row);
      if (!normalized || choices.has(normalized.id)) continue;
      choices.set(normalized.id, normalized);
    }
    if (!choices.size) return unavailable;
    const fetchedAt =
      (typeof result.fetchedAt === 'string' && result.fetchedAt.trim()) ||
      (typeof result.fetchedAt === 'number' && Number.isFinite(result.fetchedAt))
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
