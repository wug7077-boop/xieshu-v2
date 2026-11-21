import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from '@temporalio/worker';
import proto from '@temporalio/proto';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(here, 'fixtures/single-pr-78-events.json');
const workflowPath = path.resolve(here, '../src/engine/workflow.ts');
const replayWorkflowId = 'replay-workflow-001';

test('replays the sanitized completed single-PR history offline', async () => {
  const history = JSON.parse(await readFile(fixturePath, 'utf8'));
  assert.equal(history.events.length, 78, 'fixture must retain the full recorded event history');
  assert.equal(history.events.at(-1).eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED');

  const typedHistory = proto.temporal.api.history.v1.History.fromObject(history);
  await Worker.runReplayHistory({ workflowsPath: workflowPath }, typedHistory, replayWorkflowId);
});

test('replays the ambiguous feedback execution that closed before Workflow readback was available', async () => {
  const file = path.join(here, 'fixtures/feedback-closed-before-reconciliation.json');
  const { events } = JSON.parse(await readFile(file, 'utf8'));
  const end = events.at(-1).workflowExecutionCompletedEventAttributes.result.payloads[0];
  assert.equal(JSON.parse(Buffer.from(end.data, 'base64')).phase, 'reconciliation-required');
  const history = proto.temporal.api.history.v1.History.fromObject({ events });
  await Worker.runReplayHistory({ workflowsPath: path.resolve(here, '../src/engine/auto-workflow.ts') }, history, 'publish-ambiguous');
});
