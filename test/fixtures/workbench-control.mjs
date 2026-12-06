import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { grantAccess } from '../../src/control/communication-access.mjs';
import { listenCommunication } from '../../src/control/communication-http.mjs';
import { communicationService } from '../../src/control/communication.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { workbenchCommands } from '../../src/control/workbench-commands.mjs';

export async function liveWorkbenchControl(t, statePath, repository, ...additionalRepositories) {
  const store = openProjectStore(statePath);
  const control = await listenCommunication(communicationService(store), {
    port: 0, workbenchCommands: workbenchCommands(store),
  });
  t.after(async () => { await control.close(); store.close(); });
  const grant = repo => grantAccess(store, { role: 'workbench', repository: repo, api: control.url,
    env: { XIESHU_COMMUNICATION_HOME: path.dirname(statePath) } });
  const { file } = grant(repository);
  for (const repo of additionalRepositories) grant(repo);
  return { api: control.url, credentialFile: file };
}

export async function checkUnavailableControl(t, { ctx, temp, origin }, plugin, endpoint, command, route) {
  const requests = [];
  const upstream = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ url: req.url, payload: JSON.parse(text) });
    // Headers arrived, but no complete receipt is available by the deadline.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const api = 'http://127.0.0.1:' + upstream.address().port;
  const credentialFile = path.join(temp, 'workbench.json');
  await writeFile(credentialFile, JSON.stringify({ api, token: randomBytes(32).toString('hex') }));
  const instance = await ctx.plugin(plugin, { repository: temp, api, credentialFile });
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn', () => assert.fail('写控路径触发子进程'));
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 10_000 ? 1000 : ms));
  async function expectUnavailable(body, code) {
    const response = await fetch(origin + endpoint, {
      method: 'POST', headers: { Origin: origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 503);
    const result = await response.json();
    assert.equal(result.code, code);
    if (body.operationKey) assert.equal(result.operationKey, body.operationKey);
    else assert.match(result.operationKey, /^[0-9a-f-]{36}$/);
    assert.equal(spawn.mock.callCount(), 0);
    return result.operationKey;
  }
  const key = await expectUnavailable(command, 'control-end-timeout');
  const payload = { ...command, operationKey: key };
  delete payload.confirmed;
  delete payload.action;
  assert.deepEqual(requests, [{ url: route, payload }]);
  await new Promise(resolve => upstream.close(resolve));
  await expectUnavailable({ ...command, operationKey: key }, 'control-end-unavailable');
  await instance.dispose();
  await ctx.plugin(plugin, { repository: temp, api: 'http://example.invalid', credentialFile });
  await expectUnavailable({ ...command, operationKey: key }, 'control-end-unavailable');
}
