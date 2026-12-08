import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolveGlobalConfig, resolveProjectConfig } from '../platform/contracts/platform-settings.mjs';
import { configAuthorityPhase, isConfigAuthoritative } from './config-authority.mjs';

export function hookDatabaseMissing(filename) {
  if (!filename) return true;
  try {
    statSync(filename);
    return false;
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
  }
}

// Keep related reads on one snapshot. Closing also ends the read transaction.
export function readHookDatabase(filename, { timeout = 2000 }, reader) {
  if (!filename) return { status: 'missing' };
  let db;
  try {
    db = new DatabaseSync(filename, { readOnly: true, timeout });
    try {
      db.exec('BEGIN');
      return { status: 'ok', value: reader(db) };
    } finally {
      db.close();
    }
  } catch {
    return { status: !db && hookDatabaseMissing(filename) ? 'missing' : 'unreadable' };
  }
}

export function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function decode(row) {
  return JSON.parse(row.data);
}

function configDocument(row) {
  return row && {...JSON.parse(row.config_json), schemaVersion: row.schema_version};
}

export function readHookRegistry(filename, repository, pluginId, { timeout = 5500 } = {}) {
  const repo = repository.toLowerCase();
  return readHookDatabase(filename, { timeout }, db => {
    const row = hasTable(db, 'projects') && db.prepare('SELECT data FROM projects WHERE repository=?').get(repo);
    if (!row || decode(row).state === 'removed') return { registered: false };

    let pluginEnabled;
    let interactionChannel;
    if (isConfigAuthoritative(configAuthorityPhase(db))) {
      const {project_id: projectId} = db.prepare('SELECT project_id FROM project_identities WHERE repository=?').get(repo);
      if (pluginId === 'agent-pretool-guard') return {registered: true, pluginEnabled: true};

      const project = db.prepare('SELECT schema_version, config_json FROM project_config WHERE project_id=?').get(projectId);
      const {values} = resolveProjectConfig(configDocument(project));
      if (pluginId === 'agent-stop-guard') return {registered: true, pluginEnabled: values.guards.stop.enabled};

      const global = db.prepare("SELECT schema_version, config_json FROM global_config WHERE scope_key='global'").get();
      pluginEnabled = values.clarification.enabled;
      interactionChannel = resolveGlobalConfig(configDocument(global)).values.interaction.operatorChannel;
    } else {
      const plugins = hasTable(db, 'flow_plugins') && db.prepare('SELECT data FROM flow_plugins WHERE id=? AND scope=?');
      const setting = plugins && plugins.get(pluginId, 'repository:' + repo);
      if (pluginId !== 'requirement-clarification') {
        return {registered: true, pluginEnabled: setting ? Boolean(decode(setting).enabled) : true};
      }
      const channel = plugins && plugins.get('workbench-control', 'global');
      pluginEnabled = setting ? decode(setting).enabled === true : false;
      interactionChannel = (channel ? decode(channel).enabled ?? true : true) ? 'workbench' : 'main-agent';
    }
    return {
      registered: true,
      pluginEnabled,
      interactionChannel,
      topics: hasTable(db, 'clarification_topics')
        ? db.prepare('SELECT data FROM clarification_topics WHERE repository=? ORDER BY topic').all(repo).map(decode) : [],
      decisions: hasTable(db, 'investigation_decisions')
        ? db.prepare('SELECT data FROM investigation_decisions ORDER BY decision_id').all().map(decode) : [],
    };
  });
}
