import {
  evaluateGateAdmission, evaluateSeparatedGateStage, isGateEvidenceValid, normalizeGateOutcome, separatedGateOperationKey,
} from '../platform/contracts/delivery-gates.mjs';

import { gateFailureVerdict } from '../domain/delivery-core.mjs';

export function ensureIntent(store, binding, options) {
  if (typeof binding.gateId !== 'string' || !binding.gateId || binding.gateId !== binding.gateId.trim()) {
    throw new TypeError('副作用门禁缺少有效 ID');
  }
  return store.ensureGateIntent({...binding, operationKey: separatedGateOperationKey(binding)}, options);
}

export function effectBinding(context, provider) {
  const {repository, pr, branch, sha: targetSha, baseSha, policyDigest} = context.target;
  const retryAttempt = context.gate?.id === 'review-dispatch' &&
    Number.isSafeInteger(context.reviewRecovery?.attempt) && context.reviewRecovery.attempt > 0
    ? context.reviewRecovery.attempt
    : 0;
  const boundProvider = retryAttempt > 0 ? `${provider.provider}:retry-${retryAttempt}` : provider.provider;
  return {instanceId: context.instanceId, gateId: context.gate.id, stage: context.stage, provider: boundProvider,
    repository, pr, branch, targetSha, baseSha, policyDigest, round: context.round};
}

function boundEffectContext(store, operationKey, provider, context) {
  const pinned = Object.freeze({...context, gate: Object.freeze({...context.gate}), target: Object.freeze({...context.target})});
  const prior = store.gateIntent(operationKey);
  const {gateId, ...binding} = effectBinding(pinned, provider);
  if (!prior || prior.gateId !== gateId || separatedGateOperationKey(binding) !== operationKey ||
      pinned.gate.kind !== 'side-effect' || pinned.gate.timing !== pinned.stage || !matchesPin(pinned.gate, provider)) {
    throw new Error('副作用门禁与原操作键绑定不匹配');
  }
  return pinned;
}

export function gateIntentOutcome({state, operationKey, receipt, error}) {
  if (state === 'confirmed') return {verdict: 'pass', operationKey, receipt};
  if (state === 'failed') {
    const verdict = ['read-unavailable', 'reject-to-author'].includes(error?.verdict) ? error.verdict : 'block-for-human';
    return {verdict, operationKey, reason: error?.reason ?? 'dispatch-rejected',
      ...(verdict === 'read-unavailable' && {retryableRead: true}),
      ...(verdict === 'reject-to-author' && error?.receipt != null && {receipt: error.receipt})};
  }
  if (state === 'intent-recorded') return {verdict: 'wait', operationKey};
  return {verdict: 'reconcile-required', operationKey};
}

function appliedReceipt(response) {
  if (response?.status !== 'applied' || response.receipt == null) return null;
  const json = JSON.stringify(response.receipt);
  return json === undefined ? null : JSON.parse(json);
}

const DIAGNOSTIC_PREFIX = 4_096;

function diagnosticPrefix(value) {
  try {
    if (value instanceof Uint8Array) return Buffer.from(value.subarray(0, DIAGNOSTIC_PREFIX)).toString('utf8');
    return String(value).slice(0, DIAGNOSTIC_PREFIX);
  } catch {
    try { return Object.prototype.toString.call(value).slice(0, DIAGNOSTIC_PREFIX); }
    catch { return '[unavailable]'; }
  }
}

function diagnosticText(value) {
  const bytesTruncated = value instanceof Uint8Array && value.byteLength > DIAGNOSTIC_PREFIX;
  return diagnosticPrefix(value)
    .replace(/([a-z][a-z\d+.-]{0,31}:\/\/)([^/\s?#]+)/gi, (url, scheme, authority, offset, text) => {
      const at = authority.lastIndexOf('@');
      const incomplete = (bytesTruncated || text.length === DIAGNOSTIC_PREFIX) && offset + url.length === text.length;
      // A truncated authority may contain userinfo whose terminating @ is outside the prefix.
      if (incomplete) return scheme + '[redacted]';
      return at < 0 ? url : scheme + '[redacted]@' + authority.slice(at + 1);
    })
    .replace(/(\bauthorization["']?[ \t]*[:=])[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi, '$1 [redacted]')
    .replace(/(\b(?:Bearer|Basic)[ \t]+)(?:\\"(?:\\[^"\r\n]|[^"\\\r\n])*(?:\\")?|\\'(?:\\[^'\r\n]|[^'\\\r\n])*(?:\\')?|"[^"\r\n]*"?|'[^'\r\n]*'?|(?!\\["'])[^\s"',;]+)/gi, '$1[redacted]')
    .replace(/(?:gh[pousr]_|github_pat_)[a-z0-9_]+/gi, '[redacted]')
    .slice(0, 512);
}

