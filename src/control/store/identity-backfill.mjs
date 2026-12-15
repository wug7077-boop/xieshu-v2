import { defaultContainerId, ensureProjectIdentity, profileContainers, taskContainerId } from './identity.mjs';

export const legacyAssignments = `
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

export function identityBackfill(db, apply = false) {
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

export function backfillLegacyInstances(db, apply, now, repository = null) {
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

