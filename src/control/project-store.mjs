import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
export { projectStorePath } from '../agents/project-registry.mjs';
import { parseGovernanceBinding, parseGovernanceWaiver } from '../domain/code-governance.mjs';
import { projectCommunication } from '../domain/communication.mjs';
import { mergeGuardFloor } from '../domain/guard-floor.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { parseProject, singlePrContainerConfig } from '../domain/project.mjs';

import {
  applyGlobalConfigPatch, applyProjectConfigPatch, configError, DEFAULT_GLOBAL_CONFIG, DEFAULT_PROJECT_CONFIG,
  parseGlobalConfig, parseProjectConfig, resolveProjectConfig,
} from '../platform/contracts/platform-settings.mjs';
import {
  applyContainerOverridePatch, CONTAINER_CONFIG_REGISTRY, containerConfigContract, parseContainerOverrides,
  resolveContainerConfig, validateParentChangeImpact,
} from '../platform/contracts/container-config.mjs';
import { configAuthorityPhase, containerConfigMigrationKey } from './config-authority.mjs';
import { wakeForEvent } from './wake-outbox.mjs';

export const repositoryKey = repository => repository.toLowerCase();

export function ownerIsDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Permission errors and unknown failures do not prove the owner has exited.
    return error.code === 'ESRCH';
  }
}

const terminalDeliveryEvent = `json_extract(data, '$.type') = 'delivery.changed' AND (
  json_extract(data, '$.delivery.phase') IN ('merged','closed','cancelled')
  OR (json_extract(data, '$.delivery.state') = 'ended' AND json_extract(data, '$.delivery.phase')
    IN ('failed','FAILED','timed_out','TIMED_OUT','CANCELLED','TERMINATED')))`;

const threadReleaseTime = "json_extract(data,'$.releasedAt')";
// A generated column keeps four-value writes from older processes valid.
const communicationThreadColumns = `thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
  session_id TEXT NOT NULL, data TEXT NOT NULL, released_at TEXT GENERATED ALWAYS AS (${threadReleaseTime}) STORED`;

const agentProfilesSchema = `
    CREATE TABLE IF NOT EXISTS agent_profiles(scope TEXT NOT NULL, role TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(scope,role));`;

const configColumns = `
      schema_version INTEGER NOT NULL CHECK(schema_version >= 1),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
      config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(config_json) AND json_type(config_json) = 'object'),
      updated_at TEXT NOT NULL`;

const configSchema = `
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

export { containerConfigMigrationKey };

const registrySchema = `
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

