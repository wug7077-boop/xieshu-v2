import { DEFAULT_GLOBAL_CONFIG, DEFAULT_PROJECT_CONFIG } from '../../platform/contracts/platform-settings.mjs';
import { CONTAINER_CONFIG_REGISTRY } from '../../platform/contracts/container-config.mjs';
import { containerConfigMigrationKey } from '../config-authority.mjs';
import { schemaInventory } from './db.mjs';

export { containerConfigMigrationKey };

export const terminalDeliveryEvent = `json_extract(data, '$.type') = 'delivery.changed' AND (
  json_extract(data, '$.delivery.phase') IN ('merged','closed','cancelled')
  OR (json_extract(data, '$.delivery.state') = 'ended' AND json_extract(data, '$.delivery.phase')
    IN ('failed','FAILED','timed_out','TIMED_OUT','CANCELLED','TERMINATED')))`;

export const threadReleaseTime = "json_extract(data,'$.releasedAt')";
// A generated column keeps four-value writes from older processes valid.
export const communicationThreadColumns = `thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
  session_id TEXT NOT NULL, data TEXT NOT NULL, released_at TEXT GENERATED ALWAYS AS (${threadReleaseTime}) STORED`;

export const agentProfilesSchema = `
    CREATE TABLE IF NOT EXISTS agent_profiles(scope TEXT NOT NULL, role TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(scope,role));`;

const configColumns = `
      schema_version INTEGER NOT NULL CHECK(schema_version >= 1),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
      config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(config_json) AND json_type(config_json) = 'object'),
      updated_at TEXT NOT NULL`;

export const configSchema = `
    CREATE TABLE IF NOT EXISTS global_config(
      scope_key TEXT PRIMARY KEY CHECK(scope_key = 'global'), ${configColumns});
    CREATE TABLE IF NOT EXISTS project_config(
      project_id TEXT PRIMARY KEY REFERENCES project_identities(project_id) ON DELETE RESTRICT, ${configColumns});
    CREATE TABLE IF NOT EXISTS container_config_overrides(
      project_id TEXT NOT NULL, container_id TEXT NOT NULL, ${configColumns},
      PRIMARY KEY(project_id,container_id),
      FOREIGN KEY(project_id,container_id) REFERENCES containers(project_id,container_id) ON DELETE RESTRICT);
    CREATE TABLE IF NOT EXISTS config_migrations(
      migration_key TEXT PRIMARY KEY, phase TEXT NOT NULL CHECK(phase IN ('shadow','cutover-frozen','retired')),
      source_digest TEXT, summary_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(summary_json)), updated_at TEXT NOT NULL);`;

