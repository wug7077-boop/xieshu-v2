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
import { reviewProtocolWait } from '../src/platform/contracts/orchestration.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { renderDaemonSystemdUnit, startXieshuDaemon } from '../src/control/orchestrator/daemon.mjs';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'bin/xieshu.mjs');

async function openBoard(view) {
  const nodes = new Map();
  const element = () => ({
    children: [], append(child) { this.children.push(child); }, replaceChildren(...children) { this.children = children; },
    addEventListener(event, fn) { this[event] = fn; }, setAttribute() {},
  });
  function querySelector(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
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
  assert.ok(!querySelector('#board-message').textContent, querySelector('#board-message').textContent);
  return { querySelector, writes, prompts };
}

for (const [flowType, fields] of [
  ['deploy-verify', { sha: 'a'.repeat(40), environment: 'production-eu' }],
  ['clarification', { topic: 'index', draftVersion: 3, scopeDigest: 'b'.repeat(64) }],
]) test(flowType + ' approval button submits the fields bound to the selected wait', async () => {
  const run = { runId: 'r1', flowType, repository: 'org/app', status: 'waiting' };
  const binding = { repository: run.repository, ...fields };
  const wait = { waitId: 'w1', kind: 'approval', status: 'open', binding };
  const view = { runs: [run], rootRunId: run.runId, stepsByRun: {}, waitsByRun: { r1: [wait] } };
  const { querySelector, writes, prompts } = await openBoard(view);
  await querySelector('#detail-waits').children[0].children.at(-1).children[0].click();
  assert.equal(writes.length, 0);
  for (const value of Object.values(binding)) assert.ok(prompts[0].includes(String(value)));
  await querySelector('#detail-waits').children[0].children.at(-1).children[0].click();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].route, 'api/orchestrator/waits/w1/resolve');
  assert.deepEqual(writes[0].body, { ...binding, action: 'approve', decisionId: writes[0].body.decisionId });
});

const domText = node => [node.textContent, ...node.children.map(domText)].filter(Boolean).join(' ');
const candidate = 'a'.repeat(40);
const check = { criterion: 'AC1', result: 'pass', evidence: '导出结果含标题' };
const review = (payload, version = 1, runId = 'r1') => ({
  name: 'review', kind: 'review', runId, version, payload: {
    round: 1, maxRounds: 3, sha: candidate, checks: [check], status: 'pass',
    blocking: [], advisory: [], ...payload,
  },
});
test('审查协议故障独立展示来源和计数，重试仅提交原仓库和完整候选，拒绝过期候选', async () => {
  const run = { runId: 'r1', flowType: 'single-pr-delivery', repository: 'org/app', status: 'waiting',
    currentStep: 'reviewing', context: { sha: candidate, reviewRounds: 1, reviewProtocolFailures: 4, reviewHumanRejections: 2 } };
  const binding = { repository: run.repository, sha: candidate, reason: '写者交卷与审查回执冲突', code: 'review-protocol-conflict',
    failureCount: 4, reviewerSessionId: 'reviewer-4', reportId: 'msg-4' };
  const wait = { runId: run.runId, waitId: 'w1', stepId: 'reviewing', kind: 'review_protocol_error', status: 'open', binding,
    card: { title: '审查协议故障', summary: binding.reason,
      actions: [{ id: 'retry', label: '重新派审' }, { id: 'cancel', label: '取消交付' }] } };
  const view = { runs: [run], rootRunId: run.runId, stepsByRun: {}, waitsByRun: { r1: [wait] }, openWaits: [wait],
    artifacts: [review({ ...binding, status: 'pending', checks: [] })] };
  const { querySelector, prompts, writes } = await openBoard(view);
  assert.match(domText(querySelector('#run-list')), /审查协议故障/);
  const text = domText(querySelector('#detail-waits'));
  for (const value of [binding.reason, binding.reportId, binding.reviewerSessionId, candidate, '重新派审', '取消交付']) {
    assert.ok(text.includes(value), value);
  }
  assert.doesNotMatch(text, /接受风险|返修|批准合并/);
  assert.match(domText(querySelector('#detail-outcome')), /有效审查 1 轮.*协议故障 4 次.*人工退回 2 次/);
  const history = domText(querySelector('#detail-artifacts'));
  assert.match(history, /协议故障.*reviewer-4.*msg-4/);
  assert.doesNotMatch(history, /第 1\/3 轮/);
  const retry = querySelector('#detail-waits').children[0].children.at(-1).children[0];
  await retry.click();
  assert.equal(writes.length, 0);
  assert.ok(prompts[0].includes(candidate));
  await retry.click();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].route, 'api/orchestrator/waits/w1/resolve');
  assert.deepEqual(writes[0].body, { action:'retry', repository: run.repository, sha: candidate, decisionId: writes[0].body.decisionId });
  run.context.sha = 'b'.repeat(40);
  const stale = await openBoard(view);
  assert.match(domText(stale.querySelector('#detail-waits')), /不一致/);
  assert.doesNotMatch(domText(stale.querySelector('#detail-waits')), /重新派审/);
});