const identitySchema = `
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

const streamSchema = `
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
const agentProfileStreamSource = {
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

const configStreamWhen = `EXISTS (SELECT 1 FROM config_migrations WHERE migration_key='${containerConfigMigrationKey}'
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

const configStreamSources = [
  configStreamSource({table: 'global_config', list: 'globalConfigs', kind: 'global-config',
    repository: "'global'", sections: Object.keys(DEFAULT_GLOBAL_CONFIG)}),
  configStreamSource({table: 'project_config', list: 'projectConfigs', kind: 'project-config',
    repository: projectOwner, project: 'src.project_id', sections: Object.keys(DEFAULT_PROJECT_CONFIG)}),
  configStreamSource({table: 'container_config_overrides', list: 'containerConfigs', kind: 'container-config',
    repository: projectOwner, project: 'src.project_id', container: 'src.container_id',
    sections: Object.values(CONTAINER_CONFIG_REGISTRY).flatMap(definition =>
      definition.fields.map(field => field.split('.')[0]))}),
];

const streamSources = [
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

function streamTriggers(source) {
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

const registryDDL = registrySchema + identitySchema + configSchema + streamSchema +
  streamSources.map(streamTriggers).join('');

const fencedState = state => state === 'draining' || state === 'tombstone';
const lifecycleConflict = message => Object.assign(new Error(message), {status: 409});

// Call under the same registry write transaction as the new binding/admission.
function assertScopeOpen(db, {projectId, containerId, instanceId}, {recovering = false} = {}) {
  const blocked = state => fencedState(state) && !(recovering && state === 'draining');
  const container = db.prepare('SELECT state FROM containers WHERE project_id=? AND container_id=?').get(projectId, containerId);
  if (blocked(container?.state)) throw lifecycleConflict(`容器 ${containerId} 已进入 ${container.state}`);
  if (instanceId != null) {
    const instance = db.prepare('SELECT state FROM instances WHERE project_id=? AND container_id=? AND instance_id=?')
      .get(projectId, containerId, instanceId);
    if (blocked(instance?.state)) throw lifecycleConflict(`实例 ${instanceId} 已进入 ${instance.state}`);
  }
}

// A completed intake still identifies the subject of a writer for its workflow.
const issueIntake = `json_extract(data,'$.type')='issueTaskIntake' OR (json_extract(data,'$.type')='parallelSliceCollection' AND
    (coalesce(json_extract(data,'$.intakeRequest.issue'),json_extract(data,'$.issue')) IS NOT NULL
      OR matches_issue_intake(repository,workflow_id)))`;

// Resolve both prospective and recorded operations by the same scope rules.
// Before the first workflow backfill a legacy thread can already own an instance.
const operationScopes = `workflow_ids AS (
    SELECT *, coalesce(json_extract(data,'$.workflowId'),id) AS workflow_id FROM scoped_operations
  ), workflow_history AS (
    SELECT repository, data, coalesce(json_extract(data,'$.workflowId'),id) AS workflow_id FROM operations
    WHERE repository IN (SELECT repository FROM scoped_operations)
  ), operation_subjects AS (
    SELECT *, CASE WHEN substr(workflow_id,-7)='-intake' AND
      (${issueIntake} OR (json_extract(data,'$.type')='writer' AND (repository,workflow_id) IN
        (SELECT repository,workflow_id FROM workflow_history WHERE ${issueIntake})))
      THEN substr(workflow_id,1,length(workflow_id)-7) ELSE workflow_id END AS subject
    FROM workflow_ids
  ), linked_operations AS (
    SELECT o.id, o.data, w.container_id AS workflow_container, w.instance_id AS workflow_instance,
      t.container_id AS thread_container, t.instance_id AS thread_instance
    FROM operation_subjects o LEFT JOIN instances w ON w.project_id=$projectId AND w.legacy_workflow_id=o.workflow_id
    LEFT JOIN instances t ON t.project_id=$projectId AND
      (w.instance_id IS NULL OR (w.legacy_thread_id IS NULL AND o.subject<>o.workflow_id
        AND json_extract(o.data,'$.type')='writer' AND json_extract(o.data,'$.containerId') IS NULL
        AND json_extract(o.data,'$.instanceId') IS NULL)) AND t.legacy_thread_id=(
      SELECT c.thread_id FROM communication_threads c
      WHERE c.repository=o.repository AND json_extract(c.data,'$.instanceId') IS NULL
        AND coalesce(json_extract(c.data,'$.task'),c.thread_id)=o.subject
      ORDER BY (json_extract(c.data,'$.task')=c.thread_id), c.thread_id LIMIT 1)
  ), owners AS (
    SELECT id, coalesce(json_extract(data,'$.containerId'),workflow_container,thread_container,$defaultContainerId) AS containerId,
      coalesce(json_extract(data,'$.instanceId'),workflow_instance,thread_instance) AS instanceId FROM linked_operations
    -- Draining postpones backfill's merge of a writer-only workflow with its issue thread.
    UNION ALL SELECT id, thread_container, thread_instance FROM linked_operations
      WHERE workflow_instance IS NOT NULL AND thread_instance IS NOT NULL
  )`;

function lifecycleBlockers(db, {projectId, containerId, instanceId = null}) {
  // Old operation rows belong to their registered workflow, or the default
  // single-PR container before backfill. Thread aliases are project-scoped.
  const query = `WITH scoped_operations AS (
      SELECT * FROM operations WHERE repository=(SELECT repository FROM project_identities WHERE project_id=$projectId)
        AND json_extract(data,'$.state') IS NOT 'done'
    ), ${operationScopes}, children AS (
      SELECT * FROM instances WHERE project_id=$projectId AND container_id=$containerId
        AND ($instanceId IS NULL OR instance_id=$instanceId)
    ), threads AS (
      SELECT legacy_thread_id AS thread_id FROM children WHERE legacy_thread_id IS NOT NULL
      UNION SELECT t.thread_id FROM communication_threads t JOIN project_identities p USING(repository)
        LEFT JOIN instances i ON i.project_id=p.project_id AND i.legacy_thread_id=t.thread_id
        LEFT JOIN instances w ON w.project_id=p.project_id AND w.legacy_workflow_id=t.thread_id
          AND w.legacy_thread_id IS NULL AND i.instance_id IS NULL AND json_extract(t.data,'$.instanceId') IS NULL
        WHERE p.project_id=$projectId
          AND coalesce(json_extract(t.data,'$.containerId'),i.container_id,w.container_id,
            CASE WHEN EXISTS (SELECT 1 FROM containers d WHERE d.project_id=p.project_id AND d.container_id=$defaultContainerId)
              THEN $defaultContainerId WHEN json_extract(t.data,'$.task') IS NOT NULL THEN $taskContainerId END)=$containerId
          AND ($instanceId IS NULL OR coalesce(json_extract(t.data,'$.instanceId'),i.instance_id,w.instance_id)=$instanceId)
    )
    SELECT 'instance' AS kind, instance_id AS id FROM children WHERE $instanceId IS NULL AND state IN ('active','draining')
    UNION ALL SELECT 'resource_binding', binding_id FROM resource_bindings
      WHERE project_id=$projectId AND container_id=$containerId AND ($instanceId IS NULL OR instance_id=$instanceId)
        AND state <> 'released'
    UNION ALL SELECT DISTINCT 'operation', id FROM owners WHERE containerId=$containerId
      AND ($instanceId IS NULL OR instanceId=$instanceId)
    UNION ALL SELECT 'wake_outbox', operation_key FROM wake_outbox
      WHERE thread_id IN threads AND status NOT IN ('settled','superseded')
    UNION ALL SELECT 'communication_message_wakes', event_id FROM communication_message_wakes
      WHERE done=0 AND json_extract(data,'$.threadId') IN threads`;
  try {
    return db.prepare(query).all({projectId, containerId, instanceId, defaultContainerId, taskContainerId})
      .map(({kind, id}) => ({kind, id}));
  } catch (error) {
    return [{kind: 'registry', error: error.message}];
  }
}

function identityStore(db, atomic) {
  const column = field => field === 'config' ? 'config_json' : field.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
  const predicate = fields => fields.map(field => column(field) + '=?').join(' AND ');
  function decode(row) {
    if (!row) return null;
    const record = {};
    for (const [name, value] of Object.entries(row)) {
      const field = name === 'config_json' ? 'config' : name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      record[field] = field === 'data' || field === 'config' ? JSON.parse(value) : value;
    }
    return record;
  }

  // Table and field names come exclusively from the declarations below. Values always use bindings.
  function records(table, keys, mutable) {
    const keyColumns = keys.map(column).join(', ');
    const select = fields => `SELECT * FROM ${table} WHERE ${predicate(fields)}`;
    const one = (fields, ...values) => decode(db.prepare(select(fields)).get(...values));
    return {
      get: (...values) => one(keys, ...values),
      one,
      list: (fields, ...values) => db.prepare(`${select(fields)} ORDER BY ${keyColumns}`).all(...values).map(decode),
      put: record => atomic(() => {
        const now = new Date().toISOString();
        const changed = mutable.filter(field => record[field] !== undefined);
        const payload = changed.map(field => field === 'data' || field === 'config' ? JSON.stringify(record[field]) : record[field]);
        const ids = keys.map(field => record[field]);
        const updatedAt = record.updatedAt ?? now;
        const updates = [...changed, 'updatedAt'].map(field => column(field) + '=?').join(', ');
        const updated = db.prepare(`UPDATE ${table} SET ${updates} WHERE ${predicate(keys)} RETURNING *`)
          .get(...payload, updatedAt, ...ids);
        if (updated) return decode(updated);

        const fields = [...keys, ...changed, 'createdAt', 'updatedAt'];
        return decode(db.prepare(`INSERT INTO ${table}(${fields.map(column).join(', ')})
          VALUES(${fields.map(() => '?').join(', ')}) RETURNING *`)
          .get(...ids, ...payload, record.createdAt ?? now, updatedAt));
      }),
      remove: (...values) => atomic(() => db.prepare(`DELETE FROM ${table} WHERE ${predicate(keys)}`).run(...values).changes),
    };
  }
  const containerKey = ['projectId', 'containerId'];
  const instanceKey = [...containerKey, 'instanceId'];
  const containers = records('containers', containerKey, ['businessType', 'name', 'state', 'generation', 'config']);
  const instances = records('instances', instanceKey, ['externalRef', 'state', 'generation', 'definitionVersion',
    'pinnedConfigDigest', 'legacyWorkflowId', 'legacyThreadId', 'data']);
  const bindings = records('resource_bindings', ['bindingId'], [...instanceKey, 'resourceKind', 'resourceKey', 'state', 'data']);
  const tombstones = records('lifecycle_tombstones', ['tombstoneId'], ['entityKind', 'projectId', 'containerId', 'instanceId', 'generation', 'status', 'data']);
  function entity(kind, scope) {
    if (kind === 'container' && scope.instanceId != null || kind === 'instance' && !scope.instanceId) {
      throw new TypeError('排空目标作用域不匹配');
    }
    const row = kind === 'container' ? containers.get(scope.projectId, scope.containerId) :
      instances.get(scope.projectId, scope.containerId, scope.instanceId);
    if (!row) throw Object.assign(new Error('排空目标不存在'), {status: 404});
    return row;
  }
  const saveEntity = (kind, row) => (kind === 'container' ? containers : instances).put(row);
  function begin(kind, scope) {
    return atomic(() => {
      const row = entity(kind, scope);
      if (fencedState(row.state)) return row;
      if (!['active','paused'].includes(row.state)) throw lifecycleConflict('排空目标状态已变化');
      return saveEntity(kind, {projectId: row.projectId, containerId: row.containerId, instanceId: row.instanceId,
        state: 'draining', generation: row.generation + 1});
    });
  }
  function tombstoneFor({projectId, containerId, instanceId = null}) {
    return decode(db.prepare(`SELECT * FROM lifecycle_tombstones WHERE entity_kind=? AND project_id=?
      AND container_id=? AND instance_id IS ? ORDER BY generation DESC LIMIT 1`)
      .get(instanceId == null ? 'container' : 'instance', projectId, containerId, instanceId));
  }
  function complete(kind, scope, expectedGeneration, {requiresCleanup = false} = {}) {
    return atomic(() => {
      const row = entity(kind, scope);
      if (row.state !== 'draining' || row.generation !== expectedGeneration) throw lifecycleConflict('排空目标状态或代际已变化');
      const blockers = lifecycleBlockers(db, scope);
      if (blockers.length) return {blockers, tombstone: null};
      saveEntity(kind, {projectId: row.projectId, containerId: row.containerId, instanceId: row.instanceId, state: 'tombstone'});
      const tombstone = tombstones.put({tombstoneId: randomUUID(), entityKind: kind, projectId: row.projectId,
        containerId: row.containerId, instanceId: row.instanceId ?? null, generation: expectedGeneration, status: 'pending',
        data: {requiresCleanup}});
      return {blockers, tombstone};
    });
  }
  function putEntity(kind, record) {
    return atomic(() => {
      const previous = kind === 'container' ? containers.get(record.projectId, record.containerId) :
        instances.get(record.projectId, record.containerId, record.instanceId);
      if (fencedState(previous?.state) || fencedState(record.state)) {
        throw lifecycleConflict('排空目标已封闭');
      }
      if (kind === 'instance' && (!previous ||
          (record.state === 'active' && previous.state !== 'active') ||
          (record.legacyThreadId != null && previous.legacyThreadId !== record.legacyThreadId))) {
        assertScopeOpen(db, record);
      }
      return saveEntity(kind, record);
    });
  }
  function deleteEntity(records, ...ids) {
    return atomic(() => {
      if (fencedState(records.get(...ids)?.state)) throw lifecycleConflict('排空目标已封闭');
      return records.remove(...ids);
    });
  }
  function putResourceBinding(record) {
    return atomic(() => {
      const previous = bindings.get(record.bindingId);
      // A release is what lets an existing drain finish. It cannot simultaneously rebind the resource.
      const updated = {...previous, ...record};
      if (!previous || updated.state !== 'released' || [...instanceKey, 'resourceKind', 'resourceKey']
          .some(key => updated[key] !== previous[key])) assertScopeOpen(db, updated);
      return bindings.put(record);
    });
  }
  // Both databases use the same synchronous SQLite commit. No native launch can
  // observe an active registry binding before the source-side guards can see it.
  function withReadonlyClaims(gitDir, action) {
    const worktrees = path.dirname(gitDir);
    if (path.basename(worktrees) !== 'worktrees') throw new TypeError('只读验收需要独立 Git 工作树');
    const dir = path.join(path.dirname(worktrees), 'xieshu-v2');
    mkdirSync(dir, {recursive: true, mode: 0o700});
    db.prepare('ATTACH DATABASE ? AS claims').run(path.join(dir, 'writer-claims.sqlite'));
    try {
      if (db.prepare('PRAGMA claims.journal_mode').get().journal_mode !== 'delete') {
        throw new Error('写者库必须使用 DELETE 日志模式');
      }
      return atomic(() => {
        db.exec('CREATE TABLE IF NOT EXISTS claims.readonly_workspaces (git_dir_key TEXT PRIMARY KEY, binding_id TEXT NOT NULL) STRICT');
        return action(createHash('sha256').update(gitDir).digest('hex'));
      });
    } finally { db.exec('DETACH DATABASE claims'); }
  }
  return {
    projectIdentity: repo => decode(db.prepare('SELECT * FROM project_identities WHERE repository=?').get(repositoryKey(repo))),
    container: containers.get,
    containers: projectId => containers.list(['projectId'], projectId),
    repositoryForProject: id => db.prepare('SELECT repository FROM project_identities WHERE project_id=?').get(id)?.repository,
    beginContainerDrain: scope => begin('container', scope),
    beginInstanceDrain: scope => begin('instance', scope),
    completeContainerTombstone: (scope, generation, options) => complete('container', scope, generation, options),
    completeInstanceTombstone: (scope, generation, options) => complete('instance', scope, generation, options),
    lifecycleBlockers: scope => lifecycleBlockers(db, scope),
    lifecycleTombstoneFor: tombstoneFor,
    completeLifecycleTombstone: id => atomic(() => {
      const row = tombstones.get(id);
      if (!row) throw Object.assign(new Error('墓碑不存在'), {status: 404});
      return row.status === 'completed' ? row : tombstones.put({tombstoneId: id, status: 'completed'});
    }),
    assertProjectTaskAdmissible(repository, operation, options) {
      const project = db.prepare('SELECT project_id FROM project_identities WHERE repository=?').get(repositoryKey(repository));
      if (!project) return;
      const projectId = project.project_id;
      const owners = db.prepare(`WITH scoped_operations AS (SELECT $repository AS repository, $id AS id, $data AS data),
        ${operationScopes} SELECT containerId, instanceId FROM owners`).all({
        projectId, repository: repositoryKey(repository), defaultContainerId, id: operation.id, data: JSON.stringify(operation),
      });
      for (const owner of owners) assertScopeOpen(db, {projectId, ...owner}, options);
    },
    putContainer(record) {
      if (record.config && Object.hasOwn(record.config, 'guardFloor')) {
        const row = db.prepare('SELECT data FROM projects JOIN project_identities USING(repository) WHERE project_id=?')
          .get(record.projectId);
        const project = JSON.parse(row.data);
        validateContainerFloor(project, record.config, record.containerId === defaultContainerId);
      }
      return putEntity('container', record);
    },
    deleteContainer: (projectId, containerId) => atomic(() => {
      db.prepare('DELETE FROM container_config_overrides WHERE project_id=? AND container_id=?')
        .run(projectId, containerId);
      return deleteEntity(containers, projectId, containerId);
    }),
    instance: instances.get,
    instances: (projectId, containerId) => instances.list(containerKey, projectId, containerId),
    instancesByExternalRef: (projectId, ref) => instances.list(['projectId', 'externalRef'], projectId, ref),
    instanceByLegacyWorkflowId: (projectId, id) => instances.one(['projectId', 'legacyWorkflowId'], projectId, id),
    instanceByLegacyThreadId: (projectId, id) => instances.one(['projectId', 'legacyThreadId'], projectId, id),
    putInstance: record => putEntity('instance', record),
    deleteInstance: (...ids) => deleteEntity(instances, ...ids),
    resourceBinding: bindings.get,
    resourceBindings: (projectId, containerId, instanceId) => bindings.list(instanceKey, projectId, containerId, instanceId),
    putResourceBinding,
    reserveReadonlyWorkspace({projectId, containerId, instanceId, bindingId, workspaceIdentity, gitDir, operationKey = bindingId}) {
      if (typeof workspaceIdentity !== 'string' || !workspaceIdentity.trim() || !path.isAbsolute(gitDir)) {
        throw new TypeError('缺少只读工作树身份');
      }
      if (typeof operationKey !== 'string' || !operationKey) throw new TypeError('缺少只读启动操作键');
      gitDir = realpathSync.native(gitDir);
      return withReadonlyClaims(gitDir, key => {
        const record = {projectId, containerId, instanceId, bindingId, resourceKind: 'readonly-workspace',
          resourceKey: workspaceIdentity, state: 'active'};
        const prior = bindings.get(bindingId);
        if (!prior && instances.get(projectId, containerId, instanceId)?.state !== 'active') {
          throw lifecycleConflict('只读验收实例已停止接入工作树');
        }
        if (prior && (Object.entries(record).some(([field, value]) => prior[field] !== value) ||
            prior.data.gitDir !== gitDir || (prior.data.operationKey && prior.data.operationKey !== operationKey))) {
          throw lifecycleConflict('只读工作树绑定已变化');
        }
        const marker = db.prepare('SELECT binding_id FROM claims.readonly_workspaces WHERE git_dir_key=?').get(key);
        if (marker && marker.binding_id !== bindingId) throw lifecycleConflict('工作树已有只读验收绑定');
        if (db.prepare("SELECT 1 FROM claims.sqlite_master WHERE type='table' AND name='writer_operations'").get() &&
            db.prepare("SELECT 1 FROM claims.writer_operations WHERE git_dir_key=? AND phase IN ('reserved','attempted','confirmed')").get(key)) {
          throw lifecycleConflict('工作树已有活跃 writer');
        }
        if (!marker) db.prepare('INSERT INTO claims.readonly_workspaces VALUES (?,?)').run(key, bindingId);
        if (!prior) putResourceBinding({...record, data: {gitDir, operationKey}});
        return !prior;
      });
    },
    beginReadonlyLaunch(bindingId) {
      return atomic(() => {
        const row = bindings.get(bindingId);
        if (row?.resourceKind !== 'readonly-workspace' || row.state !== 'active') throw lifecycleConflict('只读工作树未登记');
        if (row.data.ownerPid && !ownerIsDead(row.data.ownerPid)) throw lifecycleConflict('只读会话正在启动');
        // Before 4.2 a dead owner could already have issued the native launch.
        const data = row.data.ownerPid && !row.data.operationKey ? {...row.data, awaitingReceipt: true} : row.data;
        bindings.put({bindingId, data: {...data, ownerPid: process.pid}});
        return data;
      });
    },
    markReadonlyLaunchAttempt(bindingId, operationKey) {
      return atomic(() => {
        const row = bindings.get(bindingId);
        if (row?.data.ownerPid !== process.pid || row.state !== 'active' ||
            (row.data.operationKey !== undefined && row.data.operationKey !== operationKey) ||
            instances.get(row.projectId, row.containerId, row.instanceId)?.state === 'closed') {
          throw lifecycleConflict('只读会话启动归属或操作键已变化');
        }
        bindings.put({bindingId, data: {...row.data, operationKey, awaitingReceipt: true, launchAttemptId: randomUUID()}});
      });
    },
    finishReadonlyLaunch(bindingId, receipt) {
      return atomic(() => {
        const row = bindings.get(bindingId);
        if (row?.data.ownerPid !== process.pid || row.state !== 'active') throw lifecycleConflict('只读会话启动归属已变化');
        const {ownerPid, ...data} = row.data;
        bindings.put({bindingId, data: {...data, ...receipt}});
      });
    },
    releaseReadonlyWorkspace(bindingId, observed) {
      const row = bindings.get(bindingId);
      if (row?.resourceKind !== 'readonly-workspace') throw lifecycleConflict('只读工作树未登记');
      if (row.state === 'released') return row;
      return withReadonlyClaims(row.data.gitDir, key => {
        const latest = bindings.get(bindingId);
        if (latest.state !== 'active') return latest;
        const {ownerPid, operationKey, awaitingReceipt, sessionId, nativeOperationId} = latest.data;
        const unstarted = operationKey && !awaitingReceipt && !nativeOperationId && !sessionId;
        const detached = (sessionId || awaitingReceipt) && observed?.detached === true &&
          JSON.stringify(observed.launch) === JSON.stringify(latest.data);
        if (ownerPid && !ownerIsDead(ownerPid) || !unstarted && !detached) return latest;
        db.prepare('DELETE FROM claims.readonly_workspaces WHERE git_dir_key=? AND binding_id=?').run(key, bindingId);
        return putResourceBinding({bindingId, state: 'released'});
      });
    },
    deleteResourceBinding: bindings.remove,
    lifecycleTombstone: tombstones.get,
    lifecycleTombstones: projectId => tombstones.list(['projectId'], projectId),
    putLifecycleTombstone: tombstones.put,
    deleteLifecycleTombstone: tombstones.remove,
  };
}

const defaultContainerId = 'single-pr-default';
const taskContainerId = 'standalone-task';

function profileContainers(db, profile, {preserveGitHooks = true} = {}) {
  const containers = [];
  function add(containerId, businessType, config) {
    const keepGitHooks = preserveGitHooks && containerConfigContract(businessType)?.fields.includes('gitHooks.installationRequested');
    const stored = keepGitHooks && db.prepare(`SELECT c.business_type, c.config_json
      FROM containers c JOIN project_identities i USING(project_id)
      WHERE i.repository=? AND c.container_id=?`).get(repositoryKey(profile.repository), containerId);
    // A registered container owns its Git Hook declaration. An absent value inherits the project.
    if (stored?.business_type === businessType) {
      config = {...config, gitHooks: JSON.parse(stored.config_json)?.gitHooks};
    }
    containers.push({containerId, businessType, config: JSON.stringify(config)});
  }

  const singlePr = singlePrContainerConfig(profile);
  if (singlePr) add(defaultContainerId, 'single-pr', {baseBranch: profile.baseBranch, ...singlePr});
  for (const [businessType, config] of Object.entries(profile.containers ?? {})) {
    if (businessType !== 'single-pr') add(businessType, businessType, config);
  }
  return containers;
}

export function validateContainerFloor(project, config, inheritProfile = false) {
  const allow = project.pathAllowlist?.enabled ? project.pathAllowlist.paths : undefined;
  const deny = project.pathPolicy?.rules?.map(rule => rule.path) ?? [];
  const layers = {platform: {deny: ['.github/workflows/']}, project: {allow, deny}};
  const declared = inheritProfile && singlePrContainerConfig(project.profile)?.guardFloor;
  if (declared) {
    const base = mergeGuardFloor({...layers, container: declared});
    layers.project = {deny: base.deny, allow: base.allow, nodes: Object.fromEntries(base.mandatoryNodes.map(id => [id, true]))};
  }
  return mergeGuardFloor({...layers, container: config.guardFloor});
}

export function singlePrPathFloor(store, project) {
  if (!project) return undefined;
  const identity = store.projectIdentity(project.profile.repository);
  const container = identity && store.container(identity.projectId, defaultContainerId);
  if (!container) return undefined;
  const {config} = container;
  const overrides = store.containerConfigOverride(identity.projectId, defaultContainerId).document;
  if (config?.guardFloor === undefined && overrides.guardFloor === undefined) return undefined;
  return resolveContainerConfig({
    businessType: 'single-pr', declared: config,
    overrides,
    projectConfig: store.projectConfig(identity.projectId).document,
    projectPathPolicy: project.pathPolicy, projectPathAllowlist: project.pathAllowlist,
  }).effectivePathFloor;
}

const fallbackProjectId = repository => 'project:' + repository;

function ensureProjectIdentity(db, project, now, containers) {
  const repository = repositoryKey(project.profile.repository);
  db.prepare(`INSERT INTO project_identities(project_id, repository, created_at, updated_at)
    VALUES(?,?,?,?) ON CONFLICT(repository) DO NOTHING`)
    .run(project.projectId ?? fallbackProjectId(repository), repository, now, now);
  const {project_id: projectId} = db.prepare('SELECT project_id FROM project_identities WHERE repository=?').get(repository);
  const saveContainer = db.prepare(`INSERT INTO containers(project_id, container_id, business_type, name, config_json, created_at, updated_at)
    VALUES(?,?,?,'default',?,?,?) ON CONFLICT(project_id,container_id) DO UPDATE
    SET business_type=excluded.business_type, config_json=excluded.config_json, updated_at=excluded.updated_at
    WHERE containers.business_type <> excluded.business_type OR containers.config_json <> excluded.config_json`);
  for (const {containerId, businessType, config} of containers) {
    saveContainer.run(projectId, containerId, businessType, config, now, now);
  }
  return projectId;
}

// The writer and intake rows can share a workflow. Group before linking the thread
// so neither insertion order nor a writer release decides the state of the workflow.
const legacyAssignments = `
  WITH registered AS (
    SELECT p.repository, p.project_id, d.container_id FROM project_identities p JOIN containers d USING(project_id)
    WHERE ($repository IS NULL OR p.repository=$repository) AND
      (d.container_id=$defaultContainerId OR (d.container_id=$taskContainerId AND NOT EXISTS
        (SELECT 1 FROM containers s WHERE s.project_id=p.project_id AND s.container_id=$defaultContainerId)))
  ), legacy_threads AS (
    SELECT t.*, p.project_id, coalesce(json_extract(t.data,'$.task'), t.thread_id) AS subject
    FROM communication_threads t JOIN registered p USING(repository) WHERE json_extract(t.data,'$.instanceId') IS NULL
      AND (p.container_id=$defaultContainerId OR json_extract(t.data,'$.task') IS NOT NULL)
  ), ranked_threads AS (
    SELECT t.*, row_number() OVER (PARTITION BY t.repository,t.subject
      ORDER BY (i.legacy_workflow_id IS NULL), (t.thread_id=t.subject), t.thread_id) AS priority
    FROM legacy_threads t LEFT JOIN instances i ON i.project_id=t.project_id AND i.legacy_thread_id=t.thread_id
  ), workflows AS (
    SELECT o.repository, coalesce(json_extract(o.data,'$.workflowId'),o.id) AS workflow_id,
      max(json_extract(o.data,'$.type')='issueTaskIntake') AS is_intake,
      max(json_extract(o.data,'$.type')='parallelSliceCollection') AS is_slice,
      min(coalesce(json_extract(o.data,'$.state'),'')='done') AS all_done,
      min(coalesce(json_extract(o.data,'$.intakeRequest.issue'),json_extract(o.data,'$.issue'))) AS issue,
      min(json_extract(o.data,'$.profileDigest')) AS digest
    FROM operations o JOIN registered p USING(repository)
    WHERE json_extract(o.data,'$.instanceId') IS NULL AND (p.container_id=$defaultContainerId OR EXISTS
      (SELECT 1 FROM legacy_threads t WHERE t.repository=o.repository
        AND t.subject=coalesce(json_extract(o.data,'$.workflowId'),o.id)))
    GROUP BY o.repository, workflow_id
  ), subjects AS (
    SELECT *, CASE WHEN substr(workflow_id,-7)='-intake' AND
      (is_intake OR (is_slice AND (issue IS NOT NULL OR matches_issue_intake(repository,workflow_id))))
      THEN substr(workflow_id,1,length(workflow_id)-7) ELSE workflow_id END AS subject_id
    FROM workflows
  ), ranked AS (
    SELECT s.*, explicit.thread_id AS explicit_thread, explicit.data AS explicit_data,
      row_number() OVER (PARTITION BY s.repository,subject_id
        ORDER BY (workflow_id <> subject_id) DESC, workflow_id) AS priority
    FROM subjects s JOIN registered p ON p.repository=s.repository
    LEFT JOIN instances i ON i.project_id=p.project_id AND i.legacy_workflow_id=s.workflow_id
    LEFT JOIN communication_threads explicit ON explicit.thread_id=i.legacy_thread_id AND explicit.repository=s.repository
      AND json_extract(explicit.data,'$.projectId')=i.project_id
      AND json_extract(explicit.data,'$.containerId')=i.container_id AND json_extract(explicit.data,'$.instanceId')=i.instance_id
  ), expected AS (
    SELECT r.repository, r.workflow_id, coalesce(r.explicit_thread,t.thread_id) AS thread_id, r.digest,
      CASE WHEN r.all_done THEN 'closed' ELSE 'active' END AS state,
      coalesce('issue:' || json_extract(r.explicit_data,'$.issue'), 'task:' || json_extract(r.explicit_data,'$.task'),
        'issue:' || json_extract(t.data,'$.issue'), 'issue:' || r.issue,
        'task:' || coalesce(json_extract(t.data,'$.task'), r.subject_id)) AS ref
    FROM ranked r LEFT JOIN ranked_threads t
      ON t.repository=r.repository AND t.subject=r.subject_id AND r.priority=1 AND t.priority=1 AND r.explicit_thread IS NULL
    UNION ALL
    SELECT t.repository, NULL, t.thread_id, NULL, 'active',
      coalesce('issue:' || json_extract(t.data,'$.issue'),
        'task:' || coalesce(json_extract(t.data,'$.task'),t.thread_id))
    FROM ranked_threads t
    WHERE t.priority>1 OR NOT EXISTS (SELECT 1 FROM ranked r WHERE r.repository=t.repository AND r.subject_id=t.subject
      AND r.priority=1 AND r.explicit_thread IS NULL)
  ), targets AS (
    SELECT e.*, p.project_id,
      coalesce(w.container_id,t.container_id,p.container_id) AS container_id,
      coalesce(w.instance_id,t.instance_id) AS linked_id,
      coalesce('legacy-workflow:' || e.workflow_id,'legacy-thread:' || e.thread_id) AS suggested_id,
      t.instance_id AS thread_owner, t.container_id AS thread_container
    FROM expected e JOIN registered p USING(repository)
    LEFT JOIN instances w ON w.project_id=p.project_id AND w.legacy_workflow_id=e.workflow_id
    LEFT JOIN instances t ON t.project_id=p.project_id AND t.legacy_thread_id=e.thread_id
      AND t.legacy_workflow_id IS NULL
  ), assigned AS (
    SELECT x.*, coalesce(x.linked_id, CASE WHEN occupied.instance_id IS NULL THEN suggested_id
      ELSE 'legacy-unlinked:' || lower(hex(randomblob(16))) END) AS instance_id
    FROM targets x LEFT JOIN instances occupied ON occupied.project_id=x.project_id
      AND occupied.container_id=x.container_id AND occupied.instance_id=x.suggested_id
  )`;

const missingLegacyInstances = legacyAssignments + `
  SELECT x.*, i.legacy_thread_id AS previous_thread_id FROM assigned x
  JOIN containers c USING(project_id,container_id) LEFT JOIN instances i USING(project_id,container_id,instance_id)
  WHERE coalesce(i.state,'') NOT IN ('draining','tombstone')
    AND (c.state NOT IN ('draining','tombstone') OR
      (i.instance_id IS NOT NULL AND i.legacy_thread_id IS x.thread_id AND i.legacy_workflow_id IS x.workflow_id
        AND (i.state=x.state OR x.state='closed')))
    AND NOT EXISTS (SELECT 1 FROM instances owner JOIN containers parent USING(project_id,container_id)
      WHERE owner.project_id=x.project_id AND owner.legacy_thread_id=x.thread_id
        AND (owner.container_id<>x.container_id OR owner.instance_id<>x.instance_id)
        AND (owner.state IN ('draining','tombstone') OR parent.state IN ('draining','tombstone')))
    AND (i.instance_id IS NULL OR i.legacy_workflow_id IS NOT x.workflow_id
    OR i.legacy_thread_id IS NOT x.thread_id OR i.external_ref IS NOT x.ref
    OR (x.workflow_id IS NOT NULL AND i.state <> x.state)
    OR (x.digest IS NOT NULL AND i.pinned_config_digest IS NOT x.digest))`;

function identityBackfill(db, apply = false) {
  const now = new Date().toISOString();
  let changed = false;
  const projects = db.prepare(`SELECT p.repository, json_extract(p.data,'$.profile') AS profile,
    json_extract(p.data,'$.projectId') AS assigned_id, i.project_id
    FROM projects p LEFT JOIN project_identities i USING(repository)`).all();
  const currentConfig = db.prepare(`SELECT 1 FROM containers WHERE project_id=? AND container_id=?
    AND business_type=? AND config_json=?`);
  for (const row of projects) {
    const profile = JSON.parse(row.profile);
    const containers = profileContainers(db, profile);
    if (row.project_id && containers.every(c =>
      currentConfig.get(row.project_id, c.containerId, c.businessType, c.config))) continue;
    if (!apply) return true;
    ensureProjectIdentity(db, {profile: {...profile, repository: row.repository}, projectId: row.assigned_id}, now, containers);
    changed = true;
  }
  return backfillLegacyInstances(db, apply, now) || changed;
}

function backfillLegacyInstances(db, apply, now, repository = null) {
  const scope = {defaultContainerId, taskContainerId, repository};
  // A project without a single-PR business acquires a task container only
  // after its first standalone thread, including rows written by old processes.
  const missingTaskContainers = `SELECT DISTINCT p.project_id FROM project_identities p
    JOIN communication_threads t USING(repository) WHERE ($repository IS NULL OR p.repository=$repository)
      AND json_extract(t.data,'$.instanceId') IS NULL AND json_extract(t.data,'$.task') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM containers d WHERE d.project_id=p.project_id
        AND d.container_id IN ($defaultContainerId,$taskContainerId))`;
  const missing = db.prepare(missingTaskContainers).all(scope);
  if (missing.length && !apply) return true;
  for (const {project_id} of missing) {
    db.prepare(`INSERT INTO containers(project_id,container_id,business_type,name,created_at,updated_at)
      VALUES(?,?,?,'default',?,?)`).run(project_id, taskContainerId, taskContainerId, now, now);
  }
  if (!apply) return !!db.prepare(missingLegacyInstances + ' LIMIT 1').get(scope);
  const changes = db.prepare(missingLegacyInstances).all(scope);
  if (!changes.length) return false;
  const save = db.prepare(`INSERT INTO instances(project_id,container_id,instance_id,external_ref,state,
    pinned_config_digest,legacy_workflow_id,legacy_thread_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,container_id,instance_id) DO UPDATE SET
      external_ref=excluded.external_ref, state=CASE WHEN excluded.legacy_workflow_id IS NULL
        THEN instances.state ELSE excluded.state END,
      pinned_config_digest=coalesce(excluded.pinned_config_digest,instances.pinned_config_digest),
      legacy_workflow_id=excluded.legacy_workflow_id, legacy_thread_id=excluded.legacy_thread_id, updated_at=excluded.updated_at`);
  // When both an exact-name workflow and its intake exist, the intake owns the
  // thread. Release a previous match before assigning its unique alias.
  const release = db.prepare(`UPDATE instances SET legacy_thread_id=NULL
    WHERE project_id=? AND container_id=? AND instance_id=?`);
  for (const row of changes) {
    if (row.previous_thread_id && row.previous_thread_id !== row.thread_id) {
      release.run(row.project_id, row.container_id, row.instance_id);
    }
  }
  // A writer-only row and a thread-only row may both predate the intake
  // registration. Preserve the writer identity and transfer the thread's children.
  for (const row of changes) {
    if (row.thread_owner && (row.thread_owner !== row.instance_id || row.thread_container !== row.container_id)) {
      const previous = [row.project_id, row.thread_container, row.thread_owner];
      for (const table of ['resource_bindings', 'lifecycle_tombstones']) {
        db.prepare(`UPDATE ${table} SET container_id=?, instance_id=?
          WHERE project_id=? AND container_id=? AND instance_id=?`)
          .run(row.container_id, row.instance_id, ...previous);
      }
      db.prepare('DELETE FROM instances WHERE project_id=? AND container_id=? AND instance_id=?').run(...previous);
    }
  }
  for (const row of changes) {
    save.run(row.project_id, row.container_id, row.instance_id, row.ref, row.state, row.digest,
      row.workflow_id, row.thread_id, now, now);
  }
  return changes.length > 0;
}


// Derive the SELECT-only inventory from the same DDL used for creation.
const schemaInventory = ddl => Array.from(ddl
  .matchAll(/CREATE (?:UNIQUE )?(TABLE|INDEX|TRIGGER) IF NOT EXISTS (\w+)/g),
  ([, type, name]) => type.toLowerCase() + ':' + name);

const requiredSchema = schemaInventory(registryDDL);

// Nested writes can roll back independently if a caller handles their error.
function atomicWrite(db, action) {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT registry_write' : 'BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec(nested ? 'RELEASE registry_write' : 'COMMIT');
    return result;
  } catch (error) {
    if (nested) db.exec('ROLLBACK TO registry_write; RELEASE registry_write');
    else if (db.isTransaction) db.exec('ROLLBACK');
    // SQLite implements RESTRICT via a trigger. Expose the same FK error as child writes.
    if (error.errcode === 1811 && error.message === 'FOREIGN KEY constraint failed') {
      throw Object.assign(new Error(error.message, {cause: error}), {
        code: error.code, errcode: 787, errstr: error.errstr,
      });
    }
    throw error;
  }
}

const gateIntentColumns = `operation_key AS operationKey, instance_id AS instanceId, gate_id AS gateId, stage, provider,
  target_sha AS targetSha, base_sha AS baseSha, round, state, receipt_json AS receiptJson, error_json AS errorJson,
  created_at AS createdAt, updated_at AS updatedAt`;
const gateIntentScope = ['instanceId', 'gateId', 'stage', 'provider', 'targetSha', 'baseSha', 'round'];
const gateIntentSources = {
  dispatched: ['intent-recorded'],
  'reconcile-required': ['dispatched'],
  confirmed: ['dispatched', 'reconcile-required'],
  failed: ['dispatched', 'reconcile-required'],
};

function decodeGateIntent({receiptJson, errorJson, ...intent}) {
  return {...intent, receipt: receiptJson === null ? null : JSON.parse(receiptJson),
    error: errorJson === null ? null : JSON.parse(errorJson)};
}

function gateIntentStore(db, atomic, available) {
  function gateIntent(operationKey) {
    if (!available()) return null;
    const row = db.prepare(`SELECT ${gateIntentColumns} FROM gate_intents WHERE operation_key=?`).get(operationKey);
    return row ? decodeGateIntent(row) : null;
  }

  function gateIntents({instanceId, stage, targetSha}) {
    if (!available()) return [];
    return db.prepare(`SELECT ${gateIntentColumns} FROM gate_intents WHERE instance_id=? AND stage=? AND target_sha=?
      ORDER BY created_at, operation_key`).all(instanceId, stage, targetSha).map(decodeGateIntent);
  }

  function write(action) {
    // A dispatch marker must be durable before an adapter can start external I/O.
    if (db.isTransaction) throw new Error('门禁意图必须在独立的写事务中提交');
    return atomic(action);
  }

  function ensureGateIntent(binding, {retryReadUnavailable = false} = {}) {
    return write(() => {
      const prior = gateIntent(binding.operationKey);
      if (prior) {
        if (gateIntentScope.some(field => prior[field] !== binding[field])) throw new Error('门禁意图操作键绑定不匹配');
        if (!retryReadUnavailable || prior.state !== 'failed' || prior.error?.verdict !== 'read-unavailable') return prior;
        // Only explicit evidence that the previous call stopped before an external write permits a retry.
        db.prepare("UPDATE gate_intents SET state='intent-recorded', error_json=NULL, updated_at=? WHERE operation_key=?")
          .run(new Date().toISOString(), prior.operationKey);
        return gateIntent(prior.operationKey);
      }
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO gate_intents(operation_key, instance_id, gate_id, stage, provider, target_sha, base_sha,
        round, state, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,'intent-recorded',?,?)`)
        .run(binding.operationKey, ...gateIntentScope.map(field => binding[field]), now, now);
      return gateIntent(binding.operationKey);
    });
  }

  function transitionGateIntent(operationKey, state, {receipt = null, error = null} = {}) {
    if (!Object.hasOwn(gateIntentSources, state)) throw new TypeError(`无效的门禁意图目标状态：${state}`);
    const from = gateIntentSources[state];
    const receiptJson = JSON.stringify(receipt) ?? 'null';
    const errorJson = JSON.stringify(error) ?? 'null';
    if (state === 'confirmed' && receiptJson === 'null') throw new TypeError('确认门禁意图需要回执');
    return write(() => {
      const {changes} = db.prepare(`UPDATE gate_intents SET state=?, receipt_json=?, error_json=?, updated_at=?
        WHERE operation_key=? AND state IN (${from.map(() => '?').join(',')})`)
        .run(state, receiptJson === 'null' ? null : receiptJson, errorJson === 'null' ? null : errorJson,
          new Date().toISOString(), operationKey, ...from);
      const intent = gateIntent(operationKey);
      if (!intent) throw new Error('门禁意图不存在');
      return {changed: changes === 1, intent};
    });
  }

  return {gateIntent, gateIntents, ensureGateIntent, transitionGateIntent};
}

