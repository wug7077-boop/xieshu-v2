import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import { Connection } from '@temporalio/client';
import ExperimentRecords from '@xieshu-v2/experiment-records';
import ExperimentRunner from '@xieshu-v2/experiment-runner';
import * as workbench from '@xieshu-v2/experiment-workbench';

test('Cordis owns the records service and releases the HTTP routes on unload', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-workbench-test-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const records = await ctx.plugin(ExperimentRecords, {
    repository: dir,
    roots: [dir],
  });
  assert.deepEqual((await ctx.experimentRecords.list()).runs, []);
  assert.equal(ctx.experimentRecords.deliveries, ctx.deliveryRecords);
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const origin = ctx.webServer.getOrigin();
  const url = origin + '/xieshu/experiments/';
  assert.equal((await fetch(url)).status, 404);
  const ui = await ctx.plugin(workbench);
  assert.equal((await fetch(url)).status, 200);
  const experimentsCss = await fetch(url + 'shell.css');
  assert.equal(experimentsCss.status, 200);
  assert.match(experimentsCss.headers.get('content-type') ?? '', /text\/css/);
  assert.match(experimentsCss.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  const experimentsPage = await (await fetch(url)).text();
  assert.match(experimentsPage, /<aside class="wb-nav">/);
  assert.match(experimentsPage, /href="\/xieshu\/experiments\/" aria-current="page"/);
  assert.match(experimentsPage, /href="shell\.css"/);
  assert.equal((await fetch(url + 'deliveries')).status, 200);
  const deliveriesPage = await (await fetch(url + 'deliveries')).text();
  assert.match(deliveriesPage, /href="\/xieshu\/experiments\/deliveries" aria-current="page"/);
  assert.match(deliveriesPage, /id="project-selector"/);
  assert.match(deliveriesPage, /id="delivery-project"[\s\S]*全部项目/);
  // 观察配置没有装配项目接入，名单路由缺席。
  assert.equal(
    (await fetch(origin + '/xieshu/projects/api/projects')).status,
    404,
  );
  const deliveries = url + 'api/deliveries';
  assert.deepEqual(await (await fetch(deliveries)).json(), []);
  assert.deepEqual(await (await fetch(deliveries + '?withStatus=1')).json(), {
    deliveries: [],
    liveStatus: { status: 'disabled' },
  });
  const historyDir = path.join(dir, 'docs', 'history');
  await mkdir(historyDir, { recursive: true });
  const signoffPath = path.join(historyDir, 'claude-task-signoff.json');
  await copyFile(new URL('../docs/history/claude-task-signoff.json', import.meta.url), signoffPath);
  const [pilot] = await (await fetch(deliveries)).json();
  assert.equal(pilot.workflowId, 'v2-claude-sum-iterable-01');
  const pilotUrl = deliveries + '/' + pilot.workflowId;
  const delivery = await (await fetch(pilotUrl)).json();
  assert.equal(delivery.evidenceSource, 'index');
  assert.equal(delivery.githubReadback, null);
  assert.equal(delivery.binding.agent, 'claude');
  assert.equal(delivery.eventCount, 51);
  assert.equal(delivery.timeline.length, 9);
  assert.ok(delivery.timeline.every((row) => row.source === 'index' && row.time === null && row.highlighted));
  const runQuery = '?runId=' + pilot.runId;
  assert.deepEqual(await (await fetch(pilotUrl + runQuery)).json(), delivery);
  for (const eventId of [37, 46, 51]) {
    const eventUrl = pilotUrl + '/events/' + eventId;
    const event = await (await fetch(eventUrl)).json();
    assert.equal(event.eventId, eventId);
    assert.equal(event.source, 'index');
    assert.deepEqual(await (await fetch(eventUrl + runQuery)).json(), event);
    assert.equal((await fetch(eventUrl, { method: 'POST' })).status, 405);
  }
  assert.equal((await fetch(pilotUrl + '/events/52')).status, 404);
  const result = await fetch(url + 'api/runs');
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).runs, []);
  assert.equal((await fetch(url + 'api/runs', { method: 'POST' })).status, 405);
  assert.equal(
    (
      await fetch(url + 'api/runs', {
        headers: { Origin: 'https://example.invalid' },
      })
    ).status,
    403,
  );
  const experiment = url + 'api/experiment';
  const post = (headers, body = '{}') =>
    fetch(experiment, { method: 'POST', headers, body });
  assert.equal((await fetch(experiment)).status, 404);
  assert.equal((await fetch(experiment, { method: 'HEAD' })).status, 404);
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'application/json' })).status,
    404,
  );

  let eventUrl = pilotUrl + '/events/46';
  let event = await (await fetch(eventUrl)).json();
  assert.equal(event.eventId, 46);
  assert.equal(event.source, 'index');

  const runner = await ctx.plugin(ExperimentRunner, { repository: dir });
  assert.equal((await (await fetch(experiment)).json()).state, 'idle');
  assert.equal((await fetch(experiment, { method: 'HEAD' })).status, 200);
  const missingOrigin = await post({ 'Content-Type': 'application/json' });
  assert.equal(missingOrigin.status, 403);
  const missingOriginBody = await missingOrigin.json();
  assert.equal(typeof missingOriginBody.error, 'string');
  assert.ok(missingOriginBody.error.length > 0);
  assert.equal(missingOriginBody.message, undefined);

  const foreignOrigin = await post({
    Origin: 'https://example.invalid',
    'Content-Type': 'application/json',
  });
  assert.equal(foreignOrigin.status, 403);
  assert.equal(typeof (await foreignOrigin.json()).error, 'string');

  const badType = await post({ Origin: origin, 'Content-Type': 'text/plain' });
  assert.equal(badType.status, 415);
  assert.equal(typeof (await badType.json()).error, 'string');

  const badBody = await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    '{"revision":"other"}',
  );
  assert.equal(badBody.status, 400);
  assert.equal(typeof (await badBody.json()).error, 'string');

  await runner.dispose();
  assert.equal((await fetch(experiment)).status, 404);
  assert.equal((await fetch(experiment, { method: 'HEAD' })).status, 404);
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'application/json' })).status,
    404,
  );
  event = await (await fetch(eventUrl)).json();
  assert.equal(event.eventId, 46);
  assert.equal(event.source, 'index');
  assert.equal((await fetch(eventUrl, { method: 'POST' })).status, 405);
  assert.equal((await fetch(deliveries)).status, 200);

  const runnerAgain = await ctx.plugin(ExperimentRunner, { repository: dir });
  assert.equal((await (await fetch(experiment)).json()).state, 'idle');
  event = await (await fetch(eventUrl)).json();
  assert.equal(event.eventId, 46);
  assert.equal(event.source, 'index');
  await runnerAgain.dispose();
  await ui.dispose();
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(deliveries)).status, 404);
  assert.deepEqual((await ctx.experimentRecords.list()).runs, []);
  assert.equal((await ctx.deliveryRecords.list())[0].workflowId, pilot.workflowId);
  await ctx.plugin(workbench);
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(pilotUrl)).status, 200);

  const signoff = JSON.parse(await readFile(signoffPath));
  signoff.pr = signoff.pr.replace(signoff.repository, 'local/.github');
  signoff.ci = signoff.ci.replace(signoff.repository, 'local/.github');
  signoff.repository = 'local/.github';
  signoff.targetBranch = '发布/稳定';
  signoff.binding.branch = 'abc+123';
  await writeFile(signoffPath, JSON.stringify(signoff));
  assert.equal((await (await fetch(deliveries)).json())[0].repository, signoff.repository);
  const updated = await (await fetch(pilotUrl + runQuery)).json();
  assert.equal(updated.targetBranch, signoff.targetBranch);
  assert.equal(updated.binding.branch, signoff.binding.branch);

  await records.dispose();
  assert.equal((await fetch(url)).status, 404);
  assert.equal(ctx.get('deliveryRecords'), undefined);
});

