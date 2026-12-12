#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../src/agents/native-orca.mjs';
import { cleanupIssueController, CONTROLLER_NON_RETRYABLE_EXIT, ControllerStartupError,
  issueControllerLocation, stopFailedIssueController, upgradeRetryingIssueController,
  validateControllerTemporalAddress, verifyIssueControllerBinding } from '../src/control/issue-controller.mjs';
import { runIssueTask } from '../src/control/run-issue-task.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const ctl = args => command('systemctl', ['--user', ...args], root, {timeout: 30_000});
let location;

try {
  const cgroup = await readFile('/proc/self/cgroup', 'utf8').catch(error => {
    throw new ControllerStartupError('无法读取工单控制服务的实际用户单元', {cause: error});
  });
  const scope = cgroup.split('\n').find(line => /^(0::|\d+:name=systemd:).*\/user@\d+\.service\//.test(line));
  const actual = /^xieshu-(issue-([1-9]\d*)-[a-f0-9]{24})\.service$/.exec(scope?.split('/').at(-1) ?? '');
  if (!actual) throw new ControllerStartupError('无法从 /proc/self/cgroup 确认工单控制服务的实际用户单元');
  const [actualUnit, workflowId, actualIssue] = actual;
  const {XIESHU_PROJECT_STATE: registry, TEMPORAL_ADDRESS: address, XIESHU_STATE_DIR: stateRoot} = process.env;
  location = issueControllerLocation(workflowId, {registry, address, stateRoot});
  const [number, profile, unit, ...extra] = process.argv.slice(2);
  if (!number || !profile || !unit || extra.length || !Number.isSafeInteger(Number(actualIssue))) {
    throw new ControllerStartupError('工单控制服务登记参数无效');
  }
  if (number !== actualIssue || unit !== actualUnit) {
    throw new ControllerStartupError('工单控制服务参数与 /proc/self/cgroup 的实际单元不符：' + actualUnit);
  }
  if (process.env.XIESHU_ISSUE_CONTROLLER_STARTER === undefined) {
    throw new ControllerStartupError('工单控制服务缺少发起会话配置');
  }
  if (!path.isAbsolute(registry ?? '')) throw new ControllerStartupError('工单控制服务缺少有效的受管项目登记库');
  if (!path.isAbsolute(stateRoot ?? '')) {
    throw new ControllerStartupError('工单控制服务缺少有效的状态目录配置');
  }
  validateControllerTemporalAddress(address);
  await verifyIssueControllerBinding(location, ctl);
  process.chdir(root);
  await runIssueTask(Number(number), profile, {controllerWorkflowId: workflowId});
  await cleanupIssueController(location, ctl);
} catch (error) {
  if (error instanceof ControllerStartupError) {
    console.error(error.message);
    process.exitCode = CONTROLLER_NON_RETRYABLE_EXIT;
    if (location) await stopFailedIssueController(location, ctl);
  } else {
    if (location) {
      try { await upgradeRetryingIssueController(location, ctl); }
      catch (upgradeError) { console.warn('工单控制服务无法补齐自动重启配置：' + upgradeError.message); }
    }
    throw error;
  }
}