const CODE_GOVERNANCE_WAIVER_STATUSES = new Set(['pending', 'approved', 'rejected', 'revoked']);
const CODE_GOVERNANCE_DECISION_ACTIONS = Object.freeze({
  approve: {from: 'pending', to: 'approved'},
  reject: {from: 'pending', to: 'rejected'},
  revoke: {from: 'approved', to: 'revoked'},
});

function governanceStoreError(status, code, message) {
  return Object.assign(new Error(message), {status, code});
}

function codeGovernanceStore(db, atomic, hasTable, commands, getProject) {
  const bindingColumns = `repository, repository_display AS repositoryDisplay, schema_version AS schemaVersion,
    template, traits_json AS traitsJson, tier, protected_paths_json AS protectedPathsJson,
    manifest_path AS manifestPath, revision, binding_version AS bindingVersion,
    bound_at AS boundAt, bound_by AS boundBy, updated_at AS updatedAt`;
  const waiverColumns = `waiver_id AS id, repository, repository_display AS repositoryDisplay,
    gate_id AS gateId, rule, reason, expires_at AS expiresAt, status,
    proposed_by AS proposedBy, proposed_at AS proposedAt,
    decided_by AS decidedBy, decided_at AS decidedAt, decision_note AS decisionNote,
    signature, updated_at AS updatedAt`;

  function decodeBinding(row) {
    if (!row) return null;
    return {
      schemaVersion: row.schemaVersion,
      repository: row.repositoryDisplay,
      template: row.template,
      traits: JSON.parse(row.traitsJson),
      tier: row.tier,
      protectedPaths: JSON.parse(row.protectedPathsJson),
      manifestPath: row.manifestPath,
      revision: row.revision,
      ...(row.bindingVersion !== null && {bindingVersion: row.bindingVersion}),
      boundAt: row.boundAt,
      ...(row.boundBy !== null && {boundBy: row.boundBy}),
    };
  }

  function decodeWaiver(row) {
    if (!row) return null;
    const base = {
      id: row.id,
      repository: row.repositoryDisplay,
      gateId: row.gateId,
      ...(row.rule !== null && {rule: row.rule}),
      reason: row.reason,
      expiresAt: row.expiresAt,
      status: row.status,
      ...(row.proposedBy !== null && {proposedBy: row.proposedBy}),
      proposedAt: row.proposedAt,
      ...(row.decidedBy !== null && {decidedBy: row.decidedBy}),
      ...(row.decidedAt !== null && {decidedAt: row.decidedAt}),
      ...(row.decisionNote !== null && {decisionNote: row.decisionNote}),
      ...(row.signature !== null && {signature: row.signature}),
      updatedAt: row.updatedAt,
    };
    if (row.status === 'approved') {
      base.approvedBy = row.decidedBy;
      base.approvedAt = row.decidedAt;
    }
    return base;
  }

  function toDomainApprovedWaiver(row) {
    return {
      id: row.id,
      repository: row.repositoryDisplay,
      gateId: row.gateId,
      ...(row.rule !== null && {rule: row.rule}),
      reason: row.reason,
      expiresAt: row.expiresAt,
      approvedBy: row.decidedBy,
      ...(row.decidedAt !== null && {approvedAt: row.decidedAt}),
      ...(row.signature !== null && {signature: row.signature}),
    };
  }

  function requireRegisteredProject(repository) {
    const project = getProject(repository);
    if (!project || project.state === 'removed') {
      throw governanceStoreError(404, 'repository-not-registered', `仓库 ${repository} 尚未登记或已退出`);
    }
    return project;
  }

  function codeGovernanceBinding(repository) {
    if (!hasTable('code_governance_bindings')) return null;
    const row = db.prepare(`SELECT ${bindingColumns} FROM code_governance_bindings WHERE repository=?`)
      .get(repositoryKey(repository));
    return decodeBinding(row);
  }

  function codeGovernanceBindings() {
    if (!hasTable('code_governance_bindings')) return [];
    return db.prepare(`SELECT ${bindingColumns} FROM code_governance_bindings ORDER BY repository`)
      .all().map(decodeBinding);
  }

  function putCodeGovernanceBinding(input, {
    operationKey, actorScope = 'control', expectedRevision, boundBy, beforeMatch,
  } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw governanceStoreError(400, 'invalid-binding', '代码治理绑定载荷须为 JSON 对象');
    }
    const repository = typeof input.repository === 'string' ? input.repository.trim() : '';
    let parsed;
    try {
      parsed = parseGovernanceBinding({
        schemaVersion: input.schemaVersion ?? 1,
        repository,
        template: input.template,
        traits: input.traits ?? [],
        tier: input.tier,
        protectedPaths: input.protectedPaths ?? [],
        manifestPath: input.manifestPath ?? 'docs/code-governance.json',
        ...(input.bindingVersion !== undefined && {bindingVersion: input.bindingVersion}),
        ...((boundBy ?? input.boundBy) !== undefined && {boundBy: boundBy ?? input.boundBy}),
      });
    } catch (error) {
      throw governanceStoreError(400, 'invalid-binding', error.message);
    }
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
      throw governanceStoreError(400, 'invalid-revision', 'expectedRevision 须为非负整数');
    }
    const repoKey = repositoryKey(parsed.repository);
    const canonicalPayload = {
      repository: repoKey,
      template: parsed.template,
      traits: parsed.traits,
      tier: parsed.tier,
      protectedPaths: parsed.protectedPaths,
      manifestPath: parsed.manifestPath,
      bindingVersion: parsed.bindingVersion ?? null,
    };

    const apply = () => {
      const project = requireRegisteredProject(parsed.repository);
      const displayRepo = project.profile.repository;
      const existing = db.prepare('SELECT revision FROM code_governance_bindings WHERE repository=?').get(repoKey);
      const currentRev = existing?.revision ?? 0;
      if (expectedRevision !== undefined && currentRev !== expectedRevision) {
        throw governanceStoreError(409, 'version-conflict', `代码治理绑定版本冲突：期望 ${expectedRevision}，当前 ${currentRev}`);
      }
      const nextRevision = currentRev + 1;
      const now = new Date().toISOString();
      const effectiveBindingVersion = parsed.bindingVersion ?? `r${nextRevision}`;
      const effectiveBoundBy = parsed.boundBy ?? null;
      db.prepare(`INSERT INTO code_governance_bindings(
        repository, repository_display, schema_version, template, traits_json, tier,
        protected_paths_json, manifest_path, revision, binding_version, bound_at, bound_by, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repository) DO UPDATE SET
        repository_display=excluded.repository_display,
        schema_version=excluded.schema_version,
        template=excluded.template,
        traits_json=excluded.traits_json,
        tier=excluded.tier,
        protected_paths_json=excluded.protected_paths_json,
        manifest_path=excluded.manifest_path,
        revision=excluded.revision,
        binding_version=excluded.binding_version,
        bound_at=excluded.bound_at,
        bound_by=excluded.bound_by,
        updated_at=excluded.updated_at`)
        .run(
          repoKey, displayRepo, parsed.schemaVersion, parsed.template, JSON.stringify(parsed.traits), parsed.tier,
          JSON.stringify(parsed.protectedPaths), parsed.manifestPath, nextRevision, effectiveBindingVersion,
          now, effectiveBoundBy, now,
        );
      return {binding: codeGovernanceBinding(repoKey)};
    };

    if (operationKey !== undefined) {
      return commands.executeCommand({
        scopeKey: 'code-governance',
        actorScope,
        operationKey,
        commandType: 'code-governance.binding.put',
        payload: canonicalPayload,
        ...(expectedRevision !== undefined && {
          expectedVersion: expectedRevision,
          currentVersion: () => db.prepare('SELECT revision FROM code_governance_bindings WHERE repository=?').get(repoKey)?.revision ?? 0,
        }),
      }, apply, {beforeMatch});
    }
    return atomic(() => {
      beforeMatch?.();
      return apply();
    });
  }

  function codeGovernanceWaiver(waiverId) {
    if (!hasTable('code_governance_waivers')) return null;
    const row = db.prepare(`SELECT ${waiverColumns} FROM code_governance_waivers WHERE waiver_id=?`).get(waiverId);
    return decodeWaiver(row);
  }

  function codeGovernanceWaivers(repository, {status} = {}) {
    if (!hasTable('code_governance_waivers')) return [];
    if (status !== undefined && !CODE_GOVERNANCE_WAIVER_STATUSES.has(status)) {
      throw governanceStoreError(400, 'invalid-status', `无效的豁免状态：${status}`);
    }
    const where = [];
    const args = [];
    if (repository !== undefined) {
      where.push('repository=?');
      args.push(repositoryKey(repository));
    }
    if (status !== undefined) {
      where.push('status=?');
      args.push(status);
    }
    const sql = `SELECT ${waiverColumns} FROM code_governance_waivers` +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY proposed_at, waiver_id';
    return db.prepare(sql).all(...args).map(decodeWaiver);
  }

  function approvedCodeGovernanceWaivers(repository) {
    if (!hasTable('code_governance_waivers')) return [];
    return db.prepare(`SELECT ${waiverColumns} FROM code_governance_waivers
      WHERE repository=? AND status='approved' ORDER BY waiver_id`)
      .all(repositoryKey(repository))
      .map(toDomainApprovedWaiver);
  }

  function proposeCodeGovernanceWaiver(input, {
    operationKey, actorScope = 'agent', proposedBy, beforeMatch,
  } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw governanceStoreError(400, 'invalid-waiver', '豁免申请载荷须为 JSON 对象');
    }
    let parsed;
    try {
      // Strictly strip any approval fields: proposals can ONLY enter pending status.
      parsed = parseGovernanceWaiver({
        id: input.id,
        repository: input.repository,
        gateId: input.gateId,
        ...(input.rule !== undefined && {rule: input.rule}),
        reason: input.reason,
        expiresAt: input.expiresAt,
      }, {requireApproval: false});
    } catch (error) {
      throw governanceStoreError(400, 'invalid-waiver', error.message);
    }
    if (!parsed.repository) {
      throw governanceStoreError(400, 'invalid-waiver', '豁免申请必须指定 repository');
    }
    const repoKey = repositoryKey(parsed.repository);
    const canonicalPayload = {
      id: parsed.id,
      repository: repoKey,
      gateId: parsed.gateId,
      rule: parsed.rule ?? null,
      reason: parsed.reason,
      expiresAt: parsed.expiresAt,
    };

    const apply = () => {
      const project = requireRegisteredProject(parsed.repository);
      const displayRepo = project.profile.repository;
      const existing = db.prepare('SELECT waiver_id FROM code_governance_waivers WHERE waiver_id=?').get(parsed.id);
      if (existing) {
        throw governanceStoreError(409, 'waiver-conflict', `豁免 ID "${parsed.id}" 已存在`);
      }
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO code_governance_waivers(
        waiver_id, repository, repository_display, gate_id, rule, reason, expires_at,
        status, proposed_by, proposed_at, decided_by, decided_at, decision_note, signature, updated_at
      ) VALUES(?,?,?,?,?,?,?,'pending',?,?,NULL,NULL,NULL,NULL,?)`)
        .run(
          parsed.id, repoKey, displayRepo, parsed.gateId, parsed.rule ?? null,
          parsed.reason, parsed.expiresAt, proposedBy ?? null, now, now,
        );
      return {waiver: codeGovernanceWaiver(parsed.id)};
    };

    if (operationKey !== undefined) {
      return commands.executeCommand({
        scopeKey: 'code-governance',
        actorScope,
        operationKey,
        commandType: 'code-governance.waiver.propose',
        payload: canonicalPayload,
      }, apply, {beforeMatch});
    }
    return atomic(() => {
      beforeMatch?.();
      return apply();
    });
  }

  function decideCodeGovernanceWaiver(waiverId, action, {
    operationKey, actorScope = 'operator', actor, note, signature, repository, beforeMatch,
  } = {}) {
    if (!Object.hasOwn(CODE_GOVERNANCE_DECISION_ACTIONS, action)) {
      throw governanceStoreError(400, 'invalid-action', `不支持的豁免审批动作：${String(action)}`);
    }
    if (typeof waiverId !== 'string' || !waiverId.trim()) {
      throw governanceStoreError(400, 'invalid-waiver', '豁免 ID 不能为空');
    }
    const id = waiverId.trim();
    const effectiveActor = typeof actor === 'string' && actor.trim() ? actor.trim() : actorScope;
    const normalizedNote = note === undefined || note === null ? null : String(note).trim() || null;
    const normalizedSig = signature === undefined || signature === null ? null : String(signature).trim() || null;
    const transition = CODE_GOVERNANCE_DECISION_ACTIONS[action];
    const canonicalPayload = {
      id,
      action,
      repository: repository ? repositoryKey(repository) : null,
      note: normalizedNote,
      signature: normalizedSig,
    };

    const apply = () => {
      const row = db.prepare(`SELECT ${waiverColumns} FROM code_governance_waivers WHERE waiver_id=?`).get(id);
      if (!row) {
        throw governanceStoreError(404, 'waiver-not-found', `豁免 "${id}" 不存在`);
      }
      if (repository !== undefined && row.repository !== repositoryKey(repository)) {
        throw governanceStoreError(404, 'waiver-not-found', `豁免 "${id}" 不属于仓库 ${repository}`);
      }
      if (row.status !== transition.from) {
        throw governanceStoreError(409, 'waiver-state-conflict',
          `豁免 "${id}" 当前状态为 "${row.status}"，无法执行 ${action}（要求状态 "${transition.from}"）`);
      }
      const now = new Date().toISOString();
      const effectiveSignature = action === 'approve'
        ? (normalizedSig ?? ('ctrl-sha256:' + createHash('sha256').update(JSON.stringify([
            row.id, row.repositoryDisplay, row.gateId, row.rule ?? null, row.expiresAt, effectiveActor, now,
          ])).digest('hex')))
        : action === 'revoke' ? null : row.signature;
      db.prepare(`UPDATE code_governance_waivers
        SET status=?, decided_by=?, decided_at=?, decision_note=?, signature=?, updated_at=?
        WHERE waiver_id=? AND status=?`)
        .run(transition.to, effectiveActor, now, normalizedNote, effectiveSignature, now, id, transition.from);
      return {waiver: codeGovernanceWaiver(id)};
    };

    if (operationKey !== undefined) {
      return commands.executeCommand({
        scopeKey: 'code-governance',
        actorScope,
        operationKey,
        commandType: `code-governance.waiver.${action}`,
        payload: canonicalPayload,
      }, apply, {beforeMatch});
    }
    return atomic(() => {
      beforeMatch?.();
      return apply();
    });
  }

  return {
    codeGovernanceBinding,
    codeGovernanceBindings,
    putCodeGovernanceBinding,
    codeGovernanceWaiver,
    codeGovernanceWaivers,
    approvedCodeGovernanceWaivers,
    proposeCodeGovernanceWaiver,
    decideCodeGovernanceWaiver,
  };
}

function payloadDigest(payload, expectedVersion) {
  // Sort object keys recursively while retaining JSON optional-field and array semantics.
  const canonical = JSON.stringify(payload, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  const hash = createHash('sha256');
  // Domain-separate the optional precondition from every possible JSON payload.
  if (expectedVersion !== undefined) hash.update('version:' + JSON.stringify(expectedVersion) + '\0');
  return hash.update(canonical).digest('hex');
}

const transitionSha = /^[a-f0-9]{40}$/;
function terminalTransition(event) {
  const {phase, target, mergeSha} = event?.payload?.state ?? {};
  if (phase === 'merged') {
    return Number.isSafeInteger(target?.pr) && target.pr > 0 &&
      transitionSha.test(target.sha ?? '') && transitionSha.test(mergeSha ?? '');
  }
  return ['closed', 'cancelled', 'failed'].includes(phase);
}

function deliveryTransitionStore(db, atomic, hasTable, releaseThread) {
  const eventColumns = `stream, epoch, sequence, workflow_id AS workflowId, run_id AS runId, thread_id AS threadId,
    repository, engine_version AS engineVersion, event_type AS kind, payload_json AS payloadJson,
    payload_digest AS payloadDigest, recorded_at AS recordedAt`;
  const cursorColumns = `consumer_id AS consumerId, stream, epoch, last_sequence AS lastSequence,
    blocked_reason AS blockedReason, updated_at AS updatedAt`;
  function transitionEvents(stream, epoch, after = 0, limit = 100) {
    if (!hasTable('workflow_transition_events')) return [];
    return db.prepare(`SELECT ${eventColumns} FROM workflow_transition_events
      WHERE stream=? AND epoch=? AND sequence>? ORDER BY sequence LIMIT ?`).all(stream, epoch, after, limit)
      .map(({payloadJson, ...row}) => ({...row, payload: JSON.parse(payloadJson)}));
  }
  function latestTransitionEvent(stream, epoch) {
    if (!hasTable('workflow_transition_events')) return null;
    const row = db.prepare(`SELECT ${eventColumns} FROM workflow_transition_events
      WHERE stream=? AND epoch=? ORDER BY sequence DESC LIMIT 1`).get(stream, epoch);
    if (!row) return null;
    const {payloadJson, ...metadata} = row;
    return {...metadata, payload: JSON.parse(payloadJson)};
  }
  function appendTransitionEvent(event) {
    const {stream, epoch, sequence, workflowId, runId, threadId, repository, engineVersion, kind, payload} = event;
    const json = JSON.stringify(payload);
    const digest = payloadDigest(payload);
    return atomic(() => {
      const prior = transitionEvents(stream, epoch, sequence - 1, 1)[0];
      if (prior?.sequence === sequence) {
        if (prior.payloadDigest !== digest || ['workflowId', 'runId', 'threadId', 'repository', 'engineVersion', 'kind']
          .some(field => prior[field] !== event[field])) {
          throw Object.assign(lifecycleConflict('同一交付跃迁序号已有不同的绑定或载荷'), {code: 'delivery-transition-conflict'});
        }
        return {sequence};
      }
      if (latestTransitionEvent(stream, epoch)?.kind === 'delivery.terminal-observed') {
        throw Object.assign(lifecycleConflict('原交付 Run 已记录终态'), {code: 'delivery-transition-conflict'});
      }
      const recordedAt = new Date().toISOString();
      db.prepare(`INSERT INTO workflow_transition_events(stream,epoch,sequence,workflow_id,run_id,thread_id,
        repository,engine_version,event_type,payload_json,payload_digest,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(stream, epoch, sequence, workflowId, runId, threadId, repository, engineVersion, kind, json, digest, recordedAt);
      if (terminalTransition(event)) releaseThread(this, this.communicationThread(threadId), recordedAt);
      return {sequence};
    });
  }
  function transitionStreams(consumerId) {
    if (!hasTable('workflow_transition_events')) return [];
    return db.prepare(`WITH streams AS (
      SELECT stream, epoch, max(sequence) AS newest FROM workflow_transition_events GROUP BY stream, epoch
    )
    SELECT s.stream, s.epoch FROM streams s LEFT JOIN workflow_transition_cursors c
      ON c.consumer_id=? AND c.stream=s.stream AND c.epoch=s.epoch
    WHERE s.newest > coalesce(c.last_sequence,0)
    ORDER BY s.stream,s.epoch`).all(consumerId);
  }
  function transitionCursor(consumerId, stream, epoch) {
    if (!hasTable('workflow_transition_cursors')) return null;
    return db.prepare(`SELECT ${cursorColumns} FROM workflow_transition_cursors
      WHERE consumer_id=? AND stream=? AND epoch=?`).get(consumerId, stream, epoch) ?? null;
  }
  function putTransitionCursor({consumerId, stream, epoch, lastSequence, blockedReason}) {
    db.prepare(`INSERT INTO workflow_transition_cursors VALUES(?,?,?,?,?,?) ON CONFLICT(consumer_id,stream,epoch)
      DO UPDATE SET last_sequence=excluded.last_sequence, blocked_reason=excluded.blocked_reason, updated_at=excluded.updated_at
      WHERE workflow_transition_cursors.last_sequence <= excluded.last_sequence
        AND (workflow_transition_cursors.last_sequence <> excluded.last_sequence OR
          workflow_transition_cursors.blocked_reason IS NOT excluded.blocked_reason)`)
      .run(consumerId, stream, epoch, lastSequence, blockedReason ?? null, new Date().toISOString());
  }
  function continuationCommand({threadId, runId, action, operationKey}) {
    if (!hasTable('continuation_commands')) return null;
    const row = db.prepare(`SELECT update_id AS updateId, payload_digest AS payloadDigest, status,
      result_json AS resultJson FROM continuation_commands WHERE thread_id=? AND run_id=? AND action=? AND operation_key=?`)
      .get(threadId, runId, action, operationKey);
    return row ? {...row, result: JSON.parse(row.resultJson)} : null;
  }
  function reserveContinuationCommand(key, updateId, payload) {
    const digest = payloadDigest(payload);
    const {threadId, runId, action, operationKey} = key;
    return atomic(() => {
      const prior = continuationCommand(key);
      if (prior) {
        if (prior.payloadDigest !== digest || prior.updateId !== updateId) {
          throw Object.assign(lifecycleConflict('原续办操作键已有不同载荷'), {code: 'continuation-command-conflict'});
        }
      } else db.prepare(`INSERT INTO continuation_commands VALUES(?,?,?,?,?,?,'pending',NULL,?)`)
        .run(threadId, runId, action, operationKey, updateId, digest, new Date().toISOString());
      if (!prior || prior.status === 'pending') {
        db.prepare('INSERT OR IGNORE INTO continuation_command_payloads(update_id,payload_json) VALUES(?,?)')
          .run(updateId, JSON.stringify(payload));
      }
      return continuationCommand(key);
    });
  }
  function pendingContinuationCommands(limit = 8) {
    if (!hasTable('continuation_command_payloads')) return [];
    return db.prepare(`SELECT c.thread_id AS threadId, c.run_id AS runId, c.action, c.operation_key AS operationKey,
      c.update_id AS updateId, c.payload_digest AS payloadDigest, p.payload_json AS payloadJson
      FROM continuation_commands c JOIN continuation_command_payloads p USING(update_id)
      WHERE c.status='pending' ORDER BY c.updated_at,c.update_id LIMIT ?`).all(limit)
      .map(({payloadJson, ...row}) => {
        const command = JSON.parse(payloadJson);
        if (payloadDigest(command) !== row.payloadDigest) throw new Error('续办命令载荷与摘要不符');
        return {...row, command};
      });
  }
  function sealContinuationFinishes(threadId, runId, verify) {
    return atomic(() => {
      const prior = db.prepare('SELECT snapshot_json FROM continuation_finish_cutoffs WHERE thread_id=? AND run_id=?')
        .get(threadId, runId);
      if (prior) return JSON.parse(prior.snapshot_json);
      const rows = db.prepare(`SELECT c.update_id AS updateId, c.payload_digest AS digest, p.payload_json AS payload
        FROM continuation_commands c JOIN continuation_command_payloads p USING(update_id)
        WHERE c.thread_id=? AND c.run_id=? AND c.action='finish' AND c.status='pending' ORDER BY p.rowid`)
        .all(threadId, runId);
      const snapshot = rows.flatMap(row => {
        const command = JSON.parse(row.payload);
        if (payloadDigest(command) !== row.digest) throw new Error('待结续办命令与原载荷摘要不符');
        const evidence = verify(command);
        return evidence ? [{command, evidence, updateId: row.updateId}] : [];
      });
      db.prepare('INSERT INTO continuation_finish_cutoffs VALUES(?,?,?)').run(threadId, runId, JSON.stringify(snapshot));
      return snapshot;
    });
  }
  function deferContinuationCommand(updateId) {
    db.prepare("UPDATE continuation_commands SET updated_at=? WHERE update_id=? AND status='pending'")
      .run(new Date().toISOString(), updateId);
  }
  function finishContinuationCommand(key, updateId, status, result) {
    const {threadId, runId, action, operationKey} = key;
    return atomic(() => {
      db.prepare(`UPDATE continuation_commands SET status=?, result_json=?, updated_at=?
        WHERE thread_id=? AND run_id=? AND action=? AND operation_key=? AND update_id=? AND status='pending'`)
        .run(status, JSON.stringify(result), new Date().toISOString(), threadId, runId, action, operationKey, updateId);
      const saved = continuationCommand(key);
      if (saved?.updateId !== updateId) throw new Error('续办裁决与原 Update 不符');
      return saved.result;
    });
  }
  return {appendTransitionEvent, transitionStreams, transitionEvents, latestTransitionEvent, transitionCursor, putTransitionCursor,
    continuationCommand, reserveContinuationCommand, finishContinuationCommand, pendingContinuationCommands, sealContinuationFinishes, deferContinuationCommand};
}

