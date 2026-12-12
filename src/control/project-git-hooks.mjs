import { createHash, randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, chmod, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, sourceRepo } from '../agents/native-orca.mjs';
import { listActiveWriters } from '../agents/writer-claims.mjs';
import { openProjectStore, ownerIsDead, projectStorePath } from './project-store.mjs';

const projectStates = ['active', 'paused'];
const conflictReason = '检测到已有 hook 或 core.hooksPath，无法接管';
const control = fileURLToPath(new URL('../../', import.meta.url));
// 检查器与它依赖的领域模块按原目录结构逐字节拷入钩子目录：相对导入原样可用，不引用控制树的路径。
const scopeReader = 'src/agents/path-scope-extensions.mjs';
const sources = ['src/agents/git-hook-check.mjs', scopeReader,
  'src/domain/path-policy.mjs', 'src/domain/project.mjs', 'src/domain/issue-task.mjs'];
const directories = ['src', 'src/agents', 'src/domain'];
const token = 'push-token';
const receiptName = 'git-hooks-fingerprint.json';
// node 缺失时拒绝而不是静默放行；找不到 node 的终端会得到明确的修复提示。
const script = (hook, rule) => `#!/bin/sh
# 协枢项目级 Git 钩子：只拦带任务绑定的受管任务树，其余检出直接放行。
if ! command -v node >/dev/null 2>&1; then
  echo '{"status":"blocked","rule":"${rule}"}' >&2
  echo '协枢 Git 钩子需要 Node.js：当前 PATH 中找不到 node，本次操作被拒绝，请改用带 Node.js 的终端重试。' >&2
  exit 1
fi
exec node "\${0%/*}/src/agents/git-hook-check.mjs" ${hook}
`;
const scripts = { 'pre-commit': script('pre-commit', 'staged-diff'), 'pre-push': script('pre-push', 'block-direct-push') };

/** 钩子目录应有的完整内容：健康按逐文件内容比对，安装写入同一份。 */
async function manifest() {
  return [
    ...Object.entries(scripts).map(([name, text]) => ({ name, content: Buffer.from(text), mode: 0o700, executable: true })),
    ...await Promise.all(sources.map(async name => ({ name, content: await readFile(path.join(control, name)), mode: 0o600 }))),
  ];
}

/** 把控制端命令适配为 Git 配置读取器：读不到配置且 Git 未报错时返回 undefined。 */
export const gitReader = run => async (cwd, args, { missing = false } = {}) => {
  try { return (await run('git', args, cwd)).replace(/\n$/, ''); }
  catch (error) {
    if (missing && error.code === 1 && !error.stderr) return undefined;
    throw error;
  }
};

// 路径缺失，或被普通文件占住（协枢钩子目录被替换）时视同不存在；占位由安装如实拒绝。
async function ifPresent(read) {
  try { return await read(); }
  catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
}

async function executable(file) {
  try { await access(file, constants.X_OK); return true; }
  catch (error) { if (error.code !== 'EACCES') throw error; }
}

