import { repositoryKey } from './db.mjs';

export function clarificationStore(db, readOnly, hasTable, decode) {
  return {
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
  };
}
