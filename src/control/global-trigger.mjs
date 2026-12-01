import { randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cliMarker = '# Managed by Xieshu: cli';
const skillMarker = '<!-- Managed by Xieshu: xieshu-flow -->';
const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";

function definitions({home = homedir(), controlRoot = root, filename, env = process.env} = {}) {
  const cli = path.resolve(home, '.local/bin/xieshu');
  const launcher = [
    '#!/bin/sh', cliMarker,
    ...(filename ? [`export XIESHU_PROJECT_STATE=${quote(filename)}`] : []),
    `exec ${quote(process.execPath)} ${quote(path.resolve(controlRoot, 'bin/xieshu.mjs'))} "$@"`,
    '',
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
    '- 用 `xieshu issue-preview <工单号>` 回读工单及准入结果。操作员明确要求开工时运行 `xieshu task <工单号>`，沿控制端登记的项目配置和 Temporal 地址进入交付。E 定稿由操作员在原会话确认整版后运行 `xieshu issue-approve <工单号> <审阅的预览版本> <决定 ID>`。',
    '- 原主会话用 `xieshu communication show <工单号>` 查看任务对话，用 `xieshu communication read <工单号>` 回读待办，并按回读提示确认已读。操作员可用 `xieshu approval-path <工单号>` 核对原交付的批准文件路径。',
    '',
  ].join('\n');
  const skillPath = (...parts) => path.resolve(...parts, 'xieshu-flow', 'SKILL.md');
  const claudeHome = path.isAbsolute(env.CLAUDE_CONFIG_DIR ?? '') ? env.CLAUDE_CONFIG_DIR : path.join(home, '.claude');
  const codexHome = path.isAbsolute(env.CODEX_HOME ?? '') ? env.CODEX_HOME : path.join(home, '.codex');
  const specs = [
    {id: 'cli', path: cli, contents: launcher, marker: cliMarker, mode: 0o755,
      alternatives: (env.PATH ?? '').split(path.delimiter).filter(directory => path.isAbsolute(directory))
        .map(directory => path.resolve(directory, 'xieshu'))},
    {id: 'skill-claude', path: skillPath(claudeHome, 'skills')},
    {id: 'skill-codex', path: skillPath(home, '.agents/skills'), alternatives: [skillPath(codexHome, 'skills')]},
    {id: 'skill-antigravity', path: skillPath(home, '.gemini/config/skills'), alternatives: [
      skillPath(home, '.gemini/antigravity/skills'), skillPath(home, '.gemini/antigravity-cli/skills'),
      skillPath(home, '.gemini/skills'),
    ]},
  ];
  return specs.map(spec => ({contents: skill, marker: skillMarker, mode: 0o644, ...spec}));
}

function lstat(filename) {
  try { return lstatSync(filename); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function inspect(spec, home) {
  const entry = {id: spec.id, scope: 'user', path: spec.path, managed: false};
  const result = (status, reason, fields) => ({...entry, status, reason, ...fields});
  try {
    const directories = [];
    for (let dir = path.dirname(spec.path); dir !== home && dir !== path.parse(dir).root; dir = path.dirname(dir)) {
      directories.unshift(dir);
    }
    for (const dir of directories) {
      const stat = lstat(dir);
      if (stat && !stat.isDirectory()) return result('conflict', 'parent-not-directory', {conflictPath: dir});
    }
    const stat = lstat(spec.path);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return result('conflict', 'unmanaged-file');
    const contents = stat && readFileSync(spec.path, 'utf8');
    const markerLine = spec.id === 'cli' ? 1 : 4;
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
    if (!stat && spec.id !== 'cli' && lstat(parent) && readdirSync(parent).length) {
      return result('conflict', 'unmanaged-skill-directory');
    }
    if (!stat) return result('missing', 'not-installed');
    if (contents !== spec.contents || (spec.id === 'cli' && !(stat.mode & 0o100))) {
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

  let before = inspect(spec, home);
  if (action === 'uninstall') {
    if (!before.managed || before.status === 'unknown') return {...before, changed: false};
    unlinkSync(spec.path);
  } else if (before.status === 'missing' || before.status === 'drifted') {
    mkdirSync(path.dirname(spec.path), {recursive: true, mode: 0o700});
    before = inspect(spec, home);
    if (before.status === 'missing') {
      try { writeFileSync(spec.path, spec.contents, {flag: 'wx', mode: spec.mode}); }
      catch (error) {
        if (error.code === 'EEXIST') return {...inspect(spec, home), changed: false};
        throw error;
      }
    } else if (before.status === 'drifted') {
      const temporary = spec.path + '.' + randomUUID();
      writeFileSync(temporary, spec.contents, {flag: 'wx', mode: spec.mode});
      try {
        const current = inspect(spec, home);
        if (current.status !== 'drifted') return {...current, changed: false};
        renameSync(temporary, spec.path);
      } finally {
        if (lstat(temporary)) unlinkSync(temporary);
      }
    } else return {...before, changed: false};
  } else return {...before, changed: false};
  return {...inspect(spec, home), changed: true};
}
