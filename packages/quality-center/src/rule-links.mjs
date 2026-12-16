import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {businessProtection} from '../client/impact.js';
import {isEarlier,ticketScope} from '../client/projection.js';

const digest = row => createHash('sha256').update(JSON.stringify(row)).digest('hex');
const positive = n => Number.isSafeInteger(n) && n > 0;
const unique = list => new Set(list).size === list.length;
const validId = text => typeof text === 'string' && /^[A-Za-z0-9][\w.:@/-]{0,179}$/.test(text) && !text.includes('..');
const hex = text => typeof text === 'string' && /^[0-9a-f]{64}$/.test(text);
function check(ok) {
  if (!ok) throw new Error('治理规则关联的仓库、原始回执、业务基线、策略版本或工单证据不一致');
}

export function ruleLinksKey({repository,runId,baseline}) {
  return JSON.stringify(['governance-links',repository,runId,baseline.digest]);
}

// Only the importer evaluates original local policy inputs. Never copy raw
// policy, identities, reasons or runner output to a browser or offline bundle.
function reviewReceipt(input, evaluate, current, caseIds, normalizeShadow) {
  const {repository} = current.catalog;
  const head = current.headSha;
  if (evaluate) {
    // Apply the same whole-file, non-simulated receipt validation as --shadow.
    // Hash the original input: projection drops metadata covered by the pin.
    normalizeShadow(input.report);
    const result = evaluate(input);
    check(input.policy.repository === repository && input.report.repository === repository &&
      input.report.headSha === head && result.repository === repository && result.head === head);
    input = {runId:result.runId, evidenceDigest:result.evidenceDigest, status:result.status,
      expiresAt:input.review?.expiresAt ?? null, caseIds:input.policy.protectedIds};
  }
  const {runId,evidenceDigest,status,expiresAt,caseIds:protectedIds} = input;
  check(validId(runId) && hex(evidenceDigest) && ['reviewed','review','review-invalid','review-expired',
    'gap','observed','unavailable'].includes(status));
  check(Array.isArray(protectedIds) && protectedIds.length && unique(protectedIds) &&
    protectedIds.every(id=>caseIds.has(id)));
  check((expiresAt === null && status !== 'reviewed') ||
    (typeof expiresAt === 'string' && Number.isFinite(Date.parse(expiresAt)) && new Date(expiresAt).toISOString() === expiresAt));
  return {runId,evidenceDigest,status,expiresAt,caseIds:protectedIds};
}

function statusOf(rows) {
  return ['failed','gap','changed','unknown'].find(code=>rows.some(row=>row.status === code)) ?? 'passed';
}

// One immutable, explicitly supplied mapping per repository, snapshot and
// baseline. No inference from a common filename, date or rule title.
export function resolveRuleLinks(value, {snapshots,businessBaselines = []}, evaluate, normalizeShadow) {
  const {schemaVersion,mode,repository,headSha,runId,catalogDigest,binding,baseline} = value;
  const find = id => snapshots.find(s=>s.catalog.repository === repository && s.runId === id);
  const current = find(runId);
  const original = businessBaselines.find(b=>b.repository === repository &&
    b.version === baseline?.version && b.digest === baseline?.digest);
  check(schemaVersion === 1 && mode === 'governance-links' && current && original &&
    !repository.startsWith('local/') && !current.dirty && !current.checkoutChanged &&
    current.headSha === headSha && current.catalogDigest === catalogDigest && hex(catalogDigest) &&
    validId(binding?.template) && positive(binding?.revision) &&
    Array.isArray(value.rules) && value.rules.length && unique(value.rules.map(r=>r.id)));
  const business = businessProtection(current,[original]);
  const rules = value.rules.map(({id,requirements})=>{
    check(validId(id) && Array.isArray(requirements) && requirements.length &&
      unique(requirements.map(r=>JSON.stringify([r.featureId,r.behaviorId]))));
    return {id,requirements:requirements.map(({featureId,behaviorId,version})=>{
      const feature = business.features.find(f=>f.id === featureId);
      const row = feature?.requirements.find(r=>r.behaviorId === behaviorId && r.version === version);
      check(row);
      return {featureId,behaviorId,version,caseIds:row.caseIds,status:row.status};
    })};
  });
  const list = value.tickets ?? [];
  check(Array.isArray(list) && unique(list.map(t=>t.number)));
  const tickets = list.map(({number,ruleIds,originalRunId,waiverId,review})=>{
    check(positive(number) && Array.isArray(ruleIds) && ruleIds.length && unique(ruleIds) &&
      ruleIds.every(id=>rules.some(rule=>rule.id === id)) &&
      (waiverId === undefined || (validId(waiverId) && ruleIds.some(id=>/^(gate|extra):/.test(id)))));
    const rows = rules.filter(rule=>ruleIds.includes(rule.id)).flatMap(rule=>rule.requirements);
    const caseIds = new Set(rows.flatMap(row=>row.caseIds));
    const prior = originalRunId === undefined ? undefined : find(originalRunId);
    check(originalRunId === undefined || (prior && isEarlier(current,prior) &&
      !prior.dirty && !prior.checkoutChanged));
    return {number,ruleIds,...(waiverId && {waiverId}),
      ...(review !== undefined && {review:reviewReceipt(review,evaluate,current,caseIds,normalizeShadow)}),
      ...(prior && {originalRunId,originalDigest:digest(prior)}),
      retest:prior ? statusOf(rows) : 'pending'};
  });
  const bound = {schemaVersion,mode,repository,headSha,runId,catalogDigest,reportDigest:digest(current),
    baseline:{version:original.version,digest:original.digest},
    binding:{template:binding.template,revision:binding.revision},rules,tickets};
  const result = {...bound,digest:digest(bound)};
  // Read back only the exact projected record, after replaying both raw runs
  // and resolving its original baseline. Imported fields cannot dictate scores.
  if (!evaluate) check(isDeepStrictEqual(result,value));
  return result;
}

// Keep governance's read-only response limited to references, counts and
// independent ticket outcomes. No case content, source code or full history.
export function ruleLinkSummary(records,current,baseline) {
  const row = records.ruleLinks?.find(r=>r.repository === current.catalog.repository &&
    r.runId === current.runId && r.baseline.digest === baseline?.digest);
  if (!row) return undefined;
  const {binding,digest,headSha,runId,repository,catalogDigest} = row;
  return {binding,digest,headSha,runId,repository,catalogDigest,baselineDigest:row.baseline.digest,
    rules:row.rules.map(({id,requirements})=>({id,requirements:requirements.length,
      caseCount:new Set(requirements.flatMap(r=>r.caseIds)).size})),
    tickets:row.tickets.flatMap(ticket=>row.rules.filter(rule=>ticket.ruleIds.includes(rule.id))
      .map(rule=>ticketScope(ticket,[rule]))).map(({number,ruleIds,originalRunId,waiverId,review,retest})=>({
      number,ruleIds,originalRunId,waiverId,retest,
      ...(review && {review:{status:review.status,partial:review.partial,covered:review.caseIds.length,expiresAt:review.expiresAt,evidenceDigest:review.evidenceDigest}}),
    }))};
}
