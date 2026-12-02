#!/usr/bin/env node
// 首次推送前主线前移的原 Run 恢复集成试验（真实 Temporal + 隔离 Git 裸仓 + 生产发布适配器）。
// 用法：TEMPORAL_CLI=<temporal> node test/integration/base-drift-recovery.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { ApplicationFailure } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { watchForChange } from '../../src/control/activity-watch.mjs';
import { continuationItems } from '../../src/domain/issue-continuation.mjs';
import { STARTUP_CONTINUATION_PLAN } from '../../src/domain/issue-continuation-plan.mjs';
import { createPublicationFixture, git } from './publication-fixture.mjs';

const self = fileURLToPath(import.meta.url);
const productWorkflow = path.resolve(path.dirname(self), '../../src/engine/auto-workflow.ts');
const cli = process.env.TEMPORAL_CLI || 'temporal';
const failures = [];

const ghShim = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
const endpoint = args.find(value => value.startsWith('repos/'));
const state = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
fs.appendFileSync(env.GH_CALLS, JSON.stringify(args) + '\\n');
const done = value => process.stdout.write(JSON.stringify(value));
const fail = (message, code = 1) => { process.stderr.write(message); process.exit(code); };
if (state.listUnavailable && endpoint?.includes('/pulls?')) fail('read temporarily unavailable');
if (args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST') {
  state.posts += 1;
  const head = args[args.indexOf('head=' + state.branch) >= 0 ? args.indexOf('head=' + state.branch) : -1];
  state.created = true;
  state.pull = {
    number: state.pr,
    state: 'open',
    head: { repo: { full_name: env.TEST_REPO }, ref: state.branch, sha: state.currentHead },
    base: { repo: { full_name: env.TEST_REPO }, ref: 'main' },
    body: '<!-- xieshu-v2-pilot ' + env.PILOT_WORKFLOW_ID + ' -->',
  };
  fs.writeFileSync(env.GH_FIXTURE, JSON.stringify(state));
  done(state.pull);
} else if (endpoint?.startsWith('repos/' + env.TEST_REPO + '/issues/')) {
  done({ number: Number(endpoint.split('/').at(-1)), state: 'open', title: '受管工单主线前移恢复试验' });
} else if (endpoint?.includes('/pulls?')) {
  if (args.includes('--paginate') && args.includes('--slurp')) done(state.created ? [[state.pull]] : [[]]);
  else done(state.created ? [state.pull] : []);
} else if (endpoint?.startsWith('repos/' + env.TEST_REPO + '/pulls/')) {
  done(state.pull);
} else {
  fail('unexpected GitHub endpoint: ' + endpoint, 3);
}
`;

async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port: opened } = probe.address(); probe.close(() => resolve(opened)); });
  });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'base-drift-'));
  const address = `127.0.0.1:${port}`;
  const server = spawn(cli, ['server', 'start-dev', '--headless', '--port', String(port),
    '--db-filename', path.join(scratch, 'temporal.sqlite')], { stdio: 'ignore' });
  let open = false;
  for (const deadline = Date.now() + 30_000; !open && Date.now() < deadline;) {
    if (server.exitCode !== null) throw new Error(`Temporal CLI 提前退出（${server.exitCode}）`);
    open = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (!open) await delay(100);
  }
  if (!open) throw new Error(`等待隔离 Temporal 服务超时；cli=${cli}`);
  const connection = await Connection.connect({ address });
  return {
    client: new Client({ connection }), address,
    async stop() {
      await connection.close();
      const exited = once(server, 'exit');
      server.kill('SIGTERM');
      await exited;
      await fs.rm(scratch, { recursive: true, force: true });
    },
  };
}

async function startWorker(server, taskQueue, activities) {
  const native = await NativeConnection.connect({ address: server.address });
  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath: productWorkflow, activities });
  const running = worker.run();
  return { async stop() { worker.shutdown(); await running; await native.close(); } };
}

async function until(predicate, message, timeoutMs = 40_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`等待超过 ${timeoutMs} 毫秒：${message}`);
}

async function run(name, fn) {
  if (process.env.BASE_DRIFT_ONLY && !name.includes(process.env.BASE_DRIFT_ONLY)) return;
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`失败：${name}\n${String(error.stack || error.message).split('\n').slice(0, 8).map(line => `  ${line}`).join('\n')}`);
  }
}

async function advanceBareMain(fixture, filename, body) {
  const remote = path.join(fixture.repo, '..', 'remote.git');
  const peer = path.join(fixture.repo, '..', 'peer-' + Math.random().toString(36).slice(2, 8));
  await git(path.dirname(peer), 'clone', remote, peer);
  await git(peer, 'config', 'user.name', 'Upstream');
  await git(peer, 'config', 'user.email', 'upstream@example.invalid');
  await git(peer, 'checkout', 'main');
  await fs.writeFile(path.join(peer, filename), body);
  await git(peer, 'add', filename);
  await git(peer, 'commit', '-m', 'advance main ' + filename);
  const sha = await git(peer, 'rev-parse', 'HEAD');
  await git(peer, 'push', 'origin', 'main');
  return sha;
}

const baseInput = workflowId => ({
  workflowId,
  repository: 'local/mock',
  issue: 173,
  branch: 'xieshu/issue-173',
  baseBranch: 'main',
  baseSha: '0'.repeat(40),
  workspaceIdentity: 'wt2:local:173',
  sessionId: '00000000-0000-4000-8000-000000000173',
  maxRepairs: 0,
});

async function main() {
  const server = await startServer();
  try {
    // AC1 + AC2 + AC6：真实隔离 Git 裸仓 + 生产 pushInitialCandidate/publishCandidate + 独立审查重审 + 批准绑定 H1。
    await run('AC1/AC2：隔离 Git 远端复现 #97/#173 主线前移，原 Run 经独立审查重审并仅发布一次 H1', async () => {
      const fixture = await createPublicationFixture({
        workflowId: 'issue-173-real-git-drift',
        remoteAtPrevious: false,
        remoteAtCandidate: false,
        async configureTransport({ root, bin, env, input, candidateSha, pr }) {
          env.TEST_ACTIVITY_CWD = root;
          await Promise.all([
            fs.writeFile(path.join(bin, 'gh'), ghShim, { mode: 0o755 }),
            fs.writeFile(env.GH_FIXTURE, JSON.stringify({
              pr, branch: input.branch, currentHead: candidateSha, created: false, posts: 0,
            })),
            fs.writeFile(env.GH_CALLS, ''),
          ]);
        },
      });
      try {
        const H0 = fixture.candidateSha;
        const B0 = fixture.input.baseSha;
        let B1 = null;
        const input = { ...fixture.input, issue: 173, maxRepairs: 0 };

        const reviews = new Map();
        const reviewedShas = [];
        const reviewRequests = [];
        const feedbacks = [];
        const merges = [];
        let currentCandidate = { sha: H0, reportId: 'report-h0' };

        const readCandidate = async () => {
          const sha = currentCandidate.sha;
          const status = reviews.get(sha) ?? 'awaiting-review';
          return {
            ...currentCandidate,
            review: {
              sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`,
              required: true, enabled: true, automatic: true, assigned: reviewedShas.includes(sha),
              status, reason: status === 'completed' ? null : 'missing-conclusion',
            },
          };
        };

        const readPrePublishReview = async (_in, sha) => {
          const head = currentCandidate.sha;
          const status = reviews.get(sha) ?? 'awaiting-review';
          return {
            head,
            review: {
              sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`,
              required: true, enabled: true, automatic: true, assigned: reviewedShas.includes(sha),
              status, reason: status === 'completed' ? null : 'missing-conclusion',
            },
          };
        };

        const activities = {
          readCandidate,
          readPrePublishReview,
          checkPreReviewBaseDrift: async (inArg, sha) => fixture.invoke('checkPreReviewBaseDrift', inArg, sha),
          watchCandidate: (_in, _prev, prior) => watchForChange(readCandidate, prior, { intervalMs: 80, sliceMs: 600 }),
          watchPrePublishReview: (_in, sha, prior) => watchForChange(() => readPrePublishReview(_in, sha), prior, { intervalMs: 80, sliceMs: 600 }),
          watchCandidateCheck: (_in, _pr, sha, prior) => watchForChange(async () => ({ status: 'passed', head: sha }), prior, { intervalMs: 80, sliceMs: 600 }),
          watchIssueReview: (_in, sha, prior) => watchForChange(async () => ({
            sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`, required: true, enabled: true, status: 'completed', reason: null,
          }), prior, { intervalMs: 80, sliceMs: 600 }),
          readIssueReview: async (_in, sha) => ({
            sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`, required: true, enabled: true,
            status: reviews.get(sha) ?? 'awaiting-review', reason: reviews.get(sha) === 'completed' ? null : 'missing-conclusion',
          }),
          advanceIssueReview: async (_in, candidate) => {
            reviewRequests.push(candidate);
            reviewedShas.push(candidate.sha);
            // 模拟 H0 独立审查进行期间远端主线前移到 B1，验证 pushInitialCandidate 兜底门禁。
            if (candidate.sha === H0 && !B1) {
              B1 = await advanceBareMain(fixture, 'pr175.txt', 'merged during review\n');
            }
            reviews.set(candidate.sha, 'completed');
            return { status: 'completed', sha: candidate.sha };
          },
          sendFeedback: async (_in, feedback) => {
            feedbacks.push(feedback);
            return { messageId: `msg_drift_${feedbacks.length}` };
          },
          pushInitialCandidate: async (inArg, sha) => fixture.invoke('pushInitialCandidate', inArg, sha),
          confirmCreatedPublication: async (inArg, sha, pr) => fixture.invoke('confirmCreatedPublication', inArg, sha, pr),
          publishCandidate: async (inArg, sha, repair, prepared) => {
            const storagePath = path.join(fixture.repo, '..', 'responses.json');
            const storage = JSON.parse(await fs.readFile(storagePath, 'utf8'));
            storage.currentHead = sha;
            await fs.writeFile(storagePath, JSON.stringify(storage));
            return fixture.invoke('publishCandidate', inArg, sha, repair, prepared);
          },
          inspectCandidate: async (_in, _pr, sha) => ({ status: 'passed', head: sha, checkUrl: 'https://ci.example.invalid/173' }),
          mergeCandidate: async (_in, _pr, sha) => { merges.push(sha); return { mergeSha: 'f'.repeat(40) }; },
        };

        const taskQueue = 'base-drift-real-git';
        const worker = await startWorker(server, taskQueue, activities);
        const handle = await server.client.workflow.start('autoSinglePr', {
          workflowId: input.workflowId, taskQueue, args: [input],
        });
        try {
          await until(async () => (await handle.query('state')).phase === 'awaiting-base-sync', '进入等待同步最新主线');
          const waiting = await handle.query('state');
          assert.equal(waiting.baseDrift.sha, H0);
          assert.equal(waiting.baseDrift.baseSha, B0);
          assert.equal(waiting.baseDrift.remoteBaseSha, B1);
          assert.equal(waiting.baseDrift.round, 1);
          assert.equal(waiting.attempt, 0, '主线前移不消耗 CI 返修计数');
          assert.equal(feedbacks.length, 1);
          assert.equal(feedbacks[0].baseDrift.remoteBaseSha, B1);
          assert.equal(await fixture.remoteHead().catch(() => null), null, '阻断时远端候选分支零写入');
          assert.deepEqual((await fixture.calls()).git, [], '阻断时零推送');

          // 重复回报旧 H0（即使换了新 reportId）不能触发发布。
          currentCandidate = { sha: H0, reportId: 'report-h0-duplicate' };
          await delay(300);
          assert.equal((await handle.query('state')).phase, 'awaiting-base-sync');
          assert.deepEqual((await fixture.calls()).git, []);

          // 原工作树同步 B1 并生成新候选 H1，先不放行 H1 的独立审查，确认 H0 的审查结论不能放行 H1。
          await git(fixture.repo, 'fetch', path.join(fixture.repo, '..', 'remote.git'), 'refs/heads/main');
          await git(fixture.repo, 'merge', '--no-edit', 'FETCH_HEAD');
          const H1 = await git(fixture.repo, 'rev-parse', 'HEAD');
          assert.notEqual(H1, H0);
          currentCandidate = { sha: H1, reportId: 'report-h1' };

          await until(async () => (await handle.query('state')).phase === 'awaiting-approval', 'H1 完成独立审查、首次推送与 CI 后待批准');
          assert.deepEqual(reviewedShas, [H0, H1], 'H1 必须重新取得独立审查结论');
          assert.equal(reviewRequests[0].diffBaseSha, undefined, 'H0 首审沿用原登记基准');
          assert.equal(reviewRequests[1].diffBaseSha, B1, 'H1 重审必须对齐已同步的最新主线 B1');
          assert.equal(await fixture.remoteHead(), H1);
          assert.equal((await fixture.calls()).git.length, 1, '原 Run 仅执行一次首次推送');
          const ghState = JSON.parse(await fs.readFile(path.join(fixture.repo, '..', 'responses.json'), 'utf8'));
          assert.equal(ghState.posts, 1, '仅创建一个 PR');

          // 旧 SHA H0 的批准被拒绝，H1 的批准正常合入。
          await assert.rejects(
            handle.executeUpdate('approve', { args: [{ repository: input.repository, pr: fixture.pr, sha: H0, decisionId: 'stale-h0' }] }),
            error => error.cause?.type === 'InvalidApproval'
          );
          const [finalState] = await Promise.all([
            handle.result(),
            handle.executeUpdate('approve', { args: [{ repository: input.repository, pr: fixture.pr, sha: H1, decisionId: 'approve-h1' }] }),
          ]);
          assert.equal(finalState.phase, 'merged');
          assert.equal(finalState.sha, H1);
          assert.equal(finalState.pr, fixture.pr);
          assert.equal(finalState.attempt, 1);
          assert.equal(finalState.baseSyncHistory.length, 1);
          assert.deepEqual(merges, [H1]);
        } finally {
          await handle.terminate().catch(() => {});
          await worker.stop();
        }
      } finally {
        await fixture.cleanup();
      }
    });

    // AC3：Worker 重启、重复前移 B1 -> B2、maxRepairs=0 不受影响。
    await run('AC3：等待期间重启 Worker 且主线再次前移到 B2，CI 返修额度不受影响并仅发布 H2', async () => {
      const B0 = '0'.repeat(40);
      const B1 = '1'.repeat(40);
      const B2 = '2'.repeat(40);
      const H0 = 'a'.repeat(40);
      const H1 = 'b'.repeat(40);
      const H2 = 'c'.repeat(40);
      let current = { sha: H0, reportId: 'r0' };
      const pushes = [];
      const prs = [];
      const feedbacks = [];

      const makeActivities = () => ({
        readCandidate: async () => current,
        watchCandidate: async (_in, _prev, prior) => {
          try {
            return await watchForChange(async () => current, prior, { intervalMs: 80, sliceMs: 600 });
          } catch (error) {
            // Worker 优雅重启会中止进行中的观察休眠；按本段无变化收尾，避免在测试里触发 1 分钟 WATCH_RETRY 退避。
            if (error?.name === 'AbortError') return false;
            throw error;
          }
        },
        watchCandidateCheck: (_in, _pr, sha, prior) => watchForChange(async () => ({ status: 'passed', head: sha }), prior, { intervalMs: 80, sliceMs: 600 }),
        watchIssueReview: async () => false,
        readIssueReview: async () => null,
        sendFeedback: async (_in, feedback) => { feedbacks.push(feedback); return { messageId: `msg_${feedbacks.length}` }; },
        pushInitialCandidate: async (_in, sha) => {
          if (sha === H0) throw ApplicationFailure.nonRetryable('drift 1', 'BaseBranchDiverged', { sha: H0, baseSha: B0, remoteBaseSha: B1, baseBranch: 'main' });
          if (sha === H1) throw ApplicationFailure.nonRetryable('drift 2', 'BaseBranchDiverged', { sha: H1, baseSha: B0, remoteBaseSha: B2, baseBranch: 'main' });
          pushes.push(sha);
          return { head: sha, observedPr: null };
        },
        publishCandidate: async (_in, sha) => { prs.push(sha); return { pr: 77, head: sha }; },
        inspectCandidate: async (_in, _pr, sha) => ({ status: 'passed', head: sha, checkUrl: 'https://ci.example.invalid/77' }),
        mergeCandidate: async (_in, _pr, sha) => ({ mergeSha: 'e'.repeat(40) }),
      });

      const taskQueue = 'base-drift-restart-repeat';
      const input = baseInput('drift-restart-repeat');
      let worker = await startWorker(server, taskQueue, makeActivities());
      const handle = await server.client.workflow.start('autoSinglePr', { workflowId: input.workflowId, taskQueue, args: [input] });
      try {
        await until(async () => (await handle.query('state')).phase === 'awaiting-base-sync', '首轮前移进入等待');
        // 重启 Worker 后保持原等待记录与绑定。
        await worker.stop();
        worker = await startWorker(server, taskQueue, makeActivities());
        const afterRestart = await handle.query('state');
        assert.equal(afterRestart.phase, 'awaiting-base-sync');
        assert.equal(afterRestart.baseDrift.remoteBaseSha, B1);
        assert.equal(pushes.length, 0);

        // 第二次前移到 B2，再次确认零写入并等待 H2。
        current = { sha: H1, reportId: 'r1' };
        await until(async () => {
          const s = await handle.query('state');
          return s.phase === 'awaiting-base-sync' && s.baseDrift?.round === 2;
        }, '记录第二轮主线前移 B2 并进入等待');
        const round2 = await handle.query('state');
        assert.equal(round2.phase, 'awaiting-base-sync');
        assert.equal(round2.baseDrift.remoteBaseSha, B2);
        assert.equal(round2.baseSyncHistory.length, 2);
        assert.equal(round2.attempt, 0);
        assert.deepEqual(pushes, []);
        assert.deepEqual(prs, []);

        // 回报最终同步好的 H2，仅发布一次并合入。
        current = { sha: H2, reportId: 'r2' };
        await until(async () => (await handle.query('state')).phase === 'awaiting-approval', 'H2 发布并待批准');
        assert.deepEqual(pushes, [H2]);
        assert.deepEqual(prs, [H2]);
        const [result] = await Promise.all([
          handle.result(),
          handle.executeUpdate('approve', { args: [{ repository: input.repository, pr: 77, sha: H2, decisionId: 'approve-h2' }] }),
        ]);
        assert.equal(result.phase, 'merged');
        assert.equal(result.attempt, 1);
        assert.equal(result.baseSyncHistory.length, 2);
        assert.equal(feedbacks.length, 2);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });

    // AC3：操作员停止等待后保留 reportId 与前移上下文，迟到回报不能触发发布。
    await run('AC3：操作员停止等待后保留 reportId 供续办核对，迟到回报无法触发发布', async () => {
      const H0 = 'a'.repeat(40);
      const H1 = 'b'.repeat(40);
      const B0 = '0'.repeat(40);
      const B1 = '1'.repeat(40);
      let current = { sha: H0, reportId: 'report-stop-1' };
      const pushes = [];
      const prs = [];

      const taskQueue = 'base-drift-operator-stop';
      const input = baseInput('drift-operator-stop');
      const worker = await startWorker(server, taskQueue, {
        readCandidate: async () => current,
        watchCandidate: (_in, _prev, prior) => watchForChange(async () => current, prior, { intervalMs: 100, sliceMs: 60_000 }),
        sendFeedback: async () => ({ messageId: 'msg_stop_1' }),
        pushInitialCandidate: async (_in, sha) => {
          if (sha === H0) throw ApplicationFailure.nonRetryable('drift', 'BaseBranchDiverged', { sha: H0, baseSha: B0, remoteBaseSha: B1, baseBranch: 'main' });
          pushes.push(sha);
          return { head: sha, observedPr: null };
        },
        publishCandidate: async (_in, sha) => { prs.push(sha); return { pr: 88, head: sha }; },
      });
      const handle = await server.client.workflow.start('autoSinglePr', { workflowId: input.workflowId, taskQueue, args: [input] });
      try {
        await until(async () => (await handle.query('state')).phase === 'awaiting-base-sync', '进入等待主线同步');
        const [result, stopped] = await Promise.all([
          handle.result(),
          handle.executeUpdate('stopBaseSync', { args: [{ reason: '操作员改为重审', operator: 'maintainer' }] }),
        ]);
        // 即使迟到回报出现，Run 已结束，不能再触发任何发布。
        current = { sha: H1, reportId: 'report-late' };
        await delay(200);
        assert.equal(stopped.stopped, true);
        assert.equal(result.phase, 'reconciliation-required');
        assert.equal(result.reportId, 'report-stop-1');
        assert.equal(result.baseDrift.reason, '操作员改为重审');
        assert.equal(result.baseDrift.stoppedBy, 'maintainer');
        assert.deepEqual(pushes, []);
        assert.deepEqual(prs, []);

        const items = continuationItems(STARTUP_CONTINUATION_PLAN, {
          delivery: { state: 'ended', runId: handle.firstExecutionRunId, phase: result.phase, sha: result.sha, pr: result.pr, reportId: result.reportId },
        });
        assert.equal(items[0].ready, true);
        assert.equal(items[0].reason, '首次发布待核对');
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });

    // AC5：面板关闭导致 sendFeedback 在创建意图前即失败（FeedbackTargetUnavailable）→ 不卡在反馈核对，直接转人工并保留 reportId。
    await run('AC5：原会话面板关闭导致反馈不可达时直接转人工并保留 reportId，不挂死在反馈核对', async () => {
      const H0 = 'a'.repeat(40);
      const B0 = '0'.repeat(40);
      const B1 = '1'.repeat(40);
      const taskQueue = 'base-drift-closed-panel';
      const input = baseInput('drift-closed-panel');
      const worker = await startWorker(server, taskQueue, {
        readCandidate: async () => ({ sha: H0, reportId: 'report-closed-panel' }),
        watchCandidate: async () => false,
        sendFeedback: async () => {
          throw ApplicationFailure.nonRetryable('Orca target session is not unique and bound to the requested worktree', 'FeedbackTargetUnavailable');
        },
        pushInitialCandidate: async () => {
          throw ApplicationFailure.nonRetryable('drift', 'BaseBranchDiverged', { sha: H0, baseSha: B0, remoteBaseSha: B1, baseBranch: 'main' });
        },
      });
      const handle = await server.client.workflow.start('autoSinglePr', { workflowId: input.workflowId, taskQueue, args: [input] });
      try {
        const result = await Promise.race([
          handle.result(),
          delay(30_000).then(() => { throw new Error('面板关闭后挂死在反馈核对，未按 Q2 停在人工处置点'); }),
        ]);
        assert.equal(result.phase, 'reconciliation-required');
        assert.equal(result.reportId, 'report-closed-panel');
        assert.equal(result.baseDrift.reason, 'feedback-target-unavailable');
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });

    // AC5：同步后新候选触发 SensitivePathsBlocked 时保留既有路径门禁阻断，不发布违规候选。
    await run('AC5：同步后的新候选触发路径门禁时保留既有 SensitivePathsBlocked 结果', async () => {
      const H0 = 'a'.repeat(40);
      const H1 = 'b'.repeat(40);
      const H2 = 'c'.repeat(40);
      const B0 = '0'.repeat(40);
      const B1 = '1'.repeat(40);
      const policyVersion = 'd'.repeat(64);
      let current = { sha: H0, reportId: 'r-path-0' };
      const pushes = [];
      const feedbacks = [];

      const taskQueue = 'base-drift-then-path-gate';
      const input = { ...baseInput('drift-then-path-gate'), pathPolicyDigest: policyVersion };
      const worker = await startWorker(server, taskQueue, {
        readCandidate: async () => current,
        watchCandidate: (_in, _prev, prior) => watchForChange(async () => current, prior, { intervalMs: 80, sliceMs: 600 }),
        watchCandidateCheck: (_in, _pr, sha, prior) => watchForChange(async () => ({ status: 'passed', head: sha }), prior, { intervalMs: 80, sliceMs: 600 }),
        watchIssueReview: async () => false,
        readIssueReview: async () => null,
        sendFeedback: async (_in, feedback) => { feedbacks.push(feedback); return { messageId: `msg_p_${feedbacks.length}` }; },
        pushInitialCandidate: async (_in, sha) => {
          if (sha === H0) throw ApplicationFailure.nonRetryable('drift', 'BaseBranchDiverged', { sha: H0, baseSha: B0, remoteBaseSha: B1, baseBranch: 'main' });
          if (sha === H1) {
            throw ApplicationFailure.nonRetryable('敏感路径发布门禁拒绝候选', 'SensitivePathsBlocked', {
              sha: H1, baseSha: B1, version: policyVersion, violations: [{ path: '.github/workflows/check.yml', rule: 'workflow' }],
            });
          }
          pushes.push(sha);
          return { head: sha, observedPr: null };
        },
        publishCandidate: async (_in, sha) => ({ pr: 91, head: sha }),
        inspectCandidate: async (_in, _pr, sha) => ({ status: 'passed', head: sha, checkUrl: 'https://ci.example.invalid/91' }),
        mergeCandidate: async () => ({ mergeSha: '9'.repeat(40) }),
      });
      const handle = await server.client.workflow.start('autoSinglePr', { workflowId: input.workflowId, taskQueue, args: [input] });
      try {
        await until(async () => (await handle.query('state')).phase === 'awaiting-base-sync', '首轮前移进入等待');
        current = { sha: H1, reportId: 'r-path-1' };
        await until(async () => (await handle.query('state')).phase === 'awaiting-repair-candidate', 'H1 被敏感路径门禁阻断');
        const blocked = await handle.query('state');
        assert.equal(blocked.pathGate.sha, H1);
        assert.deepEqual(pushes, []);

        current = { sha: H2, reportId: 'r-path-2' };
        await until(async () => (await handle.query('state')).phase === 'awaiting-approval', '干净候选 H2 发布并待批准');
        assert.deepEqual(pushes, [H2]);
        assert.equal(feedbacks.length, 2);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });

    // AC4：首次推送成功后、建 PR 前主线前移不进入换候选恢复，保留原推送回执且不发反馈。
    await run('AC4：首次推送成功后建 PR 前主线前移不进入换候选恢复，保留一次推送与零个 PR', async () => {
      const H0 = 'a'.repeat(40);
      const pushes = [];
      let feedbackCalls = 0;
      const taskQueue = 'base-drift-after-push';
      const input = baseInput('drift-after-push');
      const worker = await startWorker(server, taskQueue, {
        readCandidate: async () => ({ sha: H0, reportId: 'report-after-push' }),
        watchCandidate: async () => false,
        sendFeedback: async () => { feedbackCalls += 1; return { messageId: 'unexpected' }; },
        pushInitialCandidate: async (_in, sha) => { pushes.push(sha); return { head: sha, observedPr: null }; },
        publishCandidate: async () => {
          throw ApplicationFailure.nonRetryable('候选不属于已绑定的基线或失败候选', 'Error');
        },
      });
      const handle = await server.client.workflow.start('autoSinglePr', { workflowId: input.workflowId, taskQueue, args: [input] });
      try {
        const result = await handle.result();
        assert.equal(result.phase, 'reconciliation-required');
        assert.equal(result.pr, null);
        assert.equal(result.initialPush.sha, H0);
        assert.equal(result.initialPush.prCreation, 'scheduled');
        assert.equal(result.baseDrift, undefined);
        assert.deepEqual(pushes, [H0]);
        assert.equal(feedbackCalls, 0);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });

    // 二期 P1 + P2：主线在 H0 派审前已前移，预检跳过浪费的 H0 首审，同步后仅审 H1 且 diffBaseSha 对齐 B1。
    await run('P1/P2：主线在派审前已前移时预检直接进入同步，跳过 H0 首审并仅以 diffBaseSha=B1 审查 H1', async () => {
      const fixture = await createPublicationFixture({
        workflowId: 'issue-185-phase2-pre-review-drift',
        remoteAtPrevious: false,
        remoteAtCandidate: false,
        async configureTransport({ root, bin, env, input, candidateSha, pr }) {
          env.TEST_ACTIVITY_CWD = root;
          await Promise.all([
            fs.writeFile(path.join(bin, 'gh'), ghShim, { mode: 0o755 }),
            fs.writeFile(env.GH_FIXTURE, JSON.stringify({
              pr, branch: input.branch, currentHead: candidateSha, created: false, posts: 0,
            })),
            fs.writeFile(env.GH_CALLS, ''),
          ]);
        },
      });
      try {
        const H0 = fixture.candidateSha;
        const B0 = fixture.input.baseSha;
        const B1 = await advanceBareMain(fixture, 'pre-review-advance.txt', 'advanced before review\n');
        const input = { ...fixture.input, issue: 185, maxRepairs: 0 };

        const reviews = new Map();
        const reviewRequests = [];
        const feedbacks = [];
        const merges = [];
        let currentCandidate = { sha: H0, reportId: 'report-h0' };

        const readCandidate = async () => {
          const sha = currentCandidate.sha;
          const status = reviews.get(sha) ?? 'awaiting-review';
          return {
            ...currentCandidate,
            review: {
              sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`,
              required: true, enabled: true, automatic: true, assigned: reviewRequests.some(r => r.sha === sha),
              status, reason: status === 'completed' ? null : 'missing-conclusion',
            },
          };
        };
        const readPrePublishReview = async (_in, sha) => {
          const head = currentCandidate.sha;
          const status = reviews.get(sha) ?? 'awaiting-review';
          return {
            head,
            review: {
              sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`,
              required: true, enabled: true, automatic: true, assigned: reviewRequests.some(r => r.sha === sha),
              status, reason: status === 'completed' ? null : 'missing-conclusion',
            },
          };
        };

        const taskQueue = 'base-drift-phase2-pre-review';
        const worker = await startWorker(server, taskQueue, {
          readCandidate,
          readPrePublishReview,
          checkPreReviewBaseDrift: async (inArg, sha) => fixture.invoke('checkPreReviewBaseDrift', inArg, sha),
          watchCandidate: (_in, _prev, prior) => watchForChange(readCandidate, prior, { intervalMs: 80, sliceMs: 600 }),
          watchPrePublishReview: (_in, sha, prior) => watchForChange(() => readPrePublishReview(_in, sha), prior, { intervalMs: 80, sliceMs: 600 }),
          watchCandidateCheck: (_in, _pr, sha, prior) => watchForChange(async () => ({ status: 'passed', head: sha }), prior, { intervalMs: 80, sliceMs: 600 }),
          watchIssueReview: (_in, sha, prior) => watchForChange(async () => ({
            sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`, required: true, enabled: true, status: 'completed', reason: null,
          }), prior, { intervalMs: 80, sliceMs: 600 }),
          readIssueReview: async (_in, sha) => ({
            sha, selectedSha: sha, operationId: `review-${sha.slice(0, 8)}`, required: true, enabled: true,
            status: reviews.get(sha) ?? 'awaiting-review', reason: reviews.get(sha) === 'completed' ? null : 'missing-conclusion',
          }),
          advanceIssueReview: async (_in, candidate) => {
            reviewRequests.push(candidate);
            reviews.set(candidate.sha, 'completed');
            return { status: 'completed', sha: candidate.sha };
          },
          sendFeedback: async (_in, feedback) => {
            feedbacks.push(feedback);
            return { messageId: `msg_pre_review_${feedbacks.length}` };
          },
          pushInitialCandidate: async (inArg, sha) => fixture.invoke('pushInitialCandidate', inArg, sha),
          confirmCreatedPublication: async (inArg, sha, pr) => fixture.invoke('confirmCreatedPublication', inArg, sha, pr),
          publishCandidate: async (inArg, sha, repair, prepared) => {
            const storagePath = path.join(fixture.repo, '..', 'responses.json');
            const storage = JSON.parse(await fs.readFile(storagePath, 'utf8'));
            storage.currentHead = sha;
            await fs.writeFile(storagePath, JSON.stringify(storage));
            return fixture.invoke('publishCandidate', inArg, sha, repair, prepared);
          },
          inspectCandidate: async (_in, _pr, sha) => ({ status: 'passed', head: sha, checkUrl: 'https://ci.example.invalid/185' }),
          mergeCandidate: async (_in, _pr, sha) => { merges.push(sha); return { mergeSha: '9'.repeat(40) }; },
        });
        const handle = await server.client.workflow.start('autoSinglePr', {
          workflowId: input.workflowId, taskQueue, args: [input],
        });
        try {
          await until(async () => (await handle.query('state')).phase === 'awaiting-base-sync', '预检直接进入等待同步最新主线');
          const waiting = await handle.query('state');
          assert.equal(waiting.baseDrift.sha, H0);
          assert.equal(waiting.baseDrift.baseSha, B0);
          assert.equal(waiting.baseDrift.remoteBaseSha, B1);
          assert.equal(waiting.attempt, 0);
          assert.deepEqual(reviewRequests, [], '预检命中主线前移时不得浪费派发 H0 首审');
          assert.equal(feedbacks.length, 1);
          assert.deepEqual((await fixture.calls()).git, []);

          // 同步最新主线 B1 后交回 H1。
          await git(fixture.repo, 'fetch', path.join(fixture.repo, '..', 'remote.git'), 'refs/heads/main');
          await git(fixture.repo, 'merge', '--no-edit', 'FETCH_HEAD');
          const H1 = await git(fixture.repo, 'rev-parse', 'HEAD');
          currentCandidate = { sha: H1, reportId: 'report-h1' };

          await until(async () => (await handle.query('state')).phase === 'awaiting-approval', 'H1 完成对齐基准的唯一审查与首次发布');
          assert.deepEqual(reviewRequests, [{ sha: H1, reportId: 'report-h1', diffBaseSha: B1 }]);
          assert.equal(await fixture.remoteHead(), H1);
          assert.equal((await fixture.calls()).git.length, 1);

          const [finalState] = await Promise.all([
            handle.result(),
            handle.executeUpdate('approve', { args: [{ repository: input.repository, pr: fixture.pr, sha: H1, decisionId: 'approve-p2-h1' }] }),
          ]);
          assert.equal(finalState.phase, 'merged');
          assert.equal(finalState.sha, H1);
          assert.equal(finalState.attempt, 1);
          assert.deepEqual(merges, [H1]);
        } finally {
          await handle.terminate().catch(() => {});
          await worker.stop();
        }
      } finally {
        await fixture.cleanup();
      }
    });
  } finally {
    await server.stop();
  }

  if (failures.length) {
    console.log(`未通过 ${failures.length} 项：${failures.join('；')}`);
    process.exitCode = 1;
  }
}

await main();
