import { readFileSync } from 'node:fs';
import { command } from '../../src/agents/native-orca.mjs';
import { clarification } from '../../src/control/requirement-clarification.mjs';

// The new control process has only the registry and the recorded native read responses.
const {action, filename, repository, topic, decisionId, replies} = JSON.parse(readFileSync(0, 'utf8'));
const calls = [];
const result = await clarification(action, repository, topic, decisionId, {filename, run: async (program, args, cwd) => {
  if (program === 'git') return command(program, args, cwd);
  const key = args.slice(0, -3).join(' ');
  calls.push(key);
  if (!Object.hasOwn(replies, key)) throw new Error('原生回读不可用：' + key);
  return JSON.stringify({ok: true, result: replies[key]});
}});
console.log(JSON.stringify({result, calls}));
