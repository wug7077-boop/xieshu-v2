#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { command } from '../src/agents/native-orca.mjs';
import { runIssueTask } from '../src/control/run-issue-task.mjs';

const [number, profile, unit, ...extra] = process.argv.slice(2);
if (!/^[1-9]\d*$/.test(number ?? '') || !Number.isSafeInteger(Number(number)) || !profile || extra.length ||
    !new RegExp('^xieshu-issue-' + number + '-[a-f0-9]{24}\\.service$').test(unit ?? '')) {
  throw new Error('工单控制服务登记参数无效');
}
if (process.env.XIESHU_ISSUE_CONTROLLER_STARTER === undefined) throw new Error('工单控制服务缺少发起会话配置');

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
await runIssueTask(Number(number), profile);
// A completed registration has no further work to resume at the next user-manager start.
await command('systemctl', ['--user', 'disable', '--no-reload', '--', unit], process.cwd());
