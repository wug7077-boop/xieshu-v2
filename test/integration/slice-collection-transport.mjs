#!/usr/bin/env node
// Simulated Orca transport. Actual Git operations and resource claims happen outside this shim.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = process.env.SLICE_TRIAL_DIR;
const worker = process.env.SLICE_TRIAL_WORKER;
const { repo, trees, workflowId, issue } = JSON.parse(readFileSync(path.join(root, 'native.json'), 'utf8'));
const sessionsDir = path.join(root, 'sessions');
const [verb, subcommand, ...args] = process.argv.slice(2);
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const select = option('--worktree');
const tree = trees.find(row => select === 'identity:' + row.identity.key || select === 'path:' + row.path);
const send = result => process.stdout.write(JSON.stringify({ok: true, result}));
const record = row => appendFileSync(path.join(root, 'transport.jsonl'), JSON.stringify({...row, worker}) + '\n');
const sessions = () => readdirSync(sessionsDir)
  .filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(readFileSync(path.join(sessionsDir, name), 'utf8')));
const place = row => ({
  orcaSessionId: row.sessionId, worktreeId: row.worktreeId, kind: 'chat', agent: 'claude', state: row.state,
});

if (verb === 'api' && issue !== undefined && subcommand === '--hostname' && args.length === 2 &&
    args[0] === 'github.com' && args[1] === 'repos/' + repo.projectId.slice(7) + '/issues/' + issue) {
  const text = JSON.parse(readFileSync(path.join(root, 'issue.json'), 'utf8'));
  record({action: 'issue-read', issue});
  process.stdout.write(JSON.stringify({...text, number: issue, state: 'open',
    html_url: 'https://github.com/' + repo.projectId.slice(7) + '/issues/' + issue}));
} else if (verb === 'api' && issue !== undefined && args[1] ===
    'repos/' + repo.projectId.slice(7) + '/contents/docs/plan.md?ref=' + '1'.repeat(40)) {
  record({action: 'plan-read', ref: args[1]});
  const file = path.join(root, 'design.json');
  if (!existsSync(file)) {
    process.stderr.write('gh: Not Found (HTTP 404)\n');
    process.exit(1);
  }
  process.stdout.write(readFileSync(file, 'utf8'));
} else if (verb === 'repo' && subcommand === 'list') {
  send({repos: [repo], truncated: false});
} else if (verb === 'worktree' && subcommand === 'show' && tree) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: tree.path, encoding: 'utf8'}).trim();
  send({worktree: {...tree, head}});
} else if (verb === 'agent' && subcommand === 'list' && tree) {
  send({agents: sessions().filter(row => row.worktreeId === tree.id).map(place), truncated: false});
} else if (verb === 'agent' && (subcommand === 'show' || subcommand === 'read')) {
  const sessionId = args[0].replace(/^orca_session_id:/, '');
  const row = sessions().find(candidate => candidate.sessionId === sessionId);
  if (!row) throw new Error('Unknown fixture session');
  if (subcommand === 'show') {
    send({orcaSessionId: sessionId, kind: 'chat', places: [place(row)]});
  } else {
    const entries = [{kind: 'message', role: 'user', text: row.prompt, messageId: 'initial-' + sessionId}];
    if (row.feedback && process.env.XIESHU_SLICE_LOST_FEEDBACK_TRIAL !== '1') {
      entries.push({kind: 'message', role: 'user', text: row.feedback.body, messageId: row.feedback.messageId});
    }
    if (row.report) entries.push({kind: 'message', role: 'assistant', text: row.report.text, messageId: row.report.id});
    record({action: 'read', sliceId: row.sliceId, workspaceIdentity: row.workspaceIdentity, sessionId, reportId: row.report?.id});
    send({orcaSessionId: sessionId, kind: 'chat', agent: 'claude', state: row.state, entries, truncated: false});
  }
} else if (verb === 'agent' && subcommand === 'launch' && tree) {
  const prompt = option('--prompt');
  const token = workflowId + '/' + tree.sliceId;
  if (option('--surface') !== 'chat' || option('--agent') !== 'claude' ||
      !prompt?.includes(tree.brief) || !prompt.includes('XIESHU_CANDIDATE ' + token + ' ') ||
      (issue !== undefined && !prompt.includes('https://github.com/' + repo.projectId.slice(7) + '/issues/' + issue))) {
    throw new Error('Expected the assigned Claude chat brief and candidate token');
  }
  const sessionId = randomUUID();
  const row = {sessionId, worktreeId: tree.id, workspaceIdentity: tree.identity.key,
    sliceId: tree.sliceId, prompt, state: 'working'};
  writeFileSync(path.join(sessionsDir, sessionId + '.json'), JSON.stringify(row), {flag: 'wx'});
  record({action: 'launch', workflowId, sliceId: tree.sliceId, workspaceIdentity: tree.identity.key, sessionId});
  send({worktreeId: tree.id, operationId: randomUUID(), outcome: {kind: 'structured', sessionId},
    prompt: {delivery: 'submit', outcome: 'journaled', messageId: 'initial-' + sessionId}});
} else if (verb === 'orchestration' && subcommand === 'send' && process.env.SLICE_PR_REPAIR === '1') {
  const sessionId = option('--to')?.replace(/^orca_session_id:/, '');
  const row = sessions().find(candidate => candidate.sessionId === sessionId);
  const body = option('--body');
  // Experiment runs this transport against both the legacy status sender and the current handoff sender.
  if (row?.sliceId !== 'B' || row.feedback || !['status', 'handoff'].includes(option('--type')) ||
      !body?.includes(workflowId + '/B <完整SHA>')) throw new Error('Unexpected split repair feedback');
  const messageId = 'msg_split_repair';
  const feedback = {messageId, body};
  writeFileSync(path.join(sessionsDir, sessionId + '.json'), JSON.stringify({...row, feedback}));
  record({action: 'feedback-send', sliceId: row.sliceId, sessionId, ...feedback});
  send(process.env.XIESHU_SLICE_LOST_FEEDBACK_TRIAL === '1' ? {} : {message: {id: messageId}});
} else {
  // Any other write fails the trial.
  record({action: 'unexpected', verb, subcommand});
  throw new Error('Unexpected fixture request: ' + [verb, subcommand, select].filter(Boolean).join(' '));
}
