import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture, git, managedWorktree } from './integration/publication-fixture.mjs';
import { dispatchDeliveryEffect, githubDeliveryEffects } from '../src/control/delivery-effects.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { dispatchOnce, effectBinding, ensureIntent, reconcileByOriginalKey } from '../src/control/separated-gate-executor.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, bindWorktreeScope, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest, requireSinglePrProfile } from '../src/domain/project.mjs';

const ghShim = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
const endpoint = args.find(value => value.startsWith('repos/'));
const state = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
fs.appendFileSync(env.GH_CALLS, JSON.stringify(args) + '\\n');
if (state.listUnavailable && endpoint?.includes('/pulls?')) fail('read temporarily unavailable');
function done(value) { process.stdout.write(JSON.stringify(value)); }
function fail(message, code=1) { process.stderr.write(message); process.exit(code); }
if (args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST') {
  state.posts += 1;
  if (state.rejectPost) {
    fs.writeFileSync(env.GH_FIXTURE, JSON.stringify(state));
    fail('HTTP 422: validation failed');
  }
  state.created = true;
  fs.writeFileSync(env.GH_FIXTURE, JSON.stringify(state));
  if (state.losePostReply) fail('connection closed after the server applied the request');
  done(state.postResponse ?? state.pull);
} else if (endpoint?.includes('/pulls?')) {
  if (args.includes('--paginate') && args.includes('--slurp')) done(state.created ? state.pages : state.beforePages);
  else done(state.beforeCreate);
} else if (endpoint?.startsWith('repos/' + env.TEST_REPO + '/issues/') && Number.isSafeInteger(Number(endpoint.split('/').at(-1)))) {
  if (state.issueUnavailable) fail('connection reset by peer');
  done({ number: Number(endpoint.split('/').at(-1)), state: 'open', title: '受管单工单标题' });
} else if (endpoint?.startsWith('repos/' + env.TEST_REPO + '/pulls/') && Number.isSafeInteger(Number(endpoint.split('/').at(-1))) && Number.isSafeInteger(Number(endpoint.split('/').at(-1))) && Number(endpoint.split('/').at(-1)) > 0) {
  const number = Number(endpoint.split('/').at(-1));
  state.details += 1;
  state.detailReads.push(number);
  const detail = state.detailResponses[Math.min(state.details - 1, state.detailResponses.length - 1)];
  fs.writeFileSync(env.GH_FIXTURE, JSON.stringify(state));
  if (detail.unavailable) fail('read temporarily unavailable');
  done(detail.pull ?? detail);
} else {
  fail('unexpected GitHub endpoint: ' + endpoint, 3);
}
`;

function boundPull(input, sha, pr = 5, changes = {}) {
  const marker = '<!-- xieshu-v2-pilot ' + input.workflowId + ' -->';
  return {
    number: pr,
    state: 'open',
    head: { repo: { full_name: input.repository }, ref: input.branch, sha },
    base: { repo: { full_name: input.repository }, ref: input.baseBranch },
    body: marker,
    ...changes,
  };
}

async function setup(t, {
  pages,
  detailResponses,
  beforeCreate = [],
  beforePages = [[]],
  remoteAtCandidate = true,
  remoteAtPrevious = true,
  candidatePath,
  postResponse,
  losePostReply = true,
  rejectPost = false,
  manage,
} = {}) {
  let managed;
  const fixture = await createPublicationFixture({
    workflowId: 'initial-publish-recovery-test',
    remoteAtCandidate, remoteAtPrevious, candidatePath,
    async configureTransport({ root, bin, env, input, candidateSha, pr }) {
      env.TEST_ACTIVITY_CWD = root;
      const pull = boundPull(input, candidateSha, pr);
      const details = typeof detailResponses === 'function' ? detailResponses(input, candidateSha, pr) : detailResponses ?? [pull];
      await Promise.all([
        writeFile(path.join(bin, 'gh'), ghShim, { mode: 0o755 }),
        writeFile(env.GH_FIXTURE, JSON.stringify({
          pull,
          beforeCreate: typeof beforeCreate === 'function' ? beforeCreate(input, candidateSha, pr) : beforeCreate,
          beforePages: typeof beforePages === 'function' ? beforePages(input, candidateSha, pr) : beforePages,
          pages: typeof pages === 'function' ? pages(input, candidateSha, pr) : (pages ?? [[pull]]),
          detailResponses: details.map(detail => detail === 'candidate' ? pull : detail),
          postResponse: typeof postResponse === 'function' ? postResponse(input, candidateSha, pr) : postResponse ?? pull,
          losePostReply,
          rejectPost,
          created: false,
          posts: 0,
          details: 0,
          detailReads: [],
        })),
        writeFile(env.GH_CALLS, ''),
      ]);
      if (manage) managed = await manage({ root, bin, env, input, candidateSha, pr });
    },
  });
  t.after(fixture.cleanup);
  return manage ? { ...fixture, managed } : fixture;
}

async function publish(fixture) {
  return fixture.invoke('publishCandidate', fixture.input, fixture.candidateSha);
}

async function createWithRecordedNumber(fixture, recordCreatedPr = true) {
  const prepared = await pushInitial(fixture);
  return fixture.invoke('publishCandidate', fixture.input, fixture.candidateSha, null,
    { ...prepared, recordCreatedPr });
}

async function state(fixture) {
  return JSON.parse(await readFile(path.join(fixture.repo, '..', 'responses.json'), 'utf8'));
}

test('PR 创建响应丢失后等待列表出现，再用精确 GET 确认同一绑定', async t => {
  const fixture = await setup(t, { pages: [[]] });
  await assert.rejects(publish(fixture), error => error.type === 'InitialPublicationUncertain');
  assert.equal((await state(fixture)).posts, 1);

  const first = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.deepEqual(first, {
    status: 'pending', repository: fixture.input.repository, baseBranch: fixture.input.baseBranch,
    branch: fixture.input.branch, pr: null, head: null, reason: 'pull-not-visible',
  });

  const storage = await state(fixture);
  storage.pages = [[], [boundPull(fixture.input, fixture.candidateSha, fixture.pr)]];
  await writeFile(path.join(fixture.repo, '..', 'responses.json'), JSON.stringify(storage));
  const confirmed = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.deepEqual(confirmed, {
    status: 'confirmed', repository: fixture.input.repository, baseBranch: fixture.input.baseBranch,
    branch: fixture.input.branch, pr: fixture.pr, head: fixture.candidateSha, remoteHead: fixture.candidateSha,
  });
  assert.equal((await state(fixture)).posts, 1);
  const calls = await fixture.calls();
  assert.equal(calls.github.filter(line => JSON.parse(line).includes('--method')).length, 1);
  assert.ok(calls.github.some(line => JSON.parse(line).includes('--paginate')));
});

test('正常的 PR 创建仍以一次 POST 和精确 GET 完成', async t => {
  const fixture = await setup(t, { losePostReply: false });
  assert.deepEqual(await publish(fixture), { pr: fixture.pr, head: fixture.candidateSha });
  assert.equal((await state(fixture)).posts, 1);
  assert.equal((await state(fixture)).details, 1);
});

test('唯一列表项字段不足时按编号 GET，完整记录可确认', async t => {
  const fixture = await setup(t, { pages: [[{ number: 5 }]] });
  await assert.rejects(publish(fixture), error => error.type === 'InitialPublicationUncertain');
  const result = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.pr, fixture.pr);
  assert.equal((await state(fixture)).details, 1);
});

test('GET 缺少绑定字段时携 PR 编号保持 pending，完整回读后再确认', async t => {
  const fixture = await setup(t, { detailResponses: [{ number: 5, state: 'open' }, 'candidate'] });
  await assert.rejects(publish(fixture), error => error.type === 'InitialPublicationUncertain');
  const first = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.equal(first.status, 'pending');
  assert.equal(first.pr, fixture.pr);
  assert.equal(first.reason, 'pull-evidence-incomplete');

  const next = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.equal(next.status, 'confirmed');
  assert.equal(next.pr, fixture.pr);
  assert.equal((await state(fixture)).posts, 1);
});

test('同源 PR 指向其他目标分支时冲突', async t => {
  const fixture = await setup(t, {
    pages: (input, sha, pr) => [[boundPull(input, sha, pr, {
      base: { repo: { full_name: input.repository }, ref: 'other-base' },
    })]],
  });
  await assert.rejects(publish(fixture), error => error.type === 'InitialPublicationUncertain');
  const result = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.equal(result.status, 'conflict');
  assert.equal(result.reason, 'base-branch-mismatch');
  assert.equal((await state(fixture)).details, 0);
});

test('多个同源 PR 始终是冲突且不会再次 POST', async t => {
  const fixture = await setup(t, {
    pages: (input, sha, pr) => [[
      boundPull(input, sha, pr),
      boundPull(input, 'b'.repeat(40), pr + 1),
    ]],
  });
  await assert.rejects(publish(fixture), error => error.type === 'InitialPublicationUncertain');
  const result = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.equal(result.status, 'conflict');
  assert.equal(result.reason, 'multiple-matching-pulls');
  assert.equal((await state(fixture)).posts, 1);
});

test('关闭的 PR、错误标记和候选 SHA 变化均为冲突', async t => {
  for (const changes of [
    { state: 'closed' },
    { body: '<!-- other workflow -->' },
    { head: { repo: { full_name: 'wug7077-boop/xieshu-v2-pilot' }, ref: 'pilot/publish-recovery-test', sha: 'a'.repeat(40) } },
  ]) {
    const fixture = await setup(t, { pages: [[boundPull({}, 'a'.repeat(40), 5, changes)]] });
    await assert.rejects(publish(fixture), error => error.type === 'InitialPublicationUncertain');
    const result = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
    assert.equal(result.status, 'conflict');
    assert.equal((await state(fixture)).posts, 1);
  }
});

test('满一页的普通预检会停下，恢复列表则完整分页', async t => {
  const filler = (input, sha) => Array.from({ length: 100 }, (_, index) => boundPull(input, sha, index + 1));
  const fixture = await setup(t, { beforeCreate: filler, pages: (input, sha) => [filler(input, sha)] });
  await assert.rejects(publish(fixture), error => error.type !== 'InitialPublicationUncertain');
  assert.equal((await state(fixture)).posts, 0);
  const storage = await state(fixture);
  storage.created = true;
  await writeFile(path.join(fixture.repo, '..', 'responses.json'), JSON.stringify(storage));
  assert.equal((await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha)).status, 'conflict');
});

for (const slice of [false, true]) {
  test(`${slice ? '切片' : '普通'}发布回读保留冲突原因，仅完整匹配的回执可以确认`, async () => {
    const sha = 'a'.repeat(40);
    const previousSha = 'b'.repeat(40);
    const pr = 5;
    for (const [method, boundPr, previousPublication, reason] of [
      ['reconcileInitialPush', null, null, 'remote-head-mismatch'],
      ['reconcileInitialPublication', null, null, 'multiple-matching-pulls'],
      ['confirmCreatedPublication', pr, null, 'base-branch-mismatch'],
      ['reconcilePublication', pr, {pr, sha: previousSha}, 'pr-closed'],
    ]) {
      const push = method === 'reconcileInitialPush';
      const context = {target: {sha, pr: boundPr}, previousPublication};
      const receipt = push ? {head: sha} : {pr, head: sha};
      const read = observed => {
        const github = {[method](_input, candidate, binding) {
          assert.equal(candidate, sha);
          assert.deepEqual(binding, previousPublication ? {pr, previousSha} : boundPr ?? undefined);
          return observed;
        }};
        const effects = githubDeliveryEffects({githubFor: () => github, inputFor: () => ({}), slice});
        return effects[push ? 'push-initial-candidate' : 'publish-candidate'].reconcile('key', context);
      };
      assert.deepEqual(await read({status: 'conflict', reason}), {status: 'rejected', error: {verdict: 'block-for-human', reason}});
      const incomplete = {status: 'confirmed', ...(!push && receipt)};
      assert.deepEqual(await read(incomplete), {status: 'pending'}, method);
      const complete = {...incomplete, remoteHead: sha};
      assert.deepEqual(await read({...complete, status: 'pending'}), {status: 'pending'}, method);
      assert.deepEqual(await read({...complete, remoteHead: previousSha}), {status: 'pending'}, method);
      if (!push) {
        assert.deepEqual(await read({...complete, head: previousSha}), {status: 'pending'}, method);
        assert.deepEqual(await read({...complete, pr: boundPr ? pr + 1 : null}), {status: 'pending'}, method);
      }
      assert.deepEqual(await read(complete), {status: 'applied', receipt}, method);
    }
  });
}

test('建 PR 的 POST 明确返回 HTTP 422 时意图记为失败，按原键重试和核对都不再请求 GitHub', async t => {
  const f = await setup(t, {rejectPost: true});
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const gate = {id: 'publish-candidate', kind: 'side-effect', timing: 'pre-publish', implementationVersion: 'v1', paramsDigest: 'publish'};
  const {repository, branch, baseSha, workflowId} = f.input;
  const context = {instanceId: workflowId, stage: gate.timing, gate, round: 1,
    target: {repository, branch, baseSha, sha: f.candidateSha, pr: null, policyDigest: 'policy'},
    stageOutcomes: {'push-initial-candidate': {receipt: await pushInitial(f)}}};
  const github = {
    publishCandidate: t.mock.fn((...args) => f.invoke('publishCandidate', ...args)),
    reconcileInitialPublication: (...args) => f.invoke('reconcileInitialPublication', ...args),
  };
  const effect = githubDeliveryEffects({githubFor: () => github, inputFor: () => f.input})[gate.id];
  const provider = {...gate, provider: gate.id, reconcile: effect.reconcile,
    dispatch: (key, ctx) => dispatchDeliveryEffect(effect, key, ctx)};
  const {operationKey} = ensureIntent(store, effectBinding(context, provider));
  const dispatch = () => dispatchOnce(store, operationKey, provider, context);
  const outcome = await dispatch();
  await assert.rejects(github.publishCandidate.mock.calls[0].result, {type: 'GitHubWriteRejected', message: /HTTP 422/});
  assert.equal(outcome.verdict, 'block-for-human');
  assert.match(outcome.reason, /HTTP 422/);
  const intent = store.gateIntent(operationKey);
  assert.equal(intent.state, 'failed');
  assert.deepEqual(intent.error, {verdict: outcome.verdict, reason: outcome.reason});
  const calls = await f.calls();
  assert.equal((await state(f)).posts, 1);
  assert.deepEqual(await dispatch(), outcome);
  assert.deepEqual(await reconcileByOriginalKey(store, operationKey, provider, context), outcome);
  assert.deepEqual(await f.calls(), calls);
});

test('写入前发现同源 PR 使用其他 base 时不创建第二个', async t => {
  const fixture = await setup(t, {
    beforeCreate: (input, sha, pr) => [boundPull(input, sha, pr, {
      base: { repo: { full_name: input.repository }, ref: 'other-base' },
    })],
  });
  await assert.rejects(publish(fixture), error => error.type !== 'InitialPublicationUncertain');
  assert.equal((await state(fixture)).posts, 0);
});

test('POST 未返回 JSON 编号但服务端已创建时可按唯一 PR 列表恢复', async t => {
  const fixture = await setup(t, { losePostReply: false, postResponse: { message: 'created without representation' } });
  await assert.rejects(publish(fixture), error => error.type === 'InitialPublicationUncertain');
  const result = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.pr, fixture.pr);
  assert.equal((await state(fixture)).posts, 1);
});

test('POST 已给出 PR 编号但精确 GET 不可用时保留该编号并转人工', async t => {
  const fixture = await setup(t, {
    losePostReply: false,
    detailResponses: [{ unavailable: true }],
  });
  await assert.rejects(publish(fixture), error =>
    error.type !== 'InitialPublicationUncertain' && error.message.includes('#5'),
  );
  assert.equal((await state(fixture)).posts, 1);
});

test('PR 详情仍显示原 SHA 时，独立回读远端 ref 能识别分支已移动或删除', async t => {
  const f = await setup(t);
  await assert.rejects(publish(f), error => error.type === 'InitialPublicationUncertain');
  const remote = path.join(f.repo, '..', 'remote.git');
  const ref = 'refs/heads/' + f.input.branch;
  await git(remote, 'update-ref', ref, f.input.baseSha);
  const moved = await f.invoke('reconcileInitialPublication', f.input, f.candidateSha);
  assert.equal(moved.status, 'conflict');
  assert.equal(moved.pr, f.pr);
  assert.equal(moved.head, f.candidateSha);
  assert.equal(moved.remoteHead, f.input.baseSha);
  assert.equal(moved.reason, 'remote-head-mismatch');
  await git(remote, 'update-ref', '-d', ref);
  const missing = await f.invoke('reconcileInitialPublication', f.input, f.candidateSha);
  assert.equal(missing.reason, 'branch-missing');
  assert.equal(missing.status, 'conflict');
  assert.equal((await state(f)).posts, 1);
});

test('Git 读取不可用则保留已见 PR，原工作树移走后仍可只读确认', async t => {
  const f = await setup(t);
  await assert.rejects(publish(f), error => error.type === 'InitialPublicationUncertain');
  const remote = path.join(f.repo, '..', 'remote.git');
  await rename(remote, remote + '.offline');
  await rename(f.repo, f.repo + '.offline');
  const waiting = await f.invoke('reconcileInitialPublication', f.input, f.candidateSha);
  assert.equal(waiting.status, 'pending');
  assert.equal(waiting.reason, 'remote-read-unavailable');
  assert.equal(waiting.pr, f.pr);
  await rename(remote + '.offline', remote);
  const confirmed = await f.invoke('reconcileInitialPublication', f.input, f.candidateSha);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.remoteHead, f.candidateSha);
  assert.equal(confirmed.pr, f.pr);
});

function pushInitial(f) {
  return f.invoke('pushInitialCandidate', f.input, f.candidateSha);
}

function createPrepared(f, prepared = { head: f.candidateSha }) {
  return f.invoke('publishCandidate', f.input, f.candidateSha, null, prepared);
}

function observePush(f, input = f.input) {
  return f.invoke('reconcileInitialPush', input, f.candidateSha);
}

test('首次推送只建远端 ref，准备建 PR 重验同一 ref 且仅发送一次 POST', async t => {
  const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
  const prepared = await pushInitial(f);
  assert.deepEqual(prepared, { head: f.candidateSha, observedPr: null });
  assert.equal((await state(f)).posts, 0);
  assert.deepEqual(await observePush(f), {
    status: 'confirmed', repository: f.input.repository, baseBranch: f.input.baseBranch,
    branch: f.input.branch, remoteHead: f.candidateSha,
  });
  const before = await f.calls();
  assert.equal(before.git.length, 1);
  assert.deepEqual(await createPrepared(f, prepared), { pr: f.pr, head: f.candidateSha });
  assert.equal((await state(f)).posts, 1);
  const after = await f.calls();
  assert.deepEqual(after.git, before.git);
  const listings = after.github.map(JSON.parse).filter(args => args.some(arg => arg.includes('/pulls?')));
  assert.equal(listings.length, 2);
  for (const args of listings) {
    assert.ok(args.includes('--paginate') && args.includes('--slurp'));
    const query = new URLSearchParams(args.find(arg => arg.includes('/pulls?')).split('?')[1]);
    assert.equal(query.get('head'), f.input.repository.split('/')[0] + ':' + f.input.branch);
    assert.equal(query.get('state'), 'all');
    assert.equal(query.has('base'), false);
  }
});

test('推送前发现分支被抢占时保留远端，经普通 Git 错误和只读核对得到冲突', async t => {
  const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false });
  const bin = path.join(f.repo, '..', 'bin');
  const shim = path.join(bin, 'git');
  await rename(shim, shim + '-fixture');
  // Simulate another writer atomically creating this ref between ls-remote and push.
  await writeFile(shim, `#!/bin/sh