async function observe(git, repoPath, common, directory) {
  const configured = await git(repoPath, ['config', '--null', '--get-all', 'core.hooksPath'], { missing: true });
  const paths = configured?.split('\0').slice(0, -1) ?? [];
  const existingHooks = ((await ifPresent(() => readdir(path.join(common, 'hooks')))) ?? [])
    .filter(name => !name.endsWith('.sample')).sort();
  const foreign = ((await ifPresent(() => readdir(directory, { recursive: true }))) ?? [])
    .map(name => name.split(path.sep).join('/'))
    .filter(name => !scripts[name] && name !== token && !sources.includes(name) && !directories.includes(name));
  const files = [];
  for (const entry of await manifest()) {
    const file = path.join(directory, entry.name);
    const actual = await ifPresent(() => readFile(file));
    files.push({ actualSha256: actual && sha256(actual), path: entry.name, sha256: createHash('sha256').update(entry.content).digest('hex'),
      status: actual === undefined ? 'missing' : !actual.equals(entry.content) ? 'drifted'
        : entry.executable && !await executable(file) ? 'drifted' : 'match' });
  }
  const receipt = await ifPresent(() => readFile(path.join(common, 'xieshu-v2', receiptName), 'utf8'));
  let saved;
  try { saved = JSON.parse(receipt); } catch { /* No valid ownership record. */ }
  const verified = saved?.hooksPath === directory && Boolean(verifiedInstalledFiles(directory, files, saved.manifestSha256));
  const tokenInfo = await ifPresent(() => lstat(path.join(directory, token)));
  const secret = tokenInfo?.isFile() && (await readFile(path.join(directory, token), 'utf8')).trim();
  const selected = paths.length === 1 && paths[0] === directory;
  const installed = files.some(file => file.status !== 'missing') || Boolean(tokenInfo);
  const broken = files.filter(file => file.status !== 'match').map(file => file.path);
  const conflict = [
    existingHooks.length && '源仓 .git/hooks 中已有非样例钩子（' + existingHooks.join('、') + '）',
    paths.some(value => value !== directory) && '源仓已配置外部 core.hooksPath（' + paths.filter(value => value !== directory).join('、') + '）',
    foreign.length && '协枢钩子目录中有非协枢文件（' + foreign.join('、') + '）',
    tokenInfo && !tokenInfo.isFile() && '放行令牌不是普通文件',
  ].filter(Boolean);
  const reason = conflict.length ? conflictReason + '：' + conflict.join('；')
    // Git 遇到缺失的钩子目录会静默放行，必须报告而不能算作已安装。
    : selected && broken.length === files.length ? '协枢钩子目录或其中的文件缺失，Git 会静默放行所有提交与推送'
    : selected && broken.length ? '协枢钩子内容与当前版本不符：' + broken.join('、')
    : selected && !secret ? 'pre-push 放行令牌（push-token）缺失或为空，受控推送也会被阻断'
    : selected && (tokenInfo.mode & 0o077) ? 'pre-push 放行令牌（push-token）须为 0600'
    : !selected && installed ? 'core.hooksPath 未指向协枢钩子目录，已写入的钩子文件不生效'
    : selected && !verified ? '安装指纹缺失或损坏，请重新安装后核对'
    : selected ? null : '尚未安装项目级 Git 钩子';
  return {
    sourceRepo: repoPath, hooksPath: directory, hooksPathSetting: paths.at(-1) ?? null, existingHooks, configured: paths,
    installation: { conflict: Boolean(conflict.length), managed: selected || installed, current: !broken.length && Boolean(secret) },
    files, token: Boolean(secret), fingerprint: verified ? {hooksPath: directory, manifestSha256: saved.manifestSha256} : null,
    status: conflict.length ? 'conflict' : reason ? selected || installed ? 'drifted' : 'missing' : 'pass',
    reason,
  };
}

