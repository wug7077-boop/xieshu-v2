// Compare a recorded JSON *shape* to a separately pinned consumer contract.
// This command never invokes a provider or forwards response data.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { compareInterfaces } from '@xieshu-v2/quality-center/interfaces';
import { normalizeVerification } from '@xieshu-v2/quality-center/records';
import { validateCatalog } from './catalog.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const types = ['boolean','string','number','null','array','object'];
const kind = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
const version = value => typeof value === 'string' && /^[\w.+-]{1,128}$/.test(value);

function checkField(response, field, expected) {
  if (!/^[\w-]+(?:\.[\w-]+)*$/.test(field) || !types.includes(expected)) throw new Error('invalid-field');
  let value = response;
  for (const key of field.split('.')) {
    if (kind(value) !== 'object' || !Object.hasOwn(value, key)) return {field, expected, status:'missing'};
    value = value[key];
  }
  const actual = kind(value);
  return {field, expected, actual, status:actual === expected ? 'matched' : 'type-changed'};
}

function verify(options) {
  const contractBytes = readFileSync(options.contract);
  const contractDigest = digest(contractBytes);
  if (contractDigest !== options.digest) throw new Error('untrusted-contract');
  const {interfaceId, repository, schemaVersion, required, version:contractVersion} = JSON.parse(contractBytes);
  const catalogBytes = readFileSync(options.catalog);
  const catalog = JSON.parse(catalogBytes);
  validateCatalog(catalog, {importOnly:true});
  const responseBytes = readFileSync(options.receipt);
  const receipt = JSON.parse(responseBytes);
  const {headSha, source, observedAt, providerVersion} = receipt;
  const scope = compareInterfaces(catalog).find(row => row.id === interfaceId);
  if (!scope || schemaVersion !== 1 || receipt.schemaVersion !== 1 || !version(contractVersion) ||
      !version(providerVersion) || repository !== catalog.repository || repository !== receipt.repository ||
      headSha !== catalog.sourceSha || interfaceId !== receipt.interfaceId || !['fixture','recorded'].includes(source) ||
      new Date(observedAt).toISOString() !== observedAt || kind(receipt.response) !== 'object' ||
      kind(required) !== 'object' || !Object.keys(required).length) throw new Error('invalid-input');
  const checks = Object.entries(required).map(([key, expected]) => checkField(receipt.response, key, expected));
  return {repository, headSha, interfaceId, source, observedAt, providerVersion, contractVersion, contractDigest,
    catalogDigest:digest(catalogBytes), receiptDigest:digest(responseBytes),
    componentIds:scope.componentIds, behaviorIds:scope.behaviorIds, retestIds:scope.caseIds, checks,
    verdict: checks.every(row => row.status === 'matched') ? 'matched' : 'mismatch'};
}

if (import.meta.main) {
  const report = {schemaVersion:1, mode:'response-contract', runId:randomUUID(), startedAt:new Date().toISOString()};
  try {
    const {values} = parseArgs({options:{catalog:{type:'string'}, contract:{type:'string'},
      digest:{type:'string'}, receipt:{type:'string'}}});
    Object.assign(report, normalizeVerification({...report, ...verify(values)}));
    process.exitCode = report.verdict === 'matched' ? 0 : 1;
  } catch (error) {
    // Parser diagnostics and filesystem exceptions can include secrets or private paths.
    report.verdict = 'unavailable';
    report.reason = error.message === 'untrusted-contract' ? error.message : 'invalid-input';
    process.exitCode = 2;
  }
  console.log(JSON.stringify(report, null, 2));
}
