import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDeliveryCatalog } from '../packages/experiment-records/src/deliveries.mjs';

const workflowId = 'real-123';
const runId = '12345678-abcd-4321-bdca-123456789abc';
const repo = 'owner/project';
const sha = 'a'.repeat(40);
const merge = 'b'.repeat(40);
const completed = 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED';
const fingerprint = (value) =>
  createHash('sha256').update(value).digest('hex').slice(0, 12);
const finalState = { phase: 'merged', attempt: 1, pr: 2, sha, mergeSha: merge };

function payload(value) {
  return {
    payloads: [
      {
        metadata: { encoding: 'anNvbi9wbGFpbg==' },
        data: Buffer.from(JSON.stringify(value)).toString('base64'),
      },
    ],
  };
}

async function fixture(t) {
  const repository = await mkdtemp(path.join(os.tmpdir(), 'delivery-catalog-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const signoffRoot = path.join(repository, 'signoff');
  const directory = path.join(repository, 'docs', 'history');
  const raw = path.join(signoffRoot, workflowId);
  await mkdir(directory, { recursive: true });
  await mkdir(raw, { recursive: true });
  const catalog = createDeliveryCatalog({ repository, signoffRoot });
  const index = {
    workflowId,
    runId,
    repository: repo,
    pr: 'https://github.com/owner/project/pull/2',
    candidateSha: sha,
    mergeSha: merge,
    entrypoint: 'npm run task',
    controllerCommit: 'c'.repeat(40),
    profileDigest: 'd'.repeat(64),
    binding: {
      agent: 'claude',
      sessionKind: 'structured',
      workspaceFingerprint: fingerprint('trial-workspace'),
      sessionFingerprint: fingerprint('trial-session'),
      initialHead: '1'.repeat(40),
      branch: 'feat/123',
      prompt: 'private prompt',
      sessionId: 'sensitive-session',
    },
    targetBranch: 'main',
    ci: 'https://github.com/owner/project/actions/runs/3',
    requiredJob: 'candidate-test',
    decisionId: 'decision-123',
    eventCount: 2,
    events: [
      {
        eventId: 2,
        eventType: completed,
        phase: 'merged',
        mergeSha: merge,
        raw: '/secret',
      },
    ],
    rawEvidenceSha256: {},
    profile: '/private/profile.json',
    offlineReplay: 'passed',
  };
  const history = {
    events: [
      {
        eventId: '1',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
        workflowExecutionStartedEventAttributes: {
          workflowId,
          originalExecutionRunId: runId,
          workflowType: { name: 'autoSinglePr' },
          input: payload({
            repository: repo,
            branch: index.binding.branch,
            baseBranch: index.targetBranch,
            baseSha: index.binding.initialHead,
            workspaceIdentity: 'trial-workspace',
            sessionId: 'trial-session',
          }),
        },
      },
      {
        eventId: '2',
        eventType: completed,
        workflowExecutionCompletedEventAttributes: {
          result: payload(finalState),
        },
      },
    ],
  };
  const github = {
    base: 'main',
    head: sha,
    mergeSha: merge,
    merged: true,
    merged_at: '2026-11-21T06:10:01Z',
    number: 2,
    repository: repo,
    url: index.pr,
  };
  const save = (name = 'test-signoff.json') =>
    writeFile(path.join(directory, name), JSON.stringify(index));
  const archive = async (name, data) => {
    const contents = JSON.stringify(data);
    index.rawEvidenceSha256[name] = createHash('sha256')
      .update(contents)
      .digest('hex');
    await writeFile(path.join(raw, name), contents);
    await save();
  };
  await save();
  return {
    repository,
    signoffRoot,
    raw,
    directory,
    catalog,
    index,
    history,
    github,
    save,
    archive,
  };
}

test('工单按仓库与启动事件绑定，可回读旧签收索引未列出的工单', async (t) => {
  const { catalog, index, history, save, archive } = await fixture(t);
  const attrs = history.events[0].workflowExecutionStartedEventAttributes;
  const input = JSON.parse(Buffer.from(attrs.input.payloads[0].data, 'base64'));
  attrs.input = payload({ ...input, issue: 78 });
  await archive('history-final.json', history);
  assert.equal((await catalog.read(workflowId)).issue, 78);
  assert.equal((await catalog.event(workflowId, '1')).fields.issue, 78);
  index.issue = 78;
  await save();
  assert.equal((await catalog.list())[0].issue, 78);
  index.issue = 77;
  await save();
  await assert.rejects(catalog.read(workflowId), { status: 422 });
  index.issue = '78';
  await save();
  await assert.rejects(catalog.list(), { status: 422 });
});

test('签收目录在无本机原件时按索引观察完成单，只返回公开字段', async (t) => {
  const { catalog, index, repository } = await fixture(t);
  assert.deepEqual(await catalog.list(), [
    {
      workflowId,
      runId,
      repository: repo,
      pr: index.pr,
      candidateSha: sha,
      mergeSha: merge,
    },
  ]);
  const read = await catalog.read(workflowId);
  assert.equal(read.evidenceSource, 'index');
  assert.equal(read.githubReadback, null);
  assert.deepEqual(read.timeline.map((row) => [row.key, row.source, row.highlighted, row.time, row.elapsedMs]),
    [['2', 'index', true, null, null]]);
  assert.equal(
    read.binding.sessionFingerprint,
    index.binding.sessionFingerprint,
  );
  assert.doesNotMatch(
    JSON.stringify(read),
    /private|secret|sensitive|rawEvidenceSha256/,
  );
  assert.deepEqual(await catalog.event(workflowId, '2'), {
    eventId: 2,
    eventType: completed,
    source: 'index',
    fields: { phase: 'merged', mergeSha: merge },
  });
  assert.equal(
    (await createDeliveryCatalog({ repository }).read(workflowId))
      .evidenceSource,
    'index',
  );
  await assert.rejects(catalog.event(workflowId, '1'), { status: 404 });
  await assert.rejects(catalog.event(workflowId, '02'), { status: 404 });
  await assert.rejects(catalog.read('../other'), { status: 404 });
  assert.deepEqual(
    await createDeliveryCatalog({
      repository: path.join(repository, 'empty'),
    }).list(),
    [],
  );
});

test('时间线合并来源，保留同刻事件、纳秒顺序和可回读的普通节点', async (t) => {
  const { catalog, index, history, github, archive } = await fixture(t);
  const [start, end] = history.events;
  start.eventTime = '2026-11-21T06:10:00.999999999Z';
  end.eventId = '4';
  end.eventTime = '2026-11-21T06:10:02Z';
  const time = '2026-11-21T06:10:01.000000100Z';
  history.events = [start, {
    eventId: '2', eventTime: time, eventType: 'EVENT_TYPE_WORKFLOW_TASK_SCHEDULED',
    workflowTaskScheduledEventAttributes: {},
  }, {
    eventId: '3', eventTime: time, eventType: 'EVENT_TYPE_WORKFLOW_TASK_STARTED',
    workflowTaskStartedEventAttributes: { scheduledEventId: '2' },
  }, end];
  index.events[0].eventId = index.eventCount = 4;
  await archive('history-final.json', history);
  await archive('github-final.json', github);
  const { timeline } = await catalog.read(workflowId);
  assert.deepEqual(timeline.map((row) => row.key), ['1', 'github-merged', '2', '3', '4']);
  assert.deepEqual(timeline.map((row) => [row.displayId, row.layer]), [
    ['#1', 'engine'], ['GitHub #3', 'domain'], ['#2', 'engine'], ['#3', 'engine'], ['#4', 'engine'],
  ]);
  assert.ok(timeline.every((row) => row.presentation.icon && row.presentation.status && row.presentation.description));
  assert.deepEqual(timeline.slice(0, 4).map((row) => row.elapsedMs), [null, 0.000001, 0.0001, 0]);
  assert.deepEqual(timeline.filter((row) => row.highlighted).map((row) => row.key), ['4']);
  const event = await catalog.event(workflowId, '3');
  assert.equal(event.time, time);
  assert.equal(event.fields.scheduledEventId, 2);
  assert.equal(event.step.layer, 'engine');
  assert.deepEqual(event.step.relatedEventIds, ['2']);
  const receipt = await catalog.event(workflowId, 'github-merged');
  assert.equal(receipt.evidenceFile, 'github-final.json');
  assert.equal(receipt.time, github.merged_at);
  await assert.rejects(catalog.event(workflowId, 'github-check-started'), { status: 404 });
  await assert.rejects(catalog.event(workflowId, '5'), { status: 404 });
});

test('独立核对 GitHub 回读和 Temporal 历史原件', async (t) => {
  const { catalog, index, history, github, archive, save, raw } =
    await fixture(t);
  await archive('github-final.json', github);
  const read = await catalog.read(workflowId);
  assert.equal(read.evidenceSource, 'index');
  assert.deepEqual(read.githubReadback, {
    merged: true,
    mergedAt: github.merged_at,
  });
  assert.deepEqual(read.timeline.map((row) => row.key), ['github-merged', '2']);
  assert.equal(read.timeline[1].elapsedMs, null);
  await archive('history-final.json', history);
  const actual = await catalog.event(workflowId, 2);
  assert.equal(actual.source, 'history');
  assert.equal(actual.fields.phase, 'merged');
  assert.equal(actual.fields.mergeSha, merge);
  await rm(path.join(raw, 'github-final.json'));
  assert.equal((await catalog.read(workflowId)).githubReadback, null);
  index.rawEvidenceSha256['history-final.json'] = '1'.repeat(64);
  await save();
  await assert.rejects(catalog.event(workflowId, 2), { status: 422 });
  await archive('history-final.json', history);
  await archive('github-final.json', { ...github, head: merge });
  await assert.rejects(catalog.read(workflowId), { status: 422 });
  await archive('github-final.json', github);
  await writeFile(
    path.join(raw, 'github-final.json'),
    JSON.stringify({ ...github, number: 9 }),
  );
  await assert.rejects(catalog.read(workflowId), { status: 422 });
});

test('拒绝其他 Run、冲突的索引、非本仓 URL 和历史事件错引', async (t) => {
  const { catalog, index, history, archive, save, directory } =
    await fixture(t);
  await archive('history-final.json', history);
  index.runId = 'aaaaaaaa-abcd-4321-bdca-123456789abc';
  await save();
  await assert.rejects(catalog.read(workflowId), { status: 422 });
  await save('duplicate-signoff.json');
  await assert.rejects(catalog.list(), { status: 409 });
  await rm(path.join(directory, 'duplicate-signoff.json'));
  index.runId = runId;
  index.binding.sessionFingerprint = '1'.repeat(12);
  await save();
  await assert.rejects(catalog.read(workflowId), { status: 422 });
  index.binding.sessionFingerprint = fingerprint('trial-session');
  index.events[0].mergeSha = sha;
  await save();
  await assert.rejects(catalog.read(workflowId), { status: 422 });
  index.events[0].mergeSha = merge;
  index.events[0].eventType = 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED';
  await save();
  await assert.rejects(catalog.event(workflowId, 2), { status: 422 });
  index.pr = 'https://github.com/other/project/pull/2';
  await save();
  await assert.rejects(catalog.list(), { status: 422 });
});

test('历史文件、交付目录和索引的软链接无法绕过目录边界', async (t) => {
  const { catalog, raw, directory, repository } = await fixture(t);
  await symlink('/missing-target', path.join(raw, 'history-final.json'));
  await assert.rejects(catalog.read(workflowId), { status: 422 });
  await rm(raw, { recursive: true });
  await symlink(repository, raw);
  await assert.rejects(catalog.read(workflowId), { status: 422 });
  await symlink(
    path.join(directory, 'test-signoff.json'),
    path.join(directory, 'other-signoff.json'),
  );
  await assert.rejects(catalog.list(), { status: 422 });
});

test('含待审活动结果的交付仍能完整投影，详情读取不再失败', async (t) => {
  const { catalog, index, history, archive } = await fixture(t);
  const review = { sha, status: 'awaiting-review', reason: 'missing-conclusion' };
  history.events = [history.events[0], {
    eventId: '2',
    eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
    activityTaskScheduledEventAttributes: {
      activityType: { name: 'readCandidate' },
      input: payload({ repository: repo }),
    },
  }, {
    eventId: '3',
    eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
    activityTaskCompletedEventAttributes: {
      scheduledEventId: '2',
      result: payload({ review }),
    },
  }, { ...history.events[1], eventId: '4' }];
  index.eventCount = 4;
  index.events = [{ eventId: 4, eventType: completed, phase: 'merged', mergeSha: merge, raw: '/secret' }];
  await archive('history-final.json', history);
  const read = await catalog.read(workflowId);
  const reviewRow = read.timeline.find((row) => row.key === '3');
  assert.deepEqual(reviewRow.presentation, {
    status: '待审', icon: '◷', tone: 'waiting',
    description: '等待该候选的独立审查', group: '会话、候选与 PR',
  });
});