export const registrySchema = `
    CREATE TABLE IF NOT EXISTS projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, repository TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operations(repository TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,id));
    CREATE TABLE IF NOT EXISTS injection_leases(
      lease_key TEXT PRIMARY KEY CHECK(lease_key='registry'), lease_id TEXT NOT NULL UNIQUE,
      intent TEXT NOT NULL CHECK(intent IN ('install','uninstall')), repository TEXT,
      state TEXT NOT NULL CHECK(state IN ('active','recovery-required')), owner_pid INTEGER NOT NULL CHECK(owner_pid>0),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    ${agentProfilesSchema}
    CREATE TABLE IF NOT EXISTS issue_approval_decisions(decision_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      issue INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_approvals(repository TEXT NOT NULL, issue INTEGER NOT NULL,
      decision_id TEXT NOT NULL, PRIMARY KEY(repository,issue));
    CREATE TABLE IF NOT EXISTS clarification_topics(repository TEXT NOT NULL, topic TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,topic));
    CREATE TABLE IF NOT EXISTS clarification_agreements(id TEXT PRIMARY KEY, repository TEXT NOT NULL, topic TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS clarification_agreements_topic ON clarification_agreements(repository,topic);
    CREATE TABLE IF NOT EXISTS clarification_checks(id INTEGER PRIMARY KEY, agreement TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS clarification_checks_agreement ON clarification_checks(agreement,id);
    CREATE TABLE IF NOT EXISTS investigation_decisions(decision_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_grants(digest TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_delivery_reservations(thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      issue INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_threads(${communicationThreadColumns});
    CREATE UNIQUE INDEX IF NOT EXISTS communication_threads_active_session
      ON communication_threads(session_id) WHERE released_at IS NULL;
    CREATE TABLE IF NOT EXISTS thread_drive_snapshots(thread_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_events(thread_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      operation_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread_id,sequence),
      UNIQUE(thread_id,operation_key));
    CREATE INDEX IF NOT EXISTS communication_events_done_report
      ON communication_events(thread_id, json_extract(data, '$.report.delegationId'))
      WHERE json_extract(data, '$.report.state') = 'done';
    CREATE INDEX IF NOT EXISTS communication_events_terminal_delivery
      ON communication_events(thread_id, sequence) WHERE ${terminalDeliveryEvent};
    CREATE INDEX IF NOT EXISTS communication_events_worker_report
      ON communication_events(thread_id, json_extract(data, '$.report.source.runId'), sequence)
      WHERE json_extract(data, '$.type') = 'worker.reported';
    CREATE TABLE IF NOT EXISTS wake_outbox(thread_id TEXT NOT NULL, operation_key TEXT NOT NULL,
      status TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread_id,operation_key));
    CREATE INDEX IF NOT EXISTS wake_outbox_pending ON wake_outbox(status,thread_id);
    CREATE TABLE IF NOT EXISTS communication_message_wakes(event_id TEXT PRIMARY KEY, done INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS communication_message_wakes_pending ON communication_message_wakes(done);
    CREATE TABLE IF NOT EXISTS workflow_transition_events(
      stream TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0),
      workflow_id TEXT NOT NULL, run_id TEXT NOT NULL, thread_id TEXT NOT NULL, repository TEXT NOT NULL,
      engine_version TEXT NOT NULL CHECK(engine_version = 'v2'), event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL, payload_digest TEXT NOT NULL, recorded_at TEXT NOT NULL,
      PRIMARY KEY(stream,epoch,sequence));
    CREATE TABLE IF NOT EXISTS workflow_transition_cursors(
      consumer_id TEXT NOT NULL, stream TEXT NOT NULL, epoch TEXT NOT NULL,
      last_sequence INTEGER NOT NULL CHECK(last_sequence >= 0), blocked_reason TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(consumer_id,stream,epoch));
    CREATE TABLE IF NOT EXISTS continuation_commands(
      thread_id TEXT NOT NULL, run_id TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('claim','finish')),
      operation_key TEXT NOT NULL, update_id TEXT NOT NULL UNIQUE, payload_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected')), result_json TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(thread_id,run_id,action,operation_key));
    CREATE TABLE IF NOT EXISTS continuation_command_payloads(
      update_id TEXT PRIMARY KEY REFERENCES continuation_commands(update_id) ON DELETE CASCADE,
      payload_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS continuation_finish_cutoffs(
      thread_id TEXT NOT NULL, run_id TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(thread_id,run_id));
    CREATE INDEX IF NOT EXISTS continuation_commands_pending ON continuation_commands(status,updated_at);
    CREATE TABLE IF NOT EXISTS merge_approval_commands(
      thread_id TEXT NOT NULL, run_id TEXT NOT NULL, operation_key TEXT NOT NULL,
      decision_id TEXT NOT NULL, pr INTEGER NOT NULL CHECK(pr > 0), sha TEXT NOT NULL,
      update_id TEXT NOT NULL UNIQUE, payload_digest TEXT NOT NULL, payload_json TEXT NOT NULL,
      file_written INTEGER NOT NULL DEFAULT 0 CHECK(file_written IN (0, 1)),
      status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected')), result_json TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(thread_id,run_id,operation_key));
    CREATE INDEX IF NOT EXISTS merge_approval_commands_pending ON merge_approval_commands(status,updated_at);
    CREATE INDEX IF NOT EXISTS merge_approval_commands_decision ON merge_approval_commands(thread_id,run_id,decision_id);
    CREATE INDEX IF NOT EXISTS merge_approval_commands_candidate ON merge_approval_commands(thread_id,run_id,pr,sha);
    CREATE TABLE IF NOT EXISTS review_risk_acceptance_commands(
      thread_id TEXT NOT NULL, run_id TEXT NOT NULL, operation_key TEXT NOT NULL,
      decision_id TEXT NOT NULL, sha TEXT NOT NULL,
      update_id TEXT NOT NULL UNIQUE, payload_digest TEXT NOT NULL, payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected')), result_json TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(thread_id,run_id,operation_key));
    CREATE INDEX IF NOT EXISTS review_risk_acceptance_commands_pending ON review_risk_acceptance_commands(status,updated_at);
    CREATE INDEX IF NOT EXISTS review_risk_acceptance_commands_decision ON review_risk_acceptance_commands(thread_id,run_id,decision_id);
    CREATE INDEX IF NOT EXISTS review_risk_acceptance_commands_candidate ON review_risk_acceptance_commands(thread_id,run_id,sha);
    CREATE TABLE IF NOT EXISTS issue_continuation_attempts(operation_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_delegations(thread_id TEXT NOT NULL, operation_id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(thread_id,operation_id));
    CREATE TABLE IF NOT EXISTS issue_candidate_rounds(thread_id TEXT NOT NULL, round TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(thread_id,round));
    CREATE TABLE IF NOT EXISTS issue_observer_configs(thread_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_observer_checks(thread_id TEXT NOT NULL, trigger TEXT NOT NULL, operation_key TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(thread_id,trigger,operation_key));
    CREATE TABLE IF NOT EXISTS worktree_names(repository TEXT NOT NULL, identity TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,identity));
    CREATE TABLE IF NOT EXISTS worktree_bindings(repository TEXT NOT NULL, identity TEXT NOT NULL, kind TEXT NOT NULL,
      operation_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(repository,identity,kind,operation_key));
    CREATE TABLE IF NOT EXISTS gate_intents(
      operation_key TEXT PRIMARY KEY, instance_id TEXT NOT NULL, gate_id TEXT NOT NULL, stage TEXT NOT NULL,
      provider TEXT NOT NULL, target_sha TEXT NOT NULL, base_sha TEXT NOT NULL, round INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('intent-recorded','dispatched','confirmed','reconcile-required','failed')),
      receipt_json TEXT, error_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gate_intents_target_idx ON gate_intents(instance_id, stage, target_sha);
    CREATE TABLE IF NOT EXISTS code_governance_bindings(
      repository TEXT PRIMARY KEY REFERENCES projects(repository) ON DELETE CASCADE,
      repository_display TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1 CHECK(schema_version >= 1),
      template TEXT NOT NULL,
      traits_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(traits_json) AND json_type(traits_json) = 'array'),
      tier TEXT NOT NULL CHECK(tier IN ('observe','standard','strict')),
      protected_paths_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(protected_paths_json) AND json_type(protected_paths_json) = 'array'),
      manifest_path TEXT NOT NULL DEFAULT 'docs/code-governance.json',
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
      binding_version TEXT,
      bound_at TEXT NOT NULL,
      bound_by TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS code_governance_waivers(
      waiver_id TEXT PRIMARY KEY,
      repository TEXT NOT NULL REFERENCES projects(repository) ON DELETE CASCADE,
      repository_display TEXT NOT NULL,
      gate_id TEXT NOT NULL,
      rule TEXT,
      reason TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','revoked')),
      proposed_by TEXT,
      proposed_at TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT,
      decision_note TEXT,
      signature TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS code_governance_waivers_repo_status
      ON code_governance_waivers(repository, status);
`;

