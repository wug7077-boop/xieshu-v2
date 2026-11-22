#!/usr/bin/env node
// External Orca boundary for S12. Every accepted launch creates a distinct session, even for an identical prompt.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.WRITER_FIXTURE_DIR;
const { repo, trees, owners } = JSON.parse(readFileSync(path.join(root, 'native.json'), 'utf8'));
const sessionsDir = path.join(root, 'sessions');
const [verb, subcommand, ...args] = process.argv.slice(2);
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const send = result => process.stdout.write(JSON.stringify({ ok: true, result }));
const record = entry => appendFileSync(path.join(root, 'transport.jsonl'), JSON.stringify(entry) + '\n');
const selector = option('--worktree');
const tree = trees.find(t => selector === 'identity:' + t.identity.key || selector === 'id:' + t.id);
const sessions = () => readdirSync(sessionsDir).filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(readFileSync(path.join(sessionsDir, name), 'utf8')));
const place = s => ({ orcaSessionId: s.sessionId, worktreeId: s.worktreeId, kind: 'chat', agent: 'claude', state: s.state });

if (verb === 'repo' && subcommand === 'list') {
  send({repos: [repo]});
} else if (verb === 'worktree' && subcommand === 'show' && tree) {
  send({worktree: tree});
} else if (verb === 'agent' && subcommand === 'list' && tree) {
  const notVisible = tree.displayName === 'shared' && existsSync(path.join(root,'hide-session-list'));
  send({agents: notVisible ? [] : sessions().filter(s => s.worktreeId === tree.id && !s.detached).map(place)});
} else if (verb === 'agent' && (subcommand === 'show' || subcommand === 'read')) {
  const sessionId = args[0].replace(/^orca_session_id:/, '');
  const s = sessions().find(candidate => candidate.sessionId === sessionId);
  if (!s) throw new Error('Unknown fixture session');
  if (subcommand === 'show') send({orcaSessionId: sessionId, kind: 'chat', places: s.detached ? [] : [place(s)]});
  else send({orcaSessionId: sessionId, kind: 'chat', agent: 'claude',
    entries: [{kind: 'message', role: 'user', text: s.prompt, messageId: 'initial-' + sessionId}]});
} else if (verb === 'agent' && subcommand === 'launch' && tree) {
  if (option('--surface') !== 'chat' || option('--agent') !== 'claude') throw new Error('Expected a Claude chat launch');
  const prompt = option('--prompt');
  const owner = owners.find(o => prompt?.includes(o.marker));
  if (!owner) throw new Error('Launch did not carry the assigned brief');
  const sessionId = randomUUID();
  const session = {sessionId, worktreeId: tree.id, prompt, state: 'working', detached: false};
  writeFileSync(path.join(sessionsDir, sessionId + '.json'), JSON.stringify(session), {flag: 'wx'});
  record({action: 'launch', workspaceIdentity: tree.identity.key, sessionId,
    workflowId: owner.workflowId, sliceId: owner.sliceId, operationId: owner.operationId});
  // A launch is already externally effective. The harness observes the ledger before killing the controller.
  const gate = path.join(root, 'hold-shared-receipt');
  if (tree.displayName === 'shared') while (existsSync(gate)) await delay(100);
  const launch = {worktreeId: tree.id, operationId: randomUUID(), outcome: {kind:'structured', sessionId},
    prompt:{delivery:'submit', outcome:'journaled', messageId:'initial-' + sessionId}};
  send(launch);
} else {
  throw new Error('Unexpected fixture request: ' + [verb, subcommand, selector].join(' '));
}
