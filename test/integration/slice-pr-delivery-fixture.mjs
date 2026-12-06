import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { git } from './publication-fixture.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';

const run = promisify(execFile);
const shaPattern = /^[a-f0-9]{40}$/;
const parseLines = text => text.split('\n').filter(Boolean).map(line => JSON.parse(line));
const value = field => {
  const data = field?.payloads?.[0]?.data;
  return data?.length ? JSON.parse(Buffer.from(data, 'base64').toString('utf8')) : undefined;
};
const eventId = event => String(event.eventId);
const firstLine = text => {
  const line = text.split('\n').find(row => row.startsWith('{"workflowId":'));
  return line && JSON.parse(line);
};
const countWrites = records => ({
  push: records.filter(row => row.action === 'push').length,
  post: records.filter(row => row.method === 'POST' && row.action !== 'rerun-check').length,
  put: records.filter(row => row.method === 'PUT').length,
});

const gitShim = `#!/bin/sh
case "$1:$2" in
  "fetch:$SLICE_PR_URL")
    shift 2
    exec "$SLICE_PR_REAL_GIT" fetch "$SLICE_PR_REMOTE" "$@" ;;
  "push:$SLICE_PR_URL")
    shift 2
    for arg in "$@"; do last="$arg"; done
    "$SLICE_PR_REAL_GIT" push "$SLICE_PR_REMOTE" "$@"
    code=$?
    node -e 'const [sha,ref]=process.argv[1].split(":");require("node:fs").appendFileSync(process.env.SLICE_PR_LEDGER,JSON.stringify({action:"push",sha,branch:ref?.replace(/^refs\\/heads\\//,""),ok:process.argv[2]==="0"})+"\\n")' "$last" "$code"
    exit "$code" ;;
  'ls-remote:--refs')
    if [ "$3" = "$SLICE_PR_URL" ]; then
      shift 3
      exec "$SLICE_PR_REAL_GIT" ls-remote --refs "$SLICE_PR_REMOTE" "$@"
    fi ;;
esac
exec "$SLICE_PR_REAL_GIT" "$@"
`;

async function setupTransport({root, env, sourcePlan, sourceReport, trees, failFirstB, failCi}) {
  const nativeFile = path.join(root, 'native.json');
  const native = JSON.parse(await readFile(nativeFile, 'utf8'));
  const source = native.repo.path;
  const [{baseSha}] = sourcePlan;
  const integration = {
    id: native.repo.id + '::' + path.join(root, 'integration'),
    repoId: native.repo.id, projectId: native.repo.projectId, path: path.join(root, 'integration'),
    branch: 'refs/heads/trial/integration', baseRef: 'refs/remotes/origin/main',
    identity: {key: 'wt2:local:afce73c4-6786-4d8e-995d-000000000003', executionHostId: 'local'},
  };
  const remote = path.join(root, 'remote.git');
  const bin = path.join(root, 'bin');
  const ledger = path.join(root, 'publication.jsonl');
  const pullsPath = path.join(root, 'pulls');
  const config = path.join(root, 'publication.json');
  const failedSha = failFirstB ? sourceReport.result?.slices.find(slice => slice.id === 'B')?.candidate.sha : undefined;
  const failedBranch = failCi ? failFirstB ? 'trial/slice-B' : 'trial/integration' : undefined;
  const numbers = Object.fromEntries([...trees, integration].map((tree,index) =>
    [tree.branch.slice('refs/heads/'.length), 41 + index]));
  await git(source, 'worktree', 'add', '-b', 'trial/integration', integration.path, baseSha);
  await git(root, 'init', '--bare', '-b', 'main', remote);
  await git(source, 'push', remote, baseSha + ':refs/heads/main');
  await Promise.all([mkdir(bin), mkdir(pullsPath)]);
  await Promise.all([
    writeFile(nativeFile, JSON.stringify({...native, trees: [...native.trees, integration]})),
    writeFile(config, JSON.stringify({repository: sourceReport.repository, issue: sourceReport.issue, remote, ledger, pullsPath,
      numbers, failedSha, failedBranch})),
    copyFile(new URL('./slice-pr-delivery-gh.cjs', import.meta.url), path.join(bin, 'gh.cjs')),
    // Keep the module format explicit even if the temp directory inherits an ESM package scope.
    writeFile(path.join(bin, 'gh'), '#!/bin/sh\nexec node "$0.cjs" "$@"\n'),
    writeFile(path.join(bin, 'git'), gitShim),
    writeFile(ledger, ''),
  ]);
  await Promise.all(['git', 'gh'].map(file => chmod(path.join(bin, file), 0o755)));
  const realGit = (await run('which',['git'])).stdout.trim();
  return {integration, baseSha, remote, ledger, numbers, env: {...env, PATH: bin + path.delimiter + env.PATH,
    SLICE_PR_CONFIG: config, SLICE_PR_REPAIR: failFirstB ? '1' : '0', SLICE_PR_REMOTE: remote, SLICE_PR_URL:'https://github.com/' + sourceReport.repository + '.git',
    SLICE_PR_REAL_GIT:realGit, SLICE_PR_LEDGER:ledger,
    GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z', GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z',
  }};
}

async function tryQuery(handle) {
  try { return await handle.query('state'); }
  catch (error) {
    if (['QueryNotRegisteredError','QueryRejectedError','WorkflowNotFoundError'].includes(error.name)) return null;
    throw error;
  }
}

