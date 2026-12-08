import { mergeGuardFloor } from '../domain/guard-floor.mjs';
import { guardFloorViolation } from '../domain/path-policy.mjs';
import { existsSync } from 'node:fs';
import { listRoleAgentModels, prepareAgentProfileMutation, resolveRoleAgentProfile } from './agent-profiles.mjs';
import {
  DEFAULT_ISSUE_REVIEW_AGENT,
  DEFAULT_MAX_REVIEW_ROUNDS,
  isIssueReviewAgent,
  isIssueReviewModelId,
  isValidMaxReviewRounds,
  normalizeMaxReviewRounds,
} from '../domain/issue-review.mjs';
import { isValidRepository } from '../domain/project.mjs';
import { containerConfigContract, resolveContainerConfig } from '../platform/contracts/container-config.mjs';
import { configValue, resolveGlobalConfig, resolveProjectConfig } from '../platform/contracts/platform-settings.mjs';
import { isConfigAuthoritative } from './config-authority.mjs';
import { containerPluginScope, openProjectStore, projectStorePath, repositoryKey } from './project-store.mjs';

export const GLOBAL_SCOPE = 'global';
export const REPOSITORY_SCOPE = 'repository';
export const FLOW_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const WORKBENCH_CONTROL = 'workbench-control';
export const ISSUE_REVIEW = 'issue-review';
export const DUAL_CANDIDATE = 'dual-candidate';
export const DELIVERY_VERIFICATION = 'delivery-verification';

