/**
 * 多仓治理中心控制端聚合与本机动作：
 * - 严格仅面向 registry.sqlite 已接入受管仓（未接入仓不进入总览或详情）
 * - 汇总 4 维接管健康总览（交付通道 / 规则与护栏注入[L1 按开关核验] / 文档治理 / 代码治理）
 * - 投影单仓 Tab 1「7 大机械治理清单」（含来源分类、6 执行时机泳道与 3+1 处理分类）
 * - 结合 code-governance-cache.mjs 按 (repository, commitSha) 非阻塞读取/后台补拉云端 CI gate-report.json
 * - 提供入口 ③ 按 (repository, selectionDigest) 防重唤起本仓原生 Orca 会话
 * 严格脱离 DSH/Cordis 运行。
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { command, configuredAgent, nativeWriteUnsent, orca, sessionIdFormat, sourceRepo } from '../agents/native-orca.mjs';
import {
  getGovernanceTemplate,
  listGovernanceTemplates,
  parseCodeGovernanceManifest,
  resolveGovernanceTemplate,
  summarizeTakeoverHealth,
  verifyGovernanceCompliance,
} from '../domain/code-governance.mjs';
import {
  projectDocumentInjectionStatus,
  projectDocumentLedger,
} from '../domain/document-governance.mjs';
import { GATE_PLAN_PATH } from '../domain/gate-plan.mjs';
import { isValidRepository } from '../domain/project.mjs';
import {
  collectRepoSnapshot,
  projectGatePlans,
  DEFAULT_MANIFEST_PATH,
  serializeCodeGovernanceManifest,
} from './code-governance.mjs';
import { createCodeGovernanceReportCache, defaultCacheDir } from './code-governance-cache.mjs';
import {
  readLocalDocumentGovernance,
  readRecentGovernanceCommits,
} from './document-governance.mjs';
import { projectInjection } from './project-injection.mjs';
import { governanceFlow } from './governance-flow.mjs';
import { repositoryKey } from './project-store.mjs';

export const SEVEN_PILLARS = Object.freeze([
  { id: 'typed-api', index: 1, label: '① 契约与类型接口', shortLabel: '契约接口', description: 'API / Schema / exports 公开契约与清单完整性' },
  { id: 'typecheck', index: 2, label: '② 静态类型检查', shortLabel: '静态类型', description: 'TypeScript / JSDoc / 编译器静态类型校验' },
  { id: 'lint', index: 3, label: '③ 代码卫生与规范', shortLabel: '代码卫生', description: 'Lint / 格式化 / 防 .only / 文件白名单等静态规范' },
  { id: 'architecture', index: 4, label: '④ 架构与依赖边界', shortLabel: '架构边界', description: '分层隔离、模块依赖方向与公开入口约束' },
  { id: 'hook', index: 5, label: '⑤ Hook 与护栏', shortLabel: 'Hook 护栏', description: '三端会话 Hook、L1 pre-push、高危黑名单与 xieshu CLI' },
  { id: 'test', index: 6, label: '⑥ 自动化测试', shortLabel: '自动化测试', description: '单测、回归测试与门禁自证测试覆盖' },
  { id: 'ci', index: 7, label: '⑦ CI 与合并门禁', shortLabel: 'CI 与门禁', description: 'xieshu-delivery.yml、CI 绑定、gate-report.json 与合并队列' },
]);

export const SIX_TIMING_LANES = Object.freeze([
  { id: 'pretool', index: 1, label: '① 编码 / PreTool', description: '编辑与工具调用前拦截（PreTool R1–R4、清单直改保护、xieshu CLI）' },
  { id: 'pre-commit', index: 2, label: '② 本地提交前', description: 'git commit 前检查（L1 pre-commit、代码卫生、防 .only）' },
  { id: 'submit', index: 3, label: '③ 交卷与推送前', description: '交卷 Stop 自检与 L1 pre-push 防直推' },
  { id: 'local-ci', index: 4, label: '④ 本机验收', description: '本机全量静态检查、架构检查与单测' },
  { id: 'pr-ci', index: 5, label: '⑤ PR 云端 CI', description: 'PR 触发的交付 workflow、门禁编排与 gate-report.json 上传' },
  { id: 'merge-queue', index: 6, label: '⑥ 合并队列', description: '合并队列与合入前全量回归验证' },
]);

export const SOURCE_FILTERS = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'xieshu-injected', label: '协枢注入' },
  { id: 'template-required', label: '模板要求' },
  { id: 'project-extra', label: '项目追加' },
  { id: 'gap', label: '缺口' },
]);

const TIMING_TO_LANE = Object.freeze({
  authoring: 'pretool',
  pretool: 'pretool',
  'pre-commit': 'pre-commit',
  submit: 'submit',
  'local-ci': 'local-ci',
  'pr-ci': 'pr-ci',
  'merge-queue': 'merge-queue',
});

const LANE_ORDER = SIX_TIMING_LANES.map(l => l.id);

function mapTimingsToLanes(timings) {
  const set = new Set();
  for (const t of timings ?? []) {
    const lane = TIMING_TO_LANE[t];
    if (lane) set.add(lane);
  }
  if (set.size === 0) set.add('local-ci');
  return LANE_ORDER.filter(id => set.has(id));
}

function readGitBlobSha(cwd, relPath) {
  const fullPath = path.join(cwd, relPath);
  if (!existsSync(fullPath)) return null;
  try {
    return execFileSync('git', ['hash-object', fullPath], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function parseRepoDirOverrideEnv(env = process.env) {
  const raw = env?.XIESHU_REPO_GOVERNANCE_REPO_DIRS;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const map = new Map();
    for (const [repo, dir] of Object.entries(parsed)) {
      if (typeof repo === 'string' && typeof dir === 'string') {
        map.set(repositoryKey(repo), dir);
      }
    }
    return map;
  } catch {
    return null;
  }
}

async function resolveLocalCheckout(repository, { repoDirMap, run = command, env = process.env } = {}) {
  const key = repositoryKey(repository);
  const envMap = repoDirMap ?? parseRepoDirOverrideEnv(env);
  if (envMap) {
    const mapped = envMap.get(key);
    if (mapped && existsSync(mapped)) {
      return { reachable: true, path: path.resolve(mapped), source: 'override' };
    }
    return { reachable: false, path: null, reason: '本机源仓不可达或未登记到本地目录映射' };
  }
  try {
    const fastRun = (program, args, cwd) => run(program, args, cwd, { timeout: 3000 });
    const repo = await sourceRepo(repository, fastRun);
    return { reachable: true, path: repo.path, source: 'orca', orcaRepoId: repo.id };
  } catch (error) {
    return {
      reachable: false,
      path: null,
      reason: error?.message || '无法通过本机 Orca 定位该受管源仓',
    };
  }
}

function readManifestFile(repoDir, manifestPath = DEFAULT_MANIFEST_PATH) {
  const abs = path.resolve(repoDir, manifestPath);
  if (!existsSync(abs)) {
    return { status: 'absent', path: abs, raw: null, manifest: null, error: null };
  }
  const raw = readFileSync(abs, 'utf8');
  if (/^(?:<{7}(?: .*)?|={7}|>{7}(?: .*)?)$/m.test(raw)) {
    return { status: 'conflicted', path: abs, raw, manifest: null, error: '清单文件包含 Git 合并冲突标记' };
  }
  try {
    return { status: 'valid', path: abs, raw, manifest: parseCodeGovernanceManifest(raw), error: null };
  } catch (error) {
    return { status: 'corrupted', path: abs, raw, manifest: null, error: error.message };
  }
}

function listTemplateCatalog() {
  return listGovernanceTemplates().map(id => {
    const tpl = getGovernanceTemplate(id);
    const resolved = resolveGovernanceTemplate(id, []);
    return {
      id: tpl.id,
      extends: tpl.extends,
      description: tpl.description,
      supportedTraits: [...resolved.supportedTraits],
      requiredSlots: [...resolved.requiredSlotIds],
    };
  });
}

function evaluateDeliveryDimension(project, checkout) {
  const { profile, state, workflowBlob } = project;
  if (state !== 'active') {
    return {
      status: 'needs-attention',
      reason: `项目当前处于 ${state} 状态，尚未激活完整交付通道`,
      workflowPath: profile.workflow ? `.github/workflows/${profile.workflow}` : null,
      workflowStatus: state,
    };
  }
  if (!profile.workflow) {
    return {
      status: 'pass',
      reason: '基础受管仓已激活',
      workflowPath: null,
      workflowStatus: 'pass',
    };
  }
  const workflowPath = `.github/workflows/${profile.workflow}`;
  if (!checkout.reachable) {
    return {
      status: 'unknown',
      reachable: false,
      reason: `本机源仓不可达，无法核对 ${workflowPath}`,
      workflowPath,
      workflowStatus: 'unknown',
    };
  }
  const actualBlob = readGitBlobSha(checkout.path, workflowPath);
  if (!actualBlob) {
    return {
      status: 'needs-attention',
      reason: `仓内缺少登记的交付工作流 ${workflowPath}`,
      workflowPath,
      workflowStatus: 'missing',
    };
  }
  if (workflowBlob && actualBlob !== workflowBlob) {
    return {
      status: 'drifted',
      workflowBlobDrifted: true,
      reason: `交付工作流 ${workflowPath} 内容相对登记 workflowBlob 已漂移`,
      workflowPath,
      expectedWorkflowBlob: workflowBlob,
      actualWorkflowBlob: actualBlob,
      workflowStatus: 'drifted',
    };
  }
  return {
    status: 'pass',
    reason: `交付工作流 ${workflowPath} 与登记一致`,
    workflowPath,
    actualWorkflowBlob: actualBlob,
    workflowStatus: 'pass',
  };
}

function evaluateInjectionDimension(project, injectionReport, { l1Enabled }) {
  if (!injectionReport) {
    return {
      status: 'unknown',
      reachable: false,
      reason: '暂无法读取规则与护栏注入状态',
      l1Enabled,
      items: [],
    };
  }
  const items = injectionReport.items ?? [];
  const blockingChecks = [];

  for (const row of items) {
    if (row.scope === 'remote') continue;
    if (row.id === 'document-governance') continue;
    if (row.id === 'user-codex-hook-trust') continue;
    if (row.advisory) continue;
    // Project setting toggles themselves are configuration intents, not broken hooks.
    if (['requirement-clarification', 'project-git-hooks', 'agent-stop-guard', 'agent-pretool-guard'].includes(row.id)) {
      continue;
    }
    // L1 git-hooks: strictly verified by effective store.gitHookDemand(repo).demanders
    if (row.id === 'git-hooks') {
      if (!l1Enabled) continue;
      blockingChecks.push({
        id: row.id,
        name: 'L1 Git Hook (pre-push)',
        status: row.status,
        detail: row.reason,
      });
      continue;
    }
    const effectiveStatus = row.configurationStatus ?? row.status;
    blockingChecks.push({
      id: row.id,
      name: row.id,
      status: effectiveStatus,
      detail: row.reason,
    });
  }

  if (blockingChecks.length === 0) {
    return { status: 'pass', reason: '核心护栏与注入项已核对通过', l1Enabled, items };
  }

  return {
    checks: blockingChecks,
    l1Enabled,
    items,
  };
}

async function evaluateDocsDimension(checkout, readGovernance = readLocalDocumentGovernance) {
  if (!checkout.reachable) {
    return {
      status: 'unknown',
      reachable: false,
      reason: '本机源仓不可达，无法核对文档治理状态',
      report: null,
    };
  }
  try {
    const { report } = await readGovernance(checkout.path);
    if (report.blocked) {
      return { status: 'needs-attention', reason: '文档治理计划存在冲突，需人工核对', report };
    }
    if (report.changes.length > 0) {
      return { status: 'drifted', reason: `存在 ${report.changes.length} 项待同步文档变更`, report };
    }
    if (report.dispatchPaths.length > 0) {
      return { status: 'needs-attention', reason: `存在 ${report.dispatchPaths.length} 项待补齐文档缺口`, report };
    }
    return { status: 'pass', reason: '当前提交符合文档治理规则', report };
  } catch (error) {
    return { status: 'unknown', reachable: false, reason: `读取文档治理状态失败：${error.message}`, report: null };
  }
}

function buildHookPillarItems(injectionReport, { l1Enabled, repoReachable }) {
  const items = [];
  const rawItems = injectionReport?.items ?? [];
  const byId = new Map(rawItems.map(item => [item.id, item]));

  // 1. xieshu CLI 与用户级 Hook 启动器（同时核验 cli 与 hook-launcher 两项，与顶部 ② 规则与护栏注入保持一致）
  const cliItem = byId.get('cli');
  const launcher = byId.get('hook-launcher');
  const cliLauncherRows = [cliItem, launcher].filter(Boolean);
  const cliNotOnPath = cliItem?.reason === 'launcher-directory-not-on-path';
  const launcherStatuses = cliLauncherRows.map(row => row.status);
  const launcherStatus = launcherStatuses.length > 0
    ? worstItemStatus(launcherStatuses, repoReachable ? 'missing' : 'unknown')
    : (repoReachable ? 'missing' : 'unknown');
  const hasConflict = cliLauncherRows.some(row => row.status === 'conflict');
  const hasLocalFixableGap = cliLauncherRows.some(row => ['missing', 'drifted'].includes(row.status));
  const launcherExternalOnly = hasConflict || (cliNotOnPath && !hasLocalFixableGap);
  const launcherDetailParts = [];
  if (cliItem && cliItem.status !== 'pass') {
    launcherDetailParts.push(
      cliNotOnPath
        ? `xieshu CLI 已生成但所在目录未在 PATH 中（${cliItem.path ?? '~/.local/bin/xieshu'}，launcher-directory-not-on-path）`
        : `xieshu CLI: ${cliItem.status}${cliItem.reason ? ` (${cliItem.reason})` : ''}`,
    );
  }
  if (launcher && launcher.status !== 'pass') {
    launcherDetailParts.push(`hook-launcher: ${launcher.status}${launcher.reason ? ` (${launcher.reason})` : ''}`);
  }
  items.push({
    id: 'injected:xieshu-cli',
    pillar: 'hook',
    title: 'xieshu CLI 与用户级 Hook 启动器',
    source: 'xieshu-injected',
    status: launcherStatus,
    isGap: launcherStatus !== 'pass',
    timings: ['pretool', 'submit'],
    detail: launcherDetailParts.length > 0
      ? launcherDetailParts.join('；')
      : (launcherStatus === 'pass' ? 'xieshu CLI 与用户级 hook-launcher 已就绪' : '缺少 xieshu CLI 或用户级 Hook 启动器'),
    anchor: (cliItem && cliItem.status !== 'pass' ? cliItem.path : null) ?? launcher?.path ?? cliItem?.path ?? null,
    actionCategory: launcherStatus === 'pass'
      ? 'none'
      : launcherExternalOnly
        ? 'external-prerequisite'
        : 'local-fix',
    ...(launcherStatus !== 'pass' && !launcherExternalOnly && { localFixAction: 'injection-sync-user' }),
    ...(cliNotOnPath && { pathPrerequisiteReason: 'launcher-directory-not-on-path' }),
    forceOverwriteBlocked: launcherExternalOnly,
  });

  // 2. 高危黑名单 / PreTool R1-R4 与清单护栏
  const pretoolRows = rawItems.filter(row => row.id.startsWith('user-pretool-hook-'));
  const pretoolWorst = worstItemStatus(pretoolRows.map(r => r.configurationStatus ?? r.status), repoReachable ? 'missing' : 'unknown');
  const pretoolConflict = pretoolRows.some(r => (r.configurationStatus ?? r.status) === 'conflict');
  items.push({
    id: 'injected:pretool-guard',
    pillar: 'hook',
    title: '高危黑名单与 PreTool 护栏（R1–R4 + 清单保护）',
    source: 'xieshu-injected',
    status: pretoolWorst,
    isGap: pretoolWorst !== 'pass',
    timings: ['pretool'],
    detail: pretoolRows.length > 0
      ? pretoolRows.map(r => `${r.id.replace('user-pretool-hook-', '')}: ${r.configurationStatus ?? r.status}`).join(' · ')
      : '尚未核对三端 PreToolUse 护栏（拦截直改 docs/code-governance.json 与高危命令）',
    anchor: pretoolRows[0]?.path ?? null,
    actionCategory: pretoolWorst === 'pass'
      ? 'none'
      : pretoolConflict
        ? 'external-prerequisite'
        : 'local-fix',
    ...(pretoolWorst !== 'pass' && !pretoolConflict && { localFixAction: 'injection-sync-user' }),
    forceOverwriteBlocked: pretoolConflict,
  });

  // 3. 三端会话 Hook（Claude / Codex / Antigravity Stop、Clarification、Communication）
  const sessionRows = rawItems.filter(row =>
    row.scope === 'user'
    && (row.id.startsWith('user-stop-hook-') || row.id.startsWith('user-clarification-hook-') || row.id.startsWith('user-communication-hook-')));
  const sessionWorst = worstItemStatus(sessionRows.map(r => r.configurationStatus ?? r.status), repoReachable ? 'missing' : 'unknown');
  const sessionConflict = sessionRows.some(r => (r.configurationStatus ?? r.status) === 'conflict');
  items.push({
    id: 'injected:three-client-hooks',
    pillar: 'hook',
    title: '三端会话 Hook（Claude / Codex / Antigravity）',
    source: 'xieshu-injected',
    status: sessionWorst,
    isGap: sessionWorst !== 'pass',
    timings: ['pretool', 'submit'],
    detail: sessionRows.length > 0
      ? `已巡检 ${sessionRows.length} 项三端会话 Hook（${sessionRows.filter(r => (r.configurationStatus ?? r.status) === 'pass').length}/${sessionRows.length} 通过）`
      : '尚未核对三端会话 Hook 注入状态',
    anchor: null,
    actionCategory: sessionWorst === 'pass'
      ? 'none'
      : sessionConflict
        ? 'external-prerequisite'
        : 'local-fix',
    ...(sessionWorst !== 'pass' && !sessionConflict && { localFixAction: 'injection-sync-user' }),
    forceOverwriteBlocked: sessionConflict,
  });

  // 4. L1 Git Hook (pre-commit / pre-push) — strictly evaluated by project switch!
  const gitHook = byId.get('git-hooks');
  const gitHookRawStatus = gitHook?.status ?? (repoReachable ? 'missing' : 'unknown');
  const gitHookStatus = !l1Enabled ? 'disabled' : gitHookRawStatus;
  const isGitHookConflict = gitHookRawStatus === 'conflict';
  items.push({
    id: 'injected:l1-git-hooks',
    pillar: 'hook',
    title: 'L1 项目级 Git Hook（pre-commit / pre-push 防直推）',
    source: 'xieshu-injected',
    status: gitHookStatus,
    isGap: l1Enabled && gitHookStatus !== 'pass',
    l1Enabled,
    timings: ['pre-commit', 'submit'],
    detail: !l1Enabled
      ? '当前项目无有效 L1 Git Hook 安装需求（开关关闭、仅只读容器或项目已暂停），按开关跳过核验'
      : (gitHook?.reason ?? (gitHookStatus === 'pass' ? 'L1 pre-commit / pre-push 钩子与放行令牌一致' : 'L1 项目级 Git 钩子待安装或同步')),
    anchor: gitHook?.path ?? null,
    actionCategory: !l1Enabled || gitHookStatus === 'pass'
      ? 'none'
      : isGitHookConflict
        ? 'external-prerequisite'
        : 'local-fix',
    ...(l1Enabled && gitHookStatus !== 'pass' && !isGitHookConflict && { localFixAction: 'git-hooks-install' }),
    forceOverwriteBlocked: isGitHookConflict,
  });

  // Optional Codex runtime trust external prerequisite
  const codexTrust = byId.get('user-codex-hook-trust');
  if (codexTrust && codexTrust.status !== 'pass') {
    items.push({
      id: 'injected:codex-hook-trust',
      pillar: 'hook',
      title: 'Codex 用户级 Hook 运行时信任授权',
      source: 'xieshu-injected',
      status: codexTrust.status,
      isGap: true,
      timings: ['pretool', 'submit'],
      detail: codexTrust.reason ?? '请在 Codex 的 /hooks 中核对并授权协枢用户级 Hook',
      anchor: codexTrust.path ?? null,
      actionCategory: 'external-prerequisite',
      forceOverwriteBlocked: true,
    });
  }

  return items;
}

function worstItemStatus(statuses, fallback = 'unknown') {
  if (!statuses.length) return fallback;
  const order = ['conflict', 'fail', 'error', 'drifted', 'missing', 'unknown', 'pending-verification', 'observing', 'disabled', 'pass'];
  for (const state of order) {
    if (statuses.includes(state)) return state;
  }
  return fallback;
}

function summarizePillarCards(items) {
  return SEVEN_PILLARS.map(meta => {
    const group = items.filter(item => item.pillar === meta.id);
    const gaps = group.filter(item => item.isGap);
    const passed = group.filter(item => item.status === 'pass');
    const activeStatuses = group.filter(item => item.status !== 'disabled' || item.isGap).map(item => item.status);
    const status = group.length === 0
      ? 'pending-verification'
      : activeStatuses.length === 0
        ? 'disabled'
        : worstItemStatus(activeStatuses, 'pass');
    return {
      ...meta,
      total: group.length,
      passed: passed.length,
      gaps: gaps.length,
      status,
    };
  });
}

function buildChecklistAndPrerequisites({
  project,
  checkout,
  deliveryDim,
  injectionReport,
  l1Enabled,
  binding,
  manifestInfo,
  compliance,
  ciCacheState,
  approvedWaivers,
}) {
  const repository = project.profile.repository;
  const items = [];
  const externalPrerequisites = [];
  const violations = compliance?.violations ?? [];
  const waived = compliance?.waived ?? [];
  const ciReportGates = new Map((ciCacheState.entry?.report?.gates ?? []).map(g => [g.id, g]));

  // Pillar ⑤: Hook & Guardrails (协枢注入)
  const hookItems = buildHookPillarItems(injectionReport, { l1Enabled, repoReachable: checkout.reachable });
  items.push(...hookItems);

  for (const h of hookItems) {
    if (h.actionCategory === 'external-prerequisite' || h.pathPrerequisiteReason === 'launcher-directory-not-on-path') {
      externalPrerequisites.push({
        id: h.id,
        category: h.pathPrerequisiteReason === 'launcher-directory-not-on-path' ? 'environment' : 'local-conflict',
        title: h.title,
        reason: h.detail,
        forceOverwriteBlocked: true,
        guidance: h.id === 'injected:l1-git-hooks'
          ? '检测到源仓已有外部 core.hooksPath 或 .git/hooks 冲突，协枢绝不强覆盖。请先人工核对并清理外部钩子配置后再重试。'
          : h.pathPrerequisiteReason === 'launcher-directory-not-on-path'
            ? 'xieshu CLI 启动器已写入但所在目录未在 shell PATH 中（launcher-directory-not-on-path）。请将该目录加入 PATH 后重新核验，协枢不自动改写用户 shell 配置。'
            : '该前置条件须由操作员在本地环境确认，协枢不会强行覆写外部配置。',
      });
    }
  }

  if (!checkout.reachable) {
    externalPrerequisites.push({
      id: 'prereq:orca-source',
      category: 'environment',
      title: '本机 Orca 源仓不可达',
      reason: checkout.reason ?? '未能通过 Orca 定位该已接入受管仓的本地源仓目录',
      forceOverwriteBlocked: true,
      guidance: '请确认 Orca 已启动且该仓库已登记为本地 Git 源仓，随后刷新核验。',
    });
  }

  // Pillar ⑦: xieshu-delivery.yml / registered delivery workflow
  const deliveryWorkflowPath = deliveryDim.workflowPath ?? '.github/workflows/xieshu-delivery.yml';
  items.push({
    id: 'injected:delivery-workflow',
    pillar: 'ci',
    title: `交付工作流（${path.posix.basename(deliveryWorkflowPath)}）`,
    source: 'xieshu-injected',
    status: deliveryDim.workflowStatus ?? deliveryDim.status,
    isGap: deliveryDim.status !== 'pass',
    timings: ['pr-ci', 'merge-queue'],
    detail: deliveryDim.reason,
    anchor: deliveryWorkflowPath,
    actionCategory: deliveryDim.status === 'pass'
      ? 'none'
      : deliveryDim.status === 'unknown'
        ? 'external-prerequisite'
        : 'issue-or-orca',
    externalLink: `https://github.com/${repository}/actions`,
    forceOverwriteBlocked: false,
  });

  // Pillar ⑦: GitHub Branch Protection & Merge Queue link (external setting)
  externalPrerequisites.push({
    id: 'prereq:github-branch-settings',
    category: 'github-settings',
    title: 'GitHub 分支保护与合并队列设置',
    reason: `目标分支 ${project.profile.baseBranch} 的分支规则（merge_queue / 必选状态检查）由 GitHub 仓库设置维护`,
    forceOverwriteBlocked: true,
    externalLink: `https://github.com/${repository}/settings/branches`,
    guidance: '协枢已兼容 merge_queue 规则；若需调整分支保护或必需检查，请前往 GitHub 仓库分支设置办理。',
  });

  // Policy binding & Manifest items
  if (!binding) {
    items.push({
      id: 'policy:binding-missing',
      pillar: 'typed-api',
      title: '控制端代码治理策略绑定',
      source: 'template-required',
      status: 'missing',
      isGap: true,
      timings: ['pr-ci', 'merge-queue'],
      detail: '尚未在控制端（4330）绑定通用模板、特征与执行档位（observe / standard / strict）',
      anchor: DEFAULT_MANIFEST_PATH,
      actionCategory: 'none',
      forceOverwriteBlocked: false,
    });
  } else {
    const manifestPath = binding.manifestPath ?? DEFAULT_MANIFEST_PATH;
    const resolvedTpl = resolveGovernanceTemplate(binding.template, binding.traits ?? []);
    const manifest = manifestInfo?.manifest ?? null;

    if (!checkout.reachable) {
      items.push({
        id: 'manifest:unreachable',
        pillar: 'typed-api',
        title: `仓内治理清单（${manifestPath}）`,
        source: 'template-required',
        status: 'unknown',
        isGap: true,
        timings: ['pretool', 'local-ci', 'pr-ci'],
        detail: '本机源仓不可达，无法读取仓内 docs/code-governance.json',
        anchor: manifestPath,
        actionCategory: 'external-prerequisite',
        forceOverwriteBlocked: true,
      });
    } else if (manifestInfo.status !== 'valid' || !manifest) {
      const mStatus = manifestInfo.status === 'absent' ? 'missing' : 'conflict';
      items.push({
        id: 'manifest:contract',
        pillar: 'typed-api',
        title: `仓内治理清单（${manifestPath}）`,
        source: 'template-required',
        status: mStatus,
        isGap: true,
        timings: ['pretool', 'local-ci', 'pr-ci'],
        detail: manifestInfo.status === 'absent'
          ? `仓内缺少 ${manifestPath}，请经工单或 Orca 会话运行 xieshu governance init 生成`
          : `仓内 ${manifestPath} 状态为 ${manifestInfo.status}：${manifestInfo.error ?? '需修复'}`,
        anchor: manifestPath,
        actionCategory: 'issue-or-orca',
        forceOverwriteBlocked: false,
      });
    } else {
      const bindingViolations = violations.filter(v => ['binding-mismatch', 'protected-path-narrowed', 'unapproved-waiver'].includes(v.code));
      items.push({
        id: 'manifest:contract',
        pillar: 'typed-api',
        title: `仓内治理清单（${manifestPath}）`,
        source: 'template-required',
        status: bindingViolations.length > 0 ? 'drifted' : 'pass',
        isGap: bindingViolations.length > 0,
        timings: ['pretool', 'local-ci', 'pr-ci'],
        detail: bindingViolations.length > 0
          ? bindingViolations.map(v => v.message).join('；')
          : `已对齐模板 ${binding.template}（${binding.tier} 档），受保护路径 ${manifest.protectedPaths.length} 项`,
        anchor: manifestPath,
        actionCategory: bindingViolations.length > 0 ? 'issue-or-orca' : 'none',
        forceOverwriteBlocked: false,
      });
    }

    // Required template slots + registered template gates
    const manifestGates = manifest?.gates ?? [];
    const manifestExtraGates = manifest?.extraGates ?? [];
    const renderedGateIds = new Set();

    for (const slotId of resolvedTpl.requiredSlotIds) {
      const slotDef = resolvedTpl.slots[slotId];
      const fulfilling = manifestGates.filter(g => g.fulfillsSlots.includes(slotId));
      const slotWaived = waived.find(w => w.gateId === slotId);

      if (fulfilling.length === 0) {
        items.push({
          id: `slot:${slotId}`,
          pillar: slotDef.pillar,
          title: `模板必选槽位：${slotId}`,
          source: 'template-required',
          status: slotWaived ? 'observing' : (checkout.reachable ? 'missing' : 'unknown'),
          isGap: !slotWaived,
          timings: mapTimingsToLanes(slotDef.timings),
          detail: slotWaived
            ? `已获双签豁免（${slotWaived.waiverId}）：${slotDef.description}`
            : `缺失必选槽位 ${slotId}（${slotDef.description}）`,
          anchor: null,
          slot: slotId,
          actionCategory: slotWaived ? 'none' : (checkout.reachable ? 'issue-or-orca' : 'external-prerequisite'),
          forceOverwriteBlocked: false,
        });
        continue;
      }

      for (const gate of fulfilling) {
        if (renderedGateIds.has(gate.id)) continue;
        renderedGateIds.add(gate.id);
        const gateViolations = violations.filter(v => v.gateId === gate.id);
        const ciEntry = ciReportGates.get(gate.id);
        const gateWaived = waived.find(w => w.gateId === gate.id);
        let status = 'pass';
        if (gateViolations.length > 0) status = 'fail';
        else if (ciEntry && (ciEntry.status === 'fail' || ciEntry.status === 'error')) {
          status = binding.tier === 'observe' ? 'observing' : 'fail';
        } else if (binding.tier === 'observe') {
          status = 'observing';
        }
        items.push({
          id: `gate:${gate.id}`,
          pillar: gate.pillar,
          title: `${gate.id}${gate.description ? ' · ' + gate.description : ''}`,
          source: gate.custom ? 'project-extra' : 'template-required',
          status,
          isGap: gateViolations.length > 0 || status === 'fail',
          timings: mapTimingsToLanes(gate.timings),
          detail: gateViolations.length > 0
            ? gateViolations.map(v => v.message).join('；')
            : ciEntry
              ? `云端 CI 回执：${ciEntry.status}（${ciEntry.durationMs ?? 0} ms）`
              : gateWaived
                ? `已获豁免（${gateWaived.waiverId}）`
                : `命令：${gate.command ?? gate.script ?? gate.anchor ?? '已登记'}`,
          anchor: gate.anchor ?? gate.workflow ?? null,
          command: gate.command ?? null,
          slots: [...gate.fulfillsSlots],
          actionCategory: (gateViolations.length > 0 || status === 'fail') ? 'issue-or-orca' : 'none',
          forceOverwriteBlocked: false,
        });
      }
    }

    // Project extra gates & custom gates
    for (const gate of [...manifestGates.filter(g => !renderedGateIds.has(g.id)), ...manifestExtraGates]) {
      if (renderedGateIds.has(gate.id)) continue;
      renderedGateIds.add(gate.id);
      const gateViolations = violations.filter(v => v.gateId === gate.id);
      const ciEntry = ciReportGates.get(gate.id);
      let status = 'pass';
      if (gateViolations.length > 0) status = 'fail';
      else if (ciEntry && (ciEntry.status === 'fail' || ciEntry.status === 'error')) {
        status = binding.tier === 'observe' ? 'observing' : 'fail';
      }
      items.push({
        id: `extra:${gate.id}`,
        pillar: gate.pillar,
        title: `${gate.id}${gate.description ? ' · ' + gate.description : ''}`,
        source: 'project-extra',
        status,
        isGap: gateViolations.length > 0 || status === 'fail',
        timings: mapTimingsToLanes(gate.timings),
        detail: gateViolations.length > 0
          ? gateViolations.map(v => v.message).join('；')
          : `项目追加门禁 · ${gate.command ?? gate.script ?? gate.anchor ?? '已登记'}`,
        anchor: gate.anchor ?? gate.workflow ?? null,
        command: gate.command ?? null,
        actionCategory: (gateViolations.length > 0 || status === 'fail') ? 'issue-or-orca' : 'none',
        forceOverwriteBlocked: false,
      });
    }

    // Unregistered gate sentinel findings
    for (const uv of violations.filter(v => v.code === 'unregistered-gate')) {
      items.push({
        id: `sentinel:${uv.script ?? uv.workflow ?? uv.file ?? uv.message}`,
        pillar: 'ci',
        title: `漏登记门禁哨兵：${uv.script ?? uv.workflow ?? uv.file ?? '未登记脚本'}`,
        source: 'project-extra',
        status: 'drifted',
        isGap: true,
        timings: ['local-ci', 'pr-ci'],
        detail: uv.message,
        anchor: uv.workflow ?? uv.file ?? 'package.json',
        actionCategory: 'issue-or-orca',
        forceOverwriteBlocked: false,
      });
    }

    // CI gate-report.json receipt item in Pillar ⑦
    const ciVerified = Boolean(ciCacheState.entry && compliance?.summary?.ciVerified === true);
    const ciReceiptStatus = !checkout.reachable
      ? 'unknown'
      : ciVerified
        ? 'pass'
        : ciCacheState.entry
          ? 'fail'
          : 'pending-verification';
    items.push({
      id: 'ci:gate-report-receipt',
      pillar: 'ci',
      title: '云端 CI gate-report.json 首轮实证回执',
      source: 'template-required',
      status: ciReceiptStatus,
      isGap: ciReceiptStatus !== 'pass',
      timings: ['pr-ci', 'merge-queue'],
      detail: ciVerified
        ? (ciCacheState.entry.mergeProof
          ? `已命中本机缓存（合并提交 ${ciCacheState.entry.commitSha.slice(0, 8)} 对应 PR 回执 ${ciCacheState.entry.mergeProof.headSha.slice(0, 8)}，基线 ${ciCacheState.entry.mergeProof.baseSha.slice(0, 8)}，拉取于 ${ciCacheState.entry.fetchedAt ?? '已缓存'}）`
          : `已命中本机缓存（SHA ${ciCacheState.entry.commitSha.slice(0, 8)}，拉取于 ${ciCacheState.entry.fetchedAt ?? '已缓存'}）`)
        : ciCacheState.entry
          ? '已缓存当前 SHA 的 gate-report.json，但 CI 验真存在违规项'
          : ciCacheState.pending
            ? '本机缓存未命中，已触发后台异步补拉（不阻塞首屏）'
            : '尚无与当前提交 SHA 匹配的云端 CI gate-report.json 回执（标 pending-verification）',
      anchor: '.xieshu/gate-report.json',
      externalLink: ciCacheState.entry?.runUrl ?? `https://github.com/${repository}/actions`,
      actionCategory: ciReceiptStatus === 'pass'
        ? 'none'
        : ciReceiptStatus === 'unknown'
          ? 'external-prerequisite'
          : 'issue-or-orca',
      forceOverwriteBlocked: false,
    });

    // Active approved waivers metadata note
    if (approvedWaivers.length > 0 && !manifest) {
      externalPrerequisites.push({
        id: 'prereq:waiver-sync',
        category: 'governance-sync',
        title: '已批准豁免尚未同步至仓内清单',
        reason: `控制端存在 ${approvedWaivers.length} 条已批准豁免，初始化清单后可运行 xieshu governance waiver sync`,
        forceOverwriteBlocked: false,
      });
    }
  }

  return {
    items,
    pillarCards: summarizePillarCards(items),
    externalPrerequisites,
  };
}

function ciGateSources(manifest, snapshot) {
  if (!manifest?.entrypoints.includes(GATE_PLAN_PATH)) return undefined;
  const orch = manifest.orchestrators.find(o => o.id === snapshot.gatePlan?.orchestrator);
  return {
    main: snapshot.gatePlan?.aggregateWorkflow ?? manifest.ciBindings.find(b => b.required && b.gates.includes(orch?.id))?.workflow,
    mainIds: orch?.gates ?? [],
    quality: snapshot.gatePlan?.aggregateWorkflow ? undefined : manifest.ciBindings.find(b => b.required && !b.gates.includes(orch?.id))?.workflow,
    planDigest: snapshot.planDigest,
    ...(snapshot.mergeProof && { mergeProof: snapshot.mergeProof }),
  };
}

// 工作台用独立的 cache-fetch 子进程补拉。按登记仓库重新读取计划，不接受浏览器传入的工作流或摘要。
export async function resolveCiGateSources(store, repository, commitSha, options = {}) {
  const binding = store.codeGovernanceBinding(repository);
  if (!binding) return undefined;
  const checkout = await resolveLocalCheckout(repository, options);
  if (!checkout.reachable) return undefined;
  const manifestPath = binding.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const { manifest } = readManifestFile(checkout.path, manifestPath);
  if (!manifest?.entrypoints.includes(GATE_PLAN_PATH)) return undefined;
  const snapshot = collectRepoSnapshot(checkout.path, { manifestPath });
  if (snapshot.commitSha !== commitSha) throw new Error('工作树提交已变化，请刷新治理详情');
  return ciGateSources(manifest, snapshot);
}

async function inspectSingleProject(store, project, {
  statePath,
  cache,
  repoDirMap,
  run = command,
  readGovernance = readLocalDocumentGovernance,
  inspectInjection,
  skipRemote = true,
  now = new Date().toISOString(),
  env = process.env,
  includeChecklist = false,
} = {}) {
  const repository = project.profile.repository;
  const checkedAt = now;
  const binding = store.codeGovernanceBinding(repository);
  const waivers = store.codeGovernanceWaivers(repository);
  const approvedWaivers = store.approvedCodeGovernanceWaivers(repository);
  const waiverCounts = { pending: 0, approved: 0, rejected: 0, revoked: 0 };
  for (const w of waivers) {
    if (Object.hasOwn(waiverCounts, w.status)) waiverCounts[w.status] += 1;
  }

  // L1 git-hooks switch: authoritative source is store.gitHookDemand(repository).demanders
  // (covers project-level default, container-level overrides, read-only containers, and paused state).
  const gitHookDemand = store.gitHookDemand(repository);
  const l1Enabled = gitHookDemand.demanders.length > 0;

  const checkout = await resolveLocalCheckout(repository, { repoDirMap, run, env });
  const deliveryDim = evaluateDeliveryDimension(project, checkout);

  // Injection status (local-only, pass empty remote snapshot so zero GitHub API calls happen here)
  let injectionReport = null;
  try {
    if (inspectInjection) {
      injectionReport = await inspectInjection(project, checkout);
    } else if (statePath && statePath !== ':memory:' && existsSync(statePath)) {
      const localRun = checkout.source === 'override'
        ? async (program, args, cwd) => {
            if (program === 'git') return command(program, args, cwd);
            // Supply the overridden local checkout as a synthetic Orca repo list for projectInjection
            return JSON.stringify({
              ok: true,
              result: {
                repos: [{
                  id: 'override-' + repositoryKey(repository),
                  kind: 'git',
                  path: checkout.path,
                  gitRemoteIdentity: {
                    remoteName: 'origin',
                    canonicalKey: 'github.com/' + repositoryKey(repository),
                  },
                }],
              },
            });
          }
        : run;
      injectionReport = await projectInjection('status', {
        repository,
        filename: statePath,
        snapshot: { checks: [] },
        run: localRun,
        readGovernance,
        env,
      });
    }
  } catch {
    injectionReport = null;
  }

  const injectionDim = evaluateInjectionDimension(project, injectionReport, { l1Enabled });
  const docsDim = await evaluateDocsDimension(checkout, readGovernance);

  let snapshot = null;
  let commitSha = null;
  let manifestInfo = { status: 'absent', path: null, raw: null, manifest: null, error: null };
  let ciCacheState = { status: 'miss', hit: false, entry: null, pending: false, lastError: null };
  let compliance = null;
  let codeDim;

  if (checkout.reachable) {
    if (binding) manifestInfo = readManifestFile(checkout.path, binding.manifestPath ?? DEFAULT_MANIFEST_PATH);
    snapshot = collectRepoSnapshot(checkout.path, { manifestPath: binding?.manifestPath });
    commitSha = snapshot.commitSha ?? null;
    if (commitSha && cache) {
      const sources = ciGateSources(manifestInfo.manifest, snapshot);
      ciCacheState = cache.peekOrSchedule(repository, commitSha, { schedule: !skipRemote, sources });
    }
  }

  if (!binding) {
    codeDim = { status: 'missing', reason: '尚未绑定代码治理模板与档位' };
  } else if (!checkout.reachable) {
    codeDim = { status: 'unknown', reachable: false, reason: '本机源仓不可达，无法核对代码治理清单' };
  } else {
    const receipt = ciCacheState.entry;
    compliance = verifyGovernanceCompliance({
      binding,
      approvedWaivers,
      manifest: manifestInfo.raw,
      repoSnapshot: snapshot,
      report: receipt?.report ?? null,
      ciTiming: receipt?.source?.endsWith('-merge-queue') ? 'merge-queue' : 'pr-ci',
      expectedExecution: receipt?.report?.execution && {
        ...receipt.report.execution, runId: receipt.source?.startsWith('planned-') ? String(receipt.runId) : 'missing-delivery-proof',
      },
      mode: ciCacheState.entry?.report ? 'ci' : 'local',
      now,
    });
    codeDim = compliance;
  }

  const hasVerifiedCiReport = Boolean(
    ciCacheState.entry?.report
    && compliance?.summary?.ciVerified === true,
  );

  const takeover = summarizeTakeoverHealth({
    delivery: deliveryDim,
    injection: injectionDim,
    docs: docsDim,
    code: codeDim,
    hasVerifiedCiReport,
  });

  const baseSummary = {
    repository,
    projectState: project.state,
    baseBranch: project.profile.baseBranch,
    checkedAt,
    commitSha,
    repoReachable: checkout.reachable,
    l1Enabled,
    bound: Boolean(binding),
    binding,
    waiverCounts,
    ciReceipt: {
      status: ciCacheState.hit ? 'hit' : (ciCacheState.pending ? 'fetching' : 'miss'),
      verified: hasVerifiedCiReport,
      commitSha,
      fetchedAt: ciCacheState.entry?.fetchedAt ?? null,
      runUrl: ciCacheState.entry?.runUrl ?? null,
      artifactName: ciCacheState.entry?.artifactName ?? null,
      ...(ciCacheState.entry?.mergeProof && { mergeProof: ciCacheState.entry.mergeProof }),
      lastError: ciCacheState.lastError ?? null,
    },
    takeover,
  };

  if (!includeChecklist) {
    return baseSummary;
  }

  const checklist = buildChecklistAndPrerequisites({
    project,
    checkout,
    deliveryDim,
    injectionReport,
    l1Enabled,
    binding,
    manifestInfo,
    compliance,
    ciCacheState,
    approvedWaivers,
  });

  const docReport = docsDim.report ?? null;
  const docLedger = docReport?.ledger ?? projectDocumentLedger({ report: docReport });
  const docInjectionStatus = projectDocumentInjectionStatus({
    report: docReport,
    injectionReport,
    repoReachable: checkout.reachable,
  });
  const recentDocCommits = checkout.reachable
    ? await readRecentGovernanceCommits(checkout.path)
    : [];

  return {
    ...baseSummary,
    sourcePath: checkout.path,
    waivers,
    manifestPath: binding?.manifestPath ?? DEFAULT_MANIFEST_PATH,
    manifestStatus: manifestInfo.status,
    manifest: manifestInfo.manifest ? serializeCodeGovernanceManifest(manifestInfo.manifest) : null,
    compliance,
    gateFlow: governanceFlow(checkout.path, snapshot, manifestInfo.manifest, binding?.manifestPath),
    gatePlans: projectGatePlans(checkout.path, manifestInfo.manifest, snapshot, repository, ciCacheState.entry?.report),
    pillars: SEVEN_PILLARS,
    timings: SIX_TIMING_LANES,
    sourceFilters: SOURCE_FILTERS,
    pillarCards: checklist.pillarCards,
    items: checklist.items,
    externalPrerequisites: checklist.externalPrerequisites,
    templates: listTemplateCatalog(),
    documentGovernance: {
      status: docsDim.status,
      reason: docsDim.reason,
      reachable: checkout.reachable,
      baseSha: docReport?.baseSha ?? commitSha ?? null,
      tracker: docReport?.tracker ?? 'github',
      injectionStatus: docInjectionStatus,
      recentCommits: recentDocCommits,
      summary: docLedger.summary,
      zones: docLedger.zones,
      actionableItems: docLedger.actionableItems,
      brokenLinks: docReport?.audit?.brokenLinks ?? [],
      sizeWarnings: docReport?.audit?.sizeWarnings ?? [],
      otherBacklog: docReport?.audit?.otherBacklog ?? [],
    },
  };
}

/**
 * 多仓 4 维接管健康总览（严格仅返回 registry.sqlite 已接入项目）。
 */
