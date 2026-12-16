import { createHash, randomUUID } from 'node:crypto';
import { parseGovernanceBinding, parseGovernanceWaiver } from '../../domain/code-governance.mjs';
import { repositoryKey } from './db.mjs';

const CODE_GOVERNANCE_WAIVER_STATUSES = new Set(['pending', 'approved', 'rejected', 'revoked']);
const CODE_GOVERNANCE_DECISION_ACTIONS = Object.freeze({
  approve: {from: 'pending', to: 'approved'},
  reject: {from: 'pending', to: 'rejected'},
  revoke: {from: 'approved', to: 'revoked'},
});

function governanceStoreError(status, code, message) {
  return Object.assign(new Error(message), {status, code});
}

export function codeGovernanceStore(db, atomic, hasTable, commands, getProject) {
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
