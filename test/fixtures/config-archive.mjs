import { DatabaseSync } from 'node:sqlite';

// Reconstruct the archived format for migration tests. Production registries
// initialize directly with the current configuration schema.
export function seedConfigArchive(db) {
  db.exec(`
    DELETE FROM config_migrations WHERE migration_key='container-config-v1';
    CREATE TABLE flow_plugins(id TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(id,scope));
  `);
  for (const verb of ['INSERT', 'UPDATE', 'DELETE']) {
    const row = verb === 'DELETE' ? 'OLD' : 'NEW';
    db.exec(`CREATE TRIGGER stream_flow_plugins_${verb} AFTER ${verb} ON flow_plugins
      BEGIN INSERT INTO change_stream(repository,entity_kind,event_type,data)
      SELECT CASE WHEN ${row}.scope='global' THEN 'global'
        WHEN ${row}.scope LIKE 'repository:%' THEN substr(${row}.scope,12) END,
        'flow-plugin', 'flow-plugin.${verb.toLowerCase()}',
        json_object('id',${row}.id,'scope',${row}.scope,'enabled',${row}.data->'$.enabled',
          'updatedAt',json_extract(${row}.data,'$.updatedAt'))
      WHERE ${row}.scope='global' OR ${row}.scope LIKE 'repository:%';
      END`);
  }
}

export function putArchivedSetting(filename, record) {
  const db = new DatabaseSync(filename);
  try {
    db.prepare(`INSERT INTO flow_plugins VALUES(?,?,?)
      ON CONFLICT(id,scope) DO UPDATE SET data=excluded.data`)
      .run(record.id, record.scope ?? 'global', JSON.stringify(record));
  } finally {
    db.close();
  }
}

export const archivedContainerScope = (repository, id) => 'container:' + JSON.stringify([repository.toLowerCase(), id]);