export async function repoGovernanceOverview(store, {
  statePath,
  cacheDir,
  cache: externalCache,
  repoDirMap,
  run = command,
  readGovernance = readLocalDocumentGovernance,
  inspectInjection,
  skipRemote = true,
  now = new Date().toISOString(),
  env = process.env,
} = {}) {
  const cache = externalCache ?? createCodeGovernanceReportCache({
    cacheDir: cacheDir ?? defaultCacheDir({ statePath, env }),
    statePath,
    env,
  });
  const projects = store.projects().filter(project => project.state !== 'removed');
  const repositories = await Promise.all(projects.map(project =>
    inspectSingleProject(store, project, {
      statePath,
      cache,
      repoDirMap,
      run,
      readGovernance,
      inspectInjection,
      skipRemote,
      now,
      env,
      includeChecklist: false,
    }),
  ));

  const counts = {
    total: repositories.length,
    healthy: 0,
    'pending-verification': 0,
    observing: 0,
    'needs-attention': 0,
    drifted: 0,
    unknown: 0,
  };
  for (const row of repositories) {
    if (Object.hasOwn(counts, row.takeover.status)) counts[row.takeover.status] += 1;
  }

  return {
    generatedAt: now,
    counts,
    templates: listTemplateCatalog(),
    repositories,
  };
}

