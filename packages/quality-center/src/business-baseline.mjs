import {createHash} from 'node:crypto';
import {relativeFile} from './catalog.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][\w.-]{0,179}$/.test(value);
const repositoryId = value => typeof value === 'string' && value.split('/').length === 2 && value.split('/').every(id);
const label = (value,limit=180) => typeof value === 'string' && value.trim() && value.length <= limit &&
  !/[\u0000-\u001f\u007f]/.test(value);
const reference = value => label(value) && /^[\p{L}\p{N}_/@][\p{L}\p{N} _.@:/{}-]*$/u.test(value) && !value.includes('..');
const unique = (list,valid) => Array.isArray(list) && list.every(valid) && list.length === new Set(list).size;
function check(condition) {
  if (!condition) throw new Error('业务基线的来源、版本、要求或用例引用无效');
}

// The baseline is independent of today's project catalog. Keep the original
// selectors and expectations, never an approval, observed outcome or payload.
export function normalizeBusinessBaseline(data) {
  const {schemaVersion,mode,repository,version,sourceSha} = data;
  check(schemaVersion === 1 && mode === 'business-baseline' && repositoryId(repository) && positive(version) &&
    sha(sourceSha) &&
    Array.isArray(data.features) && data.features.length && Array.isArray(data.cases));
  const cases = data.cases.map(({id:caseId,file,name,level}) => {
    check(id(caseId) && relativeFile(file) && /\.[\w-]+$/.test(file) &&
      label(name,1024) && name !== file && ['L0','L1','L2','L3'].includes(level));
    return {id:caseId,file,name,level};
  });
  const known = new Set(cases.map(item=>item.id)), referenced = new Set();
  check(known.size === cases.length && new Set(cases.map(item=>JSON.stringify([item.file,item.name]))).size === cases.length);
  const features = data.features.map(({id:featureId,title,priority,impact,requirements}) => {
    check(id(featureId) && label(title) && ['critical','important'].includes(priority) && label(impact,1024) &&
      Array.isArray(requirements) && requirements.length && unique(requirements.map(r=>r.behaviorId),id));
    const rows = requirements.map(({behaviorId,version,expect,defect,componentIds,interfaces,caseIds}) => {
      check(positive(version) && label(expect,4096) && (defect === undefined || label(defect)) &&
        unique(componentIds,reference) && componentIds.length &&
        unique(interfaces,reference) && unique(caseIds,key=>known.has(key)));
      for (const key of caseIds) referenced.add(key);
      return {behaviorId,version,expect,...(defect === undefined ? {} : {defect}),
        componentIds:[...componentIds],interfaces:[...interfaces],caseIds:[...caseIds]};
    });
    return {id:featureId,title,priority,impact,requirements:rows};
  });
  check(unique(features.map(f=>f.id),id) && referenced.size === known.size);
  const result = {schemaVersion,mode,repository,version,sourceSha,features,cases};
  // Preserve the digest of older baselines which carry only a defect label.
  // With a history index every reference must resolve within this project.
  if (data.defects !== undefined) {
    const references = new Set(features.flatMap(f=>f.requirements.map(r=>r.defect)).filter(Boolean));
    check(Array.isArray(data.defects) && data.defects.length === references.size);
    result.defects = data.defects.map(({id,title,beforeSha,fixSha})=>{
      check(references.delete(id) && label(title) && sha(beforeSha) && sha(fixSha) && beforeSha !== fixSha);
      return {id,title,beforeSha,fixSha};
    });
  }
  const digest = hash(JSON.stringify(result));
  check(data.digest === undefined || data.digest === digest);
  return {...result,digest};
}

// A damaged file may no longer contain parseable JSON. Preserve its project
// and version in the storage key so older versions cannot silently take over.
export const businessBaselineFile = ({repository,version}) => 'business-' + hash(repository) + '-' + version + '.json';
const stored = /^business-([0-9a-f]{64})-([1-9]\d*)\.json$/;

export function businessBaselineIndex() {
  const accepted = new Map(), blocked = new Map();
  return {
    add(name,value) {
      const reserved = stored.test(name);
      if (!reserved && value?.mode !== 'business-baseline') return false;
      const row = normalizeBusinessBaseline(value);
      const key = businessBaselineFile(row);
      if (reserved) check(name === key && value.digest === row.digest);
      check(!accepted.has(key) || accepted.get(key).digest === row.digest);
      accepted.set(key,row);
      return true;
    },
    reject(name,value) {
      const slot = stored.exec(name);
      if (!slot && !(value?.mode === 'business-baseline' && repositoryId(value.repository))) return false;
      const project = slot ? slot[1] : hash(value.repository);
      const version = slot ? Number(slot[2]) : value.version;
      blocked.set(project,Math.max(blocked.get(project) ?? 0,positive(version) ? version : Infinity));
      return true;
    },
    rows() {
      return [...accepted.values()].filter(row => row.version > (blocked.get(hash(row.repository)) ?? 0))
        .sort((a,b)=>b.version - a.version || a.repository.localeCompare(b.repository));
    },
  };
}
