import { isRecord, loopbackOrigin } from './protocol.mjs';

// An operator-managed bridge translates these two requests to the provider's API.
export function createHttpProvider({url, token}) {
  if (typeof url !== 'string') throw new TypeError('Provider bridge URL is required');
  const base = new URL(url);
  if (base.username || base.password || base.search || base.hash) throw new TypeError('Invalid provider bridge URL');
  if (base.protocol !== 'https:') loopbackOrigin(base.origin);
  if (token !== undefined && (typeof token !== 'string' || !/^[A-Za-z0-9._~+\/=:-]+$/.test(token))) {
    throw new TypeError('Invalid provider bridge token');
  }
  const headers = token === undefined ? {} : {authorization: 'Bearer ' + token};
  const messages = base.href.replace(/\/$/, '') + '/messages';

  async function readResult(response) {
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Provider bridge HTTP ' + response.status);
    }
    const result = await response.json();
    if (!isRecord(result)) throw new Error('Invalid provider bridge receipt');
    return result;
  }
  return {
    async send(operationKey, payload, {signal}) {
      return readResult(await fetch(messages, {method: 'POST', signal, redirect: 'error',
        headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify({operationKey, payload})}));
    },
    async reconcile(operationKey, _row, {signal}) {
      const response = await fetch(messages + '/' + encodeURIComponent(operationKey), {headers, signal, redirect: 'error'});
      if (response.status === 404) {
        await response.body?.cancel();
        return {status: 'not-found'};
      }
      return readResult(response);
    },
  };
}
