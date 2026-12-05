import { isRecord, isText, isThreadId } from './protocol.mjs';

export const channelKey = (source, tenant) => JSON.stringify([source, tenant]);

export function channelBindings(config) {
  if (!Array.isArray(config?.channels)) throw new TypeError('channels must be an array of source and tenant bindings');
  const channels = new Map();
  const secrets = new Set();
  for (const entry of config.channels) {
    const {source, tenant, hmacSecret, maxSkewSeconds = 300, targets: rawTargets, principals: rawPrincipals} = entry;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(source ?? '') || typeof source !== 'string' ||
        !isText(tenant) || !isText(hmacSecret) || !Number.isSafeInteger(maxSkewSeconds) || maxSkewSeconds < 0 ||
        !isRecord(rawTargets) || !isRecord(rawPrincipals)) {
      throw new TypeError('Invalid channel binding');
    }
    const key = channelKey(source, tenant);
    // The signed body contains the tenant. The route selects the source and its separate key.
    if (channels.has(key) || secrets.has(hmacSecret)) throw new TypeError('Channel bindings and signing secrets must be distinct');
    secrets.add(hmacSecret);
    const targets = new Map();
    for (const [id, target] of Object.entries(rawTargets)) {
      const {repository, threadId, allowedActions} = target;
      if (!isText(id) || typeof repository !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repository) ||
          !isThreadId(threadId) || !Array.isArray(allowedActions) || !allowedActions.includes('read') ||
          new Set(allowedActions).size !== allowedActions.length ||
          allowedActions.some(action => action !== 'read' && action !== 'comment')) {
        throw new TypeError('Invalid channel target');
      }
      targets.set(id, {repository: repository.toLowerCase(), threadId, allowedActions: new Set(allowedActions)});
    }
    const principals = new Map();
    for (const [id, principal] of Object.entries(rawPrincipals)) {
      const {principalId, role, allowedTargets} = principal;
      if (!isText(id) || !isText(principalId) || !['readonly', 'comment'].includes(role) ||
          (allowedTargets !== undefined && (!Array.isArray(allowedTargets) || allowedTargets.some(target => !targets.has(target))))) {
        throw new TypeError('Invalid channel principal');
      }
      principals.set(id, {principalId, role, allowedTargets: allowedTargets && new Set(allowedTargets)});
    }
    channels.set(key, {source, tenant, hmacSecret, maxSkewSeconds, targets, principals});
  }
  return channels;
}
