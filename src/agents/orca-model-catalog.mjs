import { readOrcaModelCatalog } from './agent-catalog.mjs';

export async function readOrcaAgentModels(repository, agent = 'claude', options = {}) {
  const catalog = await readOrcaModelCatalog(repository, agent, { ttlMs: 0, ...options });
  if (catalog.source !== 'orca') return { source: 'unavailable', models: [] };
  return {
    source: 'orca',
    models: catalog.models.map(({ id, label }) => ({ id, label })),
  };
}

export async function readOrcaClaudeModels(repository, options) {
  return readOrcaAgentModels(repository, 'claude', options);
}