function mergeApprovalStore(db, atomic, hasTable) {
  const columns = `thread_id AS threadId, run_id AS runId, operation_key AS operationKey,
    decision_id AS decisionId, pr, sha, update_id AS updateId, payload_digest AS payloadDigest,
    payload_json AS payloadJson, file_written AS fileWritten, status, result_json AS resultJson,
    updated_at AS updatedAt`;
  function decodeRow(row) {
    if (!row) return null;
    const {payloadJson, resultJson, fileWritten, ...rest} = row;
    return {
      ...rest,
      fileWritten: fileWritten === 1,
      payload: JSON.parse(payloadJson),
      result: resultJson === null ? null : JSON.parse(resultJson),
    };
  }
  function mergeApprovalCommand({threadId, runId, operationKey}) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE thread_id=? AND run_id=? AND operation_key=?`).get(threadId, runId, operationKey));
  }
  function mergeApprovalByUpdateId(updateId) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands WHERE update_id=?`).get(updateId));
  }
  function mergeApprovalByDecision({threadId, runId, decisionId}) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE thread_id=? AND run_id=? AND decision_id=?`).get(threadId, runId, decisionId));
  }
  function mergeApprovalForCandidate({threadId, runId, pr, sha}) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE thread_id=? AND run_id=? AND pr=? AND sha=? AND status IN ('pending','applied') LIMIT 1`)
      .get(threadId, runId, pr, sha));
  }
  function lookupMergeApproval({threadId, runId, operationKey, decisionId, pr, sha}) {
    const digest = payloadDigest({decisionId, pr, sha});
    const byKey = mergeApprovalCommand({threadId, runId, operationKey});
    if (byKey) {
      if (byKey.payloadDigest !== digest || byKey.decisionId !== decisionId || byKey.pr !== pr || byKey.sha !== sha) {
        throw Object.assign(lifecycleConflict('操作键已用于不同的合并批准载荷'), {code: 'idempotency-payload-mismatch'});
      }
      return {matchedBy: 'operationKey', row: byKey};
    }
    const byDecision = mergeApprovalByDecision({threadId, runId, decisionId});
    if (byDecision) {
      if (byDecision.pr !== pr || byDecision.sha !== sha) {
        throw Object.assign(lifecycleConflict('同一决定 ID 已用于不同的候选'), {code: 'merge-approval-conflict'});
      }
      return {matchedBy: 'decisionId', row: byDecision};
    }
    const forCandidate = mergeApprovalForCandidate({threadId, runId, pr, sha});
    if (forCandidate) {
      throw Object.assign(lifecycleConflict('当前候选已有其他合并批准决定'), {code: 'merge-approval-conflict'});
    }
    return null;
  }
  function reserveMergeApprovalCommand({threadId, runId, operationKey, decisionId, pr, sha, updateId, payload}) {
    const digest = payloadDigest({decisionId, pr, sha});
    return atomic(() => {
      const existing = lookupMergeApproval({threadId, runId, operationKey, decisionId, pr, sha});
      if (existing) return existing;
      db.prepare(`INSERT INTO merge_approval_commands(
        thread_id, run_id, operation_key, decision_id, pr, sha, update_id,
        payload_digest, payload_json, file_written, status, result_json, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,0,'pending',NULL,?)`)
        .run(threadId, runId, operationKey, decisionId, pr, sha, updateId, digest, JSON.stringify(payload), new Date().toISOString());
      return {matchedBy: 'created', row: mergeApprovalByUpdateId(updateId)};
    });
  }
  function markMergeApprovalFileWritten(updateId) {
    return atomic(() => {
      db.prepare("UPDATE merge_approval_commands SET file_written=1, updated_at=? WHERE update_id=? AND status='pending'")
        .run(new Date().toISOString(), updateId);
      return mergeApprovalByUpdateId(updateId);
    });
  }
  function cancelPendingMergeApproval(updateId) {
    return atomic(() => db.prepare("DELETE FROM merge_approval_commands WHERE update_id=? AND status='pending' AND file_written=0")
      .run(updateId).changes > 0);
  }
  function finishMergeApprovalCommand(updateId, status, result) {
    return atomic(() => {
      db.prepare(`UPDATE merge_approval_commands SET status=?, result_json=?, updated_at=?
        WHERE update_id=? AND status='pending'`)
        .run(status, JSON.stringify(result), new Date().toISOString(), updateId);
      const saved = mergeApprovalByUpdateId(updateId);
      if (!saved) throw new Error('合并批准裁决与原 Update 不符');
      return saved;
    });
  }
  function pendingMergeApprovalCommands(limit = 8) {
    if (!hasTable('merge_approval_commands')) return [];
    return db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE status='pending' ORDER BY updated_at, update_id LIMIT ?`).all(limit).map(decodeRow);
  }
  function deferMergeApprovalCommand(updateId) {
    db.prepare("UPDATE merge_approval_commands SET updated_at=? WHERE update_id=? AND status='pending'")
      .run(new Date().toISOString(), updateId);
  }
  return {
    mergeApprovalCommand, mergeApprovalByDecision, mergeApprovalForCandidate, lookupMergeApproval,
    reserveMergeApprovalCommand, markMergeApprovalFileWritten, cancelPendingMergeApproval,
    finishMergeApprovalCommand, pendingMergeApprovalCommands, deferMergeApprovalCommand,
  };
}

function reviewRiskAcceptanceStore(db, atomic, hasTable) {
  const columns = `thread_id AS threadId, run_id AS runId, operation_key AS operationKey,
    decision_id AS decisionId, sha, update_id AS updateId, payload_digest AS payloadDigest,
    payload_json AS payloadJson, status, result_json AS resultJson, updated_at AS updatedAt`;
  function decodeRow(row) {
    if (!row) return null;
    const {payloadJson, resultJson, ...rest} = row;
    return {
      ...rest,
      payload: JSON.parse(payloadJson),
      result: resultJson === null ? null : JSON.parse(resultJson),
    };
  }
  function reviewRiskAcceptanceCommand({threadId, runId, operationKey}) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE thread_id=? AND run_id=? AND operation_key=?`).get(threadId, runId, operationKey));
  }
  function reviewRiskAcceptanceByUpdateId(updateId) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands WHERE update_id=?`).get(updateId));
  }
  function reviewRiskAcceptanceByDecision({threadId, runId, decisionId}) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE thread_id=? AND run_id=? AND decision_id=?`).get(threadId, runId, decisionId));
  }
  function reviewRiskAcceptanceForCandidate({threadId, runId, sha}) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE thread_id=? AND run_id=? AND sha=? AND status IN ('pending','applied') LIMIT 1`)
      .get(threadId, runId, sha));
  }
  function lookupReviewRiskAcceptance({threadId, runId, operationKey, decisionId, sha, reason}) {
    const digest = payloadDigest({decisionId, sha, reason});
    const byKey = reviewRiskAcceptanceCommand({threadId, runId, operationKey});
    if (byKey) {
      if (byKey.payloadDigest !== digest || byKey.decisionId !== decisionId ||
          byKey.sha !== sha || byKey.payload.reason !== reason) {
        throw Object.assign(lifecycleConflict('操作键已用于不同的审查停损风险放行载荷'), {code: 'idempotency-payload-mismatch'});
      }
      return {matchedBy: 'operationKey', row: byKey};
    }
    const byDecision = reviewRiskAcceptanceByDecision({threadId, runId, decisionId});
    if (byDecision) {
      if (byDecision.sha !== sha) {
        throw Object.assign(lifecycleConflict('同一决定 ID 已用于不同的候选'), {code: 'review-risk-acceptance-conflict'});
      }
      if (byDecision.payloadDigest !== digest || byDecision.payload.reason !== reason) {
        throw Object.assign(lifecycleConflict('同一决定 ID 已用于不同的风险接受理由'), {code: 'review-risk-acceptance-conflict'});
      }
      return {matchedBy: 'decisionId', row: byDecision};
    }
    const forCandidate = reviewRiskAcceptanceForCandidate({threadId, runId, sha});
    if (forCandidate) {
      throw Object.assign(lifecycleConflict('当前候选已有原始风险接受决定'), {code: 'review-risk-acceptance-conflict'});
    }
    return null;
  }
  function reserveReviewRiskAcceptanceCommand({threadId, runId, operationKey, decisionId, sha, updateId, payload}) {
    const digest = payloadDigest({decisionId, sha, reason: payload.reason});
    return atomic(() => {
      const existing = lookupReviewRiskAcceptance({threadId, runId, operationKey, decisionId, sha, reason: payload.reason});
      if (existing) return existing;
      db.prepare(`INSERT INTO review_risk_acceptance_commands(
        thread_id, run_id, operation_key, decision_id, sha, update_id,
        payload_digest, payload_json, status, result_json, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,'pending',NULL,?)`)
        .run(threadId, runId, operationKey, decisionId, sha, updateId, digest, JSON.stringify(payload), new Date().toISOString());
      return {matchedBy: 'created', row: reviewRiskAcceptanceByUpdateId(updateId)};
    });
  }
  function finishReviewRiskAcceptanceCommand(updateId, status, result) {
    return atomic(() => {
      db.prepare(`UPDATE review_risk_acceptance_commands SET status=?, result_json=?, updated_at=?
        WHERE update_id=? AND status='pending'`)
        .run(status, JSON.stringify(result), new Date().toISOString(), updateId);
      const saved = reviewRiskAcceptanceByUpdateId(updateId);
      if (!saved) throw new Error('审查停损风险放行裁决与原 Update 不符');
      return saved;
    });
  }
  function pendingReviewRiskAcceptanceCommands(limit = 8) {
    if (!hasTable('review_risk_acceptance_commands')) return [];
    return db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE status='pending' ORDER BY updated_at, update_id LIMIT ?`).all(limit).map(decodeRow);
  }
  function deferReviewRiskAcceptanceCommand(updateId) {
    db.prepare("UPDATE review_risk_acceptance_commands SET updated_at=? WHERE update_id=? AND status='pending'")
      .run(new Date().toISOString(), updateId);
  }
  return {
    reviewRiskAcceptanceCommand, reviewRiskAcceptanceByDecision, reviewRiskAcceptanceForCandidate,
    lookupReviewRiskAcceptance, reserveReviewRiskAcceptanceCommand, finishReviewRiskAcceptanceCommand,
    pendingReviewRiskAcceptanceCommands, deferReviewRiskAcceptanceCommand,
  };
}