export const identitySchema = `
  CREATE TABLE IF NOT EXISTS project_identities(
    project_id TEXT PRIMARY KEY NOT NULL, repository TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS containers(
    project_id TEXT NOT NULL, container_id TEXT NOT NULL, business_type TEXT NOT NULL, name TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','draining','tombstone')),
    generation INTEGER NOT NULL DEFAULT 1, config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(project_id, container_id), UNIQUE(project_id, business_type, name),
    FOREIGN KEY(project_id) REFERENCES project_identities(project_id) ON DELETE RESTRICT
  );
  CREATE TABLE IF NOT EXISTS instances(
    project_id TEXT NOT NULL, container_id TEXT NOT NULL, instance_id TEXT NOT NULL, external_ref TEXT,
    state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','draining','closed','tombstone')),
    generation INTEGER NOT NULL DEFAULT 1, definition_version TEXT, pinned_config_digest TEXT,
    legacy_workflow_id TEXT, legacy_thread_id TEXT, data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(project_id, container_id, instance_id),
    FOREIGN KEY(project_id, container_id) REFERENCES containers(project_id, container_id) ON DELETE RESTRICT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS instances_legacy_workflow_uidx
    ON instances(project_id, legacy_workflow_id) WHERE legacy_workflow_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS instances_legacy_thread_uidx
    ON instances(project_id, legacy_thread_id) WHERE legacy_thread_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS instances_external_ref_idx ON instances(project_id, external_ref);
  CREATE TABLE IF NOT EXISTS resource_bindings(
    binding_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, container_id TEXT NOT NULL, instance_id TEXT NOT NULL,
    resource_kind TEXT NOT NULL, resource_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
    data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    FOREIGN KEY(project_id, container_id, instance_id) REFERENCES instances(project_id, container_id, instance_id)
      ON DELETE RESTRICT
  );
  CREATE INDEX IF NOT EXISTS resource_bindings_instance_idx ON resource_bindings(project_id, container_id, instance_id);
  CREATE INDEX IF NOT EXISTS resource_bindings_resource_idx ON resource_bindings(resource_kind, resource_key);
  CREATE TABLE IF NOT EXISTS lifecycle_tombstones(
    tombstone_id TEXT PRIMARY KEY NOT NULL,
    entity_kind TEXT NOT NULL CHECK(entity_kind IN ('project','container','instance','resource_binding')),
    project_id TEXT NOT NULL, container_id TEXT, instance_id TEXT, generation INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed')),
    data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS lifecycle_tombstones_project_idx ON lifecycle_tombstones(project_id, status);
`;

