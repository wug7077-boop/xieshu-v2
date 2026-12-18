// The two journals have independent sequences. Read both on the caller's SQLite
// snapshot. Never use a filtered, paginated run list to reconstruct open work.
const access = `WITH scope AS (
  SELECT json_extract(value,'$.repository') AS repo, json_extract(value,'$.threadId') AS thread
  FROM json_each(?)
)`;
const permits = alias => `EXISTS (SELECT 1 FROM scope WHERE repo=${alias}.repository
  AND (thread IS NULL OR thread=${alias}.thread_id))`;

const runTarget = `r.repository, r.run_id AS runId, r.root_run_id AS rootRunId,
  r.thread_id AS threadId, json_extract(r.context_json,'$.issue') AS issue,
  json_extract(r.context_json,'$.title') AS task, r.external_ref AS externalRef`;
const threadTarget = `t.repository, t.thread_id AS threadId, e.sequence,
  json_extract(t.data,'$.issue') AS issue, json_extract(t.data,'$.task') AS task`;
const runKinds = "('approval','review_risk','review_protocol_error','user_input')";
const inputKind = "json_extract(e.data,'$.type')";
const historyPage = `WHERE (createdAt,sortId)<(?,?) ORDER BY createdAt DESC,sortId DESC LIMIT ?`;

export function activityStore(db) {
  return {
    // Scope restrictions apply before LIMIT. No unauthorized row can push a visible
    // event off the page. The cursor only signals invalidation, not an audit count.
    activityWatermark(scopes) {
      const param = JSON.stringify(scopes);
      const run = db.prepare(`${access} SELECT e.event_seq FROM run_events e JOIN runs r ON r.run_id=e.run_id
        WHERE ${permits('r')} ORDER BY e.event_seq DESC LIMIT 1`).get(param);
      const thread = db.prepare(`${access} SELECT e.thread_id,e.sequence FROM communication_events e
        JOIN communication_threads t USING(thread_id) WHERE ${permits('t')} ORDER BY e.rowid DESC LIMIT 1`).get(param);
      const waits = db.prepare(`${access} SELECT w.wait_id FROM run_waits w JOIN runs r ON r.run_id=w.run_id
        WHERE w.status='open' AND w.kind IN ${runKinds} AND ${permits('r')} ORDER BY w.wait_id`).all(param);
      const released = db.prepare(`${access} SELECT COUNT(*) AS n FROM communication_threads t
        WHERE t.released_at IS NOT NULL AND ${permits('t')}`).get(param).n;
      return {run, thread, waits, released};
    },

    activityPending(scopes) {
      const param = JSON.stringify(scopes);
      const waits = db.prepare(`${access} SELECT ${runTarget}, w.wait_id AS waitId, w.step_id AS stepId,
        w.kind, w.created_at AS createdAt, json_extract(w.card_json,'$.title') AS title,
        json_extract(w.card_json,'$.summary') AS summary
        FROM run_waits w JOIN runs r ON w.run_id=r.run_id
        WHERE w.status='open' AND w.kind IN ${runKinds} AND ${permits('r')}`).all(param);
      // Only final events with the same thread and request id can settle a question.
      const replies = db.prepare(`${access}, inputs AS (
        SELECT ${threadTarget}, ${inputKind} AS eventType, json_extract(e.data,'$.at') AS createdAt,
          json_extract(e.data,'$.request.question') AS question,
          coalesce(json_extract(e.data,'$.request.requestId'),json_extract(e.data,'$.resolution.requestId'),
            json_extract(e.data,'$.closure.requestId')) AS requestId
        FROM communication_events e JOIN communication_threads t USING(thread_id)
        WHERE ${permits('t')} AND t.released_at IS NULL
          AND ${inputKind} IN ('input.requested','input.resolved','input.closed')
      ) SELECT * FROM inputs i WHERE eventType='input.requested' AND NOT EXISTS (
        SELECT 1 FROM inputs settled WHERE settled.threadId=i.threadId AND settled.requestId=i.requestId
          AND settled.eventType IN ('input.resolved','input.closed') AND settled.sequence>i.sequence
      )`).all(param);
      return {waits, replies};
    },

    activityHistory(scopes, {before, limit}) {
      const args = [JSON.stringify(scopes), ...before, limit];
      const runs = db.prepare(`${access} SELECT * FROM (
        SELECT ${runTarget}, e.created_at AS createdAt, printf('r:%020d',e.event_seq) AS sortId,
          e.event_seq AS eventSeq, e.event_type AS eventType, e.step_id AS stepId,
          json_extract(e.data_json,'$.kind') AS kind, json_extract(e.data_json,'$.waitId') AS waitId,
          json_extract(e.data_json,'$.resolution.action') AS action
        FROM run_events e JOIN runs r ON r.run_id=e.run_id WHERE ${permits('r')}
          AND NOT (e.event_type='run.cancelled' AND json_extract(e.data_json,'$.reason') IS 'issue-revision-superseded')
          AND (e.event_type IN ('run.created','run.completed','run.failed','run.cancelled','run.escalated',
            'run.superseded','session.transferred','child.escalated','step.completed','run.recovered','session.release-pending')
          OR (e.event_type IN ('wait.opened','wait.resolved','wait.expired')
            AND json_extract(e.data_json,'$.kind') IN ${runKinds})
        )
      ) ${historyPage}`).all(...args);
      const messages = db.prepare(`${access} SELECT * FROM (
        SELECT ${threadTarget}, json_extract(e.data,'$.at') AS createdAt,
          printf('t:%s:%020d',e.thread_id,e.sequence) AS sortId, ${inputKind} AS eventType,
          json_extract(e.data,'$.message.text') AS message, json_extract(e.data,'$.actor.role') AS actor,
          json_extract(e.data,'$.request.question') AS question,
          coalesce(json_extract(e.data,'$.request.requestId'),json_extract(e.data,'$.resolution.requestId'),
            json_extract(e.data,'$.closure.requestId')) AS requestId,
          coalesce(json_extract(e.data,'$.investigation.decisionId'),json_extract(e.data,'$.investigationApproval.decisionId'),
            json_extract(e.data,'$.investigationDispatch.decisionId'),json_extract(e.data,'$.investigationRecord.decisionId')) AS decisionId,
          json_extract(e.data,'$.investigation.objective') AS objective
        FROM communication_events e JOIN communication_threads t USING(thread_id)
        WHERE ${permits('t')} AND ${inputKind} IN ('input.requested','input.resolved','input.closed',
          'message.recorded','draft.submitted','investigation.previewed','investigation.approved',
          'investigation.dispatched','investigation.recorded','worker.reported','worker.alerted',
          'review.reported','agent.paused','delivery.changed','agent.stopped','claim-overdue')
          AND NOT (${inputKind}='delivery.changed' AND json_type(e.data,'$.content.eventSeq') IS NOT NULL
            AND e.operation_key='orchestration-'||json_extract(e.data,'$.content.eventSeq'))
      ) ${historyPage}`).all(...args);
      return [...runs, ...messages];
    },
  };
}