/**
 * 单仓多仓治理详情（Tab 1「7 大机械治理清单」+ 6 时机泳道 + 策略/豁免 + 外部前置）。
 * 拒绝未登记仓库。
 */
export async function repoGovernanceDetail(store, repository, {
  statePath,
  cacheDir,
  cache: externalCache,
  repoDirMap,
  run = command,
  readGovernance = readLocalDocumentGovernance,
  inspectInjection,
  skipRemote = true,
  now = new Date().toISOString(),
  env = process.env,
} = {}) {
  if (!isValidRepository(repository)) {
    throw Object.assign(new Error('请填写合法的 owner/repo'), { status: 400 });
  }
  const project = store.get(repository);
  if (!project || project.state === 'removed') {
    throw Object.assign(new Error(`仓库 ${repository} 尚未接入控制端登记库（未接入仓不进入治理清单）`), { status: 404 });
  }
  const cache = externalCache ?? createCodeGovernanceReportCache({
    cacheDir: cacheDir ?? defaultCacheDir({ statePath, env }),
    statePath,
    env,
  });
  return inspectSingleProject(store, project, {
    statePath,
    cache,
    repoDirMap,
    run,
    readGovernance,
    inspectInjection,
    skipRemote,
    now,
    env,
    includeChecklist: true,
  });
}