test('the records bundle owns the optional delivery connection across unload and reload', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-delivery-connection-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const lazy = t.mock.method(Connection, 'lazy');
  const close = t.mock.method(Connection.prototype, 'close');
  const config = { repository: root, roots: [] };
  const archiveOnly = await ctx.plugin(ExperimentRecords, config);
  assert.equal(lazy.mock.callCount(), 0);
  await archiveOnly.dispose();

  const temporalAddress = '127.0.0.1:7233';
  const live = await ctx.plugin(ExperimentRecords, { ...config, temporalAddress });
  const deliveries = ctx.deliveryRecords;
  assert.equal(lazy.mock.callCount(), 1);
  assert.equal(lazy.mock.calls[0].arguments[0].address, temporalAddress);
  assert.deepEqual((await ctx.experimentRecords.list()).runs, []);
  await live.dispose();
  assert.equal(ctx.get('deliveryRecords'), undefined);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(close.mock.calls[0].this, lazy.mock.calls[0].result);
  await assert.rejects(deliveries.read('task-1'), { status: 503 });

  const reloaded = await ctx.plugin(ExperimentRecords, { ...config, temporalAddress });
  assert.notEqual(ctx.deliveryRecords, deliveries);
  assert.equal(lazy.mock.callCount(), 2);
  await reloaded.dispose();
  assert.equal(close.mock.callCount(), 2);
  assert.equal(close.mock.calls[1].this, lazy.mock.calls[1].result);
});

