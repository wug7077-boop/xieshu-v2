#!/usr/bin/env node
// 门禁冒烟的外部替身。Git 只放行发布路径的本地读取和指向夹具裸仓的传输；Orca 与 GitHub 只应答读取，其余请求拒绝并记入台账。
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const env = process.env;
const program = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const record = entry => appendFileSync(env.GATE_SMOKE_LEDGER, JSON.stringify({program, args: args.join(' '), ...entry}) + '\n');
const refuse = what => {
  record({refused: what});
  process.stderr.write('冒烟替身拒绝：' + what + '\n');
  process.exitCode = 3;
};

if (program === 'git') {
  // 生产读取会前置 --no-replace-objects；按随后的动词判断，未列出的动词不交给真实 Git。
  const verb = args[args[0] === '--no-replace-objects' ? 1 : 0];
  const transport = ['fetch', 'ls-remote', 'push'].includes(verb);
  const local = ['diff', 'log', 'merge-base', 'rev-parse'].includes(verb) || (verb === 'remote' && args[1] === 'get-url');
  const at = transport ? args.indexOf(env.GATE_SMOKE_URL) : -1;
  if (transport ? at < 0 : !local) {
    refuse('Git ' + args.join(' '));
  } else {
    // 保留生产形态的 origin URL 供身份核对，只把传输目标换成夹具裸仓。
    if (transport) args[at] = env.GATE_SMOKE_REMOTE;
    record({transport: transport ? verb : null});
    const result = spawnSync('git', args, {env: {...env, PATH: env.GATE_SMOKE_PATH}, stdio: 'inherit'});
    process.exitCode = result.status ?? 1;
  }
} else if (program === 'gh') {
  const root = 'repos/' + env.GATE_SMOKE_REPOSITORY;
  // 只应答生产读取的两种固定形态：工单读取，以及带 --paginate --slurp 的 PR 列表读取；多出写入方法、字段或其他参数时同样拒绝。
  const shapes = [['api', '--hostname', 'github.com'], ['api', '--paginate', '--slurp', '--hostname', 'github.com']];
  const shape = shapes.find(item => item.length === args.length - 1 && item.every((arg, index) => args[index] === arg));
  const endpoint = shape ? args.at(-1) : '';
  if (shape && endpoint === root + '/issues/' + env.GATE_SMOKE_ISSUE) {
    record({read: 'issue'});
    process.stdout.write(JSON.stringify({number: Number(env.GATE_SMOKE_ISSUE), state: 'open', title: 'Gate smoke fixture issue',
      html_url: env.GATE_SMOKE_URL.replace(/\.git$/, '') + '/issues/' + env.GATE_SMOKE_ISSUE}));
  } else if (shape && endpoint.startsWith(root + '/pulls?')) {
    record({read: 'pulls'});
    process.stdout.write('[[]]');
  } else {
    refuse('GitHub ' + args.join(' '));
  }
} else if (program === 'orca') {
  const requested = args.join(' ');
  if (requested === ['worktree', 'show', '--worktree', 'path:' + env.PILOT_WORKTREE, '--json'].join(' ')) {
    record({read: 'worktree'});
    process.stdout.write(JSON.stringify({ok: true, result: {worktree: {
      identity: {key: env.PILOT_WORKSPACE_ID}, projectId: 'github:' + env.GATE_SMOKE_REPOSITORY,
      path: env.PILOT_WORKTREE, branch: 'refs/heads/' + env.PILOT_BRANCH,
    }}}));
  } else {
    refuse('Orca ' + requested);
  }
} else {
  refuse('未知命令 ' + program);
}
