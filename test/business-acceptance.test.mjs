import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acceptanceDefinition, acceptanceDigest, acceptanceSubject } from '../src/business/acceptance/index.mjs';
import { reserveIssueIntake } from '../src/control/project-admission.mjs';
import { projectLifecycle } from '../src/control/project-lifecycle.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const repository = 'fixture/acceptance';
const baseBranch = 'main';
const basic = {repository, baseBranch};
const delivery = {workflow: 'checks.yml', job: 'checks', allowedPaths: ['src/a']};
const issue = 8;

test('acceptance declares only its own capabilities and activates the directory isolation rule', () => {
  assert.deepEqual(acceptanceDefinition.capabilities, ['read-only-workspace', 'communication-thread', 'acceptance-report']);
  assert.equal(acceptanceDefinition.businessType, 'acceptance');
  assert.equal(acceptanceDigest(basic), acceptanceDigest({...basic, ...delivery}));
  const {forbidden} = createRequire(import.meta.url)('../.dependency-cruiser.cjs');
  assert.ok(forbidden.some(rule => rule.name === 'business-isolation-acceptance' && rule.severity === 'error'));
});

for (const profile of [basic, {...basic, containers: {acceptance: {suite: 'smoke'}}}]) {
  test('base project registers acceptance directly ' + (profile.containers ? 'with an explicit container' : 'with only repository and base branch'), async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'business-acceptance-'));
    const filename = path.join(root, 'registry.sqlite');
    const store = openProjectStore(filename);
    t.after(async () => { store.close(); await rm(root, {recursive: true, force: true}); });
    const request = async (_, route) => {
      if (route === '') return {id: 8, full_name: repository, permissions: {push: false}};
      assert.equal(route, 'git/ref/heads/main');
      return {ref: 'refs/heads/main', object: {type: 'commit', sha: 'a'.repeat(40)}};
    };
    const projects = projectLifecycle(store, {request, submit: () => assert.fail('base project submitted a PR')});
    const plan = await projects.planOnboard(profile);
    const {leaseId} = store.acquireInjectionLease({repository, intent: 'uninstall'});
    await assert.rejects(projects.apply(plan.id), {code: 'uninstall-active'});
    assert.equal(store.get(repository), null);
    store.releaseInjectionLease(leaseId);
    const project = await projects.apply(plan.id);
    assert.equal(project.state, 'active');
    const scope = acceptanceSubject(repository, project.projectId, issue);
    const binding = {...scope, workflowId: scope.threadId, businessType: 'acceptance', acceptance: 'read-only',
      profileDigest: acceptanceDigest(profile), baseBranch};
    assert.notEqual(binding.workflowId, issueTaskId(repository, issue));
    let reads = 0;
    const options = {filename, readIssue: (_project, number, {mode}) => {
      reads++;
      assert.equal(number, issue);
      assert.equal(mode, 'off');
      return {observed: {title: '验收'}};
    }, health: () => assert.fail('acceptance depended on delivery readiness')};
    const first = await reserveIssueIntake(profile, binding, options);
    assert.deepEqual(await reserveIssueIntake(profile, binding, options), first);
    assert.equal(reads, 1, 're-entry uses the original snapshot');
    assert.equal(first.request.bindTaskConversation, true);
    assert.equal(first.request.pathPolicyDigest, undefined);
    assert.deepEqual(first.managed, {repositoryId: 8});
    assert.deepEqual(store.containers(project.projectId).map(({businessType, config}) => [businessType, config]),
      [['acceptance', profile.containers?.acceptance ?? {}]]);
    assert.deepEqual(store.instancesByExternalRef(project.projectId, 'issue:' + issue).map(row => row.legacyThreadId), [scope.threadId]);
  });
}