function errorDetails(error, depth = 0) {
  const details = {message: diagnosticText(error?.message ?? error)};
  for (const field of ['name', 'stderr']) {
    const value = error?.[field];
    if (typeof value === 'string' || (field === 'stderr' && value instanceof Uint8Array)) details[field] = diagnosticText(value);
  }
  for (const field of ['code', 'status', 'exitCode']) {
    const value = error?.[field];
    if (typeof value === 'string') details[field] = diagnosticText(value);
    else if (Number.isSafeInteger(value)) details[field] = value;
  }
  if (depth < 3 && error?.cause != null) details.cause = errorDetails(error.cause, depth + 1);
  return details;
}

/** Claim the write once, then hand the original key to the adapter outside SQLite. */
export async function dispatchOnce(store, operationKey, provider, context) {
  const pinned = boundEffectContext(store, operationKey, provider, context);
  const claim = store.transitionGateIntent(operationKey, 'dispatched');
  if (!claim.changed) return gateIntentOutcome(claim.intent);

  let completion;
  try {
    const response = await provider.dispatch(operationKey, pinned);
    const receipt = appliedReceipt(response);
    if (receipt !== null) completion = {state: 'confirmed', receipt};
    else if (response?.status === 'rejected') {
      completion = {state: 'failed', error: response.error instanceof Error ? errorDetails(response.error) : response.error};
    } else completion = {state: 'reconcile-required', error: {message: '派发回执未确认'}};
  } catch (error) {
    const verdict = gateFailureVerdict(error, 'reconcile-required');
    completion = verdict === 'read-unavailable'
      ? {state: 'failed', error: {...errorDetails(error), verdict, reason: 'verification-rerun-read-unavailable'}}
      : {state: 'reconcile-required', error: errorDetails(error)};
  }
  return gateIntentOutcome(store.transitionGateIntent(operationKey, completion.state, completion).intent);
}

/** Read only the original operation. An absent receipt can overlap the original write. */
export async function reconcileByOriginalKey(store, operationKey, provider, context) {
  const pinned = boundEffectContext(store, operationKey, provider, context);
  const {intent} = store.transitionGateIntent(operationKey, 'reconcile-required');
  if (intent.state !== 'reconcile-required') return gateIntentOutcome(intent);

  let response, receipt;
  try {
    response = await provider.reconcile(operationKey, pinned);
    receipt = appliedReceipt(response);
  } catch {
    const latest = store.gateIntent(operationKey);
    return latest.state === 'reconcile-required' ? {verdict: 'read-unavailable', operationKey} : gateIntentOutcome(latest);
  }
  if (receipt !== null) {
    return gateIntentOutcome(store.transitionGateIntent(operationKey, 'confirmed', {receipt}).intent);
  }
  if (response?.status === 'rejected' && response.error?.verdict === 'block-for-human') {
    return gateIntentOutcome(store.transitionGateIntent(operationKey, 'failed', {error: response.error}).intent);
  }
  if (response?.status === 'unsent') {
    return gateIntentOutcome(store.transitionGateIntent(operationKey, 'failed',
      {error: {verdict: 'read-unavailable', reason: response.reason}}).intent);
  }
  const latest = gateIntentOutcome(store.gateIntent(operationKey));
  return latest.verdict === 'reconcile-required' && ['not-found', 'not-applied'].includes(response?.status)
    ? {...latest, observation: response.status}
    : latest;
}

export async function readGate(provider, method, context) {
  try {
    return await provider[method](context);
  } catch (error) {
    return {verdict: gateFailureVerdict(error, 'read-unavailable'), reason: 'gate-read-failed'};
  }
}

