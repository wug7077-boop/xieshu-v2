import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import ExperimentRecords from '@xieshu-v2/experiment-records';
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
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const origin = ctx.webServer.getOrigin();
  const url = origin + '/xieshu/experiments/';
  assert.equal((await fetch(url)).status, 404);
  const ui = await ctx.plugin(workbench);
  assert.equal((await fetch(url)).status, 200);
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
  assert.equal((await (await fetch(experiment)).json()).state, 'idle');
  const post = (headers, body = '{}') =>
    fetch(experiment, { method: 'POST', headers, body });
  assert.equal(
    (await post({ 'Content-Type': 'application/json' })).status,
    403,
  );
  assert.equal(
    (
      await post({
        Origin: 'https://example.invalid',
        'Content-Type': 'application/json',
      })
    ).status,
    403,
  );
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'text/plain' })).status,
    415,
  );
  assert.equal(
    (
      await post(
        { Origin: origin, 'Content-Type': 'application/json' },
        '{"revision":"other"}',
      )
    ).status,
    400,
  );
  await ui.dispose();
  assert.equal((await fetch(url)).status, 404);
  assert.deepEqual((await ctx.experimentRecords.list()).runs, []);
  await ctx.plugin(workbench);
  assert.equal((await fetch(url)).status, 200);
  await records.dispose();
  assert.equal((await fetch(url)).status, 404);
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
    workflowExecutionStartedEventAttributes: {},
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
  const live = await (await layers('publish-green')).json();
  assert.equal(live.source, 'capture');
  assert.equal(live.rows[0].eventId, '1');
  const stored = await (await layers('publish-repair')).json();
  assert.equal(stored.source, 'recorded-trace');
  assert.equal(stored.rows[0].eventId, '7');
  const historical = await (await layers('publish-ambiguous')).json();
  assert.equal(historical.coverage, 'summary');
  assert.equal(historical.rows[0].layer, 'pattern');
  await writeFile(file, raw + ' ');
  assert.equal((await layers('publish-green')).status, 409);
});