// --- Entry ③: (repository, selectionDigest) Deduplicated Native Orca Session Launcher ---

export function computeSelectionDigest(repository, itemIds) {
  if (!isValidRepository(repository)) {
    throw Object.assign(new Error('请填写合法的 owner/repo'), { status: 400 });
  }
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    throw Object.assign(new Error('请至少勾选一条待治理欠账项'), { status: 400 });
  }
  const normalized = [...new Set(itemIds.map(id => {
    if (typeof id !== 'string' || !id.trim()) {
      throw Object.assign(new Error('欠账项 ID 须为非空字符串'), { status: 400 });
    }
    return id.trim();
  }))].sort();
  return {
    itemIds: normalized,
    selectionDigest: createHash('sha256')
      .update(JSON.stringify([repositoryKey(repository), normalized]))
      .digest('hex'),
  };
}

function launchLedgerPath({ statePath, env = process.env } = {}) {
  if (statePath && statePath !== ':memory:' && path.isAbsolute(statePath)) {
    return path.join(path.dirname(statePath), 'repo-governance-orca-launches.json');
  }
  const stateRoot = env.XIESHU_STATE_DIR
    || (env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, 'xieshu-v2') : path.join(os.homedir(), '.local', 'state', 'xieshu-v2'));
  return path.join(stateRoot, 'repo-governance-orca-launches.json');
}