export const streamSchema = `
  CREATE TABLE IF NOT EXISTS command_receipts(
    scope_key TEXT NOT NULL, actor_scope TEXT NOT NULL, operation_key TEXT NOT NULL, command_type TEXT NOT NULL,
    payload_digest TEXT NOT NULL, status INTEGER NOT NULL, receipt_json TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(scope_key, actor_scope, operation_key)
  );
  CREATE TABLE IF NOT EXISTS change_stream(
    change_seq INTEGER PRIMARY KEY AUTOINCREMENT, repository TEXT NOT NULL, thread_id TEXT,
    project_id TEXT, container_id TEXT, instance_id TEXT, entity_kind TEXT NOT NULL, event_type TEXT NOT NULL,
    data TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS change_stream_repository_seq ON change_stream(repository,change_seq);
  CREATE INDEX IF NOT EXISTS change_stream_thread_seq ON change_stream(thread_id,change_seq);
`;

// These SQL expressions describe the public subscription projection. Both snapshots and
// changes use them, including when an older CLI writes directly to the migrated tables.
// The row alias is replaced with NEW/OLD for triggers or src for the snapshot SELECT.
const projectOwner = '(SELECT repository FROM project_identities WHERE project_id=src.project_id)';
const threadOwner = '(SELECT repository FROM communication_threads WHERE thread_id=src.thread_id)';
const agentProfileThread = "CASE WHEN src.scope LIKE 'thread:%' THEN substr(src.scope,8) END";
const projectIdentity = "(SELECT project_id FROM project_identities WHERE repository=src.repository)";
const threadScope = {
  thread: 'src.thread_id',
  project: "(SELECT json_extract(data,'$.projectId') FROM communication_threads WHERE thread_id=src.thread_id)",
  container: "(SELECT json_extract(data,'$.containerId') FROM communication_threads WHERE thread_id=src.thread_id)",
  instance: "(SELECT json_extract(data,'$.instanceId') FROM communication_threads WHERE thread_id=src.thread_id)",
};
const legacyAcceptance = (repository, workflow) => `EXISTS (SELECT 1 FROM operations o WHERE o.repository=${repository}
  AND o.id=${workflow} AND json_extract(o.data,'$.intakeRequest.acceptance')='read-only')`;
const instanceBusiness = `CASE WHEN ${legacyAcceptance(projectOwner, 'src.legacy_workflow_id')} THEN 'acceptance'
  ELSE (SELECT business_type FROM containers c WHERE c.project_id=src.project_id AND c.container_id=src.container_id) END`;
const instanceData = `json_object('projectId',src.project_id,'containerId',src.container_id,'instanceId',src.instance_id,
  'state',src.state,'generation',src.generation,'externalRef',src.external_ref,'legacyThreadId',src.legacy_thread_id,
  'businessType',${instanceBusiness})`;
const instanceWithReport = `json_set(${instanceData},'$.acceptanceReport',src.data->'$.report')`;
const reportChanged = `(src.data->'$.report') IS NOT (OLD.data->'$.report')`;
const threadBusiness = `CASE WHEN json_extract(src.data,'$.instanceId') IS NULL
  AND ${legacyAcceptance('src.repository', "src.thread_id||'-intake'")} THEN 'acceptance'
  ELSE coalesce((SELECT c.business_type FROM project_identities p JOIN containers c USING(project_id)
    WHERE p.repository=src.repository AND c.container_id=coalesce(json_extract(src.data,'$.containerId'),
      (SELECT i.container_id FROM instances i WHERE i.project_id=p.project_id AND i.legacy_thread_id=src.thread_id))),
    CASE WHEN json_extract(src.data,'$.issue') IS NOT NULL THEN 'single-pr' ELSE 'task' END) END`;
