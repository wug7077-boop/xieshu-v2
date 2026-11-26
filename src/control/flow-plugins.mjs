import { existsSync } from 'node:fs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

export const GLOBAL_SCOPE = 'global';
export const FLOW_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;

// Built-in declarative flow plugin catalog. Add new entries here to register additional plugins.
export const FLOW_PLUGIN_CATALOG = Object.freeze([
  Object.freeze({
    id: 'orca-issue-display-name',
    name: 'Orca 工作树中文显示名',
    stage: '工单开工 · 建树阶段',
    description:
      '从 GitHub Issue 开工创建 Orca 工作树后，将显示名设置为「#<工单号> <工单标题>」，便于在 Orca 侧边栏识别任务。停用后对新开工的工单立即生效，不再生成或设置显示名，且不影响在途或历史 Run 重放。',
    scope: GLOBAL_SCOPE,
    defaultEnabled: true,
  }),
]);

const catalogById = new Map(FLOW_PLUGIN_CATALOG.map(entry => [entry.id, entry]));

function resolveEntry(id) {
  if (typeof id !== 'string' || !FLOW_PLUGIN_ID_PATTERN.test(id) || !catalogById.has(id)) {
    throw new Error('未知流程插件：' + String(id ?? ''));
  }
  return catalogById.get(id);
}

function validateScope(scope) {
  if (scope !== GLOBAL_SCOPE) {
    throw new Error('当前仅支持全局作用域（global）');
  }
  return scope;
}

function projectPluginState(entry, stored, scope) {
  return {
    id: entry.id,
    name: entry.name,
    stage: entry.stage,
    description: entry.description,
    scope,
    defaultEnabled: entry.defaultEnabled,
    enabled: stored ? Boolean(stored.enabled) : entry.defaultEnabled,
    updatedAt: stored?.updatedAt ?? null,
  };
}

export function flowPluginCatalog() {
  return FLOW_PLUGIN_CATALOG;
}

export async function isFlowPluginEnabled(id, { filename, scope = GLOBAL_SCOPE } = {}) {
  const entry = resolveEntry(id);
  const resolvedScope = validateScope(scope);
  const storePath = filename ?? await projectStorePath({ required: false });
  if (!storePath || !existsSync(storePath)) return entry.defaultEnabled;
  const store = openProjectStore(storePath, { readOnly: true });
  try {
    const stored = store.flowPlugin(entry.id, resolvedScope);
    return stored ? Boolean(stored.enabled) : entry.defaultEnabled;
  } finally {
    store.close();
  }
}

export async function listFlowPlugins({ filename, scope = GLOBAL_SCOPE } = {}) {
  const resolvedScope = validateScope(scope);
  const storePath = filename ?? await projectStorePath({ required: false });
  const storedById = new Map();
  if (storePath && existsSync(storePath)) {
    const store = openProjectStore(storePath, { readOnly: true });
    try {
      for (const row of store.flowPlugins(resolvedScope)) {
        if (row?.id) storedById.set(row.id, row);
      }
    } finally {
      store.close();
    }
  }
  return {
    scope: resolvedScope,
    plugins: FLOW_PLUGIN_CATALOG.map(entry => projectPluginState(entry, storedById.get(entry.id), resolvedScope)),
  };
}

export async function setFlowPluginEnabled(
  id,
  enabled,
  { filename, scope = GLOBAL_SCOPE, now = () => new Date().toISOString() } = {},
) {
  const entry = resolveEntry(id);
  const resolvedScope = validateScope(scope);
  if (typeof enabled !== 'boolean') {
    throw new Error('流程插件启停状态须为布尔值');
  }
  const storePath = filename ?? await projectStorePath();
  const store = openProjectStore(storePath);
  try {
    const record = store.transaction(() => {
      const next = { id: entry.id, scope: resolvedScope, enabled, updatedAt: now() };
      store.putFlowPlugin(next);
      return next;
    });
    return projectPluginState(entry, record, resolvedScope);
  } finally {
    store.close();
  }
}