function activityCompletions(history) {
  const activities = new Map();
  const completions = [];
  for (const event of history.events) {
    const schedule = event.activityTaskScheduledEventAttributes;
    const done = event.activityTaskCompletedEventAttributes;
    if (schedule) activities.set(eventId(event), schedule);
    if (done) {
      const scheduled = activities.get(String(done.scheduledEventId));
      completions.push({eventId:eventId(event), activity:scheduled?.activityType.name,
        context:value(scheduled?.input), result:value(done.result)});
    }
  }
  return completions;
}

function childPoints(history, {workflowId, pr, sha, mergeSha, approval}) {
  const completions = activityCompletions(history);
  const find = (activity, matches) => completions.find(row => row.activity === activity && matches(row.result))?.eventId;
  const gate = (id, matches) => completions.find(row => row.context?.gate?.id === id && row.context.target.pr === pr &&
    row.context.target.sha === sha && row.result?.verdict === 'pass' && matches(row.result.receipt))?.eventId;
  const v2 = history.events[0].workflowExecutionStartedEventAttributes.workflowType.name === 'deliveryCoreV2';
  const published = v2 ? gate('publication-readback', result => result?.pr === pr && result.head === sha && result.remoteHead === sha) :
    find('confirmCreatedPublication', result => result?.pr === pr && result.head === sha && result.status === 'confirmed') ??
      find('publishCandidate', result => result?.pr === pr && result.head === sha);
  const ci = v2 ? gate('candidate-verification', result => result?.headSha === sha && result.pr === pr) :
    find('inspectCandidate', result => result?.head === sha && result.status === 'passed');
  const approved = history.events.find(event => {
    const accepted = event.workflowExecutionUpdateAcceptedEventAttributes;
    if (accepted?.acceptedRequest?.input?.name !== 'approve') return false;
    return value(accepted.acceptedRequest.input.args)?.decisionId === approval.decisionId;
  });
  const rerun = v2 && gate('verification-rerun', result => result?.expectedAttempt === result?.previousAttempt + 1);
  const verifiedRerun = v2 && gate('verified-rerun', result => result?.headSha === sha && result.pr === pr);
  const merge = v2 ? gate('merge-candidate', result => result?.mergeSha === mergeSha) :
    find('mergeCandidate', result => result?.mergeSha === mergeSha);
  const completed = history.events.at(-1);
  assert.ok(published && ci && approved && merge && completed.workflowExecutionCompletedEventAttributes, workflowId + ' history checkpoints');
  if (v2) assert.ok(rerun && verifiedRerun, workflowId + ' history records verification rerun');
  const points = {published, ci, approval:eventId(approved), ...(v2 && {rerun, verifiedRerun}), merge, completed:eventId(completed)};
  const order = Object.values(points).map(Number);
  assert.deepEqual(order, order.toSorted((a,b) => a-b));
  return points;
}

function assertSliceStore(directory, {workflowId, runId, sha, initialSha = sha}, {repair = false, lostFeedback = false} = {}) {
  const store = openProjectStore(path.join(directory, workflowId, 'delivery-core.sqlite'), {readOnly: true});
  try {
    const events = store.transitionEvents(workflowId, runId);
    assert.equal(events[0]?.kind, 'delivery.registered');
    assert.equal(events.at(-1)?.kind, 'delivery.merged');
    for (const [stage, targetSha, gates] of [
      ['pre-publish', initialSha, ['push-initial-candidate', 'publish-candidate']],
      ...(repair ? [['feedback', initialSha, ['author-feedback']], ['pre-publish', sha, ['push-initial-candidate', 'publish-candidate']]] : []),
      ['pre-merge', sha, ['verification-rerun', 'merge-candidate']],
    ]) {
      const intents = store.gateIntents({instanceId: runId, stage, targetSha});
      assert.deepEqual(intents.map(intent => intent.gateId).sort(), gates.sort());
      const expectedState = stage === 'feedback' && lostFeedback ? 'reconcile-required' : 'confirmed';
      assert.ok(intents.every(intent => intent.state === expectedState));
    }
  } finally { store.close(); }
}