function commandStore(db, atomic) {
  function commandReceipt({scopeKey, actorScope, operationKey}) {
    const row = db.prepare(`SELECT command_type AS commandType, payload_digest AS payloadDigest, status,
      receipt_json, created_at AS createdAt FROM command_receipts
      WHERE scope_key=? AND actor_scope=? AND operation_key=?`).get(scopeKey, actorScope, operationKey);
    if (!row) return null;
    const {receipt_json, ...record} = row;
    return {...record, receipt: JSON.parse(receipt_json)};
  }

  function matchingCommandReceipt(command, digest = payloadDigest(command.payload, command.expectedVersion)) {
    const previous = commandReceipt(command);
    if (previous && (previous.commandType !== command.commandType || previous.payloadDigest !== digest)) {
      throw Object.assign(new Error('操作键已用于不同的命令或载荷'), {status: 409, code: 'idempotency-payload-mismatch'});
    }
    return previous;
  }

  function executeCommand(command, apply, {beforeMatch, replay = receipt => receipt} = {}) {
    return atomic(() => {
      const {scopeKey, actorScope, operationKey, commandType, payload, expectedVersion, currentVersion, shouldRecord} = command;
      if (expectedVersion !== undefined && typeof currentVersion !== 'function') {
        throw new TypeError('校验版本需要同步读取当前版本');
      }
      const digest = payloadDigest(payload, expectedVersion);
      if (typeof beforeMatch?.()?.then === 'function') throw new TypeError('命令授权必须同步完成');
      const previous = matchingCommandReceipt(command, digest);
      if (previous) return replay(previous.receipt);
      if (expectedVersion !== undefined) {
        const version = currentVersion();
        if (typeof version?.then === 'function') throw new TypeError('校验版本需要同步读取当前版本');
        if (version !== expectedVersion) {
          throw Object.assign(new Error('目标版本已变化'), {status: 409, code: 'version-conflict'});
        }
      }
      const receipt = apply();
      if (typeof receipt?.then === 'function') throw new TypeError('命令必须同步完成');
      if (!shouldRecord || shouldRecord(receipt)) {
        db.prepare(`INSERT INTO command_receipts
          (scope_key,actor_scope,operation_key,command_type,payload_digest,status,receipt_json,created_at)
          VALUES(?,?,?,?,?,?,?,?)`).run(scopeKey, actorScope, operationKey, commandType, digest, receipt?.status ?? 200,
          JSON.stringify(receipt), new Date().toISOString());
      }
      return receipt;
    });
  }
  return {commandReceipt, matchingCommandReceipt, executeCommand};
}

