const SHA = /^[a-f0-9]{40}$/i;

export const idOf = event => {
  const id = event?.eventId ?? event?.eventID;
  return typeof id === 'string' && /^\d+$/.test(id) ? id
    : Number.isSafeInteger(id) && id >= 0 ? String(id) : null;
};
export const attrsOf = event => Object.entries(event ?? {}).find(([key, value]) =>
  key.endsWith('EventAttributes') && value && typeof value === 'object')?.[1] ?? event?.attributes ?? {};
export const typeOf = event => String(event?.eventType ?? event?.event_type ?? event?.type ?? '')
  .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_')
  .replace(/^_+|_+$/g, '').toUpperCase().replace(/^EVENT_TYPE_/, '');
const decode = payload => {
  if (payload && Object.hasOwn(payload, 'value')) return payload.value;
  if (typeof payload?.data !== 'string') return payload;
  try { return JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8')); } catch { return undefined; }
};
export const values = input => Array.isArray(input?.payloads) ? input.payloads.map(decode)
  : Array.isArray(input) ? input.map(decode) : input == null ? [] : [decode(input)];
export const resultOf = attrs => values(attrs?.result)[0];
export const validSha = value => typeof value === 'string' && SHA.test(value);