const shadowReviewProfileGuard = 'CASE WHEN json_valid(';
const shadowReviewProfileSql = `${shadowReviewProfileGuard}src.data) THEN ` +
  "json_extract(src.data,'$.role')='review' AND " +
  `json_extract(src.data,'$.shadowMigration')='${containerConfigMigrationKey}' ELSE 0 END`;
export const agentProfileStreamSource = {
  table: 'agent_profiles', list: 'agentProfiles', kind: 'agent-profile',
  repository: `CASE WHEN ${shadowReviewProfileSql} THEN NULL WHEN src.scope='global' THEN 'global' ` +
    "WHEN src.scope LIKE 'repository:%' THEN substr(src.scope,12) " +
    `ELSE (SELECT repository FROM communication_threads WHERE thread_id=${agentProfileThread}) END`,
  thread: agentProfileThread, data: 'src.data',
  updated: {
    eventType: `CASE WHEN ${shadowReviewProfileSql.replaceAll('src.', 'OLD.')} ` +
      "THEN 'agent-profile.created' ELSE 'agent-profile.updated' END",
  },
};

export const configStreamWhen = `EXISTS (SELECT 1 FROM config_migrations WHERE migration_key='${containerConfigMigrationKey}'
  AND phase IN ('cutover-frozen','retired'))`;

function configStreamSource({sections, ...source}) {
  // Allowlist section names too, so a direct database writer cannot publish arbitrary text as metadata.
  const sectionNames = [...new Set(sections)].sort().map(section => `'${section}'`).join(',');
  const sectionValue = "src.config_json -> ('$.' || value)";
  const repository = `'repository',${source.repository}`;
  const identity = [repository, source.project && `'projectId',${source.project}`,
    source.container && `'containerId',${source.container}`].filter(Boolean).join(',');
  const data = previous => `json_object(${identity},'schemaVersion',src.schema_version,
    'revision',src.revision,'updatedAt',src.updated_at,'changedSections',json(
      (SELECT json_group_array(value) FROM json_each(json_array(${sectionNames}))
        WHERE (${sectionValue}) IS NOT ${previous})))`;
  return {...source, when: configStreamWhen, data: data('NULL'),
    updated: {data: data("(OLD.config_json -> ('$.' || value))")}};
}

export const configStreamSources = [
  configStreamSource({table: 'global_config', list: 'globalConfigs', kind: 'global-config',
    repository: "'global'", sections: Object.keys(DEFAULT_GLOBAL_CONFIG)}),
  configStreamSource({table: 'project_config', list: 'projectConfigs', kind: 'project-config',
    repository: projectOwner, project: 'src.project_id', sections: Object.keys(DEFAULT_PROJECT_CONFIG)}),
  configStreamSource({table: 'container_config_overrides', list: 'containerConfigs', kind: 'container-config',
    repository: projectOwner, project: 'src.project_id', container: 'src.container_id',
    sections: Object.values(CONTAINER_CONFIG_REGISTRY).flatMap(definition =>
      definition.fields.map(field => field.split('.')[0]))}),
];