// Built-in declarative flow plugin catalog. Add new entries here to register additional plugins.
export const FLOW_PLUGIN_CATALOG = Object.freeze([
  Object.freeze({
    id: 'orca-issue-display-name',
    name: 'Orca 工作树中文显示名',
    stage: '建树阶段 · 确认新树之后',
    mechanism:
      '协枢流程内置钩子 · 建树阶段确认新树之后（run-issue-task.mjs 等四个建树入口读取开关，经 Orca 适配器按原生身份、标记和分支核对后设置显示名，控制端把结果记入登记库）',
    description:
      '单工单树显示「#<工单号> <工单标题>」，新 Worker 树显示工单与本次委托已确认的角色，澄清树显示主题，文档治理树显示任务。停用后四个入口对新开工的任务跳过命名，不影响在途或历史 Run 重放。用既有树做切片、整合、调查或接续时只记录绑定，不改显示名；命名失败记为待补，在工作台「工作树」回读并续办。',
    scope: GLOBAL_SCOPE,
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'issue-revision-admission',
    name: '工单修订与定稿核对',
    stage: '工单开工 · 单工作树首次登记',
    mechanism:
      '协枢控制端准入门禁 · 单工作树首次登记预留前（project-admission.mjs 事务内读取开关并核对已批准的任务卡版本）',
    description:
      '首次登记前核对已批准的工单版本；仅对单工作树登记生效，按仓库独立启用。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'requirement-clarification',
    name: '需求澄清与调查放行',
    stage: '工单定稿前 · A 与 A→B',
    mechanism:
      '会话 Hook 自动注入 Agent + 控制端受管门禁 · Claude / Codex（UserPromptSubmit）与 Antigravity（PreInvocation）自动读库向主协调会话注入 grilling 指引（自动排除交付与调查 worker 树），A→B 派工由 clarification 控制端门禁核对',
    description:
      '启用后由会话 Hook 在 Claude、Codex、Antigravity 主协调会话自动感知开关并注入 grilling 指引与在途草稿（排除交付与调查 worker 树）。用户在当前管控入口批准整版后，可按固定草稿向受监督的 Orca 调查者派工。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'project-git-hooks',
    name: '项目级 Git 钩子',
    stage: '派工 · 登记工作树写入权时',
    mechanism:
      '协枢控制端项目级安装 · project-git-hooks.mjs 在源仓 Git 公共目录安装一套自包含的 pre-commit 与 pre-push（core.hooksPath）；受管派工登记 writer claim 时写入任务绑定，钩子与交卷自检只读本仓 claims',
    description:
      '每个项目一套 Git 钩子，只拦受管任务树：提交前检查（空白与冲突标记、白名单越界直接阻断，敏感路径提示后放行）和直接推送阻断（候选由平台受控发布）。安装不能与源仓的外部 hook 或外部 core.hooksPath 并存；未安装时保留原状，派工照常进行，由发布门禁兜底。停用后对新派工立即生效，不影响在途或历史 Run 重放。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'agent-stop-guard',
    name: 'Agent 交卷自检',
    stage: '派工 · Agent 结束回合前',
    mechanism:
      'Agent 运行时 Stop Hook · Claude Code、Codex CLI 与 Antigravity 在结束回合前只读核对受管工作树与候选末行，将修复要求反馈给执行会话。',
    description:
      '检查工作树干净度、可得的建树基准与候选 ID、SHA。允许执行前提失效时主动报告阻塞，同一会话连续阻断至多两次。仓级停用从下一次 Stop 调用生效。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: true,
  }),
  Object.freeze({
    id: DUAL_CANDIDATE,
    name: '双候选流程',
    stage: '普通工单 · 用户明确选双之后',
    mechanism: '原工单登记 Run 固定 A、B 计划，复用单笔委托和 Worker 报告回执。',
    description: '按仓启用。停用后保留尚未接入的双候选决定，已开始的轮次沿原计划和操作键接续。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'agent-pretool-guard',
    name: '工具执行前护栏',
    stage: '派工 · Agent 调用工具执行前',
    mechanism:
      'Agent 运行时 PreToolUse Hook · Claude Code（Bash、Read、Write、Edit、NotebookEdit）与 Codex CLI（Bash、apply_patch）在工具执行前只读核对受管工作树、任务绑定与本开关，按 R1–R4 拒绝绕过门禁、越权写入与托管端写操作。',
    description:
      '仅对带活跃任务绑定的受管工作树生效，主树、澄清树、Reviewer、无绑定存量任务和未登记仓库静默透传。非命中规则交回客户端原生权限；Hook 全程只读，不修改工作树。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: true,
  }),
  Object.freeze({
    id: ISSUE_REVIEW,
    name: '候选独立审查',
    stage: '普通工单 · 拟交付候选',
    mechanism: '交付会话交卷后，原工单登记 Run 自动派发独立审查 Agent 并收取结论。',
    description: '支持按仓配置 Claude、Codex 或 Antigravity（默认 Claude）。受管普通工单的每个交付 SHA 都须完成审查才可发布。暂停派审期间，候选继续等待。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: true,
  }),
  Object.freeze({
    id: DELIVERY_VERIFICATION,
    name: '交付验证',
    stage: '候选发布、更新、批准后与合并队列',
    mechanism: 'PR 首次发布或更新时按影响选测，批准后对合并快照完整重测。启用合并队列时，再测队列里的组合提交。',
    description: '候选首次发布及每次修订后重跑适用检查。合并前核对重测使用的目标分支版本，重测后主线再次前进须重新验证。检查清单、候选 SHA 与运行证据在「真实交付」按工单回读。',
    scope: REPOSITORY_SCOPE,
    defaultEnabled: true,
    mandatory: true,
  }),
  Object.freeze({
    id: WORKBENCH_CONTROL,
    name: '工作台管控',
    stage: '全局 · 用户操作与回复',
    mechanism: '控制端按登记库中的全局设置选择工作台或主 Agent 会话。',
    description: '开启后在工作台处理受管交互。关闭后在主 Agent 会话确认，由主 Agent 记录决定并继续流程。调查审批使用此设置。',
    scope: GLOBAL_SCOPE,
    defaultEnabled: true,
  }),
]);

const catalogById = new Map(FLOW_PLUGIN_CATALOG.map(entry => [entry.id, entry]));

const invalidPlugin = message => Object.assign(new Error(message), {status: 422, code: 'invalid-flow-plugin'});

function resolveEntry(id) {
  if (typeof id !== 'string' || !FLOW_PLUGIN_ID_PATTERN.test(id) || !catalogById.has(id)) {
    throw invalidPlugin('未知流程插件：' + String(id ?? ''));
  }
  return catalogById.get(id);
}

function validateScope(scope) {
  if (scope !== GLOBAL_SCOPE) {
    throw invalidPlugin('当前仅支持全局作用域（global）');
  }
  return scope;
}

function repositoryScope(repository) {
  if (typeof repository !== 'string' || !repository.trim()) {
    throw invalidPlugin('仓库级流程插件需要指定已登记仓库');
  }
  if (!isValidRepository(repository)) throw invalidPlugin('仓库须为有效的 owner/repo');
  return `${REPOSITORY_SCOPE}:${repositoryKey(repository)}`;
}

