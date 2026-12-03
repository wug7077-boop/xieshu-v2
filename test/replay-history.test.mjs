import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeContinuationPlan, STARTUP_CONTINUATION_PLAN } from '../src/domain/issue-continuation-plan.mjs';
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

// 改动前录制的旧历史：发现候选、审查待定和待批准都由 Workflow 每五秒读一次。
// 新代码必须按原路径重放，不能因为换成了观察 Activity 而重放失败。
for (const [name, file, workflowId] of [
  ['发现候选、审查待定与待批准的空闲轮询', 'idle-poll-before-watch.json', 'record-idle-poll'],
  ['返修候选的空闲轮询', 'awaiting-repair-poll-before-watch.json', 'record-awaiting-repair'],
]) {
  test(`replays the recorded idle polls before observations existed: ${name}`, async () => {
    const { events } = JSON.parse(await readFile(path.join(here, 'fixtures', file), 'utf8'));
    const timers = events.filter(event => event.eventType === 'EVENT_TYPE_TIMER_STARTED');
    assert.ok(timers.length >= 2, 'fixture must contain the five-second idle polls');
    const history = proto.temporal.api.history.v1.History.fromObject({ events });
    await Worker.runReplayHistory({ workflowsPath: path.resolve(here, '../src/engine/auto-workflow.ts') }, history, workflowId);
  });
}

test('replays the ambiguous feedback execution that closed before Workflow readback was available', async () => {
  const file = path.join(here, 'fixtures/feedback-closed-before-reconciliation.json');
  const { events } = JSON.parse(await readFile(file, 'utf8'));
  const end = events.at(-1).workflowExecutionCompletedEventAttributes.result.payloads[0];
  assert.equal(JSON.parse(Buffer.from(end.data, 'base64')).phase, 'reconciliation-required');
  const history = proto.temporal.api.history.v1.History.fromObject({ events });
  await Worker.runReplayHistory({ workflowsPath: path.resolve(here, '../src/engine/auto-workflow.ts') }, history, 'publish-ambiguous');
});

test('replays the pre-publish review that watched after candidate-changed', async () => {
  const file = path.join(here, 'fixtures/pre-publish-review-before-candidate-rediscovery.json');
  const { events } = JSON.parse(await readFile(file, 'utf8'));
  const advance = events.find(event => event.activityTaskScheduledEventAttributes?.activityType?.name === 'advanceIssueReview');
  const completion = events.find(event => event.activityTaskCompletedEventAttributes?.scheduledEventId === advance.eventId);
  const result = completion.activityTaskCompletedEventAttributes.result.payloads[0];
  assert.deepEqual(JSON.parse(Buffer.from(result.data, 'base64')), {status: 'candidate-changed'});
  assert.ok(events.slice(events.indexOf(completion) + 1).some(event =>
    event.activityTaskScheduledEventAttributes?.activityType?.name === 'watchPrePublishReview'));
  const history = proto.temporal.api.history.v1.History.fromObject({ events });
  await Worker.runReplayHistory({ workflowsPath: path.resolve(here, '../src/engine/auto-workflow.ts') }, history, 'review-report-changed');
});

for (const scenario of ['intake', 'continuation']) {
  test('replays the pre-gateway issue ' + scenario + ' history', async () => {
    const file = path.join(here, 'fixtures', 'issue-' + scenario + '-before-wake-gateway.json');
    const history = proto.temporal.api.history.v1.History.fromObject(JSON.parse(await readFile(file, 'utf8')));
    const scheduled = history.events.flatMap(event => event.activityTaskScheduledEventAttributes?.activityType?.name ?? []);
    assert.ok(scheduled.includes(scenario === 'intake' ? 'readAcceptanceBaseline' : 'sendIssueContinuation'));
    if (scenario === 'continuation') {
      const attachment = history.events.find(event => event.activityTaskScheduledEventAttributes?.activityType?.name === 'attachIssueConversation');
      const receipt = history.events.find(event => event.activityTaskCompletedEventAttributes?.scheduledEventId?.toString() === attachment.eventId.toString());
      const {registration} = JSON.parse(Buffer.from(receipt.activityTaskCompletedEventAttributes.result.payloads[0].data));
      const plan = normalizeContinuationPlan(STARTUP_CONTINUATION_PLAN, {issue: 7});
      assert.equal(registration.planDigest, createHash('sha256').update(JSON.stringify(plan)).digest('hex'));
    }
    await Worker.runReplayHistory({workflowsPath: path.resolve(here, '../src/engine/issue-intake.ts')}, history,
      scenario === 'intake' ? 'baseline-intake-205' : 'baseline-continuation-205-intake');
  });
}