export async function measureSlicePrDelivery({output, mode, failCi, root, profile, trees, env, client, sourcePlan, sourceReport, sourceHistory,
  start, terminate, waitFor, executions, ledger: orcaLedger, submit}) {
  assert.ok(['split', 'combined', 'split-repair'].includes(mode));
  const repairTrial = mode === 'split-repair';
  const transport = await setupTransport({root, env, sourcePlan, sourceReport, trees, failFirstB: repairTrial, failCi});
  const {integration, baseSha, numbers, remote} = transport;
  const evidence = (name, data) => writeFile(path.join(output, name + '.json'), JSON.stringify(data, null, 2) + '\n');
  const calls = async () => parseLines(await readFile(transport.ledger, 'utf8'));
  const cli = [];
  const {repository, controllerCommit, issue, workflowId:sourceWorkflowId, runId:sourceRunId = null} = sourceReport;
  const source = sourceReport.status === 'passed' ? {
    status:'passed', completedEventId:sourceReport.points.completed,
    slices:sourceReport.result.slices.map(({id, workspaceIdentity, baseSha, binding, candidate}) =>
      ({id, workspaceIdentity, branch:binding.branch, baseSha, sha:candidate.sha})),
  } : {status:'unsupported', completedEventId:null, slices:[]};
  const common = {mode, repository, controllerCommit, sourceWorkflowId, sourceRunId, source, ...(issue !== undefined && {issue})};
  const persist = async (report, history = null, children = [], feedback = []) => {
    await Promise.all([
      evidence('report', report), evidence('history', history), evidence('children', children),
      evidence('cli', cli), evidence('collection-history', sourceHistory),
      calls().then(rows => evidence('transport', [...rows, ...feedback])),
    ]);
    console.log(JSON.stringify({scenario:'slice-pr-' + mode, status:report.status, workflowId:report.workflowId,
      runId:report.runId, writeCounts:report.writeCounts, points:report.points}));
  };

  async function invoke(step, action, args) {
    const row = {step, worker:step};
    cli.push(row);
    const process = await start('npm', ['run', '--silent', action, '--', ...args], transport.env, 'delivery-' + step);
    const receipt = async () => firstLine(await readFile(process.log, 'utf8'));
    const complete = async () => {
      Object.assign(row, await process.child.done);
      const valid = await receipt();
      if (valid) Object.assign(row, {workflowId:valid.workflowId, runId:valid.runId});
      return row;
    };
    return {...process, receipt, complete, row};
  }
  // The earliest baseline has no S13 Run either. Call its existing CLI with a well-formed probe and retain the actual rejection.
  const requestedSource = sourceRunId ?? '00000000-0000-4000-8000-000000000001';
  const argsFor = selected => ['--publish-slices', sourceWorkflowId, requestedSource, selected, profile,
    ...(selected === 'combined' ? [integration.identity.key, baseSha] : [])];
  const workflowSource = await readFile(new URL('../../src/engine/slice-pr-delivery.ts', import.meta.url), 'utf8')
    .catch(error => { if (error.code !== 'ENOENT') throw error; return ''; });
  const workflowType = /startChild\(deliveryCoreV2,/.test(workflowSource) ? 'deliveryCoreV2' : 'autoSinglePr';
  if (process.env.XIESHU_EXPERIMENT_REVISION || failCi) assert.equal(workflowType, 'deliveryCoreV2', '切片试验需要 V2 交付子 Run');
  const publish = await invoke('publish', 'task', argsFor(repairTrial ? 'split' : mode));
  const receipt = await waitFor('a S14 release receipt or a baseline refusal', async () =>
    await publish.receipt() || (publish.child.exitCode !== null && 'exited'));
  if (receipt === 'exited') {
    const result = await publish.complete();
    assert.notEqual(result.exitCode, 0);
    const log = await readFile(publish.log, 'utf8');
    const refusal = log.match(/Error: 用法：npm run task -- <任务 ID> <Orca 回执> \[项目清单\] \[工单号\]/);
    assert.ok(refusal, 'Valid delivery request failed for a reason other than a baseline that lacks the entry point. See ' + publish.log);
    result.observedError = refusal[0];
    const writeCounts = countWrites(await calls());
    assert.deepEqual(writeCounts, {push:0,post:0,put:0});
    assert.deepEqual(await executions(client), sourceReport.executions);
    await persist({...common, status:'unsupported', exitCode:result.exitCode, writeCounts});
    return;
  }

  assert.equal(source.status, 'passed');
  assert.equal(receipt.mode, repairTrial ? 'split' : mode);
  assert.equal(receipt.sourceWorkflowId, sourceWorkflowId);
  assert.equal(receipt.sourceRunId, sourceRunId);
  assert.notEqual(receipt.workflowId, sourceWorkflowId);
  const {workflowId, runId} = receipt;
  const handle = client.workflow.getHandle(workflowId, runId);
  assert.equal((await handle.describe()).type, 'slicePrDelivery');
  if (repairTrial) {
    await measureSplitRepair({client, handle, receipt, publish, invoke, argsFor, waitFor, terminate, calls, persist,
      common, source, sourceReport, trees, numbers, root, remote, transport, orcaLedger, submit, workflowType, failCi});
    return;
  }
  if (failCi) {
    await waitFor('combined blocking the rejected candidate', async () => (await handle.describe()).status.name === 'COMPLETED');
    const result = await handle.result({followRuns:false});
    assert.equal(result.phase, 'needs-attention');
    const [{id, workflowId: childId, runId: childRun, result: blocked}] = result.deliveries;
    assert.equal(blocked.verdict, 'block-for-human');
    assert.equal(blocked.attempt, 1);
    const history = await client.workflow.getHandle(childId, childRun).fetchHistory();
    assert.ok(activityCompletions(history).some(row => row.context?.gate?.id === 'candidate-verification' &&
      row.result?.verdict === 'block-for-human'));
    const scheduled = history.events.flatMap(event => event.activityTaskScheduledEventAttributes ?? []);
    assert.ok(!scheduled.some(entry => entry.activityType.name === 'watchDeliveryTarget' ||
      value(entry.input)?.gate?.id === 'author-feedback'));
    assert.equal((await orcaLedger()).filter(row => row.action === 'feedback-send').length, 0);
    const writeCounts = countWrites(await calls());
    assert.deepEqual(writeCounts, {push:1, post:1, put:0});
    assert.equal((await publish.complete()).exitCode, 0);
    await persist({...common, status:'block-for-human', workflowId, runId, result, writeCounts},
      await handle.fetchHistory(), [{id, workflowId:childId, runId:childRun, history, result:blocked}]);
    return;
  }

  const expectedCount = mode === 'split' ? 2 : 1;
  assert.equal(receipt.deliveries?.length, expectedCount);
  const desired = mode === 'split' ? source.slices.map(slice => ({...slice, sourceSlices:[slice.id]})) :
    [{id:receipt.deliveries[0].id, workspaceIdentity:integration.identity.key,
      branch:integration.branch.slice('refs/heads/'.length), sourceSlices:source.slices.map(slice => slice.id)}];
  const children = [];
  for (const item of desired) {
    const child = receipt.deliveries.find(delivery => delivery.id === item.id);
    assert.equal(typeof child?.workflowId, 'string');
    const target = client.workflow.getHandle(child.workflowId);
    const state = await waitFor('the child attaching CI before approval: ' + child.workflowId, async () => {
      const found = await tryQuery(target);
      assert.ok(!found || !['merged','reconciliation-required','repair-budget-exhausted'].includes(found.phase),
        child.workflowId + ' reached unexpected state ' + JSON.stringify(found));
      return found?.phase === 'awaiting-approval' && found;
    }, publish);
    const info = await target.describe();
    assert.equal(info.type, workflowType);
    assert.equal(state.pr, numbers[item.branch]);
    assert.match(state.sha, shaPattern);
    if (item.sha) assert.equal(state.sha, item.sha);
    if (workflowType === 'deliveryCoreV2') {
      const pinnedRun = client.workflow.getHandle(child.workflowId, info.runId);
      await pinnedRun.signal('deliveryTargetChanged', {...state.target, sha: 'f'.repeat(40), reportId: 'unsolicited-fixture-report'});
      const pinned = await pinnedRun.query('state');
      assert.deepEqual(pinned.target, state.target);
      assert.equal(pinned.targetChanged, false);
    }
    children.push({...item, workflowId:child.workflowId, workflowType, runId:info.runId, pr:state.pr, sha:state.sha});
  }
  assert.equal(new Set(children.map(child => child.pr)).size, expectedCount);
  assert.deepEqual(countWrites(await calls()), {push:expectedCount,post:expectedCount,put:0});

  const integrationEvidence = mode === 'combined' ? await (async () => {
    const [{sha}] = children;
    assert.ok(source.slices.every(slice => slice.sha !== sha));
    assert.equal(await git(integration.path,'rev-parse','HEAD'), sha);
    const containsSourceShas = [];
    const files = [];
    for (const slice of source.slices) {
      await git(integration.path,'merge-base','--is-ancestor',slice.sha,sha);
      containsSourceShas.push(slice.sha);
      const file = slice.id + '.mjs';
      assert.equal(await git(integration.path,'show',sha + ':' + file), await git(integration.path,'show',slice.sha + ':' + file));
      files.push(file);
    }
    assert.deepEqual((await git(integration.path,'diff','--name-only',baseSha,sha)).split('\n').sort(), files);
    for (const [index,tree] of trees.entries()) {
      assert.equal(await git(tree.path,'rev-parse','HEAD'), source.slices[index].sha);
      assert.equal(await git(tree.path,'status','--porcelain'), '');
    }
    return {sha, baseSha, containsSourceShas, files, workspaceIdentity:integration.identity.key};
  })() : undefined;

  const changedMode = await invoke('changed-mode', 'task', argsFor(mode === 'split' ? 'combined' : 'split'));
  await waitFor('a refusal to publish the already registered source through the other mode',
    () => changedMode.child.exitCode !== null);
  assert.notEqual((await changedMode.complete()).exitCode, 0);
  const modeRefusal = '原发布任务的模式、候选、配置或工作树绑定不同';
  assert.ok((await readFile(changedMode.log, 'utf8')).includes(modeRefusal));
  changedMode.row.observedError = modeRefusal;
  assert.deepEqual(countWrites(await calls()), {push:expectedCount,post:expectedCount,put:0});

  const stopped = await terminate(publish.child);
  assert.equal(stopped.signal, 'SIGKILL');
  await publish.complete();
  const restarted = await invoke('restarted', 'task', argsFor(mode));
  const restored = await waitFor('the restarted controller binding the original release', () => restarted.receipt(), restarted);
  assert.deepEqual(restored, receipt);
  for (const child of children) {
    const resumed = client.workflow.getHandle(child.workflowId, child.runId);
    const state = await waitFor('the restarted child preserving the original PR and candidate', async () => {
      const result = await tryQuery(resumed);
      return result?.phase === 'awaiting-approval' && result;
    }, restarted);
    assert.equal(state.pr, child.pr);
    assert.equal(state.sha, child.sha);
  }
  assert.deepEqual(countWrites(await calls()), {push:expectedCount,post:expectedCount,put:0});

  async function approve(step, workflowId, approval, expected) {
    const before = countWrites(await calls()).put;
    const request = await invoke(step, 'delivery', ['approve', workflowId, JSON.stringify(approval)]);
    await waitFor('the ' + step + ' approval command to exit', () => request.child.exitCode !== null);
    const completed = await request.complete();
    assert.equal(completed.exitCode === 0, expected);
    if (!expected) {
      const log = await readFile(request.log, 'utf8');
      const rejection = log.match(/^(Approval does not exactly match the current candidate|Workflow Update failed)$/m);
      assert.ok(rejection, 'Expected the bound child to reject the requested approval');
      request.row.observedError = rejection[0];
      const target = children.find(row => row.workflowId === workflowId);
      const child = client.workflow.getHandle(workflowId, target.runId);
      assert.equal((await child.describe()).status.name, 'RUNNING');
      const state = await tryQuery(child);
      assert.equal(state.phase, 'awaiting-approval');
      assert.equal(state.pr, target.pr);
      assert.equal(state.sha, target.sha);
    } else if (workflowType === 'deliveryCoreV2') {
      const {result} = JSON.parse(await readFile(request.log, 'utf8'));
      assert.deepEqual(result, {status: 'accepted', pr: approval.pr, sha: approval.sha});
    }
    const after = countWrites(await calls()).put;
    const {pr, sha, decisionId} = approval;
    return {workflowId, pr, sha, decisionId, accepted:expected, exitCode:completed.exitCode,
      writeCountBefore:before, writeCountAfter:after};
  }
  const [first, second] = children;
  const badRequests = mode === 'split' ? [{pr:second.pr, sha:first.sha}, {pr:first.pr, sha:second.sha}] :
    source.slices.map(slice => ({pr:first.pr, sha:slice.sha}));
  const wrongApprovals = [];
  for (const [index,bad] of badRequests.entries()) {
    const wrong = await approve('bad-approval-' + (index + 1), first.workflowId,
      {repository, ...bad, decisionId:'trial-bad-' + index}, false);
    assert.equal(wrong.writeCountBefore, 0);
    assert.equal(wrong.writeCountAfter, 0);
    wrongApprovals.push(wrong);
  }

  const childHistories = [];
  const deliveries = [];
  for (const [index, child] of children.entries()) {
    const {id, workflowId:childId, runId:childRun, pr, sha} = child;
    const approval = {repository, pr, sha, decisionId:'trial-' + mode + '-' + id};
    const approvalDir = path.join(transport.env.XIESHU_STATE_DIR, childId);
    await mkdir(approvalDir, {recursive:true});
    await writeFile(path.join(approvalDir,'approval.json'), JSON.stringify({
      action:'merge', workflowId:childId, ...approval, source:'local fixture decision',
    }), {mode:0o600});
    const allowed = await approve('approve-' + id, childId, approval, true);
    assert.equal(allowed.writeCountBefore,index);
    const childHandle = client.workflow.getHandle(childId, childRun);
    const result = await childHandle.result({followRuns:false});
    assert.equal(result.phase, 'merged');
    assert.equal(result.pr, pr);
    assert.equal(result.sha, sha);
    assert.match(result.mergeSha, shaPattern);
    assert.equal(countWrites(await calls()).put,index + 1);
    const history = await childHandle.fetchHistory();
    if (workflowType === 'deliveryCoreV2') {
      const childInput = value(history.events[0].workflowExecutionStartedEventAttributes.input);
      assert.equal(childInput.target.sha, sha);
      assert.ok(childInput.target.reportId);
      assertSliceStore(transport.env.XIESHU_STATE_DIR, child);
    }
    if (issue !== undefined) {
      const {stdout} = await run('gh', ['api', '--hostname', 'github.com', 'repos/' + repository + '/issues/' + issue],
        {env: transport.env});
      assert.equal(JSON.parse(stdout).state, 'open');
      const childInput = value(history.events[0].workflowExecutionStartedEventAttributes.input);
      assert.equal(childInput.sliceDelivery.issue, issue);
      assert.equal(childInput.issue, undefined);
    }
    childHistories.push({id, workflowId:childId, runId:childRun, history, result});
    deliveries.push({...child, mergeSha:result.mergeSha, approval,
      points:childPoints(history, {...child, mergeSha:result.mergeSha, approval})});
  }

  await waitFor('the original release Workflow to complete', async () =>
    (await handle.describe()).status.name === 'COMPLETED');
  const result = await handle.result({followRuns:false});
  assert.ok(result && typeof result === 'object');
  const history = await handle.fetchHistory();
  const started = history.events[0];
  const ended = history.events.at(-1);
  assert.ok(started.workflowExecutionStartedEventAttributes && ended.workflowExecutionCompletedEventAttributes);
  if (issue !== undefined) assert.equal(value(started.workflowExecutionStartedEventAttributes.input).issue, issue);
  const childStarts = history.events.flatMap(event => {
    const execution = event.childWorkflowExecutionStartedEventAttributes?.workflowExecution;
    return execution ? [{workflowId:execution.workflowId, runId:execution.runId, eventId:eventId(event)}] : [];
  });
  assert.deepEqual(childStarts.map(({workflowId,runId}) => [workflowId, runId]).sort(),
    deliveries.map(({workflowId,runId}) => [workflowId,runId]).sort());
  const done = await restarted.complete();
  assert.equal(done.exitCode,0);
  assert.equal(done.runId,runId);
  let prepared;
  if (mode === 'combined') {
    const scheduled = history.events.find(event =>
      event.activityTaskScheduledEventAttributes?.activityType?.name === 'prepareSliceIntegration');
    assert.ok(scheduled);
    const completed = history.events.find(event =>
      String(event.activityTaskCompletedEventAttributes?.scheduledEventId) === eventId(scheduled));
    assert.equal(value(completed?.activityTaskCompletedEventAttributes?.result)?.sha, integrationEvidence.sha);
    prepared = eventId(completed);
  }
  const requests = await calls();
  assert.ok(requests.every(row => row.ok), 'Unsuccessful fixture transport. See ' + transport.ledger);
  const writeCounts = countWrites(requests);
  assert.deepEqual(writeCounts, {push:expectedCount, post:expectedCount, put:expectedCount});
  const verificationReruns = requests.filter(row => row.action === 'rerun-check');
  const targetSupportsVerification = (await readFile(
    new URL('../../src/control/run-slice-pr-delivery.mjs', import.meta.url), 'utf8')).includes('verifyForMerge');
  // The iteration driver measures the unmodified parent revision as well as this candidate.
  assert.equal(verificationReruns.length, targetSupportsVerification ? expectedCount : 0);
  let verifiedBase = baseSha;
  for (const row of requests) {
    if (row.action === 'rerun-check') {
      assert.equal(row.baseSha, verifiedBase, 'each merge verification must use the target tip current at rerun time');
      assert.match(row.testedSha, shaPattern);
      assert.equal(row.attempt, 2);
    } else if (row.action === 'merge-pr') {
      assert.equal(row.baseSha, verifiedBase, 'merge must use the base tested by the matching rerun');
      verifiedBase = row.mergeSha;
    }
  }
  if (issue !== undefined) {
    const {createLiveDeliverySource} = await import('../../packages/experiment-records/src/live-deliveries.mjs');
    const view = createLiveDeliverySource({address: env.TEMPORAL_ADDRESS});
    try {
      const executions = [{workflowId: sourceWorkflowId, runId: sourceRunId}, {workflowId, runId}, ...deliveries];
      const observed = await Promise.all(executions.map(row => view.read(row.workflowId, row.runId)));
      assert.ok(observed.every(row => row.repository === repository && row.issue === issue));
      assert.equal(observed[0].timeline.find(event => event.eventId === 1).fields.issue, issue);
      await evidence('issue-workbench', observed.map(({workflowId, runId, repository, issue}) => ({workflowId, runId, repository, issue})));
    } finally { await view.close(); }
  }
  for (const child of deliveries) {
    for (const action of ['push','create-pr','merge-pr']) {
      const request = requests.filter(row => row.action === action && row.branch === child.branch);
      assert.equal(request.length, 1);
      assert.equal(request[0].sha, child.sha);
      if (action !== 'push') assert.equal(request[0].pr, child.pr);
      if (action === 'merge-pr') assert.equal(request[0].requestedSha, child.sha);
    }
  }
  // 既有树用于整合时只记绑定、不改显示名：用到整合树时它有一条经真实 CLI 路径写入的绑定，拆分交付不使用整合树。
  // 这份夹具也用于没有绑定记录的旧修订：有读取接口时才断言。
  const namingStore = openProjectStore(env.XIESHU_PROJECT_STATE, {readOnly: true});
  if (namingStore.worktreeBindings) {
    assert.deepEqual(namingStore.worktreeBindings(repository)
      .filter(({kind}) => kind === 'integration').map(({identity, label}) => [identity, label.startsWith('整合 ')]),
    mode === 'split' ? [] : [[integration.identity.key, true]]);
  }
  const remoteMain = await git(root, '--git-dir', remote, 'rev-parse','refs/heads/main');
  for (const slice of source.slices) {
    await git(root,'--git-dir',remote,'merge-base','--is-ancestor',slice.sha,remoteMain);
  }
  assert.equal(remoteMain, deliveries.at(-1).mergeSha);
  const sourceLaunches = (await orcaLedger()).filter(row => row.action === 'launch');
  assert.equal(sourceLaunches.length,2);
  const all = await executions(client);
  assert.equal(all.length, expectedCount + 2);
  await persist({...common, status:'passed', workflowId, runId, deliveries, wrongApproval:wrongApprovals[0], wrongApprovals,
    writeCounts, verificationReruns: verificationReruns.map(({pr, attempt, baseSha, testedSha}) => ({pr, attempt, baseSha, testedSha})),
    integration:integrationEvidence, result, remoteMain,
    points:{started:eventId(started), ended:eventId(ended), sourceCompleted:source.completedEventId,
      childStarts, ...(prepared && {prepared})},
  }, history, childHistories);
}

async function measureSplitRepair({client, handle, receipt, publish, invoke, argsFor, waitFor, terminate, calls, persist,
  common, source, sourceReport, trees, numbers, root, remote, transport, orcaLedger, submit, workflowType, failCi}) {
  const {repository} = common;
  function child(id) {
    const {workflowId} = receipt.deliveries.find(row => row.id === id);
    const slice = source.slices.find(row => row.id === id);
    return {...slice, workflowId, workflowType, pr: numbers[slice.branch], run: client.workflow.getHandle(workflowId)};
  }
  const a = child('A');
  const b = child('B');
  const lostFeedback = transport.env.XIESHU_SLICE_LOST_FEEDBACK_TRIAL === '1';
  if (lostFeedback) assert.equal(workflowType, 'deliveryCoreV2');
  const repairPhase = lostFeedback ? 'sending-feedback' : 'awaiting-repair-candidate';
  async function waitState(child, phases, worker) {
    return waitFor(child.id + ' entering ' + phases.join(' or '), async () => {
      const state = await tryQuery(child.run);
      if (state?.phase === 'reconciliation-required') throw new Error(JSON.stringify(state));
      if (lostFeedback && state?.phase === 'sending-feedback' && state.verdict !== 'reconcile-required') return null;
      return state && phases.includes(state.phase) && state;
    }, worker);
  }
  const [aReady, bFailed] = await Promise.all([
    waitState(a, ['awaiting-approval'], publish),
    waitState(b, [repairPhase, 'repair-budget-exhausted'], publish),
  ]);
  for (const [child, state] of [[a, aReady], [b, bFailed]]) {
    assert.equal(state.pr, child.pr);
    assert.equal(state.sha, child.sha);
    const info = await child.run.describe();
    assert.equal(info.type, workflowType);
    child.runId = info.runId;
    child.run = client.workflow.getHandle(child.workflowId, child.runId);
  }
  assert.deepEqual(countWrites(await calls()), {push:2, post:2, put:0});
  async function decision(child, sha, accepted) {
    const approval = {repository, pr:child.pr, sha, decisionId:'split-repair-' + child.id + (accepted ? '' : '-old')};
    if (accepted) {
      const file = path.join(transport.env.XIESHU_STATE_DIR, child.workflowId, 'approval.json');
      await writeFile(file, JSON.stringify({action:'merge', workflowId:child.workflowId, ...approval,
        source:'local fixture decision'}), {mode:0o600});
    }
    const request = await invoke(approval.decisionId, 'delivery', ['approve', child.workflowId, JSON.stringify(approval)]);
    await waitFor(approval.decisionId + ' to exit', () => request.child.exitCode !== null);
    const completed = await request.complete();
    assert.equal(completed.exitCode === 0, accepted);
    return approval;
  }
  const aApproval = await decision(a, a.sha, true);
  const aResult = await a.run.result({followRuns:false});
  assert.equal(aResult.phase, 'merged');
  assert.deepEqual(countWrites(await calls()), {push:2, post:2, put:1});
  const feedbacks = async () => (await orcaLedger()).filter(row => row.action === 'feedback-send');
  const sourceB = sourceReport.result.slices.find(slice => slice.id === 'B');
  const originalSession = {sessionId: sourceB.binding.sessionId};

  let restarted;
  let awaitingApproval;
  let repair;
  let bApproval;
  if (bFailed.phase === repairPhase) {
    async function feedbackEvidence() {
      if (workflowType === 'autoSinglePr') {
        const state = await tryQuery(b.run);
        return {messageId:state.feedback, checkUrl:state.checkUrl};
      }
      const completions = activityCompletions(await b.run.fetchHistory());
      const failure = completions.find(row => row.context?.gate?.id === 'candidate-verification' &&
        row.context.target.sha === b.sha && row.result?.verdict === 'reject-to-author');
      const delivered = completions.find(row => row.context?.gate?.id === 'author-feedback' &&
        row.context.target.sha === b.sha && row.result?.verdict === 'pass');
      return {messageId:delivered?.result.receipt?.messageId, checkUrl:failure?.result.receipt?.checkUrl};
    }
    assert.equal((await handle.query('slicePrStatus')).phase, 'delivering');
    const [feedback] = await feedbacks();
    assert.equal((await feedbacks()).length, 1);
    assert.equal(feedback.sessionId, originalSession.sessionId);
    const {checkUrl, messageId} = await feedbackEvidence();
    assert.ok(checkUrl && feedback.body.includes(b.sha) && feedback.body.includes(checkUrl));
    assert.equal(messageId, lostFeedback ? undefined : feedback.messageId);

    const tree = trees.find(row => row.sliceId === 'B');
    await git(tree.path, 'fetch', remote, 'refs/heads/main');
    // The default merge message embeds the temporary remote path in the commit.
    await git(tree.path, 'merge', '-m', 'Merge the target into the original slice', 'FETCH_HEAD');
    await writeFile(path.join(tree.path, 'A.mjs'), 'export const foreignEdit = true;\n');
    await git(tree.path, 'add', '--', 'A.mjs');
    await git(tree.path, 'commit', '-m', 'Split repair outside the original scope');
    const outOfScope = await git(tree.path, 'rev-parse', 'HEAD');
    await submit(tree, originalSession, 'report-out-of-scope', receipt.sourceWorkflowId + '/B', outOfScope);
    await waitFor('B rejecting a change to A.mjs', async () => (await b.run.fetchHistory()).events.some(event =>
      event.activityTaskFailedEventAttributes?.failure?.message?.includes('超出受信任 allowlist')), publish);
    assert.deepEqual(countWrites(await calls()), {push:2, post:2, put:1});

    assert.equal((await terminate(publish.child)).signal, 'SIGKILL');
    await publish.complete();
    restarted = await invoke('restarted', 'task', argsFor('split'));
    assert.deepEqual(await waitFor('the original publication after restart', () => restarted.receipt(), restarted), receipt);
    const resumed = await waitState(b, [repairPhase], restarted);
    assert.equal(resumed.pr, b.pr);
    assert.equal(resumed.sha, b.sha);
    assert.deepEqual(await feedbackEvidence(), {messageId, checkUrl});
    assert.equal((await a.run.result({followRuns:false})).mergeSha, aResult.mergeSha);
    assert.equal((await handle.query('slicePrStatus')).phase, 'delivering');
    assert.deepEqual(countWrites(await calls()), {push:2, post:2, put:1});
    assert.equal((await feedbacks()).length, 1);

    await git(tree.path, 'revert', '--no-edit', outOfScope);
    await writeFile(path.join(tree.path, 'B.mjs'), 'export const slice = "B repaired";\n');
    await git(tree.path, 'add', '--', 'B.mjs');
    await git(tree.path, 'commit', '-m', 'Split repair in the original slice');
    const fixedSha = await git(tree.path, 'rev-parse', 'HEAD');
    await submit(tree, originalSession, 'report-repaired', receipt.sourceWorkflowId + '/B', fixedSha);
    if (failCi) {
      await waitFor('B handing off the failed repair', async () => (await handle.describe()).status.name === 'COMPLETED');
      const blocked = await b.run.result({followRuns:false});
      const result = await handle.result({followRuns:false});
      assert.equal(result.phase, 'needs-attention');
      assert.equal(blocked.verdict, 'block-for-human');
      assert.equal(blocked.attempt, 2);
      assert.equal(blocked.pr, b.pr);
      assert.equal(blocked.sha, fixedSha);
      const history = await b.run.fetchHistory();
      const gates = activityCompletions(history);
      assert.ok(gates.some(row => row.context?.gate?.id === 'candidate-verification' && row.context.target.sha === fixedSha &&
        row.result?.verdict === 'block-for-human'));
      assert.equal(gates.filter(row => row.context?.gate?.id === 'author-feedback' && row.result?.verdict === 'pass').length, 1);
      assert.equal((await feedbacks()).length, 1);
      const writeCounts = countWrites(await calls());
      assert.deepEqual(writeCounts, {push:3, post:2, put:1});
      assert.equal((await restarted.complete()).exitCode, 0);
      await persist({...common, status:'block-for-human', workflowId:receipt.workflowId, runId:receipt.runId, result, writeCounts},
        await handle.fetchHistory(), [
          {id:'A', workflowId:a.workflowId, runId:a.runId, history:await a.run.fetchHistory(), result:aResult},
          {id:'B', workflowId:b.workflowId, runId:b.runId, history, result:blocked},
        ]);
      return;
    }
    const fixed = await waitState(b, ['awaiting-approval'], restarted);
    assert.equal(fixed.pr, b.pr);
    assert.equal(fixed.sha, fixedSha);
    assert.equal((await terminate(restarted.child)).signal, 'SIGKILL');
    await restarted.complete();
    awaitingApproval = await invoke('restarted-after-repair', 'task', argsFor('split'));
    assert.deepEqual(await waitFor('the original publication with a repaired candidate', () => awaitingApproval.receipt(), awaitingApproval), receipt);
    const restored = await waitState(b, ['awaiting-approval'], awaitingApproval);
    assert.equal(restored.pr, b.pr);
    assert.equal(restored.sha, fixedSha);
    await decision(b, b.sha, false);
    assert.deepEqual(countWrites(await calls()), {push:3, post:2, put:1});
    assert.equal((await handle.query('slicePrStatus')).phase, 'delivering');
    bApproval = await decision(b, fixedSha, true);
    repair = {fixedSha, outOfScope, oldApprovalRejected:true,
      feedback: {sessionId:feedback.sessionId, messageId:feedback.messageId, checkUrl},
      restart: {sameRun:true, push:2, post:2, put:1, feedbackSends:1}};
  } else {
    assert.equal((await feedbacks()).length, 0);
  }

  const bResult = await b.run.result({followRuns:false});
  const result = await handle.result({followRuns:false});
  assert.equal(result.phase, repair ? 'merged' : 'needs-attention');
  assert.equal(bResult.phase, repair ? 'merged' : 'repair-budget-exhausted');
  assert.equal((await (awaitingApproval ?? publish).complete()).exitCode, 0);
  const history = await handle.fetchHistory();
  const children = await Promise.all([a, b].map(async ({id, workflowId, runId, run}, index) =>
    ({id, workflowId, runId, result: index === 0 ? aResult : bResult, history:await run.fetchHistory()})));
  const record = (child, state, approval) => {
    const {run, ...fields} = child;
    const current = {...fields, initialSha:fields.sha, sha:state.sha, phase:state.phase, mergeSha:state.mergeSha};
    return approval ? {...current, approval,
      points:childPoints(children.find(row => row.id === child.id).history, {...current, approval})} : current;
  };
  const deliveries = [record(a, aResult, aApproval), record(b, bResult, bApproval)];
  if (workflowType === 'deliveryCoreV2') {
    assertSliceStore(transport.env.XIESHU_STATE_DIR, deliveries[0]);
    assertSliceStore(transport.env.XIESHU_STATE_DIR, deliveries[1], {repair: true, lostFeedback});
    if (lostFeedback) {
      const observations = activityCompletions(children[1].history);
      const dispatches = observations.filter(row => row.activity === 'dispatchGateOnce' && row.context?.gate?.id === 'author-feedback');
      const readbacks = observations.filter(row => row.activity === 'reconcileGateByOriginalKey' && row.context?.gate?.id === 'author-feedback');
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].result.verdict, 'reconcile-required');
      assert.ok(readbacks.length && readbacks.every(row => row.result.operationKey === dispatches[0].result.operationKey &&
        row.result.verdict === 'reconcile-required'));
      assert.ok(observations.some(row => row.activity === 'watchDeliveryTarget' && row.result?.sha === repair.fixedSha));
    }
  }
  const transportRows = await calls();
  assert.ok(transportRows.every(row => row.ok));
  const writeCounts = countWrites(transportRows);
  assert.deepEqual(writeCounts, repair ? {push:3, post:2, put:2} : {push:2, post:2, put:1});
  const bPushes = transportRows.filter(row => row.action === 'push' && row.branch === b.branch);
  assert.deepEqual(bPushes.map(row => row.sha), repair ? [b.sha, repair.fixedSha] : [b.sha]);
  const bMerges = transportRows.filter(row => row.action === 'merge-pr' && row.pr === b.pr);
  assert.deepEqual(bMerges.map(row => row.requestedSha), repair ? [repair.fixedSha] : []);
  const remoteMain = await git(root, '--git-dir', remote, 'rev-parse', 'refs/heads/main');
  assert.equal(remoteMain, repair ? bResult.mergeSha : aResult.mergeSha);
  const sent = (await feedbacks()).map(({action, sliceId, sessionId, messageId}) =>
    ({action, sliceId, sessionId, messageId, ok:true}));
  const feedbackSends = sent.length;
  assert.equal(feedbackSends, repair ? 1 : 0);
  assert.equal((await orcaLedger()).filter(row => row.action === 'launch').length, 2);
  await persist({...common, status:repair ? 'passed' : 'repair-blocked', workflowId:receipt.workflowId, runId:receipt.runId,
    writeCounts, deliveries, result, remoteMain, repair, feedbackSends}, history, children, sent);
}