function readLaunchLedger(filename) {
  if (!existsSync(filename)) return { schemaVersion: 1, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(filename, 'utf8'));
    if (parsed?.schemaVersion === 1 && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {
    // Never forget an in-flight request on a malformed read.
  }
  throw Object.assign(new Error('治理派工记录损坏，请先核对原会话'), {status:503});
}

// Compare and swap one selection while retaining other concurrent launches.
// Never hold the file lock across an Orca call.
function updateLaunch(filename, key, expected, next) {
  mkdirSync(path.dirname(filename), {recursive:true,mode:0o700});
  const lock = filename + '.lock';
  try { mkdirSync(lock,{mode:0o700}); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Object.assign(new Error('治理派工记录正在更新，请核对原请求'),{status:409});
  }
  try {
    const ledger = readLaunchLedger(filename);
    if (JSON.stringify(ledger.entries[key]) !== JSON.stringify(expected)) {
      throw Object.assign(new Error('该勾选范围已有新请求，请核对原请求'),{status:409});
    }
    if (next) ledger.entries[key] = next;
    else delete ledger.entries[key];
    writeLaunchLedger(filename,ledger);
  } finally {
    rmSync(lock,{recursive:true});
  }
}

function writeLaunchLedger(filename, ledger) {
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const tmp = `${filename}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filename);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function buildGovernanceOrcaPrompt({ repository, commitSha, itemIds, items = [], selectionDigest }) {
  const isDocsOnly = itemIds.length > 0 && itemIds.every(id => {
    const found = items.find(entry => entry.id === id);
    return found ? found.pillar === 'docs' : id.startsWith('docs:');
  });
  const intro = isDocsOnly
    ? `请在本受管仓库 ${repository} 内办理多仓治理中心选中的文档治理待治项（防重指纹 ${selectionDigest.slice(0, 12)}）。`
    : `请在本受管仓库 ${repository} 内办理多仓治理中心选中的机械治理欠账（防重指纹 ${selectionDigest.slice(0, 12)}）。`;
  const steps = isDocsOnly
    ? [
        '1. 先运行 `xieshu governance docs check` 核对当前文档台账、共用治理规则段、预算与断链清单。',
        '2. 核对并修补勾选的冲突、待迁移/待同步文档、超预算活文档、断链/停用引用与 `docs/other/` 积压，保留 `docs/history/` 与 `.scratch/` 冻结快照不回头重写。',
        '3. 完成后运行 `xieshu governance docs verify` 与仓内文档链接测试确认全部通过，再经标准 PR 流程提交审阅。',
      ]
    : [
        '1. 先运行 `xieshu governance inspect` 与 `xieshu governance plan-adapt` 核对当前受控策略与槽位缺口。',
        '2. 修改 `docs/code-governance.json` 时一律通过 `xieshu governance init / apply-manifest / gate / waiver` 命令办理，勿直接绕过护栏编辑受保护清单。',
        '3. 补齐门禁与测试后运行 `xieshu governance run-gates` 与 `xieshu governance verify` 取证。',
      ];
  const lines = [
    intro,
    `核验提交 ${commitSha}。办理前核对仓库与提交，已变化时停止并重新核验。`,
    '',
    '选中欠账清单：',
    ...itemIds.map(id => {
      const found = items.find(entry => entry.id === id);
      return found ? `- [${found.pillar}] ${found.title}（状态：${found.status}；${found.detail}）` : `- ${id}`;
    }),
    '',
    '办理约定：',
    ...steps,
  ];
  return lines.join('\n');
}

// Recovery only observes Orca. A known session pins the lookup. If the entire
// reply was lost, require one unique journal on the original workspace.
async function readLaunchSession(intent, run) {
  const { worktreeId, worktreeIdentity, repository, agent, prompt, operationKey, sessionId } = intent;
  if (!worktreeId || !agent || !operationKey || !prompt?.endsWith('派工操作键 ' + operationKey)) return;
  const selector = worktreeIdentity ? 'identity:' + worktreeIdentity : 'id:' + worktreeId;
  const { result: { worktree } } = await orca(run, ['worktree', 'show', '--worktree', selector]);
  if (worktree?.id !== worktreeId || worktree.projectId !== 'github:' + repository ||
      (worktreeIdentity && worktree.identity?.key !== worktreeIdentity)) return;
  let candidates = [sessionId];
  if (!sessionId) {
    const { result } = await orca(run, ['agent', 'list', '--worktree', selector], worktree.path);
    if (result.truncated || !Array.isArray(result.agents)) return;
    candidates = result.agents.filter(row => row.kind === 'chat' && row.agent === agent &&
      row.worktreeId === worktreeId).map(row => row.orcaSessionId);
  }
  let matched;
  for (const id of candidates) {
    if (!sessionIdFormat.test(id)) return;
    const address = 'orca_session_id:' + id;
    const { result: location } = await orca(run, ['agent', 'show', address], worktree.path);
    if (location.orcaSessionId !== id || location.places?.length !== 1 ||
        location.places[0].worktreeId !== worktreeId) return;
    const { result: history } = await orca(run, ['agent', 'read', address, '--limit', '100'], worktree.path);
    if (history.orcaSessionId !== id || history.kind !== 'chat' || history.agent !== agent ||
        !Array.isArray(history.entries)) return;
    const first = history.entries.find(entry => entry.kind === 'message' && entry.role === 'user');
    if (first?.text !== prompt) continue;
    if (matched || history.limited || history.truncated) return;
    matched = id;
  }
  return matched;
}

function reusedLaunch(entry) {
  const { repository, commitSha, selectionDigest, itemIds, sessionId, worktreeId, worktreeIdentity, launchedAt, prompt } = entry;
  return {
    launched: false, deduplicated: true, repository, commitSha, selectionDigest, itemIds, sessionId,
    worktreeId: worktreeId ?? null, worktreeIdentity: worktreeIdentity ?? null, launchedAt, prompt,
    message: '已存在相同欠账勾选的 Orca 会话，按 (repository, selectionDigest) 复用原回执防重',
  };
}

/**
 * 入口 ③：勾选欠账按 (repository, selectionDigest) 防重唤起本仓原生 Orca 会话。
 */
export async function launchGovernanceOrcaSession(store, {
  repository,
  commitSha,
  itemIds,
  items = [],
  statePath,
  ledgerFile,
  run = command,
  agent,
  env = process.env,
} = {}) {
  const { itemIds: normalizedIds, selectionDigest } = computeSelectionDigest(repository, itemIds);
  if (typeof commitSha !== 'string' || !/^[a-f0-9]{40}$/.test(commitSha)) {
    throw Object.assign(new Error('请重新核验并确认完整提交号'), { status: 400 });
  }
  const project = store.get(repository);
  if (!project || project.state === 'removed') {
    throw Object.assign(new Error(`仓库 ${repository} 尚未接入控制端登记库`), { status: 404 });
  }
  const canonicalRepo = project.profile.repository;
  const ledgerPath = ledgerFile ?? launchLedgerPath({ statePath, env });
  const ledger = readLaunchLedger(ledgerPath);
  const dedupKey = `${repositoryKey(canonicalRepo)}::${selectionDigest}`;
  const existing = ledger.entries[dedupKey];

  if (existing && (existing.pending || !existing.sessionId)) {
    if (existing.repository === canonicalRepo && existing.commitSha === commitSha &&
        existing.selectionDigest === selectionDigest && JSON.stringify(existing.itemIds) === JSON.stringify(normalizedIds)) {
      const sessionId = await readLaunchSession(existing, run).catch(() => undefined);
      if (sessionId) {
        const receipt = { ...existing, sessionId, pending: false, launchedAt: existing.startedAt };
        updateLaunch(ledgerPath, dedupKey, existing, receipt);
        return reusedLaunch(receipt);
      }
    }
    throw Object.assign(new Error('原治理派工回执未确认，请核对原操作键 ' + existing.operationKey),
      {status:409,code:'orca-launch-pending'});
  }
  if (existing && existing.sessionId) {
    // Check whether existing session is still known/active; if Orca says gone, allow relaunch.
    let stillAlive = true;
    try {
      await orca(run, ['agent', 'show', 'orca_session_id:' + existing.sessionId]);
    } catch (error) {
      if (error?.nativeCode === 'not_found') {
        stillAlive = false;
      }
    }
    if (stillAlive) {
      if (existing.commitSha !== commitSha) {
        throw Object.assign(new Error('已有相同勾选的会话，核验提交不同或缺失，请先核对原会话'), { status: 409 });
      }
      return reusedLaunch(existing);
    }
  }

  let repo;
  try {
    repo = await sourceRepo(canonicalRepo, run);
  } catch (error) {
    throw Object.assign(
      new Error(`无法通过 Orca 定位本机源仓 ${canonicalRepo}：${error.message}`),
      { status: 503, code: 'orca-unavailable' },
    );
  }

  let worktree;
  try {
    const { result } = await orca(run, ['worktree', 'list', '--repo', 'id:' + repo.id, '--limit', '100'], repo.path);
    const trees = result.worktrees ?? [];
    const matches = trees.filter(t => t.path === repo.path);
    if (!result.truncated && matches.length === 1) worktree = matches[0];
  } catch (error) {
    throw Object.assign(
      new Error(`无法读取 Orca 工作树列表：${error.message}`),
      { status: 503, code: 'orca-unavailable' },
    );
  }

  if (!worktree?.identity?.key && !worktree?.id) {
    throw Object.assign(new Error(`源仓 ${canonicalRepo} 在 Orca 中尚无可用工作树`), {
      status: 503,
      code: 'orca-unavailable',
    });
  }

  const selector = worktree.identity?.key ? 'identity:' + worktree.identity.key : 'id:' + worktree.id;
  const operationKey = randomUUID();
  const prompt = buildGovernanceOrcaPrompt({
    repository: canonicalRepo,
    commitSha,
    itemIds: normalizedIds,
    items,
    selectionDigest,
  }) + '\n派工操作键 ' + operationKey;
  const selectedAgent = agent || configuredAgent();

  // Re-read the exact source checkout just before dispatch. A missing or
  // different revision invalidates the operator's selection.
  const actual = await run('git', ['rev-parse', '--verify', 'HEAD^{commit}'], repo.path);
  if (actual.trim() !== commitSha) {
    throw Object.assign(new Error('源仓提交已变化，请刷新治理清单后重新确认'), {status:409});
  }

  const intent = {
    repository: canonicalRepo, commitSha, selectionDigest, itemIds: normalizedIds,
    operationKey, pending: true, startedAt: new Date().toISOString(), prompt, agent: selectedAgent,
    worktreeId: worktree.id ?? null, worktreeIdentity: worktree.identity?.key ?? null,
  };
  updateLaunch(ledgerPath,dedupKey,existing,intent);
  let launchReply;
  try {
    launchReply = await orca(run, [
      'agent', 'launch',
      '--worktree', selector,
      '--agent', selectedAgent,
      '--surface', 'chat',
      '--prompt', prompt,
    ], repo.path);
  } catch (error) {
    if (nativeWriteUnsent(error)) updateLaunch(ledgerPath,dedupKey,intent,existing);
    else {
      const {requestId,sessionId} = error.receipt ?? {};
      updateLaunch(ledgerPath,dedupKey,intent,{...intent,requestId,sessionId,operationId:error.operationId});
      throw Object.assign(new Error('治理派工结果不明，请核对原操作键 ' + intent.operationKey),
        {status:503,code:'orca-launch-pending'});
    }
    throw Object.assign(
      new Error(`唤起 Orca 原生会话失败：${error.message}`),
      { status: 503, code: 'orca-unavailable' },
    );
  }

  const sessionId = launchReply.result?.outcome?.sessionId
    ?? launchReply.result?.launch?.outcome?.sessionId
    ?? launchReply.result?.sessionId
    ?? launchReply.result?.orcaSessionId
    ?? launchReply.result?.launch?.sessionId
    ?? launchReply.result?.agent?.orcaSessionId
    ?? null;
  if (!sessionId) {
    throw Object.assign(
      new Error('缺少会话 ID，请核对原操作键 ' + intent.operationKey),
      { status: 503, code: 'orca-receipt-missing' },
    );
  }
  const launchedAt = new Date().toISOString();

  updateLaunch(ledgerPath, dedupKey, intent, { ...intent, pending: false, sessionId, launchedAt });

  return {
    launched: true,
    deduplicated: false,
    repository: canonicalRepo,
    commitSha,
    selectionDigest,
    itemIds: normalizedIds,
    sessionId,
    worktreeId: worktree.id ?? null,
    worktreeIdentity: worktree.identity?.key ?? null,
    agent: selectedAgent,
    launchedAt,
    prompt,
    message: '已为选中欠账唤起本仓原生 Orca 会话',
  };
}
