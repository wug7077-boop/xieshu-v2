import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptanceDefinition } from '../src/business/acceptance/definition.mjs';
import {
  CAPABILITY_CATALOG,
  capabilityActionsFor,
  capabilityLabelsFor,
  catalogActions,
  declareCapabilities,
} from '../src/platform/contracts/capability-catalog.mjs';
import { CONTAINER_CONFIG_REGISTRY } from '../src/platform/contracts/container-config.mjs';
import {
  SOURCE_USER_ACTIONS,
  actorFor,
  digest,
  grantAccess,
  machineCredential,
} from '../src/control/communication-access.mjs';
import { businessCapabilities, communicationService, threadBusiness } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const REPOSITORY = 'acme/demo';
const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const API = 'http://127.0.0.1:4330';

test('AC5: container contracts, acceptance definition and businessCapabilities share one capability catalog', async t => {
  const catalogIds = new Set(Object.keys(CAPABILITY_CATALOG));
  assert.ok(catalogIds.size > 0);
  for (const [id, entry] of Object.entries(CAPABILITY_CATALOG)) {
    assert.ok(Object.isFrozen(entry), id);
    assert.equal(typeof entry.label, 'string');
    assert.ok(entry.label.length > 0, id);
    assert.ok(Array.isArray(entry.actions) && Object.isFrozen(entry.actions), id);
  }
  assert.deepEqual(CAPABILITY_CATALOG['pr-merge'].actions, ['merge-approval', 'review-risk-acceptance']);
  assert.deepEqual(catalogActions(), SOURCE_USER_ACTIONS);

  for (const [businessType, contract] of Object.entries(CONTAINER_CONFIG_REGISTRY)) {
    for (const id of contract.capabilities) assert.ok(catalogIds.has(id), `${businessType}:${id}`);
    assert.deepEqual(businessCapabilities(businessType), contract.capabilities, businessType);
  }
  for (const id of acceptanceDefinition.capabilities) assert.ok(catalogIds.has(id), id);
  assert.deepEqual(CONTAINER_CONFIG_REGISTRY[acceptanceDefinition.businessType].capabilities, acceptanceDefinition.capabilities);
  assert.deepEqual(businessCapabilities(acceptanceDefinition.businessType), acceptanceDefinition.capabilities);
  assert.deepEqual(businessCapabilities('standalone-task'), ['communication-thread', 'code-write', 'writer-claim']);
  assert.deepEqual(businessCapabilities('standalone-task'), CONTAINER_CONFIG_REGISTRY['standalone-task'].capabilities);
  assert.deepEqual(capabilityLabelsFor(['pr-merge', 'read-only-workspace']), {
    'pr-merge': 'PR 合并',
    'read-only-workspace': '只读工作树',
  });
  assert.deepEqual(capabilityActionsFor(CONTAINER_CONFIG_REGISTRY['standalone-task'].capabilities),
    ['answer', 'investigation-approval']);

  assert.throws(() => declareCapabilities(['unknown-capability']), TypeError);
  assert.throws(() => declareCapabilities(['pr-merge', 'pr-merge']), TypeError);

  const home = await mkdtemp(path.join(os.tmpdir(), 'capability-catalog-'));
  const store = openProjectStore(path.join(home, 'registry.sqlite'));
  t.after(async () => { store.close(); await rm(home, {recursive: true, force: true}); });
  const {projectId} = store.put({state: 'active', profile: {repository: REPOSITORY}});
  store.putContainer({projectId, containerId: 'standalone-task', name: 'default', businessType: 'standalone-task', config: {}});
  const service = communicationService(store);
  const standalone = service.bind({
    repository: REPOSITORY, task: 'local-1', projectId, containerId: 'standalone-task',
    instanceId: 'task:local-1', session: SESSION_A,
  });
  assert.deepEqual(threadBusiness(store, standalone).capabilities, CONTAINER_CONFIG_REGISTRY['standalone-task'].capabilities);
});

