export const containerConfigMigrationKey = 'container-config-v1';

export function configAuthorityPhase(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='config_migrations'").get();
  return (exists && db.prepare('SELECT phase FROM config_migrations WHERE migration_key=?')
    .get(containerConfigMigrationKey)?.phase) ?? 'legacy';
}

export const isConfigAuthoritative = phase => phase === 'cutover-frozen' || phase === 'retired';
