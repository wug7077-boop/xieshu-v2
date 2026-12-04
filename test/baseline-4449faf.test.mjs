import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/baseline-4449faf.mjs', import.meta.url));
const cli = (args, options) => exec(process.execPath, [script, ...args], options);

test('baseline help lists the checkout, sampling and mode options', async () => {
  const { stdout } = await cli(['--help']);
  for (const flag of ['--product', '--samples', '--smoke', '--hooks-only', '--independence-only', '--allow-dirty']) {
    assert.ok(stdout.includes(flag), flag);
  }
});

test('baseline rejects conflicting modes and invalid sample counts before running', async () => {
  await assert.rejects(cli(['--hooks-only', '--independence-only']), /互斥/);
  await assert.rejects(cli(['--smoke', '--samples', '1']), /互斥/);
  await assert.rejects(cli(['--samples', '0']), /--samples 需要正整数/);
});

test('baseline rejects a dirty checkout by default and records an explicit override', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xieshu-baseline-dirty-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const product = path.join(directory, 'product');
  await exec('git', ['init', '-q', product]);
  await exec('git', ['-c', 'user.name=Baseline', '-c', 'user.email=baseline@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture'], { cwd: product });
  const { stdout: head } = await exec('git', ['rev-parse', 'HEAD'], { cwd: product });
  const revision = head.trim();

  // Stand in for the independence subprocess so the unit test only exercises the CLI report.
  const bin = path.join(directory, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'bwrap'), `#!/bin/sh\necho '{"revision":"${revision}"}'\n`, { mode: 0o755 });
  const options = { env: { ...process.env, TMPDIR: directory, PATH: bin + path.delimiter + process.env.PATH } };
  const args = ['--product', product, '--independence-only'];
  async function checkReport(flags, dirty) {
    const { stdout } = await cli([...args, ...flags], options);
    const report = JSON.parse(stdout);
    assert.equal(report.revision, revision);
    assert.equal(report.dirty, dirty);
    assert.deepEqual(JSON.parse(await readFile(report.reportPath, 'utf8')), report);
  }
  await checkReport([], false);

  await writeFile(path.join(product, 'local-change'), 'not committed\n');
  await assert.rejects(cli(args, options), error => {
    assert.ok(error.code > 0);
    assert.match(error.stderr, /--allow-dirty/);
    assert.match(error.stderr, /未提交/);
    return true;
  });
  await checkReport(['--allow-dirty'], true);
});