test('layers API preserves capture, archived projection and older summary granularity', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-layer-http-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const runDir = path.join(root, 'fixture');
  const sideDir = path.join(runDir, 'candidate');
  await mkdir(sideDir, { recursive: true });
  const event = {
    eventId: '1',
    eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
    eventTime: {seconds: '10', nanos: 123456789},
    workflowExecutionStartedEventAttributes: { attempt: 1 },
  };
  const file = path.join(sideDir, 'publish-green.json');
  const raw = JSON.stringify({
    history: { events: [event] },
    state: { phase: 'merged' },
  });
  await writeFile(file, raw);
  const record = {
    id: 'fixture',
    status: 'passed',
    sides: {
      candidate: {
        scenarios: {
          'publish-green': {
            captureFile: 'candidate/publish-green.json',
            captureSha256: createHash('sha256').update(raw).digest('hex'),
          },
          'publish-repair': {
            layerTrace: {
              coverage: 'history',
              phase: 'merged',
              rows: [{ eventId: '7', layer: 'pattern', title: '读取候选结果' }],
            },
          },
          'publish-ambiguous': {
            phase: 'reconciliation-required',
            steps: [
              {
                stage: 'feedback-delivery',
                eventId: '15',
                outcome: 'unknown',
              },
            ],
          },
        },
      },
    },
  };
  await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify(record));
  await ctx.plugin(ExperimentRecords, { repository: root, roots: [root] });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  await ctx.plugin(workbench);
  const api = ctx.webServer.getOrigin() + '/xieshu/experiments/api/runs';
  const {
    runs: [run],
  } = await (await fetch(api)).json();
  const layers = (scenario) =>
    fetch(api + '/' + run.key + '/layers/candidate/' + scenario);
  const asset = await fetch(new URL('../experiment-human-detail.js', api));
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  const live = await (await layers('publish-green')).json();
  assert.equal(live.source, 'capture');
  assert.equal(live.rows[0].eventId, '1');
  assert.equal(live.evidenceFile, 'candidate/publish-green.json');
  assert.deepEqual(live.eventEvidence['1'], {
    eventType: event.eventType,
    time: '1970-01-01T00:00:10.123456789Z',
    fields: { attempt: 1 },
  });
  const stored = await (await layers('publish-repair')).json();
  assert.equal(stored.source, 'recorded-trace');
  assert.equal(stored.rows[0].eventId, '7');
  const historical = await (await layers('publish-ambiguous')).json();
  assert.equal(historical.coverage, 'summary');
  assert.equal(historical.rows[0].layer, 'pattern');
  for (const archive of [stored, historical]) {
    assert.equal(archive.eventEvidence, undefined);
    assert.equal(archive.evidenceFile, undefined);
  }
  for (const trace of [live, stored, historical]) {
    assert.equal(trace.display.length, trace.rows.length);
    assert.ok(trace.display.every(({ status, icon, tone }) => status && icon && tone));
    assert.ok(trace.rows.every(row => !Object.hasOwn(row, 'display')));
  }
  await writeFile(file, raw + ' ');
  assert.equal((await layers('publish-green')).status, 409);
});
