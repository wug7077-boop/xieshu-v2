import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
const repository = 'acme/quality';
const session = '11111111-1111-4111-8111-111111111111';
const workspace = 'wt2:linux:original';

async function registry(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'registry.sqlite');
}

test('唤醒网关重启后从控制库恢复原发起会话和工作区，拒绝无效身份', async t => {
  const file = await registry(t);
  let store = openProjectStore(file);
  t.after(() => store.close());
  store.put({profile:{repository},state:'active'});
  const {threadId} = communicationService(store).bind({repository,issue:17,session});
  const continuation = {intakeRunId:'original',workspaceIdentity:workspace};
  const thread = {...store.communicationThread(threadId),continuation};
  store.putCommunicationThread(thread);
  const request = {operationKey:'wake-17',intakeRunId:'original',itemIds:['child:1']};
  wakeGateway(store,file).submit(threadId,request);
  const row = store.wakeOutbox(threadId,request.operationKey);
  assert.equal(row.sessionId,session);
  assert.equal(row.workspaceIdentity,workspace);
  store.close();
  store = openProjectStore(file);
  const lookups = [], sends = [], errors = [];
  let located = 'wt2:linux:other';
  const resume = async () => wakeGateway(store,file,{onError:error=>errors.push(error),transport:{
    async senderTerminalHandle() { return 'term_service'; },
    async locate(repo,recipient,identity) {
      lookups.push([repo,recipient,identity]);
      return {state:'idle',workspaceIdentity:located};
    },
    async send(recipient) { sends.push(recipient); return {messageId:'msg-17'}; },
  }}).poll();
  for (const patch of [{sessionId:'fake'},{workspaceIdentity:'  '},{workspaceIdentity:'wt2:linux:wrong'}]) {
    store.putCommunicationThread({...thread,sessionId:patch.sessionId ?? session});
    store.putWakeOutbox({...row,...patch});
    await resume();
    assert.equal(lookups.length,0);
    assert.equal(sends.length,0);
    assert.equal(store.wakeOutbox(threadId,request.operationKey).status,'deferred');
  }
  assert.equal(errors.length,3);
  store.putCommunicationThread(thread);
  store.putWakeOutbox(row);
  await resume();
  assert.deepEqual(lookups,[[repository,session,workspace]]);
  assert.equal(sends.length,0);
  located = workspace;
  await resume();
  await resume();
  assert.deepEqual(sends,[session]);
  assert.equal(store.wakeOutbox(threadId,request.operationKey).status,'delivered');
});