function pluginScope(entry, repository) {
  return entry.scope === REPOSITORY_SCOPE
    ? repository === undefined ? REPOSITORY_SCOPE : repositoryScope(repository)
    : GLOBAL_SCOPE;
}

function reviewSettings({ agent, model, effort }) {
  return { agent, model, ...(effort && { effort }) };
}

function isConcreteRepositoryScope(scope) {
  return typeof scope === 'string' && scope.startsWith(`${REPOSITORY_SCOPE}:`);
}

function projectPluginState(
  entry,
  stored,
  scope,
  settings = { agent: DEFAULT_ISSUE_REVIEW_AGENT, model: null },
  reviewPolicy,
) {
  return {
    id: entry.id,
    name: entry.name,
    stage: entry.stage,
    mechanism: entry.mechanism,
    description: entry.description,
    scope,
    defaultEnabled: entry.defaultEnabled,
    enabled: entry.mandatory ? true : stored ? Boolean(stored.enabled) : entry.defaultEnabled,
    mandatory: entry.mandatory === true,
    updatedAt: stored?.updatedAt ?? null,
    ...(entry.id === ISSUE_REVIEW && { settings }),
    ...(entry.id === ISSUE_REVIEW && isConcreteRepositoryScope(scope) && reviewPolicy && { reviewPolicy }),
  };
}

const defaultContainer = 'single-pr-default';
const gitHooksSetting = 'gitHooks.installationRequested';
const authoritative = store => isConfigAuthoritative(store?.configAuthorityPhase?.());
const snapshot = (store, read) => store?.readSnapshot ? store.readSnapshot(read) : read();
const frozenLegacyConfig = () => Object.assign(new Error('flow_plugins_frozen'), {status: 409, code: 'flow_plugins_frozen'});

function readSetting(store, current, legacy) {
  return snapshot(store, () => authoritative(store) ? current() : legacy());
}

function globalSetting(store, path) {
  return configValue(resolveGlobalConfig(store.globalConfig().document).values, path);
}

function projectSetting(store, repository, path, containerId) {
  const projectId = store.projectIdentity(repository)?.projectId;
  const projectConfig = projectId ? store.projectConfig(projectId).document : undefined;
  const container = projectId && containerId && store.container(projectId, containerId);
  const definition = container && container.state !== 'tombstone' && containerConfigContract(container.businessType);
  if (container && path === gitHooksSetting && !definition?.fields.includes(path)) return {value: false};
  if (definition?.fields.includes(path)) {
    const project = store.get(repository);
    const {values, sources} = resolveContainerConfig({
      businessType: container.businessType, declared: container.config,
      overrides: store.containerConfigOverride(projectId, containerId).document, projectConfig,
      projectPathPolicy: project?.pathPolicy, projectPathAllowlist: project?.pathAllowlist,
    });
    return {value: configValue(values, path), source: sources[path]};
  }
  const {values, sources} = resolveProjectConfig(projectConfig);
  return {value: configValue(values, path), source: sources[path]};
}

const projectPluginSettings = new Map([
  ['requirement-clarification', ['clarification.enabled']],
  ['issue-revision-admission', ['admission.requireApprovedRevision', defaultContainer]],
  [ISSUE_REVIEW, ['review.dispatchEnabled', defaultContainer]],
  [DUAL_CANDIDATE, ['candidates.dualCandidate', defaultContainer]],
  ['project-git-hooks', [gitHooksSetting]],
  ['agent-stop-guard', ['guards.stop.enabled']],
]);

function authoritativePluginEnabled(store, id, repository, containerId) {
  if (id === 'agent-pretool-guard' || id === DELIVERY_VERIFICATION) return true;
  if (id === 'orca-issue-display-name') return globalSetting(store, 'orca.worktreeDisplayName');
  if (id === WORKBENCH_CONTROL) return globalSetting(store, 'interaction.operatorChannel') === 'workbench';
  const [path, fallbackContainer] = projectPluginSettings.get(id);
  return projectSetting(store, repository, path, containerId ?? fallbackContainer).value;
}

export function flowPluginCatalog() {
  return FLOW_PLUGIN_CATALOG;
}