export const streamSources = [
  {table: 'projects', list: 'projects', kind: 'project', repository: 'src.repository',
    project: projectIdentity,
    data: `json_object('projectId',${projectIdentity},'repository',src.repository,'state',json_extract(src.data,'$.state'))`},
  agentProfileStreamSource,
  ...configStreamSources,
  {table: 'containers', list: 'containers', kind: 'container', repository: projectOwner,
    project: 'src.project_id', container: 'src.container_id',
    data: "json_object('projectId',src.project_id,'containerId',src.container_id,'businessType',src.business_type," +
      "'name',src.name,'state',src.state,'generation',src.generation)"},
  {table: 'instances', list: 'instances', kind: 'instance', repository: projectOwner,
    project: 'src.project_id', container: 'src.container_id', instance: 'src.instance_id',
    data: instanceData, snapshotData: instanceWithReport,
    updated: {
      thread: `CASE WHEN ${reportChanged} THEN src.legacy_thread_id END`,
      data: `CASE WHEN ${reportChanged} THEN ${instanceWithReport} ELSE ${instanceData} END`,
    }},
  {table: 'resource_bindings', list: 'bindings', kind: 'resource-binding', repository: projectOwner,
    project: 'src.project_id', container: 'src.container_id', instance: 'src.instance_id',
    data: "json_object('projectId',src.project_id,'containerId',src.container_id,'instanceId',src.instance_id," +
      "'bindingId',src.binding_id,'resourceKind',src.resource_kind,'resourceKey',src.resource_key,'state',src.state)"},
  {table: 'lifecycle_tombstones', list: 'tombstones', kind: 'tombstone', repository: projectOwner,
    project: 'src.project_id', container: 'src.container_id', instance: 'src.instance_id',
    data: "json_object('projectId',src.project_id,'containerId',src.container_id,'instanceId',src.instance_id," +
      "'tombstoneId',src.tombstone_id,'entityKind',src.entity_kind,'status',src.status,'generation',src.generation)"},
  {table: 'communication_threads', list: 'threads', kind: 'thread', repository: 'src.repository',
    thread: 'src.thread_id', project: "json_extract(src.data,'$.projectId')", container: "json_extract(src.data,'$.containerId')",
    instance: "json_extract(src.data,'$.instanceId')", data: `json_set(src.data,'$.businessType',${threadBusiness})`, inserted: "'thread.bound'"},
  {table: 'thread_drive_snapshots', list: 'driveSnapshots', kind: 'thread-drive', repository: threadOwner,
    ...threadScope, data: "json_object('threadId',src.thread_id,'observedAt',src.updated_at," +
      "'revision',json_extract(src.data,'$.revision'),'terminal',json_extract(src.data,'$.terminal'))"},
  {table: 'communication_events', list: 'events', kind: 'communication-event', repository: threadOwner,
    ...threadScope, data: "json_remove(src.data,'$.content')", inserted: "coalesce(json_extract(src.data,'$.type'),'communication-event.created')"},
  {table: 'code_governance_bindings', list: 'codeGovernanceBindings', kind: 'code-governance-binding',
    repository: 'src.repository', project: projectIdentity,
    data: `json_object('repository',src.repository_display,'schemaVersion',src.schema_version,'template',src.template,
      'traits',json(src.traits_json),'tier',src.tier,'protectedPaths',json(src.protected_paths_json),
      'manifestPath',src.manifest_path,'revision',src.revision,'bindingVersion',src.binding_version,
      'boundAt',src.bound_at,'boundBy',src.bound_by,'updatedAt',src.updated_at)`},
  {table: 'code_governance_waivers', list: 'codeGovernanceWaivers', kind: 'code-governance-waiver',
    repository: 'src.repository', project: projectIdentity,
    data: `json_object('id',src.waiver_id,'repository',src.repository_display,'gateId',src.gate_id,'rule',src.rule,
      'reason',src.reason,'expiresAt',src.expires_at,'status',src.status,'proposedBy',src.proposed_by,
      'proposedAt',src.proposed_at,'decidedBy',src.decided_by,'decidedAt',src.decided_at,
      'decisionNote',src.decision_note,'signature',src.signature,'updatedAt',src.updated_at)`},
];

export function streamTriggers(source) {
  return ['INSERT', 'UPDATE', 'DELETE'].map(verb => {
    const {table, kind, repository, thread, project, container, instance, data, when} =
      verb === 'UPDATE' ? {...source, ...source.updated} : source;
    const type = {INSERT: source.inserted ?? `'${kind}.created'`, UPDATE: source.updated?.eventType ?? `'${kind}.updated'`, DELETE: `'${kind}.deleted'`}[verb];
    const values = [repository, thread, project, container, instance, `'${kind}'`, type, data].map(v => v ?? 'NULL').join(',');
    // A legacy orphan has no authorizable owner. Its repair can subsequently emit a scoped row.
    return `
      CREATE TRIGGER IF NOT EXISTS stream_${table}_${verb} AFTER ${verb} ON ${table}${when ? ' WHEN ' + when : ''}
      BEGIN
        INSERT INTO change_stream(repository,thread_id,project_id,container_id,instance_id,entity_kind,event_type,data)
        SELECT ${values} WHERE ${repository} IS NOT NULL;
      END;`.replaceAll('src.', verb === 'DELETE' ? 'OLD.' : 'NEW.');
  }).join('');
}

export const registryDDL = registrySchema + identitySchema + configSchema + streamSchema +
  streamSources.map(streamTriggers).join('');

export const requiredSchema = schemaInventory(registryDDL);
export const shadowReviewProfileGuardText = shadowReviewProfileGuard;
