import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fchmodSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  readlinkSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cliMarker = '# Managed by Xieshu: cli';
const hookLauncherMarker = '# Managed by Xieshu: hook-launcher';
const skillMarker = '<!-- Managed by Xieshu: xieshu-flow -->';
const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";

function packagedSkill(controlRoot, name) {
  for (const directory of [controlRoot, root]) {
    const filename = path.resolve(directory, 'skills', name, 'SKILL.md');
    if (!existsSync(filename)) continue;
    const contents = readFileSync(filename, 'utf8');
    // Installed copies live outside the checkout. Resolve trusted documentation
    // relative to the packaged source, never to the consumer's current directory.
    return contents.replace(/\]\((\.\.\/\.\.\/docs\/[^)]+)\)/g,
      (_, target) => '](' + new URL(target, pathToFileURL(filename)).href + ')');
  }
  throw new Error('缺少内置技能文件 skills/' + name + '/SKILL.md');
}

export function hookLauncherPath(home = homedir()) {
  return path.resolve(home, '.local/bin/xieshu-hook');
}

function definitions({home = homedir(), controlRoot = root, filename, env = process.env} = {}) {
  const cli = path.resolve(home, '.local/bin/xieshu');
  const state = filename ? [`export XIESHU_PROJECT_STATE=${quote(filename)}`] : [];
  const launcher = [
    '#!/bin/sh', cliMarker, ...state,
    `exec ${quote(process.execPath)} ${quote(path.resolve(controlRoot, 'bin/xieshu.mjs'))} "$@"`,
    '',
  ].join('\n');
  const hookLauncher = [
    '#!/bin/sh', hookLauncherMarker,
    'export XIESHU_HOOK_PARENT_PROJECT_STATE="${XIESHU_PROJECT_STATE-}"', ...state,
    'case "$1" in',
    ...['clarification', 'stop-guard', 'communication', 'pretool-guard'].map(name =>
      `  ${name}) shift; exec ${quote(process.execPath)} ${quote(path.resolve(controlRoot, 'bin', name + '-hook.mjs'))} "$@" ;;`),
    '  *) exit 64 ;;', 'esac', '',
  ].join('\n');
  const skill = [
    '---',
    'name: xieshu-flow',
    'description: 在受管仓库巡检协枢接入与注入状态、进入需求澄清、预览 GitHub 工单或启动协枢任务。',
    '---',
    skillMarker,
    '',
    '# 协枢流程',
    '',
    '在目标仓库当前目录运行 `xieshu status`，核对由 Git origin 匹配的已登记项目。',
    `Shell 无法找到命令时使用已安装的启动器 ${quote(cli)}。`,
    '',
    '- 巡检用 `xieshu doctor` 或 `xieshu injection status`。检查拟安装或卸载的内容时运行 `xieshu injection plan` 或 `xieshu injection plan --uninstall`。按操作员的授权使用 `apply` 执行对应计划。',
    '- 用户显式进入需求澄清时运行 `xieshu clarification start <主题slug>`：会话显示「协枢主 Agent · 需求澄清」和当前主题，随后按回读的指引从目标、范围、例子和验收条件开始引导；恢复沿原主题继续，普通聊天不另开主题。',
    '- 用 `xieshu issue-preview <工单号>` 回读工单及准入结果。操作员明确要求开工时运行 `xieshu task <工单号>`，由本机常驻 `xieshu-daemon` 按登记项目配置推进交付。E 定稿由操作员在原会话确认整版后运行 `xieshu issue-approve <工单号> <审阅的预览版本> <决定 ID>`。',
    '- 原主会话用 `xieshu communication show <工单号>` 查看任务对话，用 `xieshu communication read <工单号>` 回读待办，并按回读提示确认已读。操作员可用 `xieshu run list|show|resolve|cancel` 或编排看板查看与裁决运行中的流程。',
    '',
  ].join('\n');
  const skillPath = (name, ...parts) => path.resolve(...parts, name, 'SKILL.md');
  const claudeHome = path.isAbsolute(env.CLAUDE_CONFIG_DIR ?? '') ? env.CLAUDE_CONFIG_DIR : path.join(home, '.claude');
  const codexHome = path.isAbsolute(env.CODEX_HOME ?? '') ? env.CODEX_HOME : path.join(home, '.codex');
  const specs = [
    {id: 'cli', path: cli, contents: launcher, marker: cliMarker, mode: 0o755,
      alternatives: (env.PATH ?? '').split(path.delimiter).filter(directory => path.isAbsolute(directory))
        .map(directory => path.resolve(directory, 'xieshu'))},
    {id: 'hook-launcher', path: hookLauncherPath(home), contents: hookLauncher,
      marker: hookLauncherMarker, mode: 0o755},
  ];
  for (const kind of ['flow', 'governance', 'quality']) {
    const name = 'xieshu-' + kind;
    const prefix = kind === 'flow' ? 'skill-' : kind + '-skill-';
    const shared = {name, contents: kind === 'flow' ? skill : packagedSkill(controlRoot, name),
      marker: '<!-- Managed by Xieshu: ' + name + ' -->', mode: 0o644};
    specs.push(
      {...shared, id: prefix + 'claude', path: skillPath(name, claudeHome, 'skills')},
      {...shared, id: prefix + 'codex', path: skillPath(name, home, '.agents/skills'),
        alternatives: [skillPath(name, codexHome, 'skills')]},
      {...shared, id: prefix + 'antigravity', path: skillPath(name, home, '.gemini/config/skills'),
        alternatives: ['.gemini/antigravity/skills', '.gemini/antigravity-cli/skills', '.gemini/skills']
          .map(dir => skillPath(name, home, dir))},
    );
  }
  return specs;
}

