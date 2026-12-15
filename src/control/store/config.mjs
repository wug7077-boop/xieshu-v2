import { isDeepStrictEqual } from 'node:util';
import { singlePrContainerConfig } from '../../domain/project.mjs';
import { defaultContainerId } from './identity.mjs';
import {
  applyGlobalConfigPatch, applyProjectConfigPatch, configError,
  parseGlobalConfig, parseProjectConfig,
} from '../../platform/contracts/platform-settings.mjs';
import {
  applyContainerOverridePatch, parseContainerOverrides, validateParentChangeImpact,
} from '../../platform/contracts/container-config.mjs';
import { configAuthorityPhase } from '../config-authority.mjs';

export function configStore(db, atomic, hasTable, migration) {
  const empty = () => ({document: {schemaVersion: 1}, revision: 0, updatedAt: null});
  const decode = row => row ? {
    document: {...JSON.parse(row.config_json), schemaVersion: row.schema_version},
    revision: row.revision, updatedAt: row.updated_at,
  } : empty();
  const scope = (table, keys) => {
    const where = keys.map(key => key + '=?').join(' AND ');
    return {
      read: (...ids) => decode(hasTable(table) ? db.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(...ids) : null),
      write(ids, {document, revision, updatedAt}) {
        const {schemaVersion, ...fields} = document;
        db.prepare(`INSERT INTO ${table}(${keys.join(',')},schema_version,revision,config_json,updated_at)
          VALUES(${keys.map(() => '?').join(',')},?,?,?,?) ON CONFLICT(${keys.join(',')}) DO UPDATE SET
          schema_version=excluded.schema_version, revision=excluded.revision,
          config_json=excluded.config_json, updated_at=excluded.updated_at`)
          .run(...ids, schemaVersion, revision, JSON.stringify(fields), updatedAt);
      },
    };
  };
  const global = scope('global_config', ['scope_key']);
  const project = scope('project_config', ['project_id']);
  const container = scope('container_config_overrides', ['project_id', 'container_id']);
  function validateChildren(projectId, {profile, pathPolicy, pathAllowlist}, projectConfig, proposed) {
    // Tombstoned children retain their override for history but no longer inherit project settings.
    const activeChildren = !migration && !proposed ? " AND state<>'tombstone'" : '';
    const containers = db.prepare(`SELECT container_id, business_type, config_json FROM containers
      WHERE project_id=?${activeChildren}`).all(projectId).map(({container_id: containerId, business_type: businessType, config_json}) => ({
        containerId, businessType,
        declared: !migration ? JSON.parse(config_json)
          : containerId === defaultContainerId ? singlePrContainerConfig(profile) : profile.containers?.[containerId],
        overrides: proposed?.containerId === containerId ? proposed.document
          : container.read(projectId, containerId).document,
      })).filter(child => proposed ? child.containerId === proposed.containerId
        : Object.keys(child.overrides).length > 1 || (!migration && child.declared?.guardFloor !== undefined));
    const conflicts = validateParentChangeImpact({
      containers, projectConfig, projectPathPolicy: pathPolicy, projectPathAllowlist: pathAllowlist,
    });
    if (conflicts.length) {
      throw Object.assign(configError('config-child-conflict', '配置与容器约束冲突'), {conflicts});
    }
  }
  function put(target, ids, input, options, parse, patch, validate) {
    return atomic(() => {
      const {expectedRevision, updatedAt = new Date().toISOString()} = options;
      const current = target.read(...ids);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw configError('invalid-config-revision', 'expectedRevision 须为非负安全整数');
      }
      if (expectedRevision !== current.revision) {
        throw Object.assign(new Error('配置 revision 已变化'), {
          code: 'config-revision-conflict', status: 409, revision: current.revision,
        });
      }
      const document = Object.hasOwn(input ?? {}, 'schemaVersion') ? parse(input) : patch(current.document, input).document;
      if (isDeepStrictEqual(document, current.document)) return {...current, changed: false};
      validate?.(document);
      const next = {document, revision: current.revision + 1, updatedAt};
      target.write(ids, next);
      return {...next, changed: true};
    });
  }
  const requireProject = projectId => {
    const owner = db.prepare(`SELECT i.project_id, p.data FROM project_identities i
      JOIN projects p USING(repository) WHERE i.project_id=?`).get(projectId);
    if (!owner) throw configError('config-owner-missing', '配置所属项目不存在');
    return JSON.parse(owner.data);
  };
  const configMigration = migrationKey => {
    if (!hasTable('config_migrations')) return null;
    const row = db.prepare('SELECT * FROM config_migrations WHERE migration_key=?').get(migrationKey);
    return row ? {
      migrationKey, phase: row.phase, sourceDigest: row.source_digest,
      summary: JSON.parse(row.summary_json), updatedAt: row.updated_at,
    } : null;
  };
  return {
    validateChildren,
    globalConfig: () => global.read('global'),
    putGlobalConfig: (input, options = {}) => put(global, ['global'], input, options, parseGlobalConfig, applyGlobalConfigPatch),
    projectConfig: project.read,
    putProjectConfig: (projectId, input, options = {}) => put(project, [projectId], input, options,
      parseProjectConfig, applyProjectConfigPatch, document => validateChildren(projectId, requireProject(projectId), document)),
    containerConfigOverride: container.read,
    containerConfigOverrides: projectId => !hasTable('container_config_overrides') ? []
      : db.prepare('SELECT * FROM container_config_overrides WHERE project_id=? ORDER BY container_id').all(projectId)
        .map(row => ({containerId: row.container_id, ...decode(row)})),
    putContainerConfigOverride: (projectId, containerId, input, options = {}) => atomic(() => {
      const row = db.prepare('SELECT business_type FROM containers WHERE project_id=? AND container_id=?')
        .get(projectId, containerId);
      if (!row) throw configError('config-owner-missing', '配置所属容器不存在');
      const type = row.business_type;
      return put(container, [projectId, containerId], input, options, document => parseContainerOverrides(type, document),
        (current, patch) => applyContainerOverridePatch(type, current, patch),
        document => validateChildren(projectId, requireProject(projectId), project.read(projectId).document, {containerId, document}));
    }),
    configMigration,
    putConfigMigration: ({migrationKey, phase, sourceDigest = null, summary = {}, updatedAt = new Date().toISOString()}) =>
      atomic(() => {
        const next = {migrationKey, phase, sourceDigest, summary};
        const previous = configMigration(migrationKey);
        if (previous && isDeepStrictEqual({...next, updatedAt: previous.updatedAt}, previous)) return previous;
        db.prepare(`INSERT INTO config_migrations(migration_key,phase,source_digest,summary_json,updated_at)
          VALUES(?,?,?,?,?) ON CONFLICT(migration_key) DO UPDATE SET phase=excluded.phase,
          source_digest=excluded.source_digest, summary_json=excluded.summary_json, updated_at=excluded.updated_at`)
          .run(migrationKey, phase, sourceDigest, JSON.stringify(summary), updatedAt);
        return {...next, updatedAt};
      }),
  };
}