async function openReview(artifacts, context = {}) {
  const run = { runId: 'r1', flowType: 'generic', repository: 'org/app', status: 'waiting',
    context: { sha: candidate, requireReview: true, ...context } };
  const binding = { repository: run.repository, pr: 12, sha: candidate };
  const wait = { runId: run.runId, waitId: 'w1', kind: 'approval', status: 'open', binding };
  const { querySelector, writes } = await openBoard({
    runs: [run], rootRunId: run.runId, waitsByRun: { r1: [wait] }, artifacts,
    stepsByRun: { r1: [{ stageGroup: 'review', status: context.reviewPaused ? 'waiting' : 'completed', label: '独立审查' }] },
  });
  assert.equal(writes.length, 0);
  return { wait: domText(querySelector('#detail-waits')), tree: domText(querySelector('#detail-tree')),
    cards: querySelector('#detail-artifacts').children.map(domText) };
}

test('看板按运行号与完整候选匹配逐项审查，历史版本和其他任务不能替代当次证据', async () => {
  const older = review({ sha: 'a'.repeat(39) + 'b' });
  const other = review({}, 1, 'r2');
  const first = await openReview([older, other]);
  assert.match(first.wait, /缺少.*审查/);
  assert.doesNotMatch(first.wait, /审查通过/);
  const { wait, cards } = await openReview([older, other, review({
    advisory: [{ path: 'export.js', line: 8, impact: '可补充说明', private: '不应展示' }],
  }, 2)]);
  assert.match(wait, /审查通过/);
  assert.match(cards[0], new RegExp(candidate));
  assert.match(cards[0], /AC1.*导出结果含标题/);
  assert.match(cards[0], /export\.js.*可补充说明/);
  assert.doesNotMatch(cards[0], /不应展示/);
  assert.match(cards[1], /历史/);
});

test('看板区分风险豁免、未审、失败和缺证，保留原结论与裁决归属', async () => {
  const failed = { ...check, result: 'fail', evidence: '缺少标题' };
  const report = { checks: [failed], blocking: [{ msg: '未保留标题' }], status: 'fail' };
  const waived = review({ ...report, status: 'waived', reason: '下个版本处理', decisionId: 'd-42', decidedBy: 'operator' }, 2);
  const { wait, cards } = await openReview([review(report), waived]);
  assert.match(wait, /豁免.*下个版本处理/);
  assert.match(cards[0], /豁免/);
  for (const field of ['d-42', 'operator', '未通过', '缺少标题', '未保留标题']) assert.ok(cards[0].includes(field));
  assert.match(cards[1], /历史/);
  assert.match((await openReview([review(report)])).wait, /审查未通过/);
  assert.match((await openReview([review({ status: 'waived', skipped: true, checks: [] })])).wait, /未审/);
  const missing = await openReview([review({ expectedCriteria: ['AC1', 'AC2'] })]);
  assert.match(missing.cards[0], /AC2.*缺少/);
  assert.doesNotMatch(missing.wait, /审查通过/);
  for (const payload of [{ checks: [] }, { checks: [failed] }, { checks: [{ ...check, evidence: '' }] },
    { checks: [{ ...check, result: 'unknown' }] }, { checks: undefined, sha: undefined, summary: '旧版私有摘要' }]) {
    const old = await openReview([review(payload)]);
    assert.doesNotMatch(old.wait, /审查通过/);
    assert.doesNotMatch(old.cards.join(''), /旧版私有摘要/);
  }
});