function readSnapshot(db, read) {
  const nested = db.isTransaction;
  if (!nested) db.exec('BEGIN');
  try {
    const result = read();
    if (typeof result?.then === 'function') throw new TypeError('登记库快照必须同步读取');
    return result;
  } finally {
    if (!nested) db.exec('ROLLBACK'); // A read transaction has nothing to commit.
  }
}

// Capture both the resume boundary and state on one deferred SQLite read snapshot.
// Never hand a live statement/transaction to a network subscriber.
function changeStore(db, atomic, hasTable) {
  const highWater = () => db.prepare("SELECT seq FROM sqlite_sequence WHERE name='change_stream'").get()?.seq ?? 0;

  function pruneChanges(keepLast) {
    if (!Number.isSafeInteger(keepLast) || keepLast < 0) throw new TypeError('保留条数须为非负整数');
    return atomic(() => db.prepare('DELETE FROM change_stream WHERE change_seq<=?').run(highWater() - keepLast).changes);
  }

  function snapshot(repository, threadId, permits) {
    const state = {};
    for (const source of streamSources) {
      const items = state[source.list] = [];
      if ((threadId && !source.thread) || !hasTable(source.table)) continue;
      const where = [];
      const args = [];
      if (repository) { where.push(source.repository + '=?'); args.push(repository); }
      if (threadId) { where.push(source.thread + '=?'); args.push(threadId); }
      const query = `SELECT ${source.repository} AS repository, ${source.thread ?? 'NULL'} AS threadId,
        ${source.snapshotData ?? source.data} AS data FROM ${source.table} src` + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
        (source.table === 'communication_events' ? ' ORDER BY src.thread_id,src.sequence' : '');
      for (const row of db.prepare(query).iterate(...args)) {
        if (row.repository && permits(row.repository, row.threadId, source.kind)) items.push(JSON.parse(row.data));
      }
    }
    return state;
  }

  function readChanges({afterSeq = 0, repository, threadId, permits = () => true, authorize = () => permits,
    limit = 100, projectPage = page => page} = {}) {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError('变更游标或页长无效');
    }
    if (repository) repository = repositoryKey(repository);
    return readSnapshot(db, () => {
      const latest = highWater();
      const permitsRow = authorize();
      const first = db.prepare('SELECT MIN(change_seq) AS seq FROM change_stream').get().seq;
      const trimmedThrough = first === null ? latest : first - 1;
      if (afterSeq < trimmedThrough) {
        return projectPage({kind: 'snapshot', watermark: latest, snapshot: snapshot(repository, threadId, permitsRow)});
      }
      const where = ['change_seq>?'];
      const args = [afterSeq];
      if (repository) { where.push('repository=?'); args.push(repository); }
      if (threadId) { where.push('thread_id=?'); args.push(threadId); }
      const rows = db.prepare(`SELECT change_seq AS changeSeq,repository,thread_id AS threadId,project_id AS projectId,
        container_id AS containerId,instance_id AS instanceId,entity_kind AS entityKind,event_type AS eventType,data,
        created_at AS createdAt FROM change_stream WHERE ${where.join(' AND ')} ORDER BY change_seq LIMIT ?`).all(...args, limit);
      return projectPage({kind: 'delta', watermark: rows.length === limit ? rows.at(-1).changeSeq : Math.max(afterSeq, latest),
        events: rows.filter(row => permitsRow(row.repository, row.threadId, row.entityKind))
          .map(row => ({...row, data: JSON.parse(row.data)}))});
    });
  }

  return {readChanges, pruneChanges};
}

function registryNeedsSchema(db) {
  const existing = new Set(db.prepare('SELECT type, name FROM sqlite_schema').all()
    .map(row => row.type + ':' + row.name));
  return requiredSchema.some(key => !existing.has(key));
}

function staleStreamTriggers(db, table, marker) {
  const statements = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?");
  return ['INSERT', 'UPDATE', 'DELETE'].map(verb => `stream_${table}_${verb}`).filter(name => {
    const trigger = statements.get(name);
    return trigger && !trigger.sql.includes(marker);
  });
}

const staleConfigStreamTriggers = db => configStreamSources.flatMap(source => staleStreamTriggers(db, source.table, configStreamWhen));

function staleRegistryTriggers(db) {
  return [
    ...staleStreamTriggers(db, 'instances', "'businessType'"),
    ...staleStreamTriggers(db, 'communication_threads', '$.businessType'),
    ...staleStreamTriggers(db, 'agent_profiles', shadowReviewProfileGuard),
    ...staleConfigStreamTriggers(db),
  ];
}

function communicationThreadsHaveReleaseColumn(db) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_xinfo('communication_threads') WHERE name='released_at'").get());
}

function migrateCommunicationThreads(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='communication_threads'").get() ||
      communicationThreadsHaveReleaseColumn(db)) return;
  // Other stream triggers refer to this table by name. Keep their references
  // while replacing the table, then reinstall the triggers owned by it from registryDDL.
  db.exec(`CREATE TABLE communication_threads_new(${communicationThreadColumns});
    INSERT INTO communication_threads_new(rowid,thread_id,repository,session_id,data)
      SELECT rowid,thread_id,repository,session_id,data FROM communication_threads;
    DROP TABLE communication_threads;
    PRAGMA legacy_alter_table = ON;
    ALTER TABLE communication_threads_new RENAME TO communication_threads;
    PRAGMA legacy_alter_table = OFF;`);
}

function migrateRegistry(db) {
  if (!registryNeedsSchema(db) && !staleRegistryTriggers(db).length && !identityBackfill(db)) return;
  atomicWrite(db, () => {
    const stale = staleRegistryTriggers(db);
    if (stale.length || registryNeedsSchema(db)) {
      for (const name of stale) db.exec('DROP TRIGGER ' + name);
      migrateCommunicationThreads(db);
      const newRegistry = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get();
      db.exec(registryDDL);
      if (newRegistry) {
        db.prepare(`INSERT INTO config_migrations(migration_key, phase, updated_at)
          VALUES(?, 'retired', ?)`).run(containerConfigMigrationKey, new Date().toISOString());
      }
    }
    identityBackfill(db, true);
  });
}

export function backfillProjectIdentity(filename) {
  openProjectStore(filename).close();
}

export function foreignKeyCheck(filename) {
  const store = openProjectStore(filename, {readOnly: true});
  try { return store.foreignKeyCheck(); }
  finally { store.close(); }
}

/** Read the current installation demand on the caller's SQLite snapshot. */
export function projectGitHookDemandReader(db) {
  const store = projectStoreForConnection(db, true);
  return repository => store.gitHookDemand(repository, {includeSettings: true});
}

