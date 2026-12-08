import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function structuredSessionFixture(home, {runId} = {}) {
  const cli = path.join(home, 'fixture-orca.cjs');
  const list = path.join(home, 'orca-agents.json');
  const calls = path.join(home, 'orca-agent-list.jsonl');
  writeFileSync(cli, `#!${process.execPath}
const {appendFileSync, readFileSync} = require('node:fs');
const args = JSON.stringify(process.argv.slice(2));
const runId = ${JSON.stringify(runId)};
let result;
if (args === '["agent","list","--json","--environment","local"]') {
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.cwd()) + '\\n');
  result = {agents: JSON.parse(readFileSync(${JSON.stringify(list)}))};
} else if (args === '["orchestration","run-current","--full","--json","--environment","local"]' && runId) {
  result = {run: {id: runId}};
} else {
  process.exit(1);
}
console.log(JSON.stringify({ok: true, result}));
`, {mode: 0o700});
  return {
    env: {HOME: home, PATH: process.env.PATH, ORCA_STRUCTURED_SESSION: '1', ORCA_CLI_COMMAND: cli},
    setAgents: agents => writeFileSync(list, JSON.stringify(agents)),
    lookups: () => existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [],
  };
}

export function workingChat(tree, agent, orcaSessionId) {
  return {kind: 'chat', state: 'working', hostId: 'local', agent, orcaSessionId,
    worktreeId: '2aefc4e0-6ee6-4bcf-b459-5b58bf9d9e98::' + tree};
}