export async function isFlowPluginEnabled(id, { filename, scope = GLOBAL_SCOPE, repository, containerId } = {}) {
  const entry = resolveEntry(id);
  if (entry.mandatory) {
    if (entry.scope === REPOSITORY_SCOPE) repositoryScope(repository);
    return true;
  }
  const resolvedScope = entry.scope === REPOSITORY_SCOPE
    ? repositoryScope(repository)
    : validateScope(scope);
  const storePath = filename ?? await projectStorePath({ required: false });
  if (!storePath || !existsSync(storePath)) return entry.defaultEnabled;
  const store = openProjectStore(storePath, { readOnly: true });
  try {
    return readSetting(store, () => authoritativePluginEnabled(store, id, repository, containerId), () => {
      const override = containerId === undefined ? null : store.flowPlugin(entry.id, containerPluginScope(repository, containerId));
      const stored = override ?? store.flowPlugin(entry.id, resolvedScope);
      return stored ? Boolean(stored.enabled) : entry.defaultEnabled;
    });
  } finally {
    store.close();
  }
}

export async function listFlowPlugins({ filename, scope = GLOBAL_SCOPE, repository } = {}) {
  const resolvedScope = validateScope(scope);
  const storePath = filename ?? await projectStorePath({ required: false });
  const storedById = new Map();
  let review = repository === undefined ? undefined : issueReviewSettings(null, repository);
  let reviewPolicy = repository === undefined ? undefined : issueReviewMaxRounds(null, repository);
  if (storePath && existsSync(storePath)) {
    const store = openProjectStore(storePath, { readOnly: true });
    try {
      snapshot(store, () => {
        const useCurrent = authoritative(store);
        for (const entry of FLOW_PLUGIN_CATALOG) {
          const targetScope = pluginScope(entry, repository);
          if (targetScope === REPOSITORY_SCOPE) continue;
          const row = useCurrent ? {enabled: authoritativePluginEnabled(store, entry.id, repository)}
            : store.flowPlugin(entry.id, targetScope);
          if (row) storedById.set(entry.id, row);
        }
        if (repository !== undefined) {
          review = issueReviewSettings(store, repository);
          reviewPolicy = issueReviewMaxRounds(store, repository);
        }
      });
    } finally {
      store.close();
    }
  }
  return {
    scope: resolvedScope,
    plugins: FLOW_PLUGIN_CATALOG.map(entry => projectPluginState(
      entry,
      storedById.get(entry.id),
      pluginScope(entry, repository),
      entry.id === ISSUE_REVIEW ? review : undefined,
      entry.id === ISSUE_REVIEW ? reviewPolicy : undefined,
    )),
  };
}

export function prepareFlowPluginState(
  id,
  enabled,
  { scope = GLOBAL_SCOPE, repository, containerId, now = () => new Date().toISOString() } = {},
) {
  const entry = resolveEntry(id);
  if (typeof enabled !== 'boolean') {
    throw invalidPlugin('流程插件启停状态须为布尔值');
  }
  if (containerId !== undefined) {
    if (!containerId || typeof containerId !== 'string' || entry.scope !== REPOSITORY_SCOPE) throw invalidPlugin('需要仓库容器');
    if (entry.id === 'agent-pretool-guard') mergeGuardFloor({container: {nodes: {'pretool-r1-r4': enabled}}});
  }
  if (entry.mandatory) {
    const resolvedScope = entry.scope === REPOSITORY_SCOPE
      ? repositoryScope(repository)
      : validateScope(scope);
    if (enabled) return () => projectPluginState(entry, undefined, resolvedScope);
    throw guardFloorViolation(`流程插件「${entry.name}」始终启用，不能停用`);
  }
  if (entry.scope === GLOBAL_SCOPE && repository !== undefined) {
    throw invalidPlugin('全局流程插件不能带仓库参数切换');
  }
  const resolvedScope = entry.scope === REPOSITORY_SCOPE
    ? repositoryScope(repository)
    : GLOBAL_SCOPE;
  if (entry.scope === GLOBAL_SCOPE) validateScope(scope);
  return store => {
    if (entry.scope === REPOSITORY_SCOPE) {
      const project = store.get(repository);
      if (!project || (enabled && id === 'requirement-clarification' && project.state === 'removed')) {
        throw invalidPlugin((enabled ? '启用' : '停用') + '仓库级流程插件前，目标仓库必须已登记');
      }
    }
    if (enabled && entry.id === 'project-git-hooks' && store.injectionLease()?.intent === 'uninstall') {
      throw Object.assign(new Error('共享 Git Hook 正在卸载，暂不能启用需求'), {status: 409, code: 'uninstall-active'});
    }
    let targetScope = resolvedScope;
    if (containerId !== undefined) {
      const identity = store.projectIdentity(repository);
      if (!identity || !store.container(identity.projectId, containerId)) throw invalidPlugin('容器未登记');
      targetScope = containerPluginScope(repository, containerId);
    }
    const phase = store.configAuthorityPhase?.();
    if (phase === 'retired') throw frozenLegacyConfig();
    const prior = isConfigAuthoritative(phase) ? null : store.flowPlugin(entry.id, targetScope);
    const record = {...prior, id: entry.id, scope: targetScope, enabled, updatedAt: now()};
    store.putFlowPlugin(record);
    if (phase === 'cutover-frozen') throw frozenLegacyConfig();
    return projectPluginState(
      entry,
      record,
      targetScope,
      id === ISSUE_REVIEW ? issueReviewSettings(store, repository) : undefined,
      id === ISSUE_REVIEW && isConcreteRepositoryScope(targetScope) ? issueReviewMaxRounds(store, repository) : undefined,
    );
  };
}

