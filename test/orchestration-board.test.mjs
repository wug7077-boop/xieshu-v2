import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as orchestrationBoard from '@xieshu-v2/orchestration-board';
import { grantAccess } from '../src/control/communication-access.mjs';
import { renderDaemonSystemdUnit, startXieshuDaemon } from '../src/control/orchestrator/daemon.mjs';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'bin/xieshu.mjs');

for (const [flowType, fields] of [
  ['deploy-verify', { sha: 'a'.repeat(40), environment: 'production-eu' }],
  ['clarification', { topic: 'index', draftVersion: 3, scopeDigest: 'b'.repeat(64) }],
]) test(flowType + ' approval button submits the fields bound to the selected wait', async () => {
  const nodes = new Map();
  const element = () => ({
    children: [], append(child) { this.children.push(child); }, replaceChildren(...children) { this.children = children; },
    addEventListener(event, fn) { this[event] = fn; }, setAttribute() {},
  });
  function querySelector(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  const run = { runId: 'r1', flowType, repository: 'org/app', status: 'waiting' };
  const binding = { repository: run.repository, ...fields };
  const wait = { waitId: 'w1', kind: 'approval', status: 'open', binding };
  const view = { runs: [run], rootRunId: run.runId, stepsByRun: {}, waitsByRun: { r1: [wait] } };
  const writes = [];
  const prompts = [];
  runInNewContext(readFileSync(path.join(root, 'packages/orchestration-board/client/board.js'), 'utf8'), {
    document: { querySelector, createElement: element }, setInterval() {},
    confirm(text) { prompts.push(text); return prompts.length > 1; },
    async fetch(route, options) {
      if (options.method === 'POST') writes.push({ route, body: JSON.parse(options.body) });
      return { ok: true, json: async () => view };
    },
  });
  await setImmediate();
  await querySelector('#run-list').children[0].click();
  await querySelector('#detail-waits').children[0].children.at(-1).children[0].click();
  assert.equal(writes.length, 0);
  for (const value of Object.values(binding)) assert.ok(prompts[0].includes(String(value)));
  await querySelector('#detail-waits').children[0].children.at(-1).children[0].click();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].route, 'api/orchestrator/waits/w1/resolve');
  assert.deepEqual(writes[0].body, { ...binding, action: 'approve', decisionId: writes[0].body.decisionId });
});

function customSecurityAuditFlow() {
  return {
    type: 'custom-security-audit',
    version: 1,
    initialPlan(input) {
      return {
        context: { title: input.title ?? 'Security Audit' },
        steps: [
          { stepId: 'scan', label: '安全扫描', stageGroup: 'verify', kind: 'action', dependsOn: [] },
          { stepId: 'approve', label: '人工放行', stageGroup: 'approval', kind: 'wait', dependsOn: ['scan'] },
        ],
      };
    },
    async executeStep(step, run) {
      if (step.stepId === 'scan') {
        return {
          status: 'completed',
          output: {
            items: [
              { id: 'SEC-1', title: '无明文密钥', status: 'pass', source: 'auto', evidenceRefs: ['scan-001'] },
              { id: 'SEC-2', title: '依赖无高危漏洞', status: 'pass', source: 'auto', evidenceRefs: ['scan-002'] },
            ],
            deployedSha: 'a'.repeat(40),
          },
        };
      }
      if (step.stepId === 'approve') {
        return {
          status: 'wait',
          wait: {
            kind: 'approval',
            binding: { repository: run.repository },
            card: {
              title: '安全扫描放行确认',
              summary: 'SEC-1 / SEC-2 全部通过，请确认放行。',
              binding: { repository: run.repository },
              actions: [
                { id: 'approve', label: '确认放行', style: 'primary' },
                { id: 'reject', label: '拒绝', style: 'danger' },
              ],
            },
          },
        };
      }
      return { status: 'failed', error: { message: 'unknown step' } };
    },
    onTransition(_run, _steps, _artifacts, trigger) {
      if (trigger.type === 'step.completed' && trigger.stepId === 'scan') {
        return {
          recordArtifacts: [
            {
              kind: 'checklist',
              name: 'security-checklist',
              payload: { items: trigger.output.items },
            },
            {
              kind: 'deploy',
              name: 'staging-preview',
              payload: { environment: 'staging', targetSha: trigger.output.deployedSha, status: 'deployed' },
            },
          ],
        };
      }
      if (trigger.type === 'wait.resolved' && trigger.stepId === 'approve') {
        return trigger.wait.resolution?.action === 'approve'
          ? { completeRun: true }
          : { failRun: { message: '安全放行被拒绝' } };
      }
      return {};
    },
  };
}

test('renderDaemonSystemdUnit emits a single static xieshu-daemon.service unit', () => {
  const unit = renderDaemonSystemdUnit({
    root: '/opt/xieshu-v2',
    nodePath: '/usr/bin/node',
    registry: '/var/lib/xieshu/registry.sqlite',
    port: 4330,
  });
  assert.match(unit, /\[Unit\]/);
  assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/xieshu-v2\/bin\/xieshu\.mjs" daemon --port 4330/);
  assert.match(unit, /Environment="XIESHU_PROJECT_STATE=\/var\/lib\/xieshu\/registry\.sqlite"/);
  assert.match(unit, /Restart=on-failure/);
});