export function openProjectStore(filename, {readOnly = false, initialize = true} = {}) {
  if (!readOnly && initialize) mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(filename, {timeout: 5000, readOnly});
  try {
    db.exec('PRAGMA foreign_keys = ON');
    // Keep rollback journals: a cold read-only connection must also work from
    // an unwritable registry directory without WAL/SHM sidecars.
    if (!readOnly && filename !== ':memory:' && db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' &&
        (!initialize || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete')) {
      throw new Error('登记库必须使用 DELETE 日志模式');
    }
    db.function('matches_issue_intake', {deterministic: true}, (repository, workflowId) => {
      const issue = /^issue-([1-9]\d*)-/.exec(workflowId)?.[1];
      return Number(Boolean(issue && workflowId === issueTaskId(repository, issue) + '-intake'));
    });
    if (!readOnly && initialize) migrateRegistry(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return projectStoreForConnection(db, readOnly);
}

/** Initialize only shadow destinations on the migration's existing transaction. */
export function shadowConfigStore(db) {
  if (!db.isTransaction) throw new Error('影子配置初始化需要在事务内执行');
  db.exec(configSchema + agentProfilesSchema);
  // Shadow rehearsal may open an existing registry without running migrateRegistry.
  for (const source of configStreamSources) {
    const stale = staleStreamTriggers(db, source.table, configStreamWhen);
    if (!stale.length) continue;
    for (const name of stale) db.exec('DROP TRIGGER ' + name);
    db.exec(streamTriggers(source));
  }
  const stale = staleStreamTriggers(db, 'agent_profiles', shadowReviewProfileGuard);
  if (stale.length) {
    for (const name of stale) db.exec('DROP TRIGGER ' + name);
    db.exec(streamTriggers(agentProfileStreamSource));
  }
  return projectStoreForConnection(db, false, {migration: true});
}

function configStore(db, atomic, hasTable, migration) {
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

function projectStoreForConnection(db, readOnly, {migration = false} = {}) {
  const atomic = action => atomicWrite(db, action);
  const decode = result => result ? JSON.parse(result.data) : null;
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const {validateChildren, ...configPersistence} = configStore(db, atomic, hasTable, migration);
  function latestCommunicationSequence(threadId) {
    if (readOnly && !hasTable('communication_events')) return 0;
    return db.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM communication_events WHERE thread_id=?')
      .get(threadId).sequence;
  }
  function hasOpenRequests(store, threadId) {
    return projectCommunication(store.communicationEvents(threadId)).requests.some(request => request.state === 'open');
  }
  function originalV2Transition(store, thread, intake = thread.issue && store.operation(thread.repository, thread.threadId + '-intake')) {
    const {threadId, repository, continuation, sessionId} = thread;
    if (intake?.type !== 'issueTaskIntake' || intake.engineVersion !== 'v2' || intake.workflowId !== threadId + '-intake' ||
        !intake.runId || (continuation && continuation.intakeRunId !== intake.runId)) return null;
    const event = store.latestTransitionEvent(threadId, intake.runId);
    if (!event || event.threadId !== threadId || event.workflowId !== intake.workflowId || event.runId !== intake.runId ||
        event.engineVersion !== 'v2' || repositoryKey(event.repository) !== repositoryKey(repository) ||
        (event.payload.continuation?.sessionId && event.payload.continuation.sessionId !== sessionId)) return null;
    return event;
  }
  function terminalThread(store, thread) {
    if (thread.mergedDelivery) return true;
    const {threadId, repository, instanceId, containerId, continuation} = thread;
    const intake = thread.issue && store.operation(repository, threadId + '-intake');
    if (store.latestTerminalDeliveryObservation(threadId, continuation?.intakeRunId ?? intake?.runId) ||
        store.operation(repository, threadId)?.state === 'done' || intake?.state === 'done') return true;
    if (terminalTransition(originalV2Transition(store, thread, intake))) return true;
    if (readOnly && !hasTable('instances')) return false;
    const projectId = thread.projectId ?? store.projectIdentity(repository)?.projectId;
    return Boolean(projectId && (instanceId ? store.instance(projectId, containerId, instanceId)
      : store.instanceByLegacyThreadId(projectId, threadId))?.state === 'closed');
  }
  function releasableThread(store, thread) {
    return terminalThread(store, thread) && !hasOpenRequests(store, thread.threadId);
  }
  function releaseThread(store, thread, releasedAt) {
    if (!thread || thread.releasedAt || !releasableThread(store, thread)) return;
    db.prepare(`UPDATE communication_threads SET data=json_set(data,'$.releasedAt',?) WHERE thread_id=?`)
      .run(releasedAt, thread.threadId);
  }
  function otherAgentScope(store, session, {repository, threadId}) {
    if (readOnly && !hasTable('communication_grants')) return null;
    const scopes = db.prepare(`SELECT DISTINCT lower(json_extract(scope.value, '$.repository')) AS repository,
        json_extract(scope.value, '$.threadId') AS threadId
      FROM communication_grants AS g, json_each(g.data, '$.scopes') AS scope
      WHERE json_extract(g.data, '$.role')='agent' AND json_extract(g.data, '$.session')=?
        AND (repository IS NOT ? OR threadId IS NOT ?)
      ORDER BY repository, threadId`).all(session, repositoryKey(repository), threadId);
    return scopes.find(scope => {
      const thread = store.communicationThread(scope.threadId);
      return thread?.repository !== scope.repository || (!thread.releasedAt && !releasableThread(store, thread));
    }) ?? null;
  }
  const readonlyProjects = `SELECT DISTINCT repository FROM resource_bindings JOIN project_identities USING(project_id)
    WHERE resource_kind='readonly-workspace' AND state='active'`;
  const injectionLease = () => db.prepare("SELECT * FROM injection_leases WHERE lease_key='registry'").get();
  const requireRecovery = (id, pid) => db.prepare(`UPDATE injection_leases SET state='recovery-required', updated_at=?
    WHERE lease_id=? AND owner_pid=? AND intent='uninstall'`).run(Date.now(), id, pid);
  // 较早的登记库没有工作树表：只读打开时按空表读取，写入时上面已建表。
  const worktreeRows = (table, repo) => {
    if (readOnly && !hasTable(table)) return [];
    return (repo ? db.prepare(`SELECT data FROM ${table} WHERE repository=? ORDER BY rowid`).all(repositoryKey(repo))
      : db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all()).map(decode);
  };
  const configPhase = () => configAuthorityPhase(db);
  const entities = identityStore(db, atomic);
  const getProject = repo => decode(db.prepare('SELECT data FROM projects WHERE repository=?').get(repositoryKey(repo)));

  function configRegistration(repository, { legacy }) {
    const project = hasTable('projects') && getProject(repository);
    if (!project || project.state === 'removed') return null;
    const identity = hasTable('project_identities') && entities.projectIdentity(repository);
    if (identity && hasTable('containers')) {
      return {project, projectId: identity.projectId, containers: entities.containers(identity.projectId)};
    }
    if (!legacy) return null;
    // Project profiles predate the identity tables. Project their declarations without a schema upgrade.
    const projectId = identity?.projectId ?? project.projectId ?? fallbackProjectId(repository);
    try {
      const containers = profileContainers(db, project.profile, {preserveGitHooks: false})
        .map(({containerId, businessType, config}) => ({containerId, businessType, name: 'default', config: JSON.parse(config)}));
      return {project, projectId, containers};
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw configError('invalid-config-registration', error.message);
    }
  }

  const decodeProject = row => row ? {...decode(row), projectId: row.project_id} : null;
  function save({projectId, ...project}, {inTransaction = false} = {}) {
    function write() {
      if (['containers', 'issuePolicy', 'pathAllowlist'].some(key => Object.hasOwn(project.profile, key))) {
        project.profile = parseProject(project.profile);
      }
      for (const config of [project.profile, ...Object.values(project.profile.containers ?? {})]) {
        if (Object.hasOwn(config, 'guardFloor')) validateContainerFloor(project, config);
      }
      const containers = profileContainers(db, project.profile);
      const id = ensureProjectIdentity(db, {...project, projectId}, new Date().toISOString(), containers);
      validateChildren(id, project, configPersistence.projectConfig(id).document);
      db.prepare(`INSERT INTO projects(repository, data) VALUES(?,?)
        ON CONFLICT(repository) DO UPDATE SET data=excluded.data`)
        .run(repositoryKey(project.profile.repository), JSON.stringify(project));
      return {...project, projectId: id};
    }
    if (!inTransaction) return atomic(write);
    // The caller owns rollback for the project, identity, and any command receipt.
    if (!db.isTransaction) throw new Error('保存项目需要在事务内执行');
    return write();
  }
  const commands = commandStore(db, atomic);
  return {
    close: () => db.close(),
    transaction: atomic,
    readSnapshot: read => readSnapshot(db, read),
    foreignKeysEnabled: () => db.prepare('PRAGMA foreign_keys').get().foreign_keys === 1,
    foreignKeyCheck: () => db.prepare('PRAGMA foreign_key_check').all(),
    backfillIdentities: () => migrateRegistry(db),
    ...configPersistence,
    ...entities,
    configRegistration,
    configAuthorityPhase: configPhase,
    ...commands,
    ...codeGovernanceStore(db, atomic, name => !readOnly || hasTable(name), commands, getProject),
    ...changeStore(db, atomic, name => !readOnly || hasTable(name)),
    ...deliveryTransitionStore(db, atomic, name => !readOnly || hasTable(name), releaseThread),
    ...mergeApprovalStore(db, atomic, name => !readOnly || hasTable(name)),
    ...reviewRiskAcceptanceStore(db, atomic, name => !readOnly || hasTable(name)),
    ...gateIntentStore(db, atomic, () => !readOnly || hasTable('gate_intents')),
    projectById: id => decodeProject(db.prepare(`SELECT p.data, i.project_id FROM projects p
      JOIN project_identities i USING(repository) WHERE i.project_id=?`).get(id)),
    projectByRepository: repo => decodeProject(db.prepare(`SELECT p.data, i.project_id FROM projects p
      JOIN project_identities i USING(repository) WHERE p.repository=?`).get(repositoryKey(repo))),
    deleteProject: id => atomic(() => {
      db.prepare('DELETE FROM project_config WHERE project_id=?').run(id);
      const {changes} = db.prepare(`DELETE FROM projects WHERE repository=(
        SELECT repository FROM project_identities WHERE project_id=?)`).run(id);
      db.prepare('DELETE FROM project_identities WHERE project_id=?').run(id);
      return changes;
    }),
    save,
    put: save,
    get: getProject,
    projects: () => db.prepare('SELECT data FROM projects ORDER BY repository').all().map(decode),
    plan: id => decode(db.prepare('SELECT data FROM plans WHERE id=?').get(id)),
    plans: repo => db.prepare('SELECT data FROM plans WHERE repository=? ORDER BY rowid').all(repositoryKey(repo)).map(decode),
    putPlan(plan) {
      db.prepare('INSERT OR IGNORE INTO plans VALUES(?,?,?)').run(plan.id, repositoryKey(plan.profile.repository), JSON.stringify(plan));
    },
    operation: (repo, id) => decode(db.prepare('SELECT data FROM operations WHERE repository=? AND id=?').get(repositoryKey(repo), id)),
    operations: repo => db.prepare('SELECT data FROM operations WHERE repository=? ORDER BY id').all(repositoryKey(repo)).map(decode),
    // All projects in this registry share user hooks, so every apply takes the same lease key.
    acquireInjectionLease({repository, intent, recoverStaleLease = false}) {
      const repo = repository ? repositoryKey(repository) : null;
      return this.transaction(() => {
        const previous = injectionLease();
        let recovering = false;
        if (previous) {
          const dead = ownerIsDead(previous.owner_pid);
          if (previous.intent === 'uninstall' && (dead || previous.state === 'recovery-required')) {
            if (previous.state !== 'recovery-required') requireRecovery(previous.lease_id, previous.owner_pid);
            if (!dead || !recoverStaleLease || intent !== 'install' || previous.repository !== repo) {
              return {blocked: 'uninstall-recovery-required'};
            }
            recovering = true;
          } else {
            if (!dead) return {blocked: 'injection-busy'};
            if (intent !== 'install' || previous.repository !== repo) return {blocked: 'install-retry-required'};
          }
        }
        if (intent === 'uninstall') {
          const work = "SELECT repository FROM operations WHERE json_extract(data,'$.state') IS NOT 'done'";
          const query = `SELECT repository FROM (${work} UNION ${readonlyProjects})`;
          const rows = repo ? db.prepare(query + ' WHERE repository=?').all(repo) : db.prepare(query).all();
          if (rows.length) return {busyRepositories: rows.map(row => row.repository)};
        }
        const leaseId = randomUUID();
        const now = Date.now();
        db.prepare(`INSERT OR REPLACE INTO injection_leases
          (lease_key,lease_id,intent,repository,state,owner_pid,created_at,updated_at)
          VALUES ('registry',?,?,?,?,?,?,?)`).run(leaseId, recovering ? 'uninstall' : intent, repo,
          recovering ? 'recovery-required' : 'active', process.pid, now, now);
        return {leaseId, recovering};
      });
    },
    injectionLease() {
      return injectionLease();
    },
    // Called in the same transaction as the operation reservation. Return the blocker
    // so that an observed death is committed before admission reports the refusal.
    uninstallAdmissionBlocker(repository) {
      const lease = injectionLease();
      if (lease?.intent !== 'uninstall' ||
          (repository && lease.repository && lease.repository !== repositoryKey(repository))) return null;
      if (lease.state === 'recovery-required') return 'uninstall-recovery-required';
      if (!ownerIsDead(lease.owner_pid)) return 'uninstall-active';
      requireRecovery(lease.lease_id, lease.owner_pid);
      return 'uninstall-recovery-required';
    },
    requireInjectionRecovery(leaseId) {
      if (requireRecovery(leaseId, process.pid).changes !== 1) throw new Error('卸载租约已变化');
    },
    releaseInjectionLease(leaseId) {
      if (db.prepare('DELETE FROM injection_leases WHERE lease_id=? AND owner_pid=?').run(leaseId, process.pid).changes !== 1) {
        throw new Error('注入租约已变化');
      }
    },
    putOperation(repo, operation) {
      db.prepare('INSERT OR REPLACE INTO operations VALUES(?,?,?)').run(repositoryKey(repo), operation.id, JSON.stringify(operation));
    },
    hasActiveReadonlyWorkspace(repository) {
      if (readOnly && !hasTable('resource_bindings')) return false;
      return Boolean(db.prepare(readonlyProjects + ' AND repository=?').get(repositoryKey(repository)));
    },
    gitHookDemand(repository, {withdrawProject = false, enableProject = false, includeSettings = false} = {}) {
      return this.readSnapshot(() => {
        const key = repositoryKey(repository);
        const project = this.get(key);
        const {projectId} = this.projectIdentity(key);
        const containers = this.containers(projectId);
        const current = this.projectConfig(projectId).document;
        // Preview changes to the project value while keeping each container's own intent.
        const projectConfig = withdrawProject || enableProject
          ? {...current, gitHooks: {installationRequested: !withdrawProject}} : current;
        const field = 'gitHooks.installationRequested';
        const projectView = resolveProjectConfig(projectConfig);
        const enabled = projectView.values.gitHooks.installationRequested;
        const demanders = [];
        const settings = includeSettings ? new Map([[null, {enabled, source: projectView.sources[field]}]]) : null;
        let busy = this.operations(key).some(operation => operation.state !== 'done') || this.hasActiveReadonlyWorkspace(key);
        for (const container of containers) {
          const {containerId, businessType, config, state} = container;
          const active = project.state === 'active' && state === 'active';
          let requested = false;
          let source = 'unsupported-container';
          if ((active || settings && state !== 'tombstone') && containerConfigContract(businessType)?.fields.includes(field)) {
            const {values, sources} = resolveContainerConfig({
              businessType, declared: config, overrides: this.containerConfigOverride(projectId, containerId).document,
              projectConfig, projectPathPolicy: project.pathPolicy, projectPathAllowlist: project.pathAllowlist,
            });
            requested = values.gitHooks.installationRequested;
            source = sources[field];
          }
          settings?.set(containerId, {enabled: requested, source});
          if (active && requested) demanders.push({repository: key, containerId});
          busy ||= this.instances(projectId, containerId).some(row => ['active', 'draining'].includes(row.state));
        }
        if (!containers.length && project.state === 'active' && enabled) demanders.push({repository: key});
        return {repository: key, demanders, busy, ...(settings && {settings})};
      });
    },
    agentProfile(scope, role) {
      if (readOnly && !hasTable('agent_profiles')) return null;
      return decode(db.prepare('SELECT data FROM agent_profiles WHERE scope=? AND role=?').get(scope, role));
    },
    agentProfiles(scope) {
      if (readOnly && !hasTable('agent_profiles')) return [];
      const rows = scope == null
        ? db.prepare('SELECT data FROM agent_profiles ORDER BY scope,role').all()
        : db.prepare('SELECT data FROM agent_profiles WHERE scope=? ORDER BY role').all(scope);
      return rows.map(decode);
    },
    putAgentProfile(record) {
      db.prepare(`INSERT INTO agent_profiles VALUES(?,?,?) ON CONFLICT(scope,role) DO UPDATE SET data=excluded.data`)
        .run(record.scope, record.role, JSON.stringify(record));
    },
    deleteAgentProfile(scope, role) {
      return db.prepare('DELETE FROM agent_profiles WHERE scope=? AND role=?').run(scope, role).changes > 0;
    },
    clarificationTopic(repo, topic) {
      if (readOnly && !hasTable('clarification_topics')) return null;
      return decode(db.prepare('SELECT data FROM clarification_topics WHERE repository=? AND topic=?').get(repositoryKey(repo), topic));
    },
    clarificationTopics(repo) {
      if (readOnly && !hasTable('clarification_topics')) return [];
      return db.prepare('SELECT data FROM clarification_topics WHERE repository=? ORDER BY topic')
        .all(repositoryKey(repo)).map(decode);
    },
    putClarificationTopic(record) {
      db.prepare('INSERT OR REPLACE INTO clarification_topics VALUES(?,?,?)')
        .run(repositoryKey(record.repository), record.topic, JSON.stringify(record));
    },
    putAgreement(agreement) {
      db.prepare('INSERT INTO clarification_agreements VALUES(?,?,?,?)')
        .run(agreement.id, agreement.repository, agreement.topic, JSON.stringify(agreement));
    },
    agreement(id) {
      return decode(db.prepare('SELECT data FROM clarification_agreements WHERE id=?').get(id));
    },
    agreements(repo, topic) {
      return db.prepare('SELECT data FROM clarification_agreements WHERE repository=? AND topic=? ORDER BY rowid')
        .all(repo, topic).map(decode);
    },
    beginDeliveryCheck(id, startedAt) {
      return Number(db.prepare('INSERT INTO clarification_checks(agreement,data) VALUES(?,?)')
        .run(id, JSON.stringify({startedAt})).lastInsertRowid);
    },
    finishDeliveryCheck(id, observation) {
      db.prepare('UPDATE clarification_checks SET data=? WHERE id=?').run(JSON.stringify(observation), id);
    },
    deliveryChecks(agreement) {
      return db.prepare('SELECT id,data FROM clarification_checks WHERE agreement=? ORDER BY id').all(agreement)
        .map(row => ({id: row.id, ...decode(row)}));
    },
    investigationDecision(id) {
      if (readOnly && !hasTable('investigation_decisions')) return null;
      return decode(db.prepare('SELECT data FROM investigation_decisions WHERE decision_id=?').get(id));
    },
    investigationDecisions() {
      if (readOnly && !hasTable('investigation_decisions')) return [];
      return db.prepare('SELECT data FROM investigation_decisions ORDER BY decision_id').all().map(decode);
    },
    pendingInvestigationWakes() {
      return db.prepare(`SELECT data FROM investigation_decisions
        WHERE json_type(data, '$.wake') = 'object' AND json_extract(data, '$.delivery') IS NULL
        ORDER BY decision_id`).all().map(decode);
    },
    putInvestigationDecision(record) {
      db.prepare('INSERT OR REPLACE INTO investigation_decisions VALUES(?,?)').run(record.decisionId, JSON.stringify(record));
    },
    issueApproval(repo, issue) {
      if (readOnly && !hasTable('issue_approvals')) return null;
      const row = db.prepare(`SELECT d.data FROM issue_approvals a JOIN issue_approval_decisions d
        ON d.decision_id=a.decision_id WHERE a.repository=? AND a.issue=?`).get(repositoryKey(repo), issue);
      return row ? JSON.parse(row.data) : null;
    },
    issueApprovalDecision(id) {
      if (readOnly && !hasTable('issue_approval_decisions')) return null;
      return decode(db.prepare('SELECT data FROM issue_approval_decisions WHERE decision_id=?').get(id));
    },
    putIssueApprovalDecision(decision, expectedDecisionId) {
      const repo = repositoryKey(decision.repository);
      const current = db.prepare('SELECT decision_id FROM issue_approvals WHERE repository=? AND issue=?').get(repo, decision.issue)?.decision_id ?? null;
      const previous = db.prepare('SELECT data FROM issue_approval_decisions WHERE decision_id=?').get(decision.decisionId);
      if (previous) {
        const saved = JSON.parse(previous.data);
        const {decidedAt: _savedAt, ...savedPayload} = saved;
        const {decidedAt: _newAt, ...newPayload} = decision;
        if (JSON.stringify(savedPayload) !== JSON.stringify(newPayload)) throw new Error('决定 ID 已用于不同的仓库、工单或版本');
        return saved;
      }
      if (current !== expectedDecisionId) throw new Error('读取期间已有更新的批准决定，请重新预览');
      db.prepare('INSERT INTO issue_approval_decisions VALUES(?,?,?,?)')
        .run(decision.decisionId, repo, decision.issue, JSON.stringify(decision));
      db.prepare('INSERT OR REPLACE INTO issue_approvals VALUES(?,?,?)').run(repo, decision.issue, decision.decisionId);
      return decision;
    },
    communicationThread(id) {
      if (readOnly && !hasTable('communication_threads')) return null;
      return decode(db.prepare('SELECT data FROM communication_threads WHERE thread_id=?').get(id));
    },
    communicationThreadBySession(sessionId) {
      if (readOnly && !hasTable('communication_threads')) return null;
      const releasedAt = !readOnly || communicationThreadsHaveReleaseColumn(db)
        ? 'released_at' : threadReleaseTime;
      return decode(db.prepare(`SELECT data FROM communication_threads WHERE session_id=? AND ${releasedAt} IS NULL`).get(sessionId));
    },
    communicationSessionBlocker(sessionId, subject) {
      const thread = this.communicationThreadBySession(sessionId);
      if (thread && (thread.threadId !== subject.threadId || thread.repository !== repositoryKey(subject.repository)) &&
          !releasableThread(this, thread)) return {threadId: thread.threadId, reason: 'session-bound'};
      const scope = otherAgentScope(this, sessionId, subject);
      return scope && {threadId: scope.threadId, reason: 'agent-scope'};
    },
    releaseCompletedSessionThread(sessionId, releasedAt) {
      return atomic(() => releaseThread(this, this.communicationThreadBySession(sessionId), releasedAt));
    },
    communicationMergeSha(thread) {
      if (transitionSha.test(thread.mergedDelivery?.mergeSha)) return thread.mergedDelivery.mergeSha;
      const {threadId, repository, continuation} = thread;
      const intake = thread.issue && this.operation(repository, threadId + '-intake');
      const event = originalV2Transition(this, thread, intake);
      if (event?.payload.state?.phase === 'merged' && terminalTransition(event)) return event.payload.state.mergeSha;
      const observation = this.latestTerminalDeliveryObservation(threadId, continuation?.intakeRunId ?? intake?.runId);
      if (observation?.actor?.role === 'control' && observation.delivery.phase === 'merged' &&
          transitionSha.test(observation.delivery.mergeSha)) return observation.delivery.mergeSha;
      return null;
    },
    hasPendingContinuationResult(thread, operationKey, replyTo) {
      const continuation = thread.continuation && originalV2Transition(this, thread)?.payload.continuation;
      if (!continuation || continuation.sessionId !== thread.sessionId) return false;
      return continuation.items.some(({claim, result, disposition}) =>
        claim && claim.operationKey === operationKey && !result && !disposition &&
        (!claim.answerSequence || (replyTo === claim.answerSequence && thread.readSequence >= claim.answerSequence)));
    },
    communicationThreads(repo) {
      if (readOnly && !hasTable('communication_threads')) return [];
      return db.prepare('SELECT data FROM communication_threads WHERE repository=? ORDER BY rowid')
        .all(repositoryKey(repo)).map(decode);
    },
    putCommunicationThread(thread) {
      return atomic(() => {
        const repository = repositoryKey(thread.repository);
        const prior = db.prepare('SELECT repository, data FROM communication_threads WHERE thread_id=?').get(thread.threadId);
        if (prior && prior.repository !== repository) throw new TypeError('Thread belongs to another repository');
        const previous = decode(prior);
        if (prior) {
          if (['projectId', 'containerId', 'instanceId'].some(key => previous[key] !== thread[key])) {
            throw lifecycleConflict('线程已绑定其他作用域');
          }
          if (previous.sessionId !== thread.sessionId) {
            const identity = this.projectIdentity(repository);
            if (identity) {
              const owner = this.instanceByLegacyThreadId(identity.projectId, thread.threadId);
              const containerId = thread.containerId ?? owner?.containerId ??
                (this.container(identity.projectId, defaultContainerId) ? defaultContainerId : taskContainerId);
              assertScopeOpen(db, {projectId: identity.projectId, containerId, instanceId: thread.instanceId ?? owner?.instanceId});
            }
          }
        }
        const releasedAt = previous?.releasedAt ?? thread.releasedAt ??
          (thread.mergedDelivery && !hasOpenRequests(this, thread.threadId) ? new Date().toISOString() : null);
        db.prepare(`INSERT INTO communication_threads VALUES(?,?,?,?) ON CONFLICT(thread_id) DO UPDATE
          SET session_id=excluded.session_id, data=excluded.data`)
          .run(thread.threadId, repository, thread.sessionId, JSON.stringify(releasedAt ? {...thread, releasedAt} : thread));
        if (prior) return;
        if (thread.instanceId == null) {
          // Resolve the legacy subject exactly as backfill does, including a
          // workflow that already lives in a named (non-default) container.
          const assignment = db.prepare(legacyAssignments + `
            SELECT project_id AS projectId, container_id AS containerId, instance_id AS instanceId FROM assigned
            WHERE thread_id=$threadId`).get({repository, defaultContainerId, taskContainerId, threadId: thread.threadId});
          if (assignment) assertScopeOpen(db, assignment);
          backfillLegacyInstances(db, true, new Date().toISOString(), repository);
          return;
        }
        const now = new Date().toISOString();
        assertScopeOpen(db, thread);
        const ref = thread.issue ? 'issue:' + thread.issue : 'task:' + thread.task;
        const bound = db.prepare(`INSERT INTO instances(project_id,container_id,instance_id,external_ref,legacy_thread_id,created_at,updated_at)
          SELECT project_id,?,?,?,?,?,? FROM project_identities WHERE repository=? AND project_id=?
          ON CONFLICT(project_id,container_id,instance_id) DO UPDATE
          SET external_ref=excluded.external_ref, legacy_thread_id=excluded.legacy_thread_id, updated_at=excluded.updated_at
          WHERE (instances.legacy_thread_id IS NULL OR instances.legacy_thread_id=excluded.legacy_thread_id)
            AND (instances.external_ref IS NULL OR instances.external_ref=excluded.external_ref)`)
          .run(thread.containerId, thread.instanceId, ref, thread.threadId, now, now, repository, thread.projectId);
        if (!bound.changes) throw new TypeError('Thread subject does not match the project or instance');
      });
    },
    threadDriveSnapshot(threadId) {
      if (readOnly && !hasTable('thread_drive_snapshots')) return null;
      const row = db.prepare('SELECT data, updated_at FROM thread_drive_snapshots WHERE thread_id=?').get(threadId);
      return row ? {...decode(row), observedAt: row.updated_at} : null;
    },
    putThreadDriveSnapshot(threadId, {observedAt = 0, ...data}) {
      db.prepare(`INSERT INTO thread_drive_snapshots VALUES(?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
        data=excluded.data, updated_at=excluded.updated_at`).run(threadId, JSON.stringify(data), observedAt);
    },
    communicationEvent(threadId, sequence) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND sequence=?').get(threadId, sequence));
    },
    communicationEvents(threadId, after = 0) {
      if (readOnly && !hasTable('communication_events')) return [];
      return db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND sequence>? ORDER BY sequence')
        .all(threadId, after).map(decode);
    },
    latestTerminalDeliveryObservation(threadId, intakeRunId = null) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare(`SELECT data FROM communication_events
        WHERE thread_id=? AND ${terminalDeliveryEvent}
        AND (? IS NULL OR COALESCE(json_extract(data, '$.content.intakeRunId'), ?) = ?)
        ORDER BY sequence DESC LIMIT 1`).get(threadId, intakeRunId, intakeRunId, intakeRunId));
    },
    latestWorkerReportSequence(threadId, runId) {
      return db.prepare(`SELECT MAX(sequence) AS sequence FROM communication_events
        WHERE thread_id=? AND json_extract(data, '$.type') = 'worker.reported'
        AND json_extract(data, '$.report.source.runId')=?`).get(threadId, runId).sequence;
    },
    communicationLastSequence: latestCommunicationSequence,
    latestCommunicationSequence,
    hasDeliveryReservation(threadId) {
      if (readOnly && !hasTable('communication_delivery_reservations')) return false;
      return Boolean(db.prepare('SELECT 1 FROM communication_delivery_reservations WHERE thread_id=?').get(threadId));
    },
    reserveDeliveryThread({threadId, repository, issue}) {
      db.prepare('INSERT INTO communication_delivery_reservations(thread_id, repository, issue) VALUES(?,?,?)')
        .run(threadId, repository, issue);
    },
    hasOtherAgentScope(session, subject) {
      return Boolean(otherAgentScope(this, session, subject));
    },
    communicationGrant(key) {
      return decode(db.prepare('SELECT data FROM communication_grants WHERE digest=?').get(key));
    },
    putCommunicationGrant(key, grant) {
      db.prepare('INSERT OR REPLACE INTO communication_grants VALUES(?,?)').run(key, JSON.stringify(grant));
    },
    communicationOperation(threadId, operationKey, principal) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND operation_key=?')
        .get(threadId, principal ? principal + "/" + operationKey : operationKey));
    },
    appendCommunicationEvent(event) {
      const write = () => {
        db.prepare('INSERT INTO communication_events VALUES(?,?,?,?)')
          .run(event.threadId, event.sequence, event.actor.principal ? event.actor.principal + "/" + event.operationKey : event.operationKey, JSON.stringify(event));
        const thread = this.communicationThread(event.threadId);
        wakeForEvent(this, thread, event);
        if (['delivery.changed', 'input.resolved', 'input.closed'].includes(event.type)) {
          releaseThread(this, thread, new Date().toISOString());
        }
      };
      if (db.isTransaction) write();
      else this.transaction(write);
    },
    wakeOutbox(threadId, operationKey) {
      if (readOnly && !hasTable('wake_outbox')) return null;
      return decode(db.prepare('SELECT data FROM wake_outbox WHERE thread_id=? AND operation_key=?').get(threadId, operationKey));
    },
    pendingWakeOutbox(threadId) {
      if (readOnly && !hasTable('wake_outbox')) return [];
      const query = "SELECT data FROM wake_outbox WHERE status IN ('deferred','uncertain','delivered','claim-overdue')";
      return (threadId ? db.prepare(query + ' AND thread_id=? ORDER BY rowid').all(threadId)
        : db.prepare(query + ' ORDER BY rowid').all()).map(decode);
    },
    latestWakeOutboxRowId() {
      return db.prepare('SELECT COALESCE(MAX(rowid), 0) AS rowId FROM wake_outbox').get().rowId;
    },
    newWakeOutboxThreads(afterRowId) {
      return db.prepare(`SELECT thread_id AS threadId, MAX(rowid) AS rowId FROM wake_outbox
        WHERE rowid>? GROUP BY thread_id`).all(afterRowId);
    },
    acknowledgedReplyWakes(threadId, replyIds) {
      if (!replyIds.length || (readOnly && !hasTable('wake_outbox'))) return [];
      const thread = this.communicationThread(threadId);
      return db.prepare(`SELECT data FROM wake_outbox WHERE thread_id=?
        AND json_extract(data,'$.kind')='input.resolved'
        AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.sequence')<=?
        AND json_extract(data,'$.attempt.messageId') IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(data,'$.itemIds') WHERE value IN (SELECT value FROM json_each(?)))`)
        .all(threadId, thread.sessionId, thread.readSequence, JSON.stringify(replyIds)).map(decode);
    },
    putWakeOutbox(row) {
      db.prepare(`INSERT INTO wake_outbox VALUES(?,?,?,?) ON CONFLICT(thread_id,operation_key)
        DO UPDATE SET status=excluded.status,data=excluded.data`).run(row.threadId, row.operationKey, row.status, JSON.stringify(row));
    },
    communicationMessageWake(id) {
      return decode(db.prepare('SELECT data FROM communication_message_wakes WHERE event_id=?').get(id));
    },
    putCommunicationMessageWake(record) {
      db.prepare('INSERT INTO communication_message_wakes VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET done=excluded.done, data=excluded.data')
        .run(record.eventId, record.done ? 1 : 0, JSON.stringify(record));
    },
    pendingCommunicationMessageWakes() {
      if (readOnly && !hasTable('communication_message_wakes')) return [];
      if (readOnly && !hasTable('wake_outbox')) return db.prepare('SELECT data FROM communication_message_wakes WHERE done=0 ORDER BY rowid').all().map(decode);
      return db.prepare(`SELECT w.data FROM communication_message_wakes w WHERE w.done=0 AND NOT EXISTS (
        SELECT 1 FROM wake_outbox o WHERE o.thread_id=json_extract(w.data,'$.threadId') AND o.operation_key='event-'||w.event_id
      ) ORDER BY w.rowid`).all().map(decode);
    },
    issueContinuationAttempt(id) {
      return decode(db.prepare('SELECT data FROM issue_continuation_attempts WHERE operation_id=?').get(id));
    },
    putIssueContinuationAttempt(id, attempt) {
      db.prepare('INSERT INTO issue_continuation_attempts VALUES(?,?) ON CONFLICT(operation_id) DO UPDATE SET data=excluded.data')
        .run(id, JSON.stringify(attempt));
    },
    issueDelegations(threadId) {
      if (readOnly && !hasTable('issue_delegations')) return [];
      return db.prepare('SELECT data FROM issue_delegations WHERE thread_id=? ORDER BY rowid').all(threadId).map(decode);
    },
    pendingReportThreadIds() {
      if (readOnly && !hasTable('issue_delegations')) return [];
      const completed = readOnly && !hasTable('communication_events') ? '' : `EXCEPT
        SELECT thread_id, json_extract(data, '$.report.delegationId') FROM communication_events
        WHERE json_extract(data, '$.report.state') = 'done'`;
      return db.prepare(`SELECT DISTINCT thread_id AS threadId FROM (
        SELECT thread_id, operation_id FROM issue_delegations
        WHERE json_extract(data,'$.status')='assigned' AND json_extract(data,'$.reviewReceipt') IS NULL
        ${completed})`).all().map(row => row.threadId);
    },
    doneReportDelegationIds(threadId) {
      if (readOnly && !hasTable('communication_events')) return [];
      return db.prepare(`SELECT json_extract(data, '$.report.delegationId') AS operationId
        FROM communication_events WHERE thread_id=? AND json_extract(data, '$.report.state') = 'done'`)
        .all(threadId).map(row => row.operationId);
    },
    putIssueDelegation(record) {
      db.prepare(`INSERT INTO issue_delegations VALUES(?,?,?)
        ON CONFLICT(thread_id,operation_id) DO UPDATE SET data=excluded.data`)
        .run(record.threadId, record.operationId, JSON.stringify(record));
    },
    issueCandidateRounds(threadId) {
      if (readOnly && !hasTable('issue_candidate_rounds')) return [];
      return db.prepare('SELECT data FROM issue_candidate_rounds WHERE thread_id=? ORDER BY rowid').all(threadId).map(decode);
    },
    putIssueCandidateRound(record) {
      db.prepare(`INSERT INTO issue_candidate_rounds VALUES(?,?,?)
        ON CONFLICT(thread_id,round) DO UPDATE SET data=excluded.data`)
        .run(record.threadId, record.round, JSON.stringify(record));
    },
    observerConfig(threadId) {
      if (readOnly && !hasTable('issue_observer_configs')) return null;
      return decode(db.prepare('SELECT data FROM issue_observer_configs WHERE thread_id=?').get(threadId));
    },
    putObserverConfig(threadId, config) {
      db.prepare('INSERT OR REPLACE INTO issue_observer_configs VALUES(?,?)').run(threadId, JSON.stringify(config));
    },
    observerCheck(threadId, trigger, operationKey) {
      if (readOnly && !hasTable('issue_observer_checks')) return null;
      return decode(db.prepare('SELECT data FROM issue_observer_checks WHERE thread_id=? AND trigger=? AND operation_key=?')
        .get(threadId, trigger, operationKey));
    },
    observerChecks(threadId) {
      if (readOnly && !hasTable('issue_observer_checks')) return [];
      return db.prepare('SELECT data FROM issue_observer_checks WHERE thread_id=? ORDER BY rowid DESC LIMIT 20')
        .all(threadId).map(decode);
    },
    putObserverCheck(check) {
      db.prepare(`INSERT INTO issue_observer_checks VALUES(?,?,?,?)
        ON CONFLICT(thread_id,trigger,operation_key) DO UPDATE SET data=excluded.data`)
        .run(check.threadId, check.trigger, check.operationKey, JSON.stringify(check));
    },
    worktreeName: (repo, identity) => {
      if (readOnly && !hasTable('worktree_names')) return null;
      return decode(db.prepare('SELECT data FROM worktree_names WHERE repository=? AND identity=?').get(repositoryKey(repo), identity));
    },
    worktreeNames: repo => worktreeRows('worktree_names', repo),
    putWorktreeName(record) {
      db.prepare('INSERT OR REPLACE INTO worktree_names VALUES(?,?,?)')
        .run(repositoryKey(record.repository), record.identity, JSON.stringify(record));
    },
    worktreeBindings: repo => worktreeRows('worktree_bindings', repo),
    putWorktreeBinding(record) {
      db.prepare('INSERT OR REPLACE INTO worktree_bindings VALUES(?,?,?,?,?)').run(repositoryKey(record.repository), record.identity,
        record.kind, record.operationKey, JSON.stringify(record));
    },
  };
}