export async function setFlowPluginEnabled(id, enabled, {filename, ...options} = {}) {
  const apply = prepareFlowPluginState(id, enabled, options);
  if (catalogById.get(id).mandatory) return apply();
  const store = openProjectStore(filename ?? await projectStorePath());
  try {
    return store.transaction(() => apply(store));
  } finally {
    store.close();
  }
}

export async function listIssueReviewModels({ filename, repository, agent = DEFAULT_ISSUE_REVIEW_AGENT } = {}) {
  if (!isIssueReviewAgent(agent)) throw new Error('审查 Agent 须为 claude、codex 或 antigravity');
  repositoryScope(repository);
  const { source, models } = await listRoleAgentModels({ filename, repository, agent, role: 'review' });
  return { source, models: models.map(({ id, label }) => ({ id, label })) };
}

export function prepareIssueReviewSettings(
  { agent, model, effort, maxReviewRounds },
  { repository, now = () => new Date().toISOString() } = {},
) {
  const scope = repositoryScope(repository);
  const hasProfileFields = agent !== undefined || model !== undefined || effort !== undefined;
  const hasRounds = maxReviewRounds !== undefined;
  if (!hasProfileFields && !hasRounds) {
    throw invalidPlugin('至少设置审查 Agent、模型、思维强度或停损轮次上限');
  }
  let nextRounds;
  if (hasRounds) {
    nextRounds = maxReviewRounds === null || maxReviewRounds === 'default'
      ? null
      : normalizeMaxReviewRounds(maxReviewRounds);
  }
  if (agent !== undefined && !isIssueReviewAgent(agent)) throw invalidPlugin('审查 Agent 须为 claude、codex 或 antigravity');
  const value = typeof model === 'string' ? model.trim() : model;
  if (value !== undefined && value !== '' && !isIssueReviewModelId(value)) throw invalidPlugin('模型须为 128 字符以内的模型 ID，留空使用 Orca 默认模型');
  const entry = catalogById.get(ISSUE_REVIEW);
  const apply = hasProfileFields
    ? prepareAgentProfileMutation({ role: 'review', scope, repository, agent, model: value, effort }, { now })
    : null;
  return store => {
    const phase = store.configAuthorityPhase?.();
    if (phase === 'retired') throw frozenLegacyConfig();
    if (phase === 'cutover-frozen') {
      // The old configure command is a legacy write even when it only contains profile fields.
      store.putFlowPlugin({id: entry.id, scope, enabled: entry.defaultEnabled, updatedAt: now()});
      throw frozenLegacyConfig();
    }
    let effective;
    if (apply) {
      ({ effective } = apply(store));
    } else {
      const project = store.get(repository);
      if (!project || project.state === 'removed') {
        throw Object.assign(new Error('目标仓库必须已登记'), { status: 422, code: 'repository-not-registered' });
      }
      effective = issueReviewSettings(store, repository);
    }
    let stored = store.flowPlugin(entry.id, scope);
    if (hasRounds) {
      const { maxReviewRounds: _prevRounds, ...rest } = stored ?? {};
      const record = {
        ...rest,
        id: entry.id,
        scope,
        enabled: stored ? Boolean(stored.enabled) : entry.defaultEnabled,
        updatedAt: stored?.updatedAt && apply ? stored.updatedAt : now(),
        ...(nextRounds !== null && { maxReviewRounds: nextRounds }),
      };
      store.putFlowPlugin(record);
      stored = record;
    }
    return projectPluginState(entry, stored, scope, reviewSettings(effective), issueReviewMaxRounds(store, repository));
  };
}