test('orchestration-board renders arbitrary custom flows via daemon proxy and enforces origin & role isolation', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-board-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commHome = path.join(dir, 'comm');
  const dbPath = path.join(dir, 'registry.sqlite');

  const daemon = await startXieshuDaemon({
    filename: dbPath,
    port: 0,
    extraFlows: [customSecurityAuditFlow()],
    pollIntervalMs: 50,
    startScheduler: false,
  });
  t.after(() => daemon.close());

  daemon.store.put({ profile: { repository: 'acme/demo' }, state: 'active' });
  const wbGrant = grantAccess(daemon.store, {
    role: 'workbench',
    repository: 'global',
    api: daemon.url,
    env: { ...process.env, XIESHU_COMMUNICATION_HOME: commHome },
  });
  const opGrant = grantAccess(daemon.store, {
    role: 'operator',
    repository: 'global',
    api: daemon.url,
    env: { ...process.env, XIESHU_COMMUNICATION_HOME: commHome },
  });
  daemon.store.putCommunicationThread({
    threadId: 'acme-demo-issue-1',
    repository: 'acme/demo',
    issue: 1,
    task: null,
    sessionId: '11111111-1111-4111-8111-111111111111',
    boundAt: '2026-12-16T00:00:00.000Z',
    readSequence: 0,
  });
  const agentGrant = grantAccess(daemon.store, {
    role: 'agent',
    repository: 'acme/demo',
    threadId: 'acme-demo-issue-1',
    session: '11111111-1111-4111-8111-111111111111',
    api: daemon.url,
    env: { ...process.env, XIESHU_COMMUNICATION_HOME: commHome },
  });

  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  await ctx.plugin(orchestrationBoard, { api: daemon.url, credentialFile: wbGrant.file });
  const origin = ctx.webServer.getOrigin();

  // 1. Page and static assets render cleanly.
  const htmlRes = await fetch(`${origin}/xieshu/orchestration/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html,/href="shell\.css"/);
  assert.match(html,/class="wb-main board-page"/);
  const shell=await fetch(new URL('shell.css',htmlRes.url));
  assert.equal(shell.status,200);
  assert.match(await shell.text(),/\.wb-item svg/);
  assert.match(html, /任务看板/);
  const jsRes = await fetch(`${origin}/xieshu/orchestration/board.js`);
  assert.equal(jsRes.status, 200);

  // 2. Cross-origin POST is rejected (403); same-origin POST starts custom flow.
  const crossOrigin = await fetch(`${origin}/xieshu/orchestration/api/orchestrator/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.invalid' },
    body: JSON.stringify({ flowType: 'custom-security-audit', repository: 'acme/demo' }),
  });
  assert.equal(crossOrigin.status, 403);

  const startRes = await fetch(`${origin}/xieshu/orchestration/api/orchestrator/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({
      flowType: 'custom-security-audit',
      repository: 'acme/demo',
      input: { title: '安全审计 #1' },
    }),
  });
  assert.equal(startRes.status, 201);
  const { run } = await startRes.json();

  // Drive scheduler until waiting for human approval.
  await daemon.orchestrator.tick();
  await daemon.orchestrator.tick();

  // 3. Query run detail through the board proxy.
  const detailRes = await fetch(`${origin}/xieshu/orchestration/api/orchestrator/runs/${run.runId}`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.target.status, 'waiting');
  assert.ok(detail.artifacts.some(a => a.kind === 'checklist' && a.name === 'security-checklist'));
  assert.ok(detail.artifacts.some(a => a.kind === 'deploy' && a.name === 'staging-preview'));
  const openWait = detail.waitsByRun[run.runId].find(w => w.status === 'open');
  assert.ok(openWait);

  // 4. Agent role MUST NOT resolve human waits (403).
  const agentCred = JSON.parse(readFileSync(agentGrant.file, 'utf8'));
  const agentResolve = await fetch(`${daemon.url}/api/waits/${openWait.waitId}/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${agentCred.token}`,
      'x-xieshu-session': '11111111-1111-4111-8111-111111111111',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ action: 'approve', decisionId: 'evil-self-approve' }),
  });
  assert.equal(agentResolve.status, 403);

  // 5. Workbench proxy resolves wait and completes custom flow.
  const resolveRes = await fetch(`${origin}/xieshu/orchestration/api/orchestrator/waits/${openWait.waitId}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ action: 'approve', decisionId: 'sec-ok-1', repository: 'acme/demo' }),
  });
  assert.equal(resolveRes.status, 200);
  await daemon.orchestrator.tick();

  const finalRes = await fetch(`${origin}/xieshu/orchestration/api/orchestrator/runs/${run.runId}`);
  const finalView = await finalRes.json();
  assert.equal(finalView.target.status, 'completed');

  // 6. CLI `xieshu daemon-unit --print` and `xieshu run start|cancel|locks`.
  const cliEnv = {
    ...process.env,
    XIESHU_COMMUNICATION_HOME: commHome,
    XIESHU_DAEMON_API: daemon.url,
    XIESHU_PROJECT_STATE: dbPath,
  };
  const unitOut = await execFileAsync(process.execPath, [cli, 'daemon-unit', '--print', '--port', '4399'], {
    env: cliEnv, encoding: 'utf8',
  });
  assert.match(unitOut.stdout, /daemon --port 4399/);

  const startCli = await execFileAsync(
    process.execPath,
    [cli, 'run', 'start', 'custom-security-audit', '{"title":"CLI Run"}', '--repository', 'acme/demo'],
    { env: cliEnv, encoding: 'utf8' },
  );
  const cliRunId = JSON.parse(startCli.stdout).run.runId;

  const cancelCli = await execFileAsync(
    process.execPath,
    [cli, 'run', 'cancel', cliRunId, '--reason', 'cli-test-cancel'],
    { env: cliEnv, encoding: 'utf8' },
  );
  assert.equal(JSON.parse(cancelCli.stdout).cancelledRunIds.includes(cliRunId), true);

  const locksCli = await execFileAsync(process.execPath, [cli, 'run', 'locks'], { env: cliEnv, encoding: 'utf8' });
  assert.ok(Array.isArray(JSON.parse(locksCli.stdout).locks));
  assert.ok(opGrant.file);
});
