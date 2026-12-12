import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const scratch = await mkdtemp(path.join(tmpdir(), 'xieshu-delivery-entrypoints-'));
const baseEnv = {...process.env, XIESHU_ISSUE_CORE_V2_TRIAL: '', XIESHU_REVIEW_RECOVERY_TRIAL: '', XIESHU_ISSUE_ADMISSION_TRIAL: ''};
delete baseEnv.XIESHU_DELIVERY_ENGINE;
try {
  for (const [script, name, args, env] of [
    ['issue-intake.mjs', 'managed-intake-recovery', [], {}],
    ['issue-intake.mjs', 'managed-issue-revision', [], {XIESHU_ISSUE_ADMISSION_TRIAL: 'revision'}],
    ['issue-intake.mjs', 'managed-hook-preflight', [], {XIESHU_ISSUE_ADMISSION_TRIAL: 'hook-preflight'}],
    ['issue-intake.mjs', 'managed-default-v2', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1'}],
    ['issue-intake.mjs', 'review-stale-head', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'stale-head'}],
    ['issue-intake.mjs', 'review-paused', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'paused'}],
    ['issue-intake.mjs', 'review-plugin-toggle', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'plugin-toggle'}],
    ['slice-pr-delivery.mjs', 'combined-pr', ['combined'], {}],
    ['slice-pr-delivery.mjs', 'split-repair-lost-feedback', ['split-repair'], {XIESHU_SLICE_LOST_FEEDBACK_TRIAL: '1'}],
  ]) {
    const child = spawn(process.execPath, [path.join('test/integration', script), path.join(scratch, name), ...args],
      {env: {...baseEnv, ...env}, stdio: 'inherit'});
    const [code, signal] = await once(child, 'exit');
    if (code !== 0) throw new Error(`Delivery entrypoint ${name} failed: ${signal ?? code}`);
  }
} catch (error) {
  console.error('Evidence directory:', scratch);
  throw error;
}
await rm(scratch, {recursive: true, force: true});
