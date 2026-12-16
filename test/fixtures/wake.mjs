import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { communicationService } from '../../src/control/communication.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { wakeGateway } from '../../src/control/wake-gateway.mjs';

const repository = 'org/wake';
export const session = '11111111-1111-4111-8111-111111111111';
const intakeRunId = 'original';
export const workspaceIdentity = 'wt2:original';

export function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-batch-'));
  const file = path.join(dir, 'registry.sqlite');
  const errors = [], mails = [];
  const transport = {
    async senderTerminalHandle() { return 'term_service'; },
    async locate() { return { state: 'idle', workspaceIdentity }; },
    async send(_, mail) { mails.push(mail); return { messageId: 'msg_' + mails.length }; },
  };
  let store, service, gateway, clock = 0;
  function reopen() {
    store?.close();
    store = openProjectStore(file);
    service = communicationService(store);
    gateway = wakeGateway(store, file, {
      transport, now: () => clock, recordWakeOverdue: service.recordWakeOverdue,
      onError: error => errors.push(error),
    });
  }
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  reopen();
  store.put({ profile: { repository }, state: 'active' });
  const { threadId } = service.bind({ repository, issue: 7, session });
  store.putCommunicationThread({ ...store.communicationThread(threadId), continuation: { intakeRunId, workspaceIdentity } });
  return {
    threadId, transport, mails, errors, reopen,
    get gateway() { return gateway; },
    time(at) { clock = at; },
    get service() { return service; },
    get store() { return store; },
    submit(key, claimTimeoutMs, itemIds = [key]) {
      return gateway.submit(threadId, { operationKey: key, intakeRunId, itemIds, claimTimeoutMs });
    },
    retry(wakeKey, operationKey) { return gateway.renudge(threadId, { wakeKey, operationKey }); },
    poll(at) { clock = at; return gateway.poll(); },
    get(key) { return gateway.get(threadId, key); },
    alerts() { return service.view(threadId, { role: 'agent', session }).events.filter(event => event.alert); },
  };
}