if [ "$1" = "push" ]; then
  "$REAL_GIT" -C "$FIXTURE_BARE_REPO" update-ref "refs/heads/$PILOT_BRANCH" refs/heads/main || exit 1
fi
exec "$0-fixture" "$@"
`, { mode: 0o755 });
  await assert.rejects(pushInitial(f), error => error.type === 'InitialPushUncertain');
  const read = await observePush(f);
  assert.equal(read.status, 'conflict');
  assert.equal(read.reason, 'remote-head-mismatch');
  assert.equal(read.remoteHead, f.input.baseSha);
  assert.equal((await state(f)).posts, 0);
});

test('写入前读不到同源 PR 或远端分支时标明读取受阻：远端零写入，恢复后只推送一次', async t => {
  const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false,
    manage: async ({ root, env }) => {
      env.HOLD_INITIAL_REF_READ = path.join(root, 'hold-ref-read');
      return env.HOLD_INITIAL_REF_READ;
    } });
  const responses = path.join(f.repo, '..', 'responses.json');
  const listing = unavailable => writeFile(responses, JSON.stringify({ ...JSON.parse(readFileSync(responses, 'utf8')), listUnavailable: unavailable }));
  await listing(true);
  await assert.rejects(pushInitial(f), error => error.type === 'InitialReadUnavailable');
  assert.deepEqual((await f.calls()).git, [], '读不到同源 PR 时不推送');
  await listing(false);
  await writeFile(f.managed, '');
  await assert.rejects(pushInitial(f), error => error.type === 'InitialReadUnavailable');
  assert.deepEqual((await f.calls()).git, [], '读不到远端分支时不推送');
  await rm(f.managed);
  assert.deepEqual(await pushInitial(f), { head: f.candidateSha, observedPr: null });
  assert.deepEqual((await f.calls()).git, ['push ' + f.candidateSha + ':refs/heads/' + f.input.branch], '恢复后只推送一次');
  assert.equal((await state(f)).posts, 0);
});

test('写入前连目标分支都读不到也标明读取受阻：远端零写入，恢复后只推送一次', async t => {
  const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false,
    manage: async ({ root, env }) => {
      env.HOLD_INITIAL_FETCH = path.join(root, 'hold-fetch');
      return env.HOLD_INITIAL_FETCH;
    } });
  await writeFile(f.managed, '');
  await assert.rejects(pushInitial(f), error => error.type === 'InitialReadUnavailable');
  assert.deepEqual((await f.calls()).git, [], '读不到目标分支时不推送');
  await rm(f.managed);
  assert.deepEqual(await pushInitial(f), { head: f.candidateSha, observedPr: null });
  assert.deepEqual((await f.calls()).git, ['push ' + f.candidateSha + ':refs/heads/' + f.input.branch], '恢复后只推送一次');
  assert.equal((await state(f)).posts, 0);
});

test('首次推送核对独立于工作树，缺失或读取失败保持待核对，绑定不符拒绝', async t => {
  const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false });
  const remote = path.join(f.repo, '..', 'remote.git');
  await rename(f.repo, f.repo + '.offline');
  assert.deepEqual(await observePush(f), {
    status: 'pending', repository: f.input.repository, baseBranch: f.input.baseBranch,
    branch: f.input.branch, remoteHead: null, reason: 'branch-missing',
  });
  await rename(remote, remote + '.offline');
  const waiting = await observePush(f);
  assert.equal(waiting.status, 'pending');
  assert.equal(waiting.reason, 'remote-read-unavailable');
  const conflict = await observePush(f, { ...f.input, workflowId: 'another-workflow' });
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.reason, 'binding-or-scope');
  const calls = await f.calls();
  assert.deepEqual([calls.git, calls.github], [[], []]);
});

test('两阶段之间远端移动、删除或不可读时禁止补推和建 PR', async t => {
  const f = await setup(t);
  const prepared = await pushInitial(f);
  const remote = path.join(f.repo, '..', 'remote.git');
  const ref = 'refs/heads/' + f.input.branch;
  await git(remote, 'update-ref', ref, f.input.baseSha);
  await assert.rejects(createPrepared(f, prepared), /远端分支与候选不符/);
  await git(remote, 'update-ref', '-d', ref);
  await assert.rejects(createPrepared(f, prepared), /远端分支与候选不符/);
  await rename(remote, remote + '.offline');
  await assert.rejects(createPrepared(f, prepared), { type: 'InitialReadUnavailable' });
  assert.deepEqual((await f.calls()).git, []);
  assert.equal((await state(f)).posts, 0);
});

test('建 PR 前工单、列表或分支读取断连，沿同一候选重试只创建一次', async t => {
  for (const prepared of [true, false]) {
    await t.test(prepared ? '分阶段发布' : '普通发布', async t => {
      const f = await setup(t, {
        remoteAtCandidate: prepared, remoteAtPrevious: false, losePostReply: false,
        manage: async ({ root, env }) => {
          env.HOLD_INITIAL_REF_READ = path.join(root, 'hold-ref-read');
          return env.HOLD_INITIAL_REF_READ;
        },
      });
      const input = { ...f.input, issue: 173 };
      const dispatch = () => prepared
        ? f.invoke('publishCandidate', input, f.candidateSha, null, { head: f.candidateSha, recordCreatedPr: true })
        : f.invoke('publishCandidate', input, f.candidateSha);
      const responses = path.join(f.repo, '..', 'responses.json');
      const storage = await state(f);

      for (const endpoint of ['issue', 'list', 'ref']) {
        await writeFile(responses, JSON.stringify({
          ...storage, issueUnavailable: endpoint === 'issue', listUnavailable: endpoint === 'list',
        }));
        if (endpoint === 'ref') await writeFile(f.managed, '');
        await assert.rejects(dispatch(), { type: 'InitialReadUnavailable' }, endpoint);
        assert.equal((await state(f)).posts, 0);
        assert.deepEqual((await f.calls()).git, []);
      }

      await rm(f.managed);
      assert.deepEqual(await dispatch(), prepared ? { status: 'created', pr: f.pr } : { pr: f.pr, head: f.candidateSha });
      assert.equal((await state(f)).posts, 1);
      assert.equal((await f.calls()).git.length, prepared ? 0 : 1);
    });
  }
});

test('回读已有 PR 断连后复用原编号，零写入', async t => {
  for (const prepared of [true, false]) {
    const f = await setup(t, {
      beforePages: (input, sha, pr) => [[boundPull(input, sha, pr)]],
      beforeCreate: (input, sha, pr) => [boundPull(input, sha, pr)],
      detailResponses: [{ unavailable: true }, 'candidate'],
    });
    const dispatch = () => prepared
      ? createPrepared(f, { head: f.candidateSha, observedPr: f.pr })
      : publish(f);
    await assert.rejects(dispatch(), { type: 'InitialReadUnavailable' });
    assert.deepEqual(await dispatch(), { pr: f.pr, head: f.candidateSha });
    assert.equal((await state(f)).posts, 0);
    assert.deepEqual((await f.calls()).git, []);
  }
});

test('建 PR 前保留敏感路径门禁的不可重试拒绝', async t => {
  const f = await setup(t, {
    candidatePath: 'private.mjs',
    manage: async ({ env, input }) => {
      const issue = 173;
      const workflowId = issueTaskId(input.repository, issue);
      const branch = 'xieshu/' + workflowId;
      const profile = requireSinglePrProfile({ repository: input.repository, baseBranch: input.baseBranch,
        workflow: 'pilot.yml', job: 'candidate-test', allowedPaths: ['sum.mjs'] });
      const policy = bindPathPolicy(input.repository, workflowId,
        parsePathPolicy(input.repository, { rules: [{ id: 'project.private', path: 'private.mjs' }] }));
      await git(env.PILOT_WORKTREE, 'branch', '-m', branch);
      env.PILOT_WORKFLOW_ID = workflowId;
      env.PILOT_BRANCH = branch;
      env.XIESHU_PROJECT_SNAPSHOT = JSON.stringify(profile);
      env.XIESHU_MANAGED_PROJECT = JSON.stringify({ pathPolicy: policy });
      return { ...input, issue, workflowId, branch, profileDigest: projectDigest(profile), pathPolicyDigest: policy.digest };
    },
  });
  for (const prepared of [undefined, { head: f.candidateSha }]) {
    const args = prepared ? [null, prepared] : [];
    await assert.rejects(f.invoke('publishCandidate', f.managed, f.candidateSha, ...args), error =>
      error.type === 'SensitivePathsBlocked' && error.nonRetryable &&
      error.details?.[0]?.violations.some(({ path }) => path === 'private.mjs'));
  }
  assert.equal((await state(f)).posts, 0);
  assert.deepEqual((await f.calls()).git, []);
});

test('准备建 PR 时重新核对本地 HEAD、允许路径和绑定候选', async t => {
  const f = await setup(t);
  await assert.rejects(createPrepared(f, { head: f.input.baseSha }), { type: 'Error', message: /首次推送记录/ });
  const prepared = await pushInitial(f);
  await git(f.repo, 'checkout', '-B', f.input.branch, f.previousSha);
  await assert.rejects(createPrepared(f, prepared), /工作树候选已经变化/);
  assert.deepEqual((await f.calls()).git, []);
  assert.equal((await state(f)).posts, 0);

  const outside = await setup(t, { candidatePath: 'outside.mjs' });
  await assert.rejects(createPrepared(outside), /allowlist/);
  await assert.rejects(pushInitial(outside), /allowlist/);
  assert.deepEqual((await outside.calls()).git, []);
  assert.equal((await state(outside)).posts, 0);
});

test('slice repair preflight requires the pinned Floor and rejects private paths even when reverted', async t => {
  const f = await setup(t);
  const allowedPaths = ['src/foo/', 'sum.mjs'];
  const project = requireSinglePrProfile({repository: f.input.repository, baseBranch: f.input.baseBranch,
    workflow: 'pilot.yml', job: 'candidate-test', allowedPaths});
  const sourceWorkflowId = 'original-slices';
  const input = {...f.input, profileDigest: projectDigest(project),
    sliceDelivery: {mode: 'split', sourceWorkflowId, slices: [{id: 'A', sha: f.candidateSha}]}};
  const binding = {project, allowedPaths, workflowId: input.workflowId,
    workspaceIdentity: input.workspaceIdentity, sessionId: input.sessionId, branch: input.branch,
    candidateSha: f.candidateSha, worktreePath: f.repo};
  const slicePathPolicy = bindWorktreeScope(input.repository, sourceWorkflowId + '/A', allowedPaths,
    {deny: ['src/foo/private/'], allow: allowedPaths});
  await mkdir(path.join(f.repo, 'src/foo/private'), {recursive: true});
  await writeFile(path.join(f.repo, 'src/foo/ok.mjs'), 'export const ok = true;\n');
  await writeFile(path.join(f.repo, 'src/foo/private/secret.mjs'), 'export const secret = true;\n');
  await git(f.repo, 'add', '--', 'src/foo');
  await git(f.repo, 'commit', '-m', 'repair with denied descendant');
  await git(f.repo, 'rm', '--', 'src/foo/private/secret.mjs');
  await git(f.repo, 'commit', '-m', 'revert denied descendant');
  const repair = await git(f.repo, 'rev-parse', 'HEAD');
  await assert.rejects(f.invoke('verifyLocalRepair', input, binding, repair, f.candidateSha), /无法核对原切片路径 Floor/);
  await assert.rejects(f.invoke('verifyLocalRepair', input, {...binding, slicePathPolicy}, repair, f.candidateSha),
    /原切片的路径 Floor.*src\/foo\/private\/secret/);
  await git(f.repo, 'reset', '--hard', f.candidateSha);
  await mkdir(path.join(f.repo, 'src/foo'), {recursive: true});
  await writeFile(path.join(f.repo, 'src/foo/ok.mjs'), 'export const ok = true;\n');
  await git(f.repo, 'add', '--', 'src/foo');
  await git(f.repo, 'commit', '-m', 'repair within the original scope');
  await f.invoke('verifyLocalRepair', input, {...binding, slicePathPolicy}, await git(f.repo, 'rev-parse', 'HEAD'), f.candidateSha);
  assert.deepEqual((await f.calls()).git, []);
});

test('strict publication uses Git tree paths for directory prefixes and symlink entries', async t => {
  const f = await setup(t, {remoteAtCandidate: false, remoteAtPrevious: false, manage: async ({env, input}) => {
    const issue = 173;
    const workflowId = issueTaskId(input.repository, issue);
    const branch = 'xieshu/' + workflowId;
    const paths = ['sum.mjs', 'src/foo/'];
    const profile = requireSinglePrProfile({repository: input.repository, baseBranch: input.baseBranch,
      workflow: 'pilot.yml', job: 'candidate-test', allowedPaths: paths});
    const policy = bindPathPolicy(input.repository, workflowId, parsePathPolicy(input.repository, {rules: []}),
      {mode: 'strict', paths});
    await git(env.PILOT_WORKTREE, 'branch', '-m', branch);
    env.PILOT_WORKFLOW_ID = workflowId;
    env.PILOT_BRANCH = branch;
    env.XIESHU_PROJECT_SNAPSHOT = JSON.stringify(profile);
    env.XIESHU_MANAGED_PROJECT = JSON.stringify({pathPolicy: policy});
    return {...input, issue, workflowId, branch, profileDigest: projectDigest(profile), pathPolicyDigest: policy.digest};
  }});
  await mkdir(path.join(f.repo, 'src/foo'), {recursive: true});
  await mkdir(path.join(f.repo, 'src/foobar'));
  await symlink('../foobar', path.join(f.repo, 'src/foo/link'));
  await writeFile(path.join(f.repo, 'src/foo/new.test.mjs'), 'test content\n');
  await writeFile(path.join(f.repo, 'src/foobar/private'), 'outside the prefix\n');
  await git(f.repo, 'add', '--', 'src/foo', 'src/foo/../foobar/private');
  await git(f.repo, 'commit', '-m', 'contains a sibling path');
  const outside = await git(f.repo, 'rev-parse', 'HEAD');
  await assert.rejects(f.invoke('pushInitialCandidate', f.managed, outside), /超出开工时固定的路径白名单/);
  assert.deepEqual((await f.calls()).git, []);

  await git(f.repo, 'rm', '--', 'src/foobar/private');
  await git(f.repo, 'commit', '--amend', '--no-edit');
  const inside = await git(f.repo, 'rev-parse', 'HEAD');
  assert.deepEqual(await f.invoke('pushInitialCandidate', f.managed, inside), {head: inside, observedPr: null});
});

test('已有唯一绑定 PR 由列表和精确 GET 复用，两阶段都不写入', async t => {
  const f = await setup(t, { beforePages: (input, sha, pr) => [[], [boundPull(input, sha, pr)]] });
  const prepared = await pushInitial(f);
  assert.deepEqual(prepared, { head: f.candidateSha, observedPr: f.pr });
  assert.deepEqual(await createPrepared(f, prepared), { pr: f.pr, head: f.candidateSha });
  assert.equal((await state(f)).details, 2);
  assert.deepEqual((await f.calls()).git, []);
  assert.equal((await state(f)).posts, 0);
});

test('同源 PR 读回不完整、矛盾或先前所见编号已消失时拒绝写入', async t => {
  const f = await setup(t);
  const storagePath = path.join(f.repo, '..', 'responses.json');
  const storage = await state(f);
  const pull = boundPull(f.input, f.candidateSha, f.pr);
  for (const [beforePages, observedPr] of [
    [[], null], [null, null], [[[]], f.pr],
    [[[], [pull]], f.pr + 1],
    [[[pull], [pull]], null],
    [[[], [{ ...pull, state: 'closed' }]], null],
    [[[], [{ ...pull, base: { ...pull.base, ref: 'another-base' } }]], null],
    [[[], [{ ...pull, head: { ...pull.head, sha: f.previousSha } }]], null],
  ]) {
    await writeFile(storagePath, JSON.stringify({ ...storage, beforePages }));
    await assert.rejects(createPrepared(f, { head: f.candidateSha, observedPr }),
      error => error.type !== 'InitialPublicationUncertain');
    if (observedPr === null) {
      await assert.rejects(pushInitial(f), error => error.type !== 'InitialPushUncertain');
    }
    assert.deepEqual((await f.calls()).git, []);
    assert.equal((await state(f)).posts, 0);
  }
});

test('独立建 PR 写入丢回执沿用建 PR 核对，恢复不补推', async t => {
  const f = await setup(t);
  await assert.rejects(createPrepared(f), error => error.type === 'InitialPublicationUncertain');
  const result = await f.invoke('reconcileInitialPublication', f.input, f.candidateSha);
  assert.equal(result.status, 'confirmed');
  assert.deepEqual((await f.calls()).git, []);
  assert.equal((await state(f)).posts, 1);
});


test('建 PR 已返回编号时先持久化编号，不依赖详情 GET 或列表回读', async t => {
  const f = await setup(t, { remoteAtCandidate: true, losePostReply: false });
  await pushInitial(f);
  const before = await f.calls();
  const created = await f.invoke('publishCandidate', f.input, f.candidateSha, null,
    { head: f.candidateSha, recordCreatedPr: true });
  assert.deepEqual(created, { status: 'created', pr: f.pr });
  assert.equal((await state(f)).posts, 1);
  assert.equal((await state(f)).details, 0);
  const after = await f.calls();
  const newCalls = after.github.slice(before.github.length).map(JSON.parse);
  assert.equal(newCalls.filter(args => args.includes('--method') && args.includes('POST')).length, 1);
  assert.equal(newCalls.some(args => args.some(arg => arg.includes('/pulls?'))), true);
  assert.equal(newCalls.some(args => args.some(arg => arg.startsWith('repos/') && arg.includes('/pulls/') && !arg.includes('/pulls?'))), false);
});

test('建 PR 回执给出不同编号后，只读核对固定到该编号', async t => {
  const f = await setup(t, {
    remoteAtCandidate: true, losePostReply: false,
    postResponse: (_input, _sha, pr) => ({ number: pr + 2 }),
    detailResponses: (input, sha, pr) => [boundPull(input, sha, pr + 2)],
  });
  await pushInitial(f);
  const created = await f.invoke('publishCandidate', f.input, f.candidateSha, null,
    { head: f.candidateSha, recordCreatedPr: true });
  assert.deepEqual(created, { status: 'created', pr: f.pr + 2 });
  const before = await f.calls();
  const confirmed = await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, created.pr);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.pr, f.pr + 2);
  assert.equal(confirmed.head, f.candidateSha);
  assert.equal(confirmed.remoteHead, f.candidateSha);
  const after = await f.calls();
  const api = after.github.slice(before.github.length).map(JSON.parse);
  assert.deepEqual(api.map(args => args.find(arg => arg.startsWith('repos/'))), [
    'repos/' + f.input.repository + '/pulls/' + (f.pr + 2),
  ]);
  assert.equal(api.some(args => args.includes('--method')), false);
  assert.equal(api.some(args => args.some(arg => arg.includes('/pulls?'))), false);
  assert.equal((await state(f)).posts, 1);
});

test('指定 PR 返回另一个号码、旧候选或错误工作流标记时转冲突', async t => {
  for (const [label, detail] of [
    ['number', (_input, _sha, pr, f) => boundPull(f.input, f.candidateSha, pr - 1)],
    ['head', (input, _sha, pr) => boundPull(input, 'c'.repeat(40), pr)],
    ['marker', (input, sha, pr) => boundPull(input, sha, pr, { body: '<!-- xieshu-v2-pilot other-workflow -->' })],
  ]) {
    await t.test(label, async t => {
      const f = await setup(t, { remoteAtCandidate: true, losePostReply: false });
      const requestedPr = f.pr + 3;
      const statePath = path.join(f.repo, '..', 'responses.json');
      const saved = await state(f);
      const pull = detail(f.input, f.candidateSha, requestedPr, f);
      saved.pull = boundPull(f.input, f.candidateSha, f.pr);
      saved.detailResponses = [pull];
      await writeFile(statePath, JSON.stringify(saved));
      const before = await f.calls();
      const result = await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, requestedPr);
      assert.equal(result.status, 'conflict');
      assert.equal(result.pr, requestedPr);
      assert.notEqual(result.reason, undefined);
      const after = await f.calls();
      const api = after.github.slice(before.github.length).map(JSON.parse);
      assert.deepEqual(api.map(args => args.find(arg => arg.startsWith('repos/'))), [
        'repos/' + f.input.repository + '/pulls/' + requestedPr,
      ]);
      assert.equal(api.some(args => args.includes('--method')), false);
      assert.equal(api.some(args => args.some(arg => arg.includes('/pulls?'))), false);
    });
  }
});

test('指定 PR 暂时不可读或证据不完整时保留编号，远端缺失、变化或离线按证据判断', async t => {
  const f = await setup(t, {
    remoteAtCandidate: true, losePostReply: false,
    detailResponses: [{ unavailable: true }, { number: 5, state: 'open' }, 'candidate'],
  });
  const unavailable = await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, f.pr);
  assert.deepEqual([unavailable.status, unavailable.pr, unavailable.remoteHead], ['pending', f.pr, f.candidateSha]);
  assert.equal(unavailable.reason, 'pull-read-unavailable');
  const incomplete = await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, f.pr);
  assert.deepEqual([incomplete.status, incomplete.pr, incomplete.remoteHead], ['pending', f.pr, f.candidateSha]);
  assert.equal(incomplete.reason, 'pull-evidence-incomplete');
  assert.equal((await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, 0)).status, 'conflict');

  const remote = path.join(f.repo, '..', 'remote.git');
  const responsesPath = path.join(f.repo, '..', 'responses.json');
  const storage = await state(f);
  storage.detailResponses = [{ number: f.pr, state: 'open' }];
  await writeFile(responsesPath, JSON.stringify(storage));
  await git(remote, 'update-ref', 'refs/heads/' + f.input.branch, f.previousSha);
  const moved = await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, f.pr);
  assert.deepEqual([moved.status, moved.remoteHead], ['conflict', f.previousSha]);
  await git(remote, 'update-ref', '-d', 'refs/heads/' + f.input.branch);
  const missing = await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, f.pr);
  assert.deepEqual([missing.status, missing.remoteHead], ['conflict', null]);
  const latest = await state(f);
  latest.detailResponses = [boundPull(f.input, f.candidateSha, f.pr)];
  await writeFile(responsesPath, JSON.stringify(latest));
  await rename(remote, remote + '.offline');
  const offline = await f.invoke('confirmCreatedPublication', f.input, f.candidateSha, f.pr);
  assert.equal(offline.status, 'pending');
  assert.equal(offline.reason, 'remote-read-unavailable');
  assert.equal(offline.pr, f.pr);
});

test('受管任务树的首次推送凭令牌放行；令牌缺失时推送被拒且远端零写入，重新安装只补令牌', async t => {
  const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false, manage: managedWorktree });
  const ref = 'refs/heads/' + f.input.branch;
  // 夹具只记录推送的最后一个参数，即候选的 SHA:ref。
  const refspec = f.candidateSha + ':' + ref;
  await rm(f.managed.token);
  await assert.rejects(pushInitial(f), error => error.type === 'InitialPushUncertain');
  assert.equal(await f.remoteHead().catch(() => null), null);
  assert.deepEqual((await f.calls()).git, ['push ' + refspec]);
  // 重新安装只补缺失的令牌：源仓公共目录恢复一套自包含钩子，其余文件原样保留。
  const refill = await f.managed.mount();
  assert.equal(refill.status, 'pass');
  assert.equal(refill.token, true);
  assert.equal(refill.installation.current, true);
  assert.equal((await stat(f.managed.token)).mode & 0o777, 0o600);
  assert.deepEqual(await pushInitial(f), { head: f.candidateSha, observedPr: null });
  assert.equal(await f.remoteHead(), f.candidateSha);
  assert.deepEqual((await f.calls()).git, ['push ' + refspec, 'push ' + refspec]);
});

async function advanceRemoteMain(fixture, filename = 'upstream.txt', body = 'upstream\n') {
  const remote = path.join(fixture.repo, '..', 'remote.git');
  const peer = path.join(fixture.repo, '..', 'peer-' + Math.random().toString(36).slice(2, 8));
  await git(path.dirname(peer), 'clone', remote, peer);
  await git(peer, 'config', 'user.name', 'Upstream');
  await git(peer, 'config', 'user.email', 'upstream@example.invalid');
  await git(peer, 'checkout', 'main');
  await writeFile(path.join(peer, filename), body);
  await git(peer, 'add', filename);
  await git(peer, 'commit', '-m', 'advance main ' + filename);
  const newMain = await git(peer, 'rev-parse', 'HEAD');
  await git(peer, 'push', 'origin', 'main');
  return { newMain, peer };
}

test('受管单工单首次推送前主线快进且远端零写入时返回 BaseBranchDiverged，同步后可推送一次', async t => {
  const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
  const issueInput = { ...f.input, issue: 173 };
  const { newMain } = await advanceRemoteMain(f, 'main-move.txt', 'moved\n');

  await assert.rejects(f.invoke('publishCandidate', issueInput, f.candidateSha, null, { head: f.candidateSha }),
    { type: 'Error', message: /候选不属于已绑定的基线/ });
  await assert.rejects(
    f.invoke('pushInitialCandidate', issueInput, f.candidateSha),
    error => error.type === 'BaseBranchDiverged' &&
      error.details?.[0]?.sha === f.candidateSha &&
      error.details?.[0]?.baseSha === f.input.baseSha &&
      error.details?.[0]?.remoteBaseSha === newMain &&
      error.details?.[0]?.baseBranch === 'main'
  );
  assert.equal(await f.remoteHead().catch(() => null), null);
  assert.deepEqual((await f.calls()).git, []);
  assert.equal((await state(f)).posts, 0);

  // 原工作树同步最新 main 后生成新候选 H1，再次推送成功且远端只写一次。
  await git(f.repo, 'fetch', path.join(f.repo, '..', 'remote.git'), 'refs/heads/main');
  await git(f.repo, 'merge', '--no-edit', 'FETCH_HEAD');
  const syncedSha = await git(f.repo, 'rev-parse', 'HEAD');
  assert.deepEqual(await f.invoke('pushInitialCandidate', issueInput, syncedSha), { head: syncedSha, observedPr: null });
  assert.equal(await f.remoteHead(), syncedSha);
  assert.equal((await f.calls()).git.length, 1);
});

test('主线前移时若远端已有分支、已有同源 PR、列表读取失败、目标历史改写或非单工单，均不返回 BaseBranchDiverged', async t => {
  await t.test('目标分支历史改写（B0 非 B1 祖先）转人工核对', async t => {
    const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
    const remote = path.join(f.repo, '..', 'remote.git');
    const peer = path.join(f.repo, '..', 'peer-rewrite');
    await git(path.dirname(peer), 'clone', remote, peer);
    await git(peer, 'config', 'user.name', 'Rewriter');
    await git(peer, 'config', 'user.email', 'rewriter@example.invalid');
    await git(peer, 'checkout', '--orphan', 'rewritten');
    await writeFile(path.join(peer, 'rewritten.txt'), 'new root\n');
    await git(peer, 'add', 'rewritten.txt');
    await git(peer, 'commit', '-m', 'rewritten history');
    await git(peer, 'push', '--force', 'origin', 'HEAD:refs/heads/main');

    await assert.rejects(
      f.invoke('pushInitialCandidate', { ...f.input, issue: 173 }, f.candidateSha),
      error => error.type !== 'BaseBranchDiverged' && error.type !== 'InitialReadUnavailable'
    );
    assert.deepEqual((await f.calls()).git, []);
  });

  await t.test('远端候选分支已存在时拒绝换候选恢复', async t => {
    const f = await setup(t, { remoteAtPrevious: true, remoteAtCandidate: false, losePostReply: false });
    await advanceRemoteMain(f, 'remote-exists.txt', 'x\n');
    await assert.rejects(
      f.invoke('pushInitialCandidate', { ...f.input, issue: 173 }, f.candidateSha),
      error => error.type !== 'BaseBranchDiverged' && error.type !== 'InitialReadUnavailable'
    );
    assert.deepEqual((await f.calls()).git, []);
  });

  await t.test('远端已有同源 PR 时拒绝换候选恢复', async t => {
    const f = await setup(t, {
      remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false,
      beforePages: (input, sha, pr) => [[boundPull(input, sha, pr)]],
    });
    await advanceRemoteMain(f, 'pr-exists.txt', 'x\n');
    await assert.rejects(
      f.invoke('pushInitialCandidate', { ...f.input, issue: 173 }, f.candidateSha),
      error => error.type !== 'BaseBranchDiverged' && error.type !== 'InitialReadUnavailable'
    );
    assert.deepEqual((await f.calls()).git, []);
  });

  await t.test('同源 PR 列表读取失败时归为 InitialReadUnavailable 而非 BaseBranchDiverged', async t => {
    const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
    await advanceRemoteMain(f, 'list-fail.txt', 'x\n');
    const storage = await state(f);
    storage.listUnavailable = true;
    await writeFile(path.join(f.repo, '..', 'responses.json'), JSON.stringify(storage));

    await assert.rejects(
      f.invoke('pushInitialCandidate', { ...f.input, issue: 173 }, f.candidateSha),
      error => error.type === 'InitialReadUnavailable'
    );
    assert.deepEqual((await f.calls()).git, []);
  });

  await t.test('无 Issue 的独立任务与双切片不返回 BaseBranchDiverged', async t => {
    const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
    await advanceRemoteMain(f, 'no-issue.txt', 'x\n');
    await assert.rejects(
      f.invoke('pushInitialCandidate', f.input, f.candidateSha),
      error => error.type !== 'BaseBranchDiverged' && error.type !== 'InitialReadUnavailable'
    );
    await assert.rejects(
      f.invoke('pushInitialCandidate', { ...f.input, issue: 173, sliceDelivery: { mode: 'split' } }, f.candidateSha),
      error => error.type !== 'BaseBranchDiverged' && error.type !== 'InitialReadUnavailable'
    );
    assert.deepEqual((await f.calls()).git, []);
  });

  await t.test('首次推送成功后、建 PR 前主线前移走既有核对，不返回 BaseBranchDiverged', async t => {
    const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
    const issueInput = { ...f.input, issue: 173 };
    const prepared = await f.invoke('pushInitialCandidate', issueInput, f.candidateSha);
    assert.equal(prepared.head, f.candidateSha);
    assert.equal(await f.remoteHead(), f.candidateSha);

    await advanceRemoteMain(f, 'after-push.txt', 'x\n');
    await assert.rejects(
      f.invoke('publishCandidate', issueInput, f.candidateSha, null, { ...prepared, recordCreatedPr: true }),
      error => error.type !== 'BaseBranchDiverged' && error.type !== 'InitialReadUnavailable'
    );
    assert.equal((await state(f)).posts, 0);
    assert.equal(await f.remoteHead(), f.candidateSha);
  });

  await t.test('审查前只读预检 checkPreReviewBaseDrift 在零远端写入前移时返回 drifted=true，同步后返回最新 remoteBaseSha', async t => {
    const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
    const issueInput = { ...f.input, issue: 173 };
    const before = await f.invoke('checkPreReviewBaseDrift', issueInput, f.candidateSha);
    assert.deepEqual(before, { drifted: false, remoteBaseSha: f.input.baseSha });

    const { newMain: remoteBaseSha } = await advanceRemoteMain(f, 'pre-review-drift.txt', 'advanced before review\n');
    const drifted = await f.invoke('checkPreReviewBaseDrift', issueInput, f.candidateSha);
    assert.deepEqual(drifted, {
      drifted: true,
      sha: f.candidateSha,
      baseSha: f.input.baseSha,
      remoteBaseSha,
      baseBranch: 'main',
    });
    assert.deepEqual((await f.calls()).git, []);
    assert.equal((await state(f)).posts, 0);

    // 同步（merge 方式）后再次预检返回 drifted=false 且携带最新 remoteBaseSha 供审查对齐 diffBaseSha。
    await git(f.repo, 'fetch', 'origin', 'main');
    await git(f.repo, 'merge', '--no-edit', 'origin/main');
    const syncedSha = await git(f.repo, 'rev-parse', 'HEAD');
    const afterMerge = await f.invoke('checkPreReviewBaseDrift', issueInput, syncedSha);
    assert.deepEqual(afterMerge, { drifted: false, remoteBaseSha });
  });

  await t.test('审查前只读预检在历史改写、已有远端对象、列表读取受阻或非单工单范围时安全回落 drifted=false', async t => {
    const f = await setup(t, { remoteAtPrevious: false, remoteAtCandidate: false, losePostReply: false });
    await advanceRemoteMain(f, 'edge.txt', 'x\n');
    // 无 Issue / 切片不触发预检漂移。
    assert.deepEqual(await f.invoke('checkPreReviewBaseDrift', f.input, f.candidateSha), { drifted: false });
    assert.deepEqual(
      await f.invoke('checkPreReviewBaseDrift', { ...f.input, issue: 173, sliceDelivery: { mode: 'split' } }, f.candidateSha),
      { drifted: false },
    );
    // 远端已有同源分支时回落。
    await git(path.join(f.repo, '..', 'remote.git'), 'update-ref', 'refs/heads/' + f.input.branch, f.input.baseSha);
    assert.deepEqual(await f.invoke('checkPreReviewBaseDrift', { ...f.input, issue: 173 }, f.candidateSha), { drifted: false });
    await git(path.join(f.repo, '..', 'remote.git'), 'update-ref', '-d', 'refs/heads/' + f.input.branch);
    // 同源 PR 列表读取受阻时回落。
    const storage = await state(f);
    storage.listUnavailable = true;
    await writeFile(path.join(f.repo, '..', 'responses.json'), JSON.stringify(storage));
    assert.deepEqual(await f.invoke('checkPreReviewBaseDrift', { ...f.input, issue: 173 }, f.candidateSha), { drifted: false });
    assert.deepEqual((await f.calls()).git, []);
  });
});