function matchesPin(gate, provider) {
  return provider?.implementationVersion === gate.implementationVersion && provider.paramsDigest === gate.paramsDigest;
}

/** Observe a readonly gate without opening the intent store or entering the dispatch path. */
export async function watchSeparatedGate(context, provider, {clock = Date.now} = {}) {
  const {gate} = context;
  if (gate.kind !== 'readonly' || !matchesPin(gate, provider) || typeof provider.watch !== 'function') {
    throw new TypeError('门禁没有匹配清单的只读观察实现');
  }
  const pinned = Object.freeze({...context, gate: Object.freeze({...gate}), target: Object.freeze({...context.target})});
  return normalizeGateOutcome(pinned.gate, await readGate(provider, 'watch', pinned), pinned.target, clock());
}

export function matchesProvider(gate, provider) {
  if (!matchesPin(gate, provider)) return false;
  if (gate.kind === 'readonly') return typeof provider.evaluate === 'function';
  return typeof provider.provider === 'string' && provider.provider.length > 0 && provider.provider === provider.provider.trim() &&
    typeof provider.dispatch === 'function' && typeof provider.reconcile === 'function';
}

async function runEffectGate(store, provider, context) {
  const intent = ensureIntent(store, effectBinding(context, provider));
  if (intent.state === 'intent-recorded') return dispatchOnce(store, intent.operationKey, provider, context);
  if (intent.state === 'dispatched' || intent.state === 'reconcile-required') {
    return reconcileByOriginalKey(store, intent.operationKey, provider, context);
  }
  return gateIntentOutcome(intent);
}

export async function runSeparatedGateStage({store, manifest, expectedManifestDigest, providers, instanceId, stage,
  target, round, clock = Date.now}) {
  if (typeof stage !== 'string' || !stage || stage !== stage.trim()) throw new TypeError('缺少有效门禁阶段');
  const boundTarget = Object.freeze({...target, stage});
  const admission = evaluateGateAdmission(manifest, boundTarget, expectedManifestDigest);
  if (admission.verdict !== 'pass') return admission;
  const pinned = admission.manifest;
  const gates = pinned.entries.filter(gate => gate.timing === stage);
  const plan = [];
  const effectProviders = new Set();
  for (const gate of gates) {
    const provider = providers && Object.hasOwn(providers, gate.id) ? providers[gate.id] : null;
    if (!matchesProvider(gate, provider)) return {verdict: 'block-for-human', gateId: gate.id, reason: 'gate-provider-mismatch'};
    if (gate.kind === 'side-effect') {
      if (effectProviders.has(provider.provider)) {
        return {verdict: 'block-for-human', gateId: gate.id, reason: 'duplicate-effect-provider'};
      }
      effectProviders.add(provider.provider);
    }
    const context = Object.freeze({instanceId, stage, round, target: boundTarget, gate, manifestDigest: pinned.manifestDigest});
    plan.push({gate, provider, context});
  }

  const outcomes = Object.create(null);
  const passedReads = [];
  let stopped = false;
  for (const {gate, provider, context} of plan) {
    if (!stopped) {
      const now = clock();
      stopped = passedReads.some(evidence => !isGateEvidenceValid(evidence, boundTarget, now));
    }
    if (stopped) {
      if (gate.kind === 'side-effect') {
        const operationKey = separatedGateOperationKey(effectBinding(context, provider));
        const intent = store.gateIntent(operationKey);
        if (intent?.gateId === gate.id && ['dispatched', 'reconcile-required'].includes(intent.state)) outcomes[gate.id] = gateIntentOutcome(intent);
      }
      continue;
    }
    const result = gate.kind === 'readonly' ? await readGate(provider, 'evaluate', context) : await runEffectGate(store, provider, context);
    const outcome = outcomes[gate.id] = normalizeGateOutcome(gate, result, boundTarget, clock());
    stopped = outcome.verdict !== 'pass';
    if (!stopped && gate.kind === 'readonly') passedReads.push(outcome);
  }
  return {...evaluateSeparatedGateStage(pinned, outcomes, boundTarget, clock()), manifestDigest: pinned.manifestDigest};
}
