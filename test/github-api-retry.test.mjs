import test from 'node:test';
import assert from 'node:assert/strict';
import { isReadOnlyApiArgs, isTransientReadError, withReadOnlyRetry } from '../src/github/api.mjs';

test('isReadOnlyApiArgs allows pure GET calls and rejects any write or unknown flags', () => {
  assert.equal(isReadOnlyApiArgs([]), true);
  assert.equal(isReadOnlyApiArgs(['--method', 'GET']), true);
  assert.equal(isReadOnlyApiArgs(['-X', 'get', '-H', 'Accept: application/vnd.github+json', '--paginate']), true);
  assert.equal(isReadOnlyApiArgs(['--method=GET', '--jq=.sha', '--header=X-Test: 1']), true);

  assert.equal(isReadOnlyApiArgs(['--method', 'PUT', '-f', 'sha=abc']), false);
  assert.equal(isReadOnlyApiArgs(['--method', 'POST', '-f', 'head=main']), false);
  assert.equal(isReadOnlyApiArgs(['-X', 'DELETE']), false);
  assert.equal(isReadOnlyApiArgs(['-XPOST']), false);
  assert.equal(isReadOnlyApiArgs(['--method=PATCH']), false);
  // In gh api, -f/-F/--input implicitly switch the request to POST even without --method.
  assert.equal(isReadOnlyApiArgs(['-f', 'sha=abc']), false);
  assert.equal(isReadOnlyApiArgs(['-F', 'count=1']), false);
  assert.equal(isReadOnlyApiArgs(['--raw-field', 'body=hi']), false);
  assert.equal(isReadOnlyApiArgs(['--input', 'payload.json']), false);
  assert.equal(isReadOnlyApiArgs(['--unknown-flag']), false);
});

test('isTransientReadError matches transient network/timeout errors and rejects 4xx or parse errors', () => {
  assert.equal(isTransientReadError(new Error('Get "https://api.github.com/repos/o/r": net/http: TLS handshake timeout')), true);
  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { stderr: 'read tcp: i/o timeout' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { stderr: 'gh: HTTP 502 Bad Gateway' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { stderr: 'gh: HTTP 503 Service Unavailable' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { stderr: 'gh: HTTP 504 Gateway Timeout' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), true);

  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { stderr: 'gh: HTTP 404 Not Found' })), false);
  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { stderr: 'gh: HTTP 422 Unprocessable Entity' })), false);
  assert.equal(isTransientReadError(Object.assign(new Error('Command failed'), { stderr: 'gh: HTTP 403 Forbidden' })), false);
  assert.equal(isTransientReadError(new SyntaxError('Unexpected token')), false);
});

test('withReadOnlyRetry retries transient TLS timeout on pure GET and returns recovered response', async () => {
  let calls = 0;
  const sleeps = [];
  const result = await withReadOnlyRetry(async () => {
    calls++;
    if (calls === 1) {
      throw Object.assign(new Error('Command failed'), {
        stderr: 'Get "https://api.github.com/repos/wug7077-boop/xieshu-v2-pilot/actions/workflows/pilot.yml/runs": net/http: TLS handshake timeout',
      });
    }
    return '{"workflow_runs":[]}';
  }, [], {
    delaysMs: [500, 1500],
    sleep: async ms => { sleeps.push(ms); },
  });

  assert.equal(result, '{"workflow_runs":[]}');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [500]);
});

test('withReadOnlyRetry never retries write calls even on transient TLS timeout', async () => {
  let calls = 0;
  const mergeArgs = ['--method', 'PUT', '-f', 'sha=de40ffac', '-f', 'merge_method=merge'];
  await assert.rejects(
    withReadOnlyRetry(async () => {
      calls++;
      throw new Error('net/http: TLS handshake timeout');
    }, mergeArgs, { sleep: async () => {} }),
    /TLS handshake timeout/,
  );
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(
    withReadOnlyRetry(async () => {
      calls++;
      throw new Error('net/http: TLS handshake timeout');
    }, ['-f', 'head=branch'], { sleep: async () => {} }),
    /TLS handshake timeout/,
  );
  assert.equal(calls, 1);
});

test('withReadOnlyRetry never retries 4xx errors on GET and respects maxRetries and maxElapsedMs', async () => {
  let calls = 0;
  await assert.rejects(
    withReadOnlyRetry(async () => {
      calls++;
      throw Object.assign(new Error('Command failed'), { stderr: 'gh: HTTP 404 Not Found' });
    }, [], { sleep: async () => {} }),
    /Command failed/,
  );
  assert.equal(calls, 1);

  calls = 0;
  const sleeps = [];
  await assert.rejects(
    withReadOnlyRetry(async () => {
      calls++;
      throw new Error('net/http: TLS handshake timeout');
    }, [], { maxRetries: 2, delaysMs: [100, 200], sleep: async ms => { sleeps.push(ms); } }),
    /TLS handshake timeout/,
  );
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [100, 200]);

  calls = 0;
  let clock = 0;
  await assert.rejects(
    withReadOnlyRetry(async () => {
      calls++;
      clock += 65_000;
      throw new Error('net/http: TLS handshake timeout');
    }, [], { maxRetries: 2, maxElapsedMs: 60_000, now: () => clock, sleep: async () => {} }),
    /TLS handshake timeout/,
  );
  assert.equal(calls, 1);
});
