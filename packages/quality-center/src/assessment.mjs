import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {businessProtection} from '../client/impact.js';
import {isEarlier} from '../client/projection.js';

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function assessmentDigests(current,prior) {
  return {reportDigest:fingerprint(current),previousReportDigest:prior ? fingerprint(prior) : null};
}

export function assessmentKey({repository,runId,previousRunId,baseline}) {
  return JSON.stringify(['business-assessment',repository,runId,previousRunId,baseline.digest]);
}

// Bind an operator-provided query to the inputs still held by the center. An
// archive is reproducible evidence, never proof of when or by whom it was run.
export function bindAssessment(value, {snapshots, businessBaselines = []}) {
  const {repository,runId,previousRunId} = value;
  const find = id => snapshots.find(row=>row.catalog.repository === repository && row.runId === id);
  const current = find(runId);
  const prior = previousRunId === null ? null : find(previousRunId);
  const baseline = businessBaselines.find(row=>row.repository === repository && row.digest === value.baseline?.digest);
  if (!current || !baseline || (previousRunId !== null && (!prior || !isEarlier(current,prior)))) {
    throw new Error('留存评估缺少同仓原始轮次、有效对照或指定业务基线');
  }
  const result = businessProtection(current,[baseline],prior);
  const fields = ['repository','headSha','runId','catalogDigest','previousRunId','previousHeadSha','baseline','summary'];
  if (!fields.every(key=>isDeepStrictEqual(value[key],result[key]))) {
    throw new Error('留存评估的提交、基线或业务统计与原回执不符');
  }
  const assessment = {schemaVersion:1,mode:'business-assessment',
    ...Object.fromEntries(fields.map(key=>[key,result[key]])),
    ...assessmentDigests(current,prior)};
  if (value.reportDigest !== assessment.reportDigest || value.previousReportDigest !== assessment.previousReportDigest ||
      (value.mode !== undefined && !isDeepStrictEqual(assessment,value))) {
    throw new Error('留存评估绑定的原始回执已变化');
  }
  return assessment;
}
