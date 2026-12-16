// Only expose typed checks. Never copy provider payloads or test output into a snapshot.
function requireValid(condition) {
  if (!condition) throw new Error('验证记录的来源、检查项或结论不一致');
}

const unique = items => new Set(items).size === items.length;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const digest = value => matches(value, /^[a-f0-9]{64}$/);
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const version = value => matches(value, /^[\w.+-]{1,128}$/);
const id = value => matches(value, /^[a-zA-Z0-9][\w.-]{0,179}$/);
const ids = list => Array.isArray(list) && list.every(id) && unique(list);
const kinds = ['boolean','string','number','null','array','object'];

function responseOf(data) {
  const {source, observedAt, providerVersion, contractVersion, contractDigest, receiptDigest, verdict} = data;
  requireValid(['fixture','recorded'].includes(source) && stamp(observedAt) &&
    version(providerVersion) && version(contractVersion) && digest(contractDigest) && digest(receiptDigest));
  const checks = data.checks.map(({field, expected, actual, status}) => {
    requireValid(matches(field, /^[\w-]+(?:\.[\w-]+)*$/) && field.length <= 256 &&
      !field.split('.').some(part => ['__proto__','prototype','constructor'].includes(part)) &&
      kinds.includes(expected) && (actual === undefined || kinds.includes(actual)));
    const result = actual === undefined ? 'missing' : actual === expected ? 'matched' : 'type-changed';
    requireValid(result === status);
    return {field, expected, ...(actual === undefined ? {} : {actual}), status};
  });
  requireValid(unique(checks.map(row => row.field)) &&
    verdict === (checks.every(row => row.status === 'matched') ? 'matched' : 'mismatch'));
  return {observedAt, providerVersion, contractVersion, contractDigest, receiptDigest, checks};
}

export function normalizeVerification(data) {
  const {schemaVersion, mode, repository, headSha, source, startedAt, runId, catalogDigest, interfaceId,
    componentIds, behaviorIds, retestIds, checks, verdict} = data;
  requireValid(schemaVersion === 1 && ['response-contract','assertion-experiment'].includes(mode) &&
    typeof repository === 'string' && repository.split('/').length === 2 && repository.split('/').every(id) &&
    matches(headSha, /^[a-f0-9]{40}$/) && stamp(startedAt) && id(runId) && digest(catalogDigest) &&
    matches(interfaceId, /^[\p{L}\p{N}_/@][\p{L}\p{N} _.@:/{}-]{0,179}$/u) && !interfaceId.includes('..') &&
    ids(componentIds) && componentIds.length && ids(behaviorIds) && behaviorIds.length && ids(retestIds) &&
    Array.isArray(checks) && checks.length);
  const details = mode === 'response-contract' ? responseOf(data) : assertionOf(data);
  return {schemaVersion, mode, repository, headSha, source, startedAt, runId, catalogDigest, interfaceId,
    componentIds, behaviorIds, retestIds, ...details, verdict};
}

// The only archive experiment implemented today has six fixed inputs. A test
// change must be reviewed here independently of the runner printing a verdict.
const original = 'caf8e53cca0d0fb7231590a706d5505a98f184abcd2a8b15d7db2e396ffc5862';
const weak = '7c52d0bdcbf1cd1d99441ab13b7782f6d4d4f7f47a9a33ef041a1e3b20e2c396';
const late = '38aa5f4341d7152ecf019d6bbead58869a5dcdabecd260259c32e266fa9207d6';
const store = 'dist/environment-store.js', service = 'dist/scene-environment-plugin.js';
const trials = [
  ['control',null,'passed',original],
  ['store-exact',store,'detected',original],
  ['store-weak',store,'survived',weak],
  ['service-existing',service,'not-reached',original],
  ['service-late',service,'detected',late],
  ['service-restored',null,'passed',late],
];

function assertionOf(data) {
  const {node, compiler, mutation, testDigest, lockDigest, installedLockDigest} = data;
  requireValid(data.source === 'local-git-archive' && data.repository === 'wug7077-boop/dsh-tunnel-view' &&
    data.headSha === 'fac7ad459803293836efb859b9d10aae13e57f3e' &&
    data.catalogDigest === '0f877817bc2dc4641a60e69d64240ee1749672c6636b8f83adc38aa8080f4de0' &&
    data.interfaceId === 'saveOriginal' && data.componentIds.join() === 'environment' &&
    data.behaviorIds.join() === 'preset.concurrent,preset.late-update' &&
    data.retestIds.join() === 'preset.concurrent-save' && version(node) && version(compiler) &&
    testDigest === original && digest(lockDigest) && digest(installedLockDigest) &&
    mutation?.from === 409 && mutation.to === 400 && data.checks.length === trials.length);
  const checks = data.checks.map((row, index) => {
    const [key, target, expected, hash] = trials[index];
    const {runId, startedAt, exitCode, hits, implementationDigest, difference} = row;
    requireValid(row.id === key && row.target === target && row.expected === expected &&
      id(runId) && stamp(startedAt) && startedAt >= data.startedAt && [0,1].includes(exitCode) &&
      Number.isSafeInteger(hits) && hits >= 0 && (target || hits === 0) &&
      row.testDigest === hash && digest(implementationDigest));
    const status = exitCode === 1 ? 'detected' : !target ? 'passed' : hits ? 'survived' : 'not-reached';
    requireValid(row.status === status && (status === 'detected'
      ? hits > 0 && difference?.actual === 400 && difference.expected === 409 : difference === undefined));
    return {id:key, target, expected, status, hits, runId, startedAt, exitCode, testDigest:hash,
      implementationDigest, ...(difference ? {difference:{actual:400,expected:409}} : {})};
  });
  const [base, exact, relaxed, existing, added, restored] = checks.map(row => row.implementationDigest);
  requireValid(unique([data.runId,...checks.map(row => row.runId)]) &&
    unique([base,exact,existing]) && base === restored && exact === relaxed && existing === added &&
    data.verdict === (checks.every(row => row.expected === row.status) ? 'reproduced' : 'mismatch'));
  return {node, compiler, testDigest, lockDigest, installedLockDigest, mutation:{from:409,to:400}, checks};
}
