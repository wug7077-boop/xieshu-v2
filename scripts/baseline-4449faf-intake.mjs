import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const workbenchPort = 4328;

async function checkWorkbenchAbsent() {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], '需要只有回环网卡的私有网络命名空间');
  const socketPort = ':' + workbenchPort.toString(16).toUpperCase();
  for (const family of ['tcp', 'tcp6']) {
    const contents = await readFile('/proc/net/' + family, 'utf8').catch(error => {
      if (family === 'tcp6' && error.code === 'ENOENT') return '';
      throw error;
    });
    const listening = contents.split('\n').some(line => {
      const [, local, , state] = line.trim().split(/\s+/);
      return state === '0A' && local.endsWith(socketPort);
    });
    assert.equal(listening, false, '私有网络命名空间的 4328 端口有监听者');
  }
}

const [product, evidenceDir] = process.argv.slice(2);
await checkWorkbenchAbsent();
await exec(process.execPath, [path.join(product, 'test/integration/issue-intake.mjs'), evidenceDir], {
  cwd: product, timeout: 300_000, maxBuffer: 1024 * 1024,
});
await checkWorkbenchAbsent();

const report = JSON.parse(await readFile(path.join(evidenceDir, 'report.json'), 'utf8'));
assert.equal(report.status, 'passed');
assert.equal(report.issue, 17);
assert.equal(report.phaseAfterPublication, 'checking-ci');
assert.deepEqual([report.creates, report.sessions, report.createPullRequests], [1, 1, 1]);
console.log(JSON.stringify({
  status: 'passed', network: 'private-loopback', workbenchPort, listener: 'absent-before-and-after',
  entry: 'npm run task -- --issue 17', adapters: ['Orca fixture', 'GitHub fixture', 'local Git remote'],
  temporal: 'local dev server', revision: report.controllerCommit,
  creates: report.creates, sessions: report.sessions, createPullRequests: report.createPullRequests,
  phaseAfterPublication: report.phaseAfterPublication, evidenceDir,
}));
