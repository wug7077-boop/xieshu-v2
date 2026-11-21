import { execFile as execFileCallback, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

function snapshot(value) {
  return {
    state: value.state,
    ...(value.runId ? { runId: value.runId } : {}),
    ...(value.message ? { message: value.message } : {}),
  };
}

async function readRunManifest(outputDir) {
  const dirInfo = await lstat(outputDir);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || await realpath(outputDir) !== outputDir) return null;
  const filename = path.join(outputDir, 'manifest.json');
  const fileInfo = await lstat(filename);
  if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size > MAX_MANIFEST_BYTES) return null;
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) return null;
    const manifest = JSON.parse(await handle.readFile('utf8'));
    if (!manifest || typeof manifest.id !== 'string' || !SAFE_ID.test(manifest.id) || manifest.id.includes('..')) return null;
    return manifest;
  } finally {
    await handle.close();
  }
}

// A reloaded service can appear while the previous fiber is draining its CLI.
const runningByRepository = new Map();

/** Launch the local experiment CLI from the trusted repository configured by DSH. */
export function createLocalExperiment(repository) {
  if (typeof repository !== 'string' || !path.isAbsolute(repository)) {
    throw new TypeError('repository must be an absolute path from trusted configuration');
  }
  const repoPath = path.resolve(repository);
  const lifetime = new AbortController();
  let current = runningByRepository.get(repoPath) ?? { result: { state: 'idle' } };

  function requireEnabled() {
    if (lifetime.signal.aborted)
      throw Object.assign(new Error('试验启动插件已停用'), { status: 404 });
  }

  function status() {
    requireEnabled();
    current = runningByRepository.get(repoPath) ?? current;
    return snapshot(current.result);
  }

  async function start() {
    requireEnabled();
    if (runningByRepository.has(repoPath)) return status();
    const completion = Promise.withResolvers();
    const run = { result: { state: 'running' }, done: completion.promise };
    runningByRepository.set(repoPath, run);
    current = run;
    let outputDir;
    let child;

    function release() {
      runningByRepository.delete(repoPath);
      completion.resolve();
    }

    const finish = async (code, signal, spawnFailed) => {
      let manifest = null;
      try { manifest = await readRunManifest(outputDir); } catch {}
      if (spawnFailed) {
        run.result = { state: 'failed', ...(manifest?.id ? { runId: manifest.id } : {}), message: '本地试验无法启动。请确认当前 V2 仓包含试验入口，并已配置可用的 Temporal CLI。' };
      } else if (code === 0 && !signal && manifest?.status === 'passed') {
        run.result = { state: 'passed', runId: manifest.id };
      } else if (!manifest) {
        run.result = { state: 'failed', message: '试验没有生成有效报告。请在仓库目录运行 npm run experiment 查看详情。' };
      } else {
        run.result = { state: 'failed', runId: manifest.id, message: '试验未通过。请在仓库目录运行 npm run experiment 查看完整错误；修复后可再次启动。' };
      }
      release();
    };

    try {
      const cli = path.join(repoPath, 'bin', 'experiment.mjs');
      let cliInfo;
      try { cliInfo = await lstat(cli); } catch (error) {
        if (error.code === 'ENOENT') {
          run.result = { state: 'failed', message: '当前仓库暂时不能启动本地试验；切换到包含试验入口的 V2 仓后即可运行。' };
          return status();
        }
        throw error;
      }
      if (!cliInfo.isFile() || cliInfo.isSymbolicLink()) {
        run.result = { state: 'failed', message: '当前仓库没有可用的本地试验入口；切换到包含试验工具的 V2 仓后即可运行。' };
        return status();
      }

      const { stdout } = await execFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoPath, timeout: 5000, signal: lifetime.signal });
      const commonDir = stdout.trim();
      if (!path.isAbsolute(commonDir)) throw new Error('git common directory is invalid');
      const experimentsDir = path.join(await realpath(commonDir), 'experiments');
      try {
        const info = await lstat(experimentsDir);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('reports directory is invalid');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      outputDir = path.join(experimentsDir, randomUUID());
      requireEnabled();
      child = spawn(process.execPath, [cli, '--out', outputDir], {
        cwd: repoPath,
        shell: false,
        stdio: 'ignore',
        env: { ...process.env }, // Preserve an operator-configured TEMPORAL_CLI.
      });
      let spawnFailed = false;
      child.once('error', () => { spawnFailed = true; });
      child.once('close', (code, signal) => { void finish(code, signal, spawnFailed); });
    } catch {
      if (lifetime.signal.aborted) {
        run.result = { state: 'failed', message: '试验开始前启动插件已停用。' };
        requireEnabled();
      }
      run.result = { state: 'failed', message: '无法准备本地试验。请在 V2 仓库目录运行 npm run experiment 查看 Git 或环境错误。' };
    } finally {
      if (!child) release();
    }
    return status();
  }

  function dispose() {
    lifetime.abort();
    // The CLI owns its nested worker/server processes and final evidence writes.
    // Awaiting completion lets its own cleanup run before the fiber finishes unloading.
    return current.done;
  }

  return { start, status, dispose };
}
