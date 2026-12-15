#!/usr/bin/env node
// External responses for the process-level Issue intake trial. Git is real.
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = process.env.ISSUE_TRIAL_DIR;
const acceptanceTrial = process.env.XIESHU_ACCEPTANCE_TRIAL;
const repository = acceptanceTrial || 'example/intake-trial';
const repoId = '09f494a1-80e8-4fd0-a623-b06e1c5aa836';
const sessionId = 'fd8653ec-8e39-49bd-94b6-06e13d3b742f';
const issue = 17;
const pullFile = path.join(root, 'pull.json');
const reviewTrial = process.env.XIESHU_ISSUE_REVIEW_TRIAL === '1';
const intakeExperiment = process.env.XIESHU_ISSUE_INTAKE_EXPERIMENT === '1';
const reviewerCoordinator = reviewTrial || intakeExperiment ? process.env.ORCA_AGENT_SESSION_ID : sessionId;
const reported = existsSync(path.join(root, 'report-candidate'));
const deliveryPanelClosed = (reviewTrial || acceptanceTrial) && existsSync(path.join(root, 'delivery-panel-closed'));
const parent = path.join(root, 'base');
const checkout = path.join(root, 'issue-tree');
const ledger = path.join(root, 'transport.jsonl');
const snapshot = path.join(root, 'external-receipt.json');
const [verb, ...args] = process.argv.slice(2);
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const record = data => appendFileSync(ledger, JSON.stringify(data) + '\n');
const send = data => process.stdout.write(JSON.stringify(data));
const orca = data => send({ ok: true, result: data });
const git = (cwd, ...args) => execFileSync(process.env.ISSUE_TRIAL_GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const load = () => JSON.parse(readFileSync(snapshot, 'utf8'));
const repo = { id: repoId, kind: 'git', path: parent, projectId: 'github:' + repository, gitRemoteIdentity: { canonicalKey: 'github.com/' + repository, remoteName: 'origin' } };
const location = { orcaSessionId: sessionId, kind: 'chat', agent: 'claude', state: reported ? 'done' : 'working', worktreeId: repoId + '::' + checkout };
const workerFile = path.join(root, 'workers.json');
const workerRun = 'fixture-issue-run';
const workers = existsSync(workerFile) ? JSON.parse(readFileSync(workerFile, 'utf8')) : [];
const worker = workers.find(({tree, assignment}) =>
  option('--worktree') === 'identity:' + tree.identity.key || (assignment && args[1] === 'orca_session_id:' + assignment.sessionId));
const saveWorkers = () => writeFileSync(workerFile, JSON.stringify(workers));

function refuseOnce(action, field, sha) {
  if (process.env.XIESHU_REVIEW_RECOVERY_TRIAL !== 'unsent') return false;
  const marker = path.join(root, action + '-unsent');
  if (existsSync(marker)) return false;
  writeFileSync(marker, '');
  record({action: action + '-unsent', sha});
  send({ok: false, error: {message: action + ' refused before dispatch', data: {[field]: false}}});
  return true;
}

function workerResponse() {
  if (verb === 'worktree' && args[0] === 'create' && option('--parent-worktree')) {
    const {worktree: original} = load();
    const base = option('--base-branch');
    const branch = option('--branch');
    if (option('--parent-worktree') !== 'identity:' + original.identity.key || Number(option('--issue')) !== issue ||
        !/^[a-f0-9]{40}$/.test(base) || !branch.startsWith('xieshu/worker/')) throw Error('Unexpected delegated worktree assignment');
    if (refuseOnce('review-tree', 'requestSent', base)) return true;
    const id = randomUUID();
    const role = 'review';
    const target = path.join(root, role + '-' + id);
    git(parent, 'worktree', 'add', '-b', branch, target, base);
    const tree = {...original, id: repoId + '::' + target, path: target, branch: 'refs/heads/' + branch, head: base,
      comment: option('--comment'), displayName: option('--name'), identity: {key: 'wt2:local:' + id}, parentWorktreeId: original.id};
    workers.push({tree, role});
    saveWorkers();
    record({action: role + '-tree', sha: base, parentWorktreeId: tree.parentWorktreeId});
    if (process.env.XIESHU_ISSUE_CORE_V2_TRIAL === '1' && !existsSync(path.join(root, 'review-tree-reply-lost'))) {
      writeFileSync(path.join(root, 'review-tree-reply-lost'), '');
      if (process.env.XIESHU_REVIEW_RECOVERY_TRIAL === 'stale-head') {
        git(checkout, 'commit', '--allow-empty', '-m', 'Candidate changed while review reply was lost');
      }
      if (process.env.XIESHU_REVIEW_RECOVERY_TRIAL === 'paused') {
        const registry = new DatabaseSync(process.env.XIESHU_PROJECT_STATE, {timeout: 5000});
        try { registry.prepare("UPDATE projects SET data=json_set(data,'$.state','paused') WHERE repository=?").run(repository); }
        finally { registry.close(); }
      }
      throw Error('Fixture lost the reply after Orca created the review worktree');
    }
    orca({worktree: tree});
    return true;
  }
  if (worker) {
    const {tree, assignment} = worker;
    const agent = assignment && {orcaSessionId: assignment.sessionId, agent: assignment.agent, kind: 'chat', worktreeId: tree.id};
    switch (verb + ' ' + args[0]) {
      case 'worktree show': orca({worktree: {...tree, head: git(tree.path, 'rev-parse', 'HEAD')}}); return true;
      case 'agent list': {
        const marker = path.join(root, 'review-plugin-disabled');
        if (worker.role === 'review' && !agent && process.env.XIESHU_REVIEW_RECOVERY_TRIAL === 'plugin-toggle' && !existsSync(marker)) {
          const registry = new DatabaseSync(process.env.XIESHU_PROJECT_STATE, {timeout: 5000});
          try {
            const result = registry.prepare(`UPDATE project_config
              SET config_json=json_set(config_json,'$.review.dispatchEnabled',json('false')),
                revision=revision+1, updated_at=?
              WHERE project_id=(SELECT project_id FROM project_identities WHERE repository=?)
                AND json_extract(config_json,'$.review.dispatchEnabled')=1`).run(new Date().toISOString(), repository);
            if (result.changes !== 1) throw Error('Expected enabled review dispatch for this repository');
          } finally { registry.close(); }
          writeFileSync(marker, '');
          record({action: 'review-plugin-disabled-before-launch'});
        }
        orca({agents: agent ? [agent] : []});
        return true;
      }
      case 'agent show': orca({...agent, places: [agent]}); return true;
      case 'agent read':
        orca({...agent, entries: [{kind: 'message', role: 'user', text: 'Fixture dispatch\n=== TASK ===\n' + assignment.brief}]});
        return true;
      case 'orchestration worker-start': {
        const brief = readFileSync(option('--spec-file'), 'utf8');
        const role = brief.includes('本单受托角色 review，') ? 'review' : worker.role;
        const coordinator = role === 'review' ? reviewerCoordinator : sessionId;
        if (assignment || option('--from') !== 'orca_session_id:' + coordinator) {
          throw Error('Worker dispatched twice or from a session other than the actual caller');
        }
        if (refuseOnce('review-start', 'effectsApplied', tree.head)) return true;
        const taskId = role + '-task-' + workers.length;
        const dispatchId = role + '-dispatch-' + workers.length;
        worker.assignment = {taskId, dispatchId, brief, agent: option('--agent'), model: option('--model'), sessionId: randomUUID()};
        saveWorkers();
        record({action: role + '-start', taskId, dispatchId, sha: tree.head, sessionId: worker.assignment.sessionId,
          ...(role === 'review' && {agent: worker.assignment.agent, model: worker.assignment.model ?? null})});
        orca({receipt: {runId: workerRun, taskId, dispatchId}});
        return true;
      }
    }
  }
  if (verb !== 'orchestration') return false;
  switch (args[0]) {
    case 'run-current':
      if (![sessionId, reviewerCoordinator].some(session => option('--from') === 'orca_session_id:' + session)) {
        throw Error('Unexpected coordinator');
      }
      orca({run: {id: workerRun}});
      return true;
    case 'task-list':
      orca({runId: workerRun, tasks: workers.flatMap(({assignment}) => assignment
        ? [{id: assignment.taskId, run_id: workerRun, dispatch_id: assignment.dispatchId, spec: assignment.brief}] : [])});
      return true;
    case 'dispatch-show': {
      const assignment = workers.find(({assignment}) => assignment?.taskId === option('--task')).assignment;
      orca({dispatch: {id: assignment.dispatchId, run_id: workerRun, task_id: assignment.taskId, assignee_orca_session_id: assignment.sessionId}});
      return true;
    }
    case 'inbox': {
      if (option('--terminal') !== 'run:' + workerRun) throw Error('Unexpected worker mailbox');
      const messages = ['candidate', 'review'].flatMap(role => {
        const file = path.join(root, role + '-inbox.json');
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
      });
      if (reviewTrial && messages.length === 1 && messages[0].type === 'escalation') {
        record({action: 'review-alert-only', messageId: messages[0].id});
      }
      // Other managed scenarios exercise their own gates. Simulate a valid Claude review for their handoffs.
      if (!reviewTrial) {
        for (const {tree, assignment} of workers) {
          if (!assignment?.taskId.startsWith('review-')) continue;
          const {sessionId, taskId, dispatchId, brief} = assignment;
          const delegationId = /^协枢委托 ([a-f0-9-]+)｜/u.exec(brief)[1];
          const sha = tree.head;
          messages.push({id: 'fixture-' + dispatchId, sequence: messages.length + 1, run_id: workerRun,
            to_handle: 'run:' + workerRun, from_handle: 'orca_session_id:' + sessionId,
            type: 'worker_done', subject: '协枢 Reviewer 结论',
            payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
            body: JSON.stringify({delegationId, sessionId, sha, findings: [],
              checks: [{criterion: 'AC1', result: '夹具审查完成', evidence: sha}]})});
        }
      }
      orca({messages});
      return true;
    }
    default: return false;
  }
}

async function launchSession(worktree) {
  const prompt = option('--prompt');
  if (option('--agent') !== 'claude' || option('--surface') !== 'chat' || !prompt?.trim()) {
    throw Error('Expected Claude chat with an initial prompt');
  }
  const launch = { worktreeId: worktree.id, outcome: { kind: 'structured', sessionId }, prompt: { delivery: 'submit', outcome: 'journaled', messageId: 'original-issue-brief' } };
  writeFileSync(snapshot, JSON.stringify({worktree, launch, prompt}));
  record({ action: 'tree-and-session-created', identity: worktree.identity.key, sessionId, head: worktree.head });
  if (acceptanceTrial) return launch;
  // The checkout can advance while the controller is offline.
  writeFileSync(path.join(checkout, 'example.mjs'), 'export const example = 1;\n');
  git(checkout, 'add', 'example.mjs');
  git(checkout, 'commit', '-m', 'Local progress after initial checkout');
  // Keep the write response behind a barrier until the harness kills this process.
  if (existsSync(path.join(root, 'hold-response'))) {
    if (intakeExperiment) throw Error('Fixture lost the reply after starting the original session');
    await new Promise(() => setInterval(() => {}, 1000));
  }
  return launch;
}

if (path.basename(process.argv[1]) === 'orca' && workerResponse()) {
  // Delegated worktrees and receipts are isolated in this trial's fixture repository.
} else if (path.basename(process.argv[1]) === 'git') {
  // Preserve the production origin URL for identity checks and send Git transport only to the local bare repo.
  const transports = ['fetch', 'push', 'ls-remote'];
  const url = 'https://github.com/' + repository + '.git';
  const target = transports.includes(verb) ? args.map(arg => arg === url ? path.join(root, 'remote.git') : arg) : args;
  if (verb === 'push') record({ action: 'git-push', refspec: args.at(-1) });
  if (verb === 'rev-parse' && args[0] === '--verify' && args[1] === 'refs/remotes/origin/main^{commit}' &&
      existsSync(path.join(root, 'arm-precreate-repo-list-fault'))) {
    unlinkSync(path.join(root, 'arm-precreate-repo-list-fault'));
    writeFileSync(path.join(root, 'fail-next-repo-list'), '');
  }
  const result = spawnSync(process.env.ISSUE_TRIAL_GIT, [verb, ...target], {stdio: 'inherit'});
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else if (verb === 'api') {
  const endpoint = args.find(value => value.startsWith('repos/'));
  const rootEndpoint = 'repos/' + repository;
  const prefix = 'repos/' + repository + '/issues/';
  const pulls = 'repos/' + repository + '/pulls';
  const rerun = path.join(root, 'review-ci-rerun');
  const attempt = existsSync(rerun) ? 2 : 1;
  const reviewTestedSha = (attempt === 1 ? 'c' : 'd').repeat(40);
  const holdMergeRead = path.join(root, 'hold-merge-read');
  const ciRun = ({sha, ref}) => ({id: 42, workflow_id: 42, name: 'Fixture required CI', run_attempt: attempt,
    head_sha: sha, head_repository: {full_name: repository}, head_branch: ref, event: 'pull_request',
    pull_requests: [{number: 37, base: {ref: 'main'}, head: {ref, sha}}],
    html_url: 'https://github.com/' + repository + '/actions/runs/42', status: 'completed', conclusion: 'success'});
  if (endpoint === rootEndpoint) {
    send({id: 17, full_name: repository, permissions: {push: true}, allow_merge_commit: true});
  } else if (endpoint === rootEndpoint + '/branches/main') {
    if (existsSync(holdMergeRead)) {
      record({action: 'merge-read-offline', endpoint});
      process.stderr.write('fixture: ECONNRESET during merge preflight');
      process.exit(1);
    }
    send({name: 'main', protected: false, commit: {sha: git(parent, 'rev-parse', 'HEAD')}});
  } else if (endpoint === rootEndpoint + '/git/ref/heads/main') {
    send({ref: 'refs/heads/main', object: {type: 'commit', sha: git(parent, 'rev-parse', 'HEAD')}});
  } else if (endpoint?.startsWith(rootEndpoint + '/contents/.github/workflows/pilot.yml?ref=')) {
    send({type: 'file', encoding: 'base64', sha: 'fixture-ci',
      content: Buffer.from('on: pull_request\njobs:\n  candidate-test:\n    runs-on: ubuntu-latest\n').toString('base64')});
  } else if (endpoint === rootEndpoint + '/actions/workflows/pilot.yml') {
    send({state: 'active', path: '.github/workflows/pilot.yml'});
  } else if ([rootEndpoint + '/issues?state=open&per_page=1', pulls + '?state=open&per_page=1'].includes(endpoint)) {
    send([]);
  } else if (endpoint === rootEndpoint + '/actions/runs?per_page=1') {
    send({workflow_runs: []});
  } else if (endpoint === pulls && option('--method') === 'POST') {
    const field = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
    const head = { sha: git(checkout, 'rev-parse', 'HEAD'), ref: field('head'), repo: { full_name: repository } };
    const base = {ref: field('base'), sha: git(parent, 'rev-parse', 'HEAD'), repo: {full_name: repository}};
    const pull = {number: 37, state: 'open', merged: false, head, base, body: field('body')};
    record({ action: 'create-pr', pr: pull.number, sha: head.sha, closes: pull.body.split('\n').filter(line => line.startsWith('Closes #')) });
    writeFileSync(pullFile, JSON.stringify(pull), { flag: 'wx' });
    send(pull);
  } else if (endpoint?.startsWith(pulls + '?') && args.includes('--slurp')) {
    send([existsSync(pullFile) ? [JSON.parse(readFileSync(pullFile))] : []]);
  } else if (endpoint === pulls + '/37') {
    const pull = JSON.parse(readFileSync(pullFile));
    if (intakeExperiment) {
      pull.head.sha = git(path.join(root, 'remote.git'), 'rev-parse', 'refs/heads/' + pull.head.ref);
    }
    if (intakeExperiment) record({action: 'read-pr', pr: pull.number, sha: pull.head.sha});
    send(pull);
  } else if (reviewTrial && endpoint === pulls + '/37/merge' && option('--method') === 'PUT') {
    const pull = JSON.parse(readFileSync(pullFile));
    record({action: 'merge-put', sha: pull.head.sha});
    if (attempt !== 2 || pull.merged || !args.includes('sha=' + pull.head.sha) || !args.includes('merge_method=merge')) {
      throw Error('Unexpected merge request');
    }
    const sha = 'e'.repeat(40);
    writeFileSync(pullFile, JSON.stringify({...pull, merged: true, state: 'closed', merge_commit_sha: sha}));
    send({merged: true, sha});
  } else if (endpoint?.startsWith('repos/' + repository + '/actions/workflows/pilot.yml/runs?')) {
    const query = new URLSearchParams(endpoint.split('?')[1]);
    const sha = query.get('head_sha');
    const ci = path.join(root, 'review-ci-pass');
    const pass = reviewTrial && existsSync(ci) && readFileSync(ci, 'utf8') === sha;
    const branch = query.get('branch');
    if (reviewTrial) record({action: 'review-ci', sha, status: pass ? 'completed' : 'pending'});
    send({workflow_runs: pass ? [ciRun({sha, ref: branch})] : []});
  } else if (reviewTrial && endpoint === rootEndpoint + '/actions/runs/42') {
    send(ciRun(JSON.parse(readFileSync(pullFile)).head));
  } else if (reviewTrial && endpoint === rootEndpoint + '/actions/runs/42/rerun' && option('--method') === 'POST') {
    record({action: 'rerun-post'});
    writeFileSync(rerun, '', {flag: 'wx'});
    send({});
  } else if (reviewTrial && endpoint === rootEndpoint + '/actions/runs/42/attempts/' + attempt + '/jobs') {
    send({jobs: [{name: 'candidate-test', head_sha: readFileSync(path.join(root, 'review-ci-pass'), 'utf8'), conclusion: 'success'}]});
  } else if (reviewTrial && endpoint === rootEndpoint + '/actions/runs/42/artifacts') {
    const sha = readFileSync(path.join(root, 'review-ci-pass'), 'utf8');
    const base = git(parent, 'rev-parse', 'HEAD');
    send({total_count: 1, artifacts: [{name: `delivery-verification-42-${attempt}-${sha}-${base}-${reviewTestedSha}`, expired: false}]});
  } else if (reviewTrial && endpoint === rootEndpoint + '/commits/' + reviewTestedSha) {
    const head = readFileSync(path.join(root, 'review-ci-pass'), 'utf8');
    const base = git(parent, 'rev-parse', 'HEAD');
    // The rerun observer reads the first proof. The merge adapter repeats the check
    // before its final branches/main read. Keep that endpoint down through HTTP retries.
    if (attempt === 2) {
      const proof = path.join(root, 'rerun-proof');
      if (!existsSync(proof)) writeFileSync(proof, '');
      else if (readFileSync(proof, 'utf8') === '') {
        writeFileSync(proof, 'armed');
        writeFileSync(holdMergeRead, '');
      }
    }
    send({sha: reviewTestedSha, parents: [{sha: base}, {sha: head}]});
  } else if (endpoint?.startsWith(prefix)) {
    const number = Number(endpoint.slice(prefix.length));
    record({ action: 'read-issue', number });
    if (number === 404) { process.stderr.write('HTTP 404: Not Found\n'); process.exit(1); }
    if (![17, 18, 19, 20].includes(number)) throw Error('Unknown fixture issue');
    send({ number, state: number === 18 ? 'closed' : 'open', title: 'Verify existing issue binding', html_url: 'https://github.com/' + (number === 20 ? 'different/repo' : repository) + '/issues/' + number,
      ...(existsSync(path.join(root, 'issue-body.md')) && {body: readFileSync(path.join(root, 'issue-body.md'), 'utf8')}),
      ...(number === 19 ? { pull_request: {} } : {}) });
  } else throw Error('Unexpected gh request: ' + endpoint);
} else if (verb === 'repo' && args[0] === 'list') {
  const faultFile = path.join(root, 'fail-next-repo-list');
  if (existsSync(faultFile)) {
    unlinkSync(faultFile);
    record({ action: 'repo-list-transient-failure' });
    send({ ok: false, error: { code: 'daemon_unavailable', message: 'Fixture transient repo list failure after plan' } });
    process.exitCode = 1;
  } else {
    orca({ repos: [repo] });
  }
} else if (verb === 'worktree' && args[0] === 'create') {
  const branch = option('--branch');
  const head = git(parent, 'rev-parse', 'HEAD');
  const nativeIssue = Number(option('--issue'));
  const agent = option('--agent') ?? null;
  record({ action: 'create-request', issue: nativeIssue, agent, branch });
  if (nativeIssue !== issue || (agent === null && (args.includes('--prompt') || args.includes('--surface')))) {
    throw Error('Incorrect native issue or unexpected session options for a tree-only request');
  }
  git(parent, 'worktree', 'add', '-b', branch, checkout, 'refs/remotes/origin/main');
  const worktree = { id: location.worktreeId, repoId, displayName: option('--name'), path: checkout, projectId: repo.projectId, head, branch: 'refs/heads/' + branch,
    identity: { key: 'wt2:local:56e7a341-5cc8-40d9-9934-447307b532a0', executionHostId: 'local' }, linkedIssue: issue, comment: option('--comment'), baseRef: option('--base-branch') };
  writeFileSync(snapshot, JSON.stringify({ worktree }), { flag: 'wx' });
  const launch = agent ? await launchSession(worktree) : undefined;
  orca({ worktree, launch });
} else if (verb === 'worktree' && args[0] === 'set') {
  const state = load();
  const identity = 'identity:' + state.worktree.identity.key;
  const displayName = option('--display-name');
  if (option('--worktree') !== identity || displayName !== '#17 Verify existing issue binding' || state.launch) {
    throw Error('Expected display name on the new issue tree before agent launch');
  }
  const rejected = process.env.XIESHU_ISSUE_DISPLAY_NAME_TRIAL === 'reject';
  record({ action: 'set-display-name', identity: state.worktree.identity.key, displayName, rejected });
  if (rejected) {
    send({ok: false, error: {message: 'Fixture refused display name'}});
    process.exitCode = 1;
  } else {
    state.worktree.displayName = displayName;
    writeFileSync(snapshot, JSON.stringify(state));
    orca({ worktree: state.worktree });
  }
} else if (verb === 'agent' && args[0] === 'launch') {
  const worktreeSelector = option('--worktree');
  record({ action: 'agent-launch-request', worktreeSelector, agent: option('--agent'), surface: option('--surface') });
  const { worktree, launch } = load();
  if (worktreeSelector !== 'identity:' + worktree.identity.key || launch) {
    throw Error('Unexpected writer launch');
  }
  orca(await launchSession(worktree));
} else if (verb === 'worktree' && args[0] === 'list') {
  record({ action: 'list-trees' });
  orca({ worktrees: existsSync(snapshot) ? [load().worktree, ...workers.map(({tree}) => tree)] : [] });
} else if (verb === 'worktree' && args[0] === 'show') {
  const { worktree } = load();
  orca({ worktree: { ...worktree, head: git(checkout, 'rev-parse', 'HEAD') } });
} else if (verb === 'agent' && args[0] === 'list') {
  if (deliveryPanelClosed) record({action: 'closed-delivery-panel', command: 'list'});
  const held = intakeExperiment && existsSync(path.join(root, 'hold-response'));
  orca({ agents: !held && !deliveryPanelClosed && load().launch ? [location] : [] });
} else if (verb === 'agent' && args[0] === 'show') {
  if (deliveryPanelClosed) record({action: 'closed-delivery-panel', command: 'show'});
  orca({ orcaSessionId: sessionId, kind: 'chat', places: deliveryPanelClosed ? [] : [location] });
} else if (verb === 'agent' && args[0] === 'read') {
  const { prompt } = load();
  if (deliveryPanelClosed) record({action: 'closed-delivery-panel', command: 'read'});
  record({ action: 'read-session', sessionId });
  const entries = [{ kind: 'message', role: 'user', messageId: 'original-issue-brief', text: prompt }];
  if (reported) {
    const sha = git(checkout, 'rev-parse', 'HEAD');
    entries.push({ kind: 'message', role: 'assistant', messageId: reviewTrial ? 'candidate-' + sha : 'candidate',
      text: 'XIESHU_CANDIDATE ' + process.env.PILOT_WORKFLOW_ID + ' ' + sha });
  }
  orca({ orcaSessionId: sessionId, kind: 'chat', source: 'chat', agent: 'claude', state: location.state, entries });
} else {
  throw Error('Unexpected transport command ' + verb + ' ' + args[0]);
}
