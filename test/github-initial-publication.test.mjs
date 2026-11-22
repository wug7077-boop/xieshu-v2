import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture, git } from './integration/publication-fixture.mjs';

const ghShim = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
const endpoint = args.find(value => value.startsWith('repos/'));
const state = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
fs.appendFileSync(env.GH_CALLS, JSON.stringify(args) + '\\n');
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
  if (args.includes('--paginate') && args.includes('--slurp')) done(state.created ? state.pages : [[]]);
  else done(state.beforeCreate);
} else if (endpoint === 'repos/' + env.TEST_REPO + '/pulls/' + state.pull.number) {
  state.details += 1;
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
  postResponse,
  losePostReply = true,
  rejectPost = false,
} = {}) {
  const fixture = await createPublicationFixture({
    workflowId: 'initial-publish-recovery-test',
    remoteAtCandidate: true,
    async configureTransport({ root, bin, env, input, candidateSha, pr }) {
      env.TEST_ACTIVITY_CWD = root;
      const pull = boundPull(input, candidateSha, pr);
      const details = detailResponses ?? [pull];
      await Promise.all([
        writeFile(path.join(bin, 'gh'), ghShim, { mode: 0o755 }),
        writeFile(env.GH_FIXTURE, JSON.stringify({
          pull,
          beforeCreate: typeof beforeCreate === 'function' ? beforeCreate(input, candidateSha, pr) : beforeCreate,
          pages: typeof pages === 'function' ? pages(input, candidateSha, pr) : (pages ?? [[pull]]),
          detailResponses: details.map(detail => detail === 'candidate' ? pull : detail),
          postResponse: postResponse ?? pull,
          losePostReply,
          rejectPost,
          created: false,
          posts: 0,
          details: 0,
        })),
        writeFile(env.GH_CALLS, ''),
      ]);
    },
  });
  t.after(fixture.cleanup);
  return fixture;
}

async function publish(fixture) {
  return fixture.invoke('publishCandidate', fixture.input, fixture.candidateSha);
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

test('明确的 GitHub POST 拒绝保持失败，恢复不会冒领 PR', async t => {
  const fixture = await setup(t, { rejectPost: true });
  await assert.rejects(publish(fixture), error => error.type !== 'InitialPublicationUncertain');
  const callsBefore = (await fixture.calls()).github.length;
  const result = await fixture.invoke('reconcileInitialPublication', fixture.input, fixture.candidateSha);
  assert.equal(result.status, 'pending');
  assert.equal((await fixture.calls()).github.length, callsBefore + 1);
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