// Resolve each participating repository through Orca; linked worktrees share one real common dir.
async function remainingDemand({filename, repository, repoPath, common, run, withdrawProject, settleAcquisitions}) {
  const demanders = [];
  const blockers = [];
  if (filename && existsSync(filename)) {
    const store = openProjectStore(filename, {readOnly: true});
    try {
      for (const project of store.projects()) {
        const key = project.profile.repository.toLowerCase();
        const target = key === repository.toLowerCase();
        const demand = store.gitHookDemand(key, target ? {withdrawProject} : {});
        if (!demand.demanders.length && !demand.busy) continue;
        if (!target) {
          try {
            const source = await sourceRepo(key, run);
            const dir = await gitReader(run)(source.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
            if (await realpath(dir) !== common) continue;
          } catch {
            blockers.push('无法核对源仓 ' + key);
            continue;
          }
        }
        // A legacy project without containers is itself the caller withdrawing its demand.
        demanders.push(...demand.demanders.filter(row => !target || row.containerId !== undefined));
        if (demand.busy) blockers.push(key + ' 仍有在途实例');
      }
    } finally { store.close(); }
  }
  if ((await listActiveWriters(repoPath, undefined, {settleAcquisitions})).length) blockers.push('仍有工作树 writer claim');
  return {demanders, blockers};
}

const sha256 = data => createHash('sha256').update(data).digest('hex');
const fingerprint = (hooksPath, files) => ({hooksPath, manifestSha256: sha256(JSON.stringify(files))});

export function pathScopeHookUpgradeRequired(repository) {
  return Object.assign(new Error('项目级 Git 钩子闭包未核对为当前版本。请先运行 npm run project -- git-hooks install ' +
    repository + ' 重装，再办理路径范围'), {status: 422, code: 'path-scope-hook-upgrade-required'});
}

export function pathScopeNeedsCurrentHooks(pin) {
  const hasPrefix = paths => paths?.some(entry => entry.endsWith('/'));
  return Boolean(hasPrefix(pin?.allowlist) || hasPrefix(pin?.floor?.allow) || pin?.scopeExtensions?.length);
}

export async function requireCurrentPathScopeHooks(repository, pin, {run = command, source, common, installationRequested} = {}) {
  if (!pathScopeNeedsCurrentHooks(pin)) return;
  const git = gitReader(run);
  source ??= await sourceRepo(repository, run);
  common ??= await realpath((await git(source.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
  const status = await observe(git, source.path, common, path.join(common, 'xieshu-v2', 'git-hooks'));
  if (status.status !== 'pass' && (status.installation.managed || await installationRequested?.())) {
    throw pathScopeHookUpgradeRequired(repository);
  }
}

function priorLayout(files) {
  return files.filter(file => file.path !== scopeReader || file.actualSha256 !== undefined);
}

function verifiedInstalledFiles(directory, files, digest) {
  for (const layout of [files, priorLayout(files)]) {
    const observed = layout.map(file => [file.path, file.actualSha256]);
    if (fingerprint(directory, observed).manifestSha256 === digest) return observed;
  }
}

function recoverVerifiedFiles(marker, files, saved) {
  let expected;
  try {
    if (marker === '') {
      // Older removals only wrote an empty marker. The current manifest can
      // supply the missing hashes if it still matches the installed receipt.
      expected = files.map(file => [file.path, file.sha256]);
    } else {
      const record = JSON.parse(marker);
      if (record?.schemaVersion !== 1 || record.hooksPath !== saved.hooksPath ||
          record.manifestSha256 !== saved.manifestSha256) return;
      expected = record.files;
    }
  } catch { return; }
  if (!Array.isArray(expected)) return;
  const layout = expected.length === files.length ? files : priorLayout(files);
  if (expected.length !== layout.length) return;
  const matches = layout.every((file, index) => {
    const entry = expected[index];
    return Array.isArray(entry) && entry.length === 2 && entry[0] === file.path &&
      typeof entry[1] === 'string' && /^[a-f0-9]{64}$/.test(entry[1]) &&
      (file.actualSha256 === undefined || file.actualSha256 === entry[1]);
  });
  if (matches && fingerprint(saved.hooksPath, expected).manifestSha256 === saved.manifestSha256) return expected;
}


async function acquireHookLock(lock, recoverStaleLock) {
  const owner = path.join(lock, 'owner');
  const busy = () => new Error('源仓正在执行另一项项目级 Git 钩子操作（锁目录 ' + lock + '）');
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!recoverStaleLock || !(await lstat(lock)).isDirectory()) throw busy();
    const previous = await ifPresent(() => readlink(owner));
    if (previous !== undefined) {
      if (!ownerIsDead(Number(previous))) throw busy();
      await unlink(owner);
    }
  }
  // Atomically publish the PID before touching any files. Direct git-hooks calls
  // share this lock even though they run outside an injection lease.
  try { await symlink(String(process.pid), owner); }
  catch (error) {
    if (error.code === 'EEXIST') throw busy();
    throw error;
  }
}

async function change(action, git, repoPath, common, directory, recoverStaleLock, inspectDemand, preserveFailedRemoval = false) {
  const lock = path.join(common, 'xieshu-v2', 'git-hooks.lock');
  await mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  await acquireHookLock(lock, recoverStaleLock);
  const staged = path.join(lock, 'file');
  const uninstallMarker = path.join(lock, 'uninstall');
  let keepUninstallMarker = false;
  const replace = async (name, content, mode) => {
    await writeFile(staged, content, { mode, flag: 'wx' });
    await rename(staged, path.join(directory, name));
  };
  const remove = async file => {
    try { await unlink(file); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  };
  const leftBehind = error => { if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw error; };
  try {
    const resumeRemoval = recoverStaleLock && action === 'uninstall' && existsSync(uninstallMarker);
    keepUninstallMarker = resumeRemoval;
    if (recoverStaleLock) await rm(staged, { force: true });
    if (action === 'uninstall' && !resumeRemoval) await writeFile(uninstallMarker, '', {flag: 'wx', mode: 0o600});
    const before = await observe(git, repoPath, common, directory);
    const receiptPath = path.join(common, 'xieshu-v2', receiptName);
    for (const dir of ['', ...directories]) {
      if ((await ifPresent(() => lstat(path.join(directory, dir))))?.isSymbolicLink()) {
        throw Object.assign(new Error('受管钩子目录含符号链接'), {reason: 'hook-conflict'});
      }
    }
    if (action === 'install') {
      if (before.installation.conflict) throw Object.assign(new Error(before.reason), { reason: 'hook-conflict' });
      const info = await ifPresent(() => lstat(directory));
      if (info && !info.isDirectory()) throw Object.assign(new Error('协枢钩子目录已被替换'), { reason: 'hook-conflict' });
      await mkdir(path.join(directory, 'src', 'agents'), { recursive: true, mode: 0o700 });
      await mkdir(path.join(directory, 'src', 'domain'), { recursive: true, mode: 0o700 });
      for (const entry of await manifest()) await replace(entry.name, entry.content, entry.mode);
      const tokenFile = path.join(directory, token);
      // 令牌只补缺失、只收紧权限：在途的受控发布沿用平台读取的同一个令牌。
      if (!before.token) await replace(token, randomBytes(32).toString('hex') + '\n', 0o600);
      else if ((await lstat(tokenFile)).mode & 0o077) await chmod(tokenFile, 0o600);
      const receipt = fingerprint(directory, before.files.map(file => [file.path, file.sha256]));
      await writeFile(staged, JSON.stringify(receipt), {flag: 'wx', mode: 0o600});
      await rename(staged, receiptPath);
      await git(repoPath, ['config', '--local', '--replace-all', 'core.hooksPath', directory]);
    } else {
      const {demanders, blockers} = await inspectDemand();
      if (demanders.length || blockers.length) {
        if (before.status === 'pass') keepUninstallMarker = false;
        return {...before, status: 'retained', demanders, blockers,
          reason: blockers.join('；') || '共享 Git Hook 仍有需求者'};
      }
      if (!before.installation.managed && !recoverStaleLock) {
        keepUninstallMarker = false;
        return before;
      }
      const receipt = await ifPresent(() => readFile(receiptPath, 'utf8'));
      const onlyDirectories = !before.installation.managed && !before.configured.includes(directory) && receipt === undefined;
      const occupied = await ifPresent(() => lstat(directory));
      const onlyConfig = before.installation.managed && !occupied?.isDirectory() &&
        before.files.every(file => file.status === 'missing');
      let saved;
      try { saved = JSON.parse(receipt); } catch { /* Missing or damaged owner receipt. */ }
      const conflict = () => ({...before, status: 'conflict', reason: '安装指纹无法核实，保留现有 Git Hook'});
      let verifiedFiles;
      if (!onlyDirectories) {
        if (saved?.hooksPath !== directory || !/^[a-f0-9]{64}$/.test(saved?.manifestSha256)) return conflict();
        if (before.installation.managed) verifiedFiles = verifiedInstalledFiles(directory, before.files, saved.manifestSha256);
        if (!verifiedFiles && resumeRemoval && (await lstat(uninstallMarker)).isFile()) {
          const marker = await readFile(uninstallMarker, 'utf8');
          verifiedFiles = recoverVerifiedFiles(marker, before.files, saved);
        }
        if (!onlyConfig && !verifiedFiles) return conflict();
      }

      // Record the authenticated installed version before removing any bytes.
      if (verifiedFiles) {
        const marker = {schemaVersion: 1, hooksPath: directory, manifestSha256: saved.manifestSha256, files: verifiedFiles};
        await writeFile(staged, JSON.stringify(marker), {flag: 'wx', mode: 0o600});
        await rename(staged, uninstallMarker);
      }
      keepUninstallMarker = preserveFailedRemoval;
      // Older removals could unlink the receipt before removing the empty directories.
      if (!onlyDirectories) {
        if (before.configured.includes(directory)) {
          await git(repoPath, ['config', '--local', '--fixed-value', '--unset-all', 'core.hooksPath', directory]);
        }
        for (const entry of [...await manifest(), { name: token }]) await remove(path.join(directory, entry.name));
      }
      // 先里后外：外层目录要等子目录清空后才能移除。
      for (const name of [...directories.toReversed(), '']) {
        try { await rmdir(path.join(directory, name)); }
        catch (error) { leftBehind(error); }
      }
      if (receipt !== undefined) await remove(receiptPath);
      try { await rmdir(path.join(common, 'xieshu-v2')); }
      catch (error) { leftBehind(error); }
      keepUninstallMarker = false;
    }
    const after = await observe(git, repoPath, common, directory);
    return action === 'uninstall' ? {...after, changed: true} : after;
  } finally {
    await rm(staged, { force: true });
    if (!keepUninstallMarker) await remove(uninstallMarker);
    await unlink(path.join(lock, 'owner'));
    if (!keepUninstallMarker) {
      await rmdir(lock);
      // The claims database may still occupy the parent directory.
      await rmdir(path.dirname(lock)).catch(() => {});
    }
  }
}

/**
 * 项目级 Git 钩子：在源仓 Git 公共目录安装一套自包含的 pre-commit 与 pre-push，core.hooksPath 以绝对路径指向它。
 * 钩子只拦带任务绑定的受管任务树；status 只读，install 与 uninstall 只改动源仓公共目录。
 */
export async function projectGitHooks(action, registration, { run = command, filename, leaseId, previewUninstall = false, recoverStaleLock = false } = {}) {
  if (!['status', 'install', 'uninstall'].includes(action)) throw new Error('未知项目级 Git 钩子操作');
  if (!registration || !projectStates.includes(registration.state)) throw new Error('需要已验收的接入项目');
  const { repository } = registration.profile;
  filename ??= await projectStorePath();
  let installationRequested = true;
  if (existsSync(filename)) {
    const store = openProjectStore(filename, {readOnly: true});
    try {
      installationRequested = store.readSnapshot(() => Boolean(store.get(repository) && store.gitHookDemand(repository).demanders.length));
    } finally { store.close(); }
  }
  if (action === 'install' && registration.state !== 'active') throw new Error('项目已暂停，无法安装项目级 Git 钩子');
  if (action === 'install' && !installationRequested) {
    const message = '项目级 Git 钩子没有安装需求，请核对项目或可写容器的 gitHooks.installationRequested';
    throw Object.assign(new Error(message), {reason: 'plugin-disabled'});
  }
  const git = gitReader(run);
  const repoPath = (await sourceRepo(repository, run)).path;
  const common = await realpath((await git(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
  const directory = path.join(common, 'xieshu-v2', 'git-hooks');
  const inspectDemand = async () => remainingDemand({filename, repository, repoPath,
    common, run, withdrawProject: action === 'status' && previewUninstall, settleAcquisitions: action === 'uninstall'});
  const retention = previewUninstall ? await inspectDemand() : {};
  let status;
  if (action === 'uninstall') {
    const store = openProjectStore(filename);
    let acquired;
    try {
      if (leaseId) {
        const lease = store.injectionLease();
        if (lease?.lease_id !== leaseId || lease.intent !== 'uninstall' || lease.owner_pid !== process.pid ||
            lease.repository !== repository.toLowerCase()) throw new Error('共享 Git Hook 卸载租约已变化');
      } else {
        acquired = store.acquireInjectionLease({repository, intent: 'uninstall'});
        if (acquired.blocked) throw Object.assign(new Error(acquired.blocked), {status: 409, code: acquired.blocked});
      }
      if (acquired?.busyRepositories) {
        status = {...await observe(git, repoPath, common, directory), ...await inspectDemand(),
          status: 'retained', reason: '仍有在途任务'};
      } else {
        status = await change(action, git, repoPath, common, directory,
          Boolean(leaseId && recoverStaleLock), inspectDemand, Boolean(leaseId));
      }
    } finally {
      try { if (acquired?.leaseId) store.releaseInjectionLease(acquired.leaseId); }
      finally { store.close(); }
    }
  } else {
    status = action === 'status' ? await observe(git, repoPath, common, directory) :
      await change(action, git, repoPath, common, directory, recoverStaleLock === true, inspectDemand);
  }
  const preserveStatus = status.status === 'retained' ||
    (recoverStaleLock && ['retained', 'conflict'].includes(status.status));
  return { repository, enabled: installationRequested, ...status, ...retention,
    // 开关停用后不再安装，新派工也不登记任务绑定；已写入的绑定在钩子卸载前仍然生效。
    ...(!installationRequested && !status.installation.managed && !preserveStatus && { status: 'disabled', reason: '项目级 Git 钩子开关已停用' }) };
}