export async function setIssueReviewSettings(settings, { filename, ...options } = {}) {
  const apply = prepareIssueReviewSettings(settings, options);
  const store = openProjectStore(filename ?? await projectStorePath());
  try {
    return store.transaction(() => apply(store));
  } finally {
    store.close();
  }
}

export async function setIssueReviewModel(model, options = {}) {
  return setIssueReviewSettings({model}, options);
}

export function isIssueRevisionAdmissionEnabled(store, repository, containerId = defaultContainer) {
  const scope = repositoryScope(repository);
  const id = 'issue-revision-admission';
  return readSetting(store, () => authoritativePluginEnabled(store, id, repository, containerId),
    () => Boolean(store.flowPlugin(id, scope)?.enabled));
}

export function isRequirementClarificationEnabled(store, repository) {
  const scope = repositoryScope(repository);
  const id = 'requirement-clarification';
  return readSetting(store, () => authoritativePluginEnabled(store, id, repository),
    () => store.flowPlugin(id, scope)?.enabled === true);
}

export function isIssueReviewEnabled(store, repository, containerId = defaultContainer) {
  const scope = repositoryScope(repository);
  return readSetting(store, () => authoritativePluginEnabled(store, ISSUE_REVIEW, repository, containerId),
    () => store.flowPlugin(ISSUE_REVIEW, scope)?.enabled ?? catalogById.get(ISSUE_REVIEW).defaultEnabled);
}

export function issueReviewSettings(store, repository) {
  repositoryScope(repository);
  return reviewSettings(resolveRoleAgentProfile(store, 'review', { repository }));
}

export function issueReviewMaxRounds(store, repository, containerId = defaultContainer) {
  const scope = repositoryScope(repository);
  return readSetting(store, () => {
    const {value, source} = projectSetting(store, repository, 'review.maxReviewRounds', containerId);
    return {maxReviewRounds: value, source: source === 'default' ? 'default' : 'explicit'};
  }, () => {
    const stored = store?.flowPlugin?.(ISSUE_REVIEW, scope)?.maxReviewRounds;
    return isValidMaxReviewRounds(stored)
      ? { maxReviewRounds: stored, source: 'explicit' }
      : { maxReviewRounds: DEFAULT_MAX_REVIEW_ROUNDS, source: 'default' };
  });
}

export function isWorktreeDisplayNameEnabled(store) {
  const id = 'orca-issue-display-name';
  return readSetting(store, () => authoritativePluginEnabled(store, id),
    () => store.flowPlugin?.(id)?.enabled ?? catalogById.get(id).defaultEnabled);
}

export function isDualCandidateEnabled(store, repository, containerId = defaultContainer) {
  const scope = repositoryScope(repository);
  return readSetting(store, () => authoritativePluginEnabled(store, DUAL_CANDIDATE, repository, containerId),
    () => store.flowPlugin(DUAL_CANDIDATE, scope)?.enabled ?? catalogById.get(DUAL_CANDIDATE).defaultEnabled);
}

export function isProjectGitHooksEnabled(store, repository, containerId) {
  const id = 'project-git-hooks';
  return readSetting(store, () => authoritativePluginEnabled(store, id, repository, containerId), () => {
    const override = containerId && store.flowPlugin(id, containerPluginScope(repository, containerId));
    return override?.enabled ?? store.flowPlugin(id, repositoryScope(repository))?.enabled ?? catalogById.get(id).defaultEnabled;
  });
}

export function operatorInteractionChannel(store) {
  return readSetting(store, () => globalSetting(store, 'interaction.operatorChannel'), () => {
    const enabled = store.flowPlugin(WORKBENCH_CONTROL)?.enabled ?? catalogById.get(WORKBENCH_CONTROL).defaultEnabled;
    return enabled ? 'workbench' : 'main-agent';
  });
}
