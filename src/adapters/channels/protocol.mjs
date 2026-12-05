import { createHash } from 'node:crypto';

export const SNAPSHOT_BATCH_SIZE = 200;

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isText = value => typeof value === 'string' && value.trim().length > 0;
export const isSequence = value => Number.isSafeInteger(value) && value >= 0;
export const isThreadId = value => typeof value === 'string' &&
  /^(?:[a-z0-9][a-z0-9-]{0,127}|(?:task|instance)\.[a-f0-9]{64})$/.test(value);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function channelError(status, code, message, response) {
  return Object.assign(new Error(message), {status, code, response});
}

export function loopbackOrigin(value) {
  const port = typeof value === 'string' && /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/.exec(value)?.[1];
  if (!port || Number(port) > 65535) throw new TypeError('Expected an explicit HTTP loopback origin');
  return new URL(value).origin;
}