test('旧清单和未绑定候选的历史审查不显示为通过，派审暂停与人工豁免在步骤中区分', async () => {
  const checklist = item => ({ kind: 'checklist', name: 'delivery_checklist', runId: 'r1', version: 1,
    payload: { items: [{ id: 'review', title: '独立审查', source: 'agent', status: 'pass', ...item }] } });
  const old = await openReview([checklist(), review({ sha: undefined, checks: undefined })]);
  assert.match(old.cards[0], /历史记录未绑定候选.*待核实/);
  assert.match(old.cards[1], /历史审查记录/);
  assert.doesNotMatch(old.cards.join(''), /通过/);
  assert.match(old.tree, /独立审查 · 待核实/);
  assert.match((await openReview([], { reviewPaused: true })).tree, /等待启用派审/);
  const accepted = await openReview([review({ status: 'waived', reason: '暂时保留' }),
    checklist({ sha: candidate, status: 'waived', source: 'human', note: '暂时保留' })]);
  assert.match(accepted.tree, /独立审查 · 已豁免/);
  assert.match(accepted.cards[1], /人工.*暂时保留.*已豁免/);
  const custom = await openReview([checklist({ title: '人工复核表单' })], { requireReview: undefined });
  assert.match(custom.cards[0], /人工复核表单.*通过/);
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

test('看板 HTTP 和 CLI 对新旧审查故障只接受绑定候选的重派或取消', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-protocol-board-'));
  const filename = path.join(dir, 'registry.sqlite');
  const daemon = await startXieshuDaemon({filename, port:0, startScheduler:false});
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await daemon.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const env = {...process.env, XIESHU_PROJECT_STATE:filename, XIESHU_DAEMON_API:daemon.url, XIESHU_COMMUNICATION_HOME:dir};
  const repository = 'acme/demo';
  daemon.store.put({profile:{repository},state:'active'});
  const grant = role => grantAccess(daemon.store,{role,repository,api:daemon.url,env}).file;
  const wb = grant('workbench');
  env.XIESHU_OPERATOR_CREDENTIAL = grant('operator');
  await ctx.plugin(WebServer,{host:'127.0.0.1',port:0});
  await ctx.plugin(orchestrationBoard, {api:daemon.url,credentialFile:wb});
  const origin = ctx.webServer.getOrigin();
  const route = origin + '/xieshu/orchestration/api/orchestrator/';
  const store = daemon.store.orchestrator;
  const target = {repository,sha:candidate};
  const binding = {...target,reason:'无法解析审查回执'};
  for (const wait of [
    reviewProtocolWait({...binding,code:'malformed-report',failureCount:2}),
    {kind:'review_risk',binding,card:{title:'旧异常',actions:[{id:'accept',label:'接受风险'}]}},
  ]) {
    const {runId} = store.createRun({repository,flowType:'single-pr-delivery',currentStep:'reviewing',
      status:'waiting',context:{sha:candidate}});
    const {waitId} = store.openWait({runId,stepId:'reviewing',...wait});
    const view = await (await fetch(route+'runs/'+runId)).json();
    const [current] = view.waitsByRun[runId];
    assert.equal(current.kind,'review_protocol_error');
    assert.deepEqual(current.card.actions.map(a=>a.id),['retry','cancel']);
    const resolve = body => fetch(route+'waits/'+waitId+'/resolve',{method:'POST',
      headers:{'content-type':'application/json',origin},body:JSON.stringify({...target,decisionId:'d1',...body})});
    for (const invalid of [{action:'accept',reason:'放行'},{action:'reject'},{action:'retry',sha:'b'.repeat(40)}]) {
      assert.equal((await resolve(invalid)).status,409);
    }
    if (wait.kind === 'review_risk') {
      const result = await execFileAsync(process.execPath,[cli,'run','resolve',waitId,JSON.stringify({...target,action:'retry'})],{env});
      assert.equal(JSON.parse(result.stdout).wait.resolution.action,'retry');
    } else {
      assert.equal((await resolve({action:'retry'})).status,200);
    }
    assert.equal(store.getWait(waitId).status,'resolved');
  }
});