function lstat(filename) {
  try { return lstatSync(filename); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

// Magpie owns the directory link. Only recognize an exact, single distribution
// of the packaged skill. Never install or remove a file through this link.
function distributedSkill(spec, home) {
  if (!spec.name || !process.getuid) return;
  const uid = process.getuid();
  const library = path.join(home, '.config/magpie/library/skills', spec.name);
  const locations = [...new Set([spec.path, ...(spec.alternatives ?? [])])];
  let found;
  for (const file of locations) {
    const dir = path.dirname(file);
    if (!dir.startsWith(home + path.sep)) return;
    for (let ancestor = path.dirname(dir); ancestor !== home; ancestor = path.dirname(ancestor)) {
      const info = lstat(ancestor);
      // Orca account homes may share exactly the default Codex skills
      // directory. This exception only applies to read-only Magpie inspection.
      const shared = path.join(home, '.codex/skills');
      if (info?.isSymbolicLink() && info.uid === uid && ancestor === path.dirname(dir) &&
          spec.id.endsWith('-codex') && file !== spec.path && readlinkSync(ancestor) === shared) {
        for (const folder of [path.dirname(shared), shared]) {
          const target = lstat(folder);
          if (!target?.isDirectory() || target.uid !== uid || (target.mode & 0o002)) return;
        }
        continue;
      }
      if (info && (!info.isDirectory() || info.uid !== uid || (info.mode & 0o002))) return;
    }
    const link = lstat(dir);
    if (!link) continue;
    if (found || !link.isSymbolicLink() || link.uid !== uid || readlinkSync(dir) !== library) return;
    found = file;
  }
  if (!found) return;
  for (let dir = library; dir !== home; dir = path.dirname(dir)) {
    const info = lstat(dir);
    if (!info?.isDirectory() || info.uid !== uid || (info.mode & 0o022)) return;
  }
  const file = path.join(library, 'SKILL.md');
  const stat = lstat(file);
  if (stat?.isFile() && stat.nlink === 1 && stat.uid === uid && !(stat.mode & 0o022) &&
      stat.size === Buffer.byteLength(spec.contents) && readFileSync(file, 'utf8') === spec.contents) return found;
}

function inspect(spec, home, stagedName) {
  const entry = {id: spec.id, scope: 'user', path: spec.path, managed: false};
  const result = (status, reason, fields) => ({...entry, status, reason, ...fields});
  try {
    const distributed = distributedSkill(spec, home);
    if (distributed) return result('pass', 'externally-managed', {path: distributed});
    const directories = [];
    for (let dir = path.dirname(spec.path); dir !== home && dir !== path.parse(dir).root; dir = path.dirname(dir)) {
      directories.unshift(dir);
    }
    for (const dir of directories) {
      const stat = lstat(dir);
      if (stat?.isSymbolicLink()) return result('conflict', 'parent-symlink', {conflictPath: dir});
      if (stat && !stat.isDirectory()) return result('conflict', 'parent-not-directory', {conflictPath: dir});
    }
    const stat = lstat(spec.path);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return result('conflict', 'unmanaged-file');
    const contents = stat && readFileSync(spec.path, 'utf8');
    const skill = Boolean(spec.name);
    const markerLine = skill ? 4 : 1;
    if (stat && contents.split('\n', markerLine + 1)[markerLine] !== spec.marker) {
      return result('conflict', 'unmanaged-file');
    }
    entry.managed = Boolean(stat);
    const conflictPath = spec.alternatives?.find(candidate => {
      if (candidate === spec.path) return false;
      const existing = lstat(candidate);
      return existing && (spec.id !== 'cli' || existing.isSymbolicLink() || existing.isFile() && (existing.mode & 0o111));
    });
    if (conflictPath) return result('conflict', 'other-entry-with-same-name', {conflictPath});
    const parent = path.dirname(spec.path);
    if (!stat && skill && lstat(parent) && readdirSync(parent).some(name => name !== stagedName)) {
      return result('conflict', 'unmanaged-skill-directory');
    }
    if (!stat) return result('missing', 'not-installed');
    const wrongMode = spec.id === 'hook-launcher' ? (stat.mode & 0o7777) !== spec.mode : !skill && !(stat.mode & 0o100);
    if (contents !== spec.contents || wrongMode) {
      return result('drifted', 'managed-file-differs');
    }
    if (spec.id === 'cli' && !spec.alternatives.includes(spec.path)) return result('disabled', 'launcher-directory-not-on-path');
    return result('pass', 'installed');
  } catch (error) {
    return result('unknown', error.code ?? 'inspection-failed');
  }
}

export function globalTriggerItems(options = {}) {
  const home = path.resolve(options.home ?? homedir());
  return definitions({...options, home}).map(spec => inspect(spec, home));
}

export function applyGlobalTrigger(id, action, options = {}) {
  const home = path.resolve(options.home ?? homedir());
  const spec = definitions({...options, home}).find(candidate => candidate.id === id);
  if (!spec || !['install', 'uninstall'].includes(action)) throw new Error('无效的用户级启动入口操作');

  const before = inspect(spec, home);
  if (action === 'uninstall') {
    if (!before.managed || before.status === 'unknown') return {...before, changed: false};
    unlinkSync(spec.path);
  } else if (before.status === 'missing' || before.status === 'drifted') {
    mkdirSync(path.dirname(spec.path), {recursive: true, mode: 0o700});
    const temporary = spec.path + '.' + randomUUID();
    const fd = openSync(temporary, 'wx', spec.mode);
    try {
      try {
        writeFileSync(fd, spec.contents);
        if (id === 'hook-launcher') fchmodSync(fd, spec.mode);
      } finally { closeSync(fd); }
      const current = inspect(spec, home, path.basename(temporary));
      if (current.status === 'missing') {
        // Publish the finished file without replacing an entry created after inspection.
        try { linkSync(temporary, spec.path); }
        catch (error) {
          if (error.code === 'EEXIST') return {...inspect(spec, home), changed: false};
          throw error;
        }
      } else if (current.status === 'drifted') {
        renameSync(temporary, spec.path);
      } else return {...current, changed: false};
    } finally { rmSync(temporary, {force: true}); }
  } else return {...before, changed: false};
  return {...inspect(spec, home), changed: true};
}
