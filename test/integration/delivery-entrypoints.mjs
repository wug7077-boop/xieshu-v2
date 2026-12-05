import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const scratch = await mkdtemp(path.join(tmpdir(), 'xieshu-delivery-entrypoints-'));
try {
  for (const [script, name, args, env] of [
    ['issue-intake.mjs', 'legacy-intake', [], {}],
    ['issue-intake.mjs', 'versioned-intake', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1'}],
    ['slice-pr-delivery.mjs', 'combined-pr', ['combined'], {}],
  ]) {
    const child = spawn(process.execPath, [path.join('test/integration', script), path.join(scratch, name), ...args],
      {env: {...process.env, XIESHU_DELIVERY_ENGINE: '', XIESHU_ISSUE_CORE_V2_TRIAL: '', ...env}, stdio: 'inherit'});
    const [code, signal] = await once(child, 'exit');
    if (code !== 0) throw new Error(`Delivery entrypoint ${name} failed: ${signal ?? code}`);
  }
} catch (error) {
  console.error('Evidence directory:', scratch);
  throw error;
}
await rm(scratch, {recursive: true, force: true});