test('AC4: grantAccess whitelists merge actions for source and actorFor enforces role boundaries', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'capability-grant-'));
  const store = openProjectStore(path.join(home, 'registry.sqlite'));
  t.after(async () => { store.close(); await rm(home, {recursive: true, force: true}); });
  store.put({state: 'active', profile: {repository: REPOSITORY}});
  const service = communicationService(store);
  const thread = service.bind({repository: REPOSITORY, issue: 7, session: SESSION_A});
  const other = service.bind({repository: REPOSITORY, issue: 8, session: SESSION_B});

  const env = name => ({XIESHU_COMMUNICATION_HOME: path.join(home, name)});
  const grantOf = (role, name, extra = {}) => {
    const scopeEnv = env(name);
    grantAccess(store, {role, repository: REPOSITORY, api: API, env: scopeEnv, ...extra});
    const {token} = machineCredential(role, extra.session, scopeEnv);
    return store.communicationGrant(digest(token));
  };

  // Whitelisted actions succeed for source on a bound thread.
  const mergeSource = grantOf('source', 'src-merge', {threadId: thread.threadId, userActions: ['merge-approval']});
  assert.deepEqual(mergeSource.scopes[0].userActions, ['merge-approval']);
  const riskSource = grantOf('source', 'src-risk', {threadId: thread.threadId, userActions: ['review-risk-acceptance']});
  assert.deepEqual(riskSource.scopes[0].userActions, ['review-risk-acceptance']);
  const allSource = grantOf('source', 'src-all', {
    threadId: thread.threadId,
    userActions: ['answer', 'investigation-approval', 'merge-approval', 'review-risk-acceptance'],
  });
  assert.deepEqual(allSource.scopes[0].userActions, SOURCE_USER_ACTIONS);

  // Non-whitelisted actions, non-source roles, and unscoped source grants are rejected.
  for (const invalid of [['unknown-action'], ['messages'], ['read'], ['merge'], [''], [null], [123], 'merge-approval']) {
    assert.throws(() => grantAccess(store, {
      role: 'source', repository: REPOSITORY, threadId: thread.threadId, api: API, env: env('bad'), userActions: invalid,
    }), {status: 403, code: 'scope-denied'});
  }
  assert.throws(() => grantAccess(store, {
    role: 'source', repository: REPOSITORY, api: API, env: env('no-thread'), userActions: ['merge-approval'],
  }), {status: 403, code: 'scope-denied'});
  assert.throws(() => grantAccess(store, {
    role: 'reader', repository: REPOSITORY, threadId: thread.threadId, api: API, env: env('reader-bad'), userActions: ['merge-approval'],
  }), {status: 403, code: 'scope-denied'});

  // actorFor checks for workbench, source, agent (with and without main-agent entry), reader, and operator.
  const workbench = grantOf('workbench', 'workbench');
  const reader = grantOf('reader', 'reader', {threadId: thread.threadId});
  const operator = grantOf('operator', 'operator');
  const agent = grantOf('agent', 'agent', {threadId: thread.threadId, session: SESSION_A});
  const plainSource = grantOf('source', 'src-plain', {threadId: thread.threadId});

  for (const action of ['merge-approval', 'review-risk-acceptance']) {
    assert.deepEqual(actorFor(workbench, undefined, action, thread), {role: 'user', entry: 'workbench', principal: workbench.id});
    assert.throws(() => actorFor(workbench, 'main-agent', action, thread), {status: 403, code: 'scope-denied'});
    assert.throws(() => actorFor(agent, 'main-agent', action, thread), {status: 403, code: 'scope-denied'});
    assert.throws(() => actorFor(agent, undefined, action, thread), {status: 403, code: 'scope-denied'});
    assert.throws(() => actorFor(reader, undefined, action, thread), {status: 403, code: 'scope-denied'});
    assert.throws(() => actorFor(operator, undefined, action, thread), {status: 403, code: 'scope-denied'});
    assert.throws(() => actorFor(plainSource, undefined, action, thread), {status: 403, code: 'scope-denied'});
  }
  assert.deepEqual(actorFor(mergeSource, undefined, 'merge-approval', thread), {role: 'source', principal: mergeSource.id});
  assert.throws(() => actorFor(mergeSource, undefined, 'review-risk-acceptance', thread), {status: 403, code: 'scope-denied'});
  assert.throws(() => actorFor(mergeSource, undefined, 'merge-approval', other), {status: 403, code: 'scope-denied'});
  assert.throws(() => actorFor(mergeSource, 'main-agent', 'merge-approval', thread), {status: 403, code: 'scope-denied'});
  assert.deepEqual(actorFor(riskSource, undefined, 'review-risk-acceptance', thread), {role: 'source', principal: riskSource.id});
  assert.deepEqual(actorFor(agent, 'main-agent', 'answer', thread), {role: 'user', entry: 'main-agent', principal: agent.id, session: SESSION_A});
  assert.deepEqual(actorFor(agent, 'main-agent', 'investigation-approval', thread), {role: 'user', entry: 'main-agent', principal: agent.id, session: SESSION_A});
});
