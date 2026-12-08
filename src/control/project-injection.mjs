import { existsSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, sourceRepo } from '../agents/native-orca.mjs';
import { listActiveWriters } from '../agents/writer-claims.mjs';
import { configValue, configValues, resolveProjectConfig } from '../platform/contracts/platform-settings.mjs';
import { isConfigAuthoritative } from './config-authority.mjs';
import { FLOW_PLUGIN_CATALOG } from './flow-plugins.mjs';
import { readLocalDocumentGovernance } from './document-governance.mjs';
import { applyGlobalTrigger, globalTriggerItems } from './global-trigger.mjs';
import { clarificationHookRegistry, manageClarificationHooks, planClarificationHooks } from './clarification-hook.mjs';
import { manageStopGuardHooks, planStopGuardHooks, stopHookRegistry } from './stop-guard-hook.mjs';
import { managePretoolGuardHooks, planPretoolGuardHooks } from './pretool-guard-hook.mjs';
import { manageCommunicationHooks, planCommunicationHooks } from './communication-hook.mjs';
import { codexHooksEnabled, codexTrustConfigPath, readCodexHookTrust } from './codex-hook-trust.mjs';
import { codexInlineHooksNeedLauncher } from './session-hook-config.mjs';
import { projectHealth } from './project-health.mjs';
import { gitReader, projectGitHooks } from './project-git-hooks.mjs';
import { openProjectStore, projectStorePath, repositoryKey } from './project-store.mjs';

const controlRoot = fileURLToPath(new URL('../../', import.meta.url));
const projectStates = ['active', 'paused'];
const projectSettings = new Map([
  ['requirement-clarification', 'clarification.enabled'],
  ['project-git-hooks', 'gitHooks.installationRequested'],
  ['agent-stop-guard', 'guards.stop.enabled'],
]);
const pretoolFloor = 'agent-pretool-guard';
const pluginIds = [...projectSettings.keys(), pretoolFloor];
const injectionPlugins = FLOW_PLUGIN_CATALOG.filter(entry => pluginIds.includes(entry.id));
const gitHooksPlugin = FLOW_PLUGIN_CATALOG.find(entry => entry.id === 'project-git-hooks');
const hookTypes = [
  {id: 'clarification-hook', plan: planClarificationHooks, apply: manageClarificationHooks, implicitRegistry: clarificationHookRegistry},
  {id: 'stop-hook', plan: planStopGuardHooks, apply: manageStopGuardHooks, implicitRegistry: stopHookRegistry},
];
const communicationHooks = {id: 'communication-hook', plan: planCommunicationHooks, apply: manageCommunicationHooks};
const pretoolHooks = {id: 'pretool-hook', plan: planPretoolGuardHooks, apply: managePretoolGuardHooks};
const remoteChecks = new Map([
  ['项目接入', 'onboarding'],
  ['GitHub 访问', 'github-access'],
  ['项目 CI', 'ci'],
  ['项目依赖', 'dependency-ci'],
]);
const operationHeld = row => row.state !== 'done';
const targetScope = repository => 'repository:' + repositoryKey(repository);
const entry = (id, scope, status, reason, fields) => ({id, scope, status, reason, ...fields});
const planned = (item, change, reason, apply) => ({item, change, reason, apply});

function pluginEnabled(store, repository, plugin) {
  return store?.flowPlugin(plugin.id, targetScope(repository))?.enabled ?? plugin.defaultEnabled;
}

function withStore(filename, readOnly, action) {
  const store = openProjectStore(filename, {readOnly});
  try { return action(store); } finally { store.close(); }
}

function setInjectionPlugin(filename, repository, plugin, enabled) {
  return withStore(filename, false, store => store.transaction(() => {
    if (!isConfigAuthoritative(store.configAuthorityPhase())) {
      return store.putFlowPlugin({
        id: plugin.id, scope: targetScope(repository), enabled, updatedAt: new Date().toISOString(),
      });
    }
    const setting = projectSettings.get(plugin.id);
    if (!setting) return;
    const {projectId} = store.configRegistration(repository, {legacy: false});
    const {revision} = store.projectConfig(projectId);
    return store.putProjectConfig(projectId, {set: configValues([[setting, enabled]])}, {expectedRevision: revision});
  }));
}

function registrations(filename) {
  if (!existsSync(filename)) return [];
  return withStore(filename, true, store => store.readSnapshot(() => {
    const authoritative = isConfigAuthoritative(store.configAuthorityPhase());
    return store.projects().map(project => {
      const {repository} = project.profile;
      const demand = store.gitHookDemand(repository);
      const values = authoritative ? resolveProjectConfig(store.projectConfig(store.projectIdentity(repository).projectId).document).values : undefined;
      const gitHookDemand = demand.demanders.length > 0;
      const installGitHookDemand = gitHookDemand || (authoritative && !values.gitHooks.installationRequested
        && store.gitHookDemand(repository, {enableProject: true}).demanders.length > 0);
      return {project, authoritative, gitHookDemand, installGitHookDemand,
        busy: authoritative ? demand.busy : store.operations(repository).some(operationHeld) || store.hasActiveReadonlyWorkspace(repository),
        plugins: injectionPlugins.filter(plugin => authoritative
          ? projectSettings.has(plugin.id) && configValue(values, projectSettings.get(plugin.id)) === true
          : pluginEnabled(store, repository, plugin))};
    });
  }));
}

// All projects in one registry share user hooks. Wait outside SQLite so the
// previous holder can finish and a queued caller can recheck its plan.
async function acquireLease(store, options) {
  const deadline = performance.now() + 5000;
  for (;;) {
    const lease = store.acquireInjectionLease(options);
    if (!lease.blocked) return lease;
    if (lease.blocked !== 'injection-busy' || options.recoverStaleLease ||
        performance.now() >= deadline) {
      throw Object.assign(new Error(lease.blocked), {reason: lease.blocked});
    }
    await delay(25);
  }
}

function remoteItems(snapshot) {
  return [...remoteChecks].flatMap(([name, id]) => {
    const check = snapshot?.checks.find(value => value.name === name);
    if (id === 'dependency-ci' && check?.status === 'unconfigured') return [];
    const status = check?.injectionStatus ?? {
      pass: 'pass', failed: 'drifted', stale: 'drifted', blocked: 'conflict', unconfigured: 'missing',
    }[check?.status] ?? 'unknown';
    return [entry(id, 'remote', status, check?.detail ?? '当前阶段暂无接入或 CI 证据', {
      evidence: check?.evidence,
      repair: '通过项目接入和 GitHub PR 核对配置与 CI',
    })];
  });
}

/** 项目级条目只依赖 Orca 源仓目录。 */
async function projectSource(project, run) {
  if (!projectStates.includes(project.state)) return {status: 'disabled', reason: '项目尚未接入验收或已退出'};
  try {
    return {status: 'pass', directory: (await sourceRepo(project.profile.repository, run)).path};
  } catch {
    return {status: 'unknown', reason: '无法核对 Orca 源仓'};
  }
}

async function writerBlocker(repository, directory, readWriters) {
  if (!directory) return '无法确认本机写入占用';
  try {
    return (await readWriters(directory, repository)).length ? '仍有工作树 writer claim' : null;
  } catch {
    return '无法完整回读工作树 writer claims';
  }
}

async function dependencies(rows, run, readWriters, currentProject, currentSource) {
  const result = [];
  for (const {project, busy, plugins, gitHookDemand, authoritative} of rows) {
    const {repository} = project.profile;
    const reasons = [];
    if (busy) reasons.push('仍有在途任务或待发布切片');
    if (project.state !== 'removed') {
      if (plugins.length) reasons.push('仍启用 ' + plugins.map(plugin => plugin.id).join(', '));
      if (authoritative && gitHookDemand && !plugins.includes(gitHooksPlugin)) reasons.push('仍有容器需求共享 Git Hook');
      if (!reasons.length) {
        const source = repository === currentProject?.profile.repository ? currentSource : await projectSource(project, run);
        const writer = await writerBlocker(repository, source.directory, readWriters);
        if (writer) reasons.push(writer);
      }
    }
    if (reasons.length) result.push({repository, reasons});
  }
  return result;
}

function includeUserFiles({user, uninstall}) {
  return user || !uninstall;
}

const codexTrustStatus = {trusted: 'pass', untrusted: 'missing', disabled: 'disabled', modified: 'drifted', unknown: 'unknown'};
const codexTrustDescription = {
  trusted: '已信任', untrusted: '缺少信任记录', disabled: '已禁用',
  modified: '定义变化后需要重新授权', unknown: '无法核实信任状态',
};

function codexTrustItem(records, configPath) {
  const issues = records.filter(record => record.status !== 'trusted');
  const reason = issues.length
    ? 'Codex 用户级 Hook：' + [...new Set(issues.map(issue => codexTrustDescription[issue.status]))].join('、')
    : 'Codex 已信任已安装的协枢用户级 Hook';
  const repair = '请在 Codex 的 /hooks 中核对并允许相应的用户级 Hook';
  return planned(entry('user-codex-hook-trust', 'user', codexTrustStatus[issues[0]?.status ?? 'trusted'],
    reason, {path: configPath, repair, records}), 'skip', '授权由 Codex 用户办理');
}

function sessionHookHealth(agent, hook, user, hooksEnabled) {
  const configurationStatus = hook.status;
  if (agent !== 'codex') {
    if (configurationStatus !== 'pass') return;
    return {
      configurationStatus, runtimeStatus: 'unknown', status: 'unknown', advisory: true,
      reason: '协枢 Hook 已配置，运行时未核实',
      repair: '在实际 Agent 会话中核对 Hook 是否已加载',
    };
  }

  const trust = hook.runtimeTrust;
  let runtimeStatus = trust?.status ?? 'unknown';
  let runtimeReason = trust?.reason;
  if (hooksEnabled === false) {
    runtimeStatus = 'disabled';
    runtimeReason = '已关闭会话 Hook 功能';
  } else if (hooksEnabled === null) {
    runtimeStatus = 'unknown';
    runtimeReason = '生效配置无法核实';
  }
  const health = {
    configurationStatus, runtimeStatus,
    ...(trust?.filename && trust.filename !== hook.configPath && {runtimePath: trust.filename}),
  };
  if (configurationStatus !== 'pass') return trust ? health : undefined;
  const trustReason = runtimeReason ?? codexTrustDescription[runtimeStatus];
  return {
    ...health, status: codexTrustStatus[runtimeStatus],
    reason: '协枢 Hook 已配置，Codex ' + trustReason,
    ...(runtimeStatus !== 'trusted' && {
      repair: hooksEnabled === null ? '在当前目录运行 codex features list，核对配置加载错误' :
        hooksEnabled === false ? '核对生效的 Codex 配置中的 features.hooks 开关' :
        user ? '在 Codex 的 /hooks 中核对用户级 Hook' : '在该工作区的 Codex /hooks 中核对工作区及仓级 Hook 的信任状态',
      // Suppress a duplicate warning only when the shared authorization row reports this issue.
      ...(user && hooksEnabled === true && hook.trust?.some(record => record.status === runtimeStatus) && {advisory: true}),
    }),
  };
}

function matchesRegistry(candidate, registry) {
  if (!candidate) return false;
  try { return realpathSync(candidate) === registry; } catch { return false; }
}

async function sessionHookItems({user, directory, settings, uninstall, blocked, git, codexTrust}) {
  const scope = user ? 'user' : 'repository';
  if (!user && !directory) return hookTypes.map(({id}) => planned(
    entry(id, scope, 'unknown', '源仓不可读，无法核对历史仓级 Hook', {repair: '在 Orca 核对已登记源仓及 Git origin'}),
    'skip', '需要已核实的本地源仓'));
  const mode = uninstall ? 'uninstall' : 'install';
  const common = !user && await git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const checkout = user ? null : realpathSync(directory);
  const registry = user ? null : realpathSync(settings.filename);
  const usesPortableRegistry = common && matchesRegistry(path.join(common, 'xieshu-v2/projects/registry.sqlite'), registry);
  const results = [];
  const commonOptions = {
    user, homeDir: settings.home, controlRoot: settings.controlRoot,
    statePath: usesPortableRegistry ? undefined : settings.filename, env: settings.env,
    runtimeStatePath: settings.filename, trustConfig: codexTrust.config,
  };
  const records = [];
  for (const type of user ? [...hookTypes, pretoolHooks, communicationHooks] : hookTypes) {
    const options = {...commonOptions, usesDefaultRegistry: root => {
      try {
        return matchesRegistry(type.implicitRegistry({controlRoot: root, workspaceGitCommonDir: common, env: settings.env}), registry);
      } catch { return false; }
    }};
    const report = await type.plan(mode, directory, options);
    const reports = type === communicationHooks ? report : [report];
    for (const {agents, mode: hookMode} of reports) {
      for (const [agent, hook] of Object.entries(agents)) {
        const suffix = type === communicationHooks ? '-' + hook.event.toLowerCase() : '';
        const id = (user ? 'user-' : '') + type.id + '-' + agent + suffix;
        if (user) {
          for (const record of hook.trust ?? []) records.push({id, event: hook.event, ...record});
        }
        const item = entry(id, scope, hook.status, hook.reason, {
          path: hook.configPath, event: hook.event,
          repair: user ? '运行 injection plan / apply --user' : '核对仓级配置，缺失时由用户级 Hook 接管',
          ...(!user && hook.status === 'missing' && {advisory: true}),
        });
        let reason = blocked;
        if (!user && !reason && hook.change !== 'none') {
          const tracked = await git(checkout, ['ls-files', '--', path.relative(checkout, hook.configPath)]);
          if (tracked) reason = '配置由 Git 跟踪，请经 PR 调整';
          else if (!uninstall && (!hook.installed || hookMode === 'bound-control-root')) {
            reason = '使用用户级 Hook，保留仓内便携配置';
          }
        }
        const change = hook.change === 'none' || reason ? 'skip' : hook.change;
        const positionBlocker = change === 'skip' ? undefined : hook.positionBlocker;
        const apply = change === 'skip' || positionBlocker ? undefined : async () => {
          const trustConfig = agent === 'codex' ? readCodexHookTrust(codexTrust.path) : options.trustConfig;
          const result = await type.apply(mode, directory, {...options, trustConfig, agents: [agent], event: hook.event});
          return (type === communicationHooks ? result[0] : result).agents[agent];
        };
        results.push({
          ...planned(item, change, reason ?? hook.reason, apply),
          positionBlocker, launcherReferences: hook.launcherReferences,
          health: sessionHookHealth(agent, hook, user, codexTrust.enabled),
        });
      }
    }
  }
  if (records.length) results.push(codexTrustItem(records, codexTrust.path));
  return results;
}

function retainedLauncherSource(hooks, trustPath, settings, beforeRemoval) {
  const remaining = new Map();
  for (const {item, change, launcherReferences} of hooks) {
    if (!item.event) continue;
    if (['conflict', 'unknown'].includes(item.status)) return item.path;
    if (!launcherReferences) continue;
    const total = remaining.get(item.path) ?? launcherReferences.total;
    const removable = beforeRemoval && change === 'remove' ? launcherReferences.removable : 0;
    remaining.set(item.path, total - removable);
  }
  for (const [filename, count] of remaining) if (count > 0) return filename;
  return codexInlineHooksNeedLauncher(trustPath, settings.home, settings.env) ? trustPath : null;
}

function globalFiles(settings, uninstall, blocked) {
  return globalTriggerItems(settings).map(file => {
    const item = {...file, repair: file.reason === 'launcher-directory-not-on-path'
      ? '将启动器所在目录加入 PATH，或使用所列绝对路径' : '运行 injection plan / apply --user'};
    const change = uninstall ? file.managed && file.status !== 'unknown' ? 'remove' : null
      : {missing: 'install', drifted: 'update'}[file.status];
    return change && !blocked
      ? planned(item, change, file.reason, () => applyGlobalTrigger(file.id, uninstall ? 'uninstall' : 'install', settings))
      : planned(item, 'skip', blocked ?? file.reason);
  });
}

/**
 * 项目级 Git 钩子是一条仓级条目：状态读自源仓公共目录。它不随工作树 writer claim 或在途任务软阻断，
 * 只受硬阻断与源仓的外部 hook 冲突约束；enabled 是本次计划之后的插件开关状态。
 */
async function gitHookItems(project, source, {settings, run, uninstall, blocked, enabled, recovering, leaseId, authoritative, installGitHookDemand}) {
  if (!source.directory) return [planned(entry('git-hooks', 'repository', 'unknown', source.reason,
    {repair: '在 Orca 核对已登记源仓及 Git origin'}), 'skip', source.reason)];
  let current;
  try { current = await projectGitHooks('status', project, {run, enabled, filename: settings.filename,
    previewUninstall: uninstall}); }
  catch (error) {
    return [planned(entry('git-hooks', 'repository', 'unknown', error.message,
      {repair: '核对源仓 .git/hooks 与 core.hooksPath 后重试'}), 'skip', error.message)];
  }
  const item = entry('git-hooks', 'repository', current.status, current.reason,
    {path: current.hooksPath, repair: '核对源仓 .git/hooks 与 core.hooksPath 后运行 injection plan / apply'});
  if (uninstall && current.installation.managed && (current.demanders.length || current.blockers.length)) {
    const reason = current.blockers.join('；') || '共享 Git Hook 仍有需求者';
    return [planned({...item, status: 'retained', reason, demanders: current.demanders, blockers: current.blockers}, 'skip', reason)];
  }
  const recoverWithoutDemand = recovering && authoritative && !installGitHookDemand;
  const hasBlockingConflict = hook => hook.installation.conflict && (!recoverWithoutDemand || hook.installation.managed) &&
    !(uninstall && hook.fingerprint);
  const safeguard = blocked ?? (hasBlockingConflict(current) ? current.reason : null);
  const remove = uninstall || recoverWithoutDemand;
  const change = remove ? (current.installation.managed || recoverWithoutDemand) && 'remove'
    : (authoritative && !installGitHookDemand) || (current.status === 'pass' && !recovering) ? null : 'install';
  return [change && !safeguard ? planned(item, change, current.reason, async () => {
    const on = withStore(settings.filename, true, store => store.readSnapshot(() =>
      isConfigAuthoritative(store.configAuthorityPhase()) ? undefined : pluginEnabled(store, project.profile.repository, gitHooksPlugin)));
    const latest = await projectGitHooks('status', project, {run, enabled: on, filename: settings.filename});
    if (hasBlockingConflict(latest)) throw new Error(latest.reason);
    return projectGitHooks(remove ? 'uninstall' : 'install', project, {run, enabled: on, filename: settings.filename, recoverStaleLock: recovering, leaseId});
  }) : planned(item, 'skip', safeguard ?? current.reason)];
}

async function governanceItem(directory, readGovernance) {
  let status = 'unknown';
  let reason = '源仓当前提交的治理状态暂不可读';
  if (directory) {
    try {
      const {report} = await readGovernance(directory);
      status = report.blocked ? 'conflict' : report.changes.length ? 'drifted' :
        report.dispatchPaths.length ? 'missing' : 'pass';
      reason = status === 'pass' ? '当前提交符合已核对的文档治理规则' : '当前提交有待核对的文档治理项';
    } catch {
      // Governance is advisory and never prevents local injection.
    }
  }
  const repair = '使用 project governance 预览，文档变更走 PR';
  return planned(entry('document-governance', 'repository', status, reason, {advisory: true, repair}), 'skip', repair);
}

async function projectItems(project, context, source, blocked) {
  const {plugins, settings, run, uninstall, readGovernance} = context;
  const {repository} = project.profile;
  const items = [];
  items.push(...await sessionHookItems({...context, user: false, directory: source.directory, git: gitReader(run), blocked}));
  items.push(await governanceItem(source.directory, readGovernance));
  for (const plugin of injectionPlugins) {
    if (context.authoritative && plugin.id === pretoolFloor) {
      const removed = project.state === 'removed';
      const reason = removed ? '项目已退出' : '受管写角色的平台 Floor';
      items.push(planned(entry(plugin.id, 'repository', removed ? 'disabled' : 'pass', reason), 'skip', reason));
      continue;
    }
    const enabled = plugins.includes(plugin);
    const active = project.state !== 'removed' && enabled;
    const item = entry(plugin.id, 'repository', active ? 'pass' : 'disabled',
      project.state === 'removed' ? '项目已退出' : enabled ? '项目开关已启用' : '项目开关已停用',
      {repair: '运行 injection plan / apply 核对项目开关'});
    items.push(enabled === uninstall && !blocked && !(plugin === gitHooksPlugin && !uninstall && context.gitHookDemand)
      ? planned(item, uninstall ? 'disable' : 'enable', item.reason, () =>
        setInjectionPlugin(settings.filename, repository, plugin, !uninstall))
      : planned(item, 'skip', blocked ?? item.reason));
  }
  // 开关条目在前：同一次 apply 先启用开关，再安装或恢复项目级钩子。
  const now = plugins.includes(gitHooksPlugin);
  const enabled = now === uninstall && !blocked ? !uninstall : now;
  items.push(...await gitHookItems(project, source, {...context, blocked, enabled}));
  return items;
}

async function build({repository, user, run, uninstall, settings, snapshot, readWriters, readGovernance, observe, recovering, leaseId, busyRepositories = []}) {
  const rows = registrations(settings.filename);
  for (const row of rows) {
    if (busyRepositories.includes(repositoryKey(row.project.profile.repository))) row.busy = true;
  }
  const registration = !user && rows.find(({project}) => repositoryKey(project.profile.repository) === repositoryKey(repository));
  const project = registration?.project;
  if (!user && !project) throw new Error('项目尚未登记');
  const source = project && await projectSource(project, run);
  const references = await dependencies(rows, run, readWriters, project, source);
  const blockers = [];
  let blocked;
  if (!observe && project && !projectStates.includes(project.state)) blocked = '需要已验收的项目';
  if (!observe && project?.state === 'paused' && !uninstall) blocked = '项目已暂停，先完成接入验收再补齐本地项';
  if (!observe && project && (uninstall || recovering) && !blocked) {
    blocked = registration.busy ? '仍有在途任务或待发布切片' :
      await writerBlocker(repository, source.directory, readWriters);
  }
  if (blocked) blockers.push({repository, reasons: [blocked]});
  if (!observe && user && uninstall) {
    blockers.push(...references);
    if (blockers.length) blocked = '仍有受管项目依赖共享底座';
  }
  let worktreeBlocked = blocked;
  if (!observe && project && !worktreeBlocked && !uninstall) {
    worktreeBlocked = registration.busy ? '仍有在途任务或待发布切片' :
      await writerBlocker(repository, source.directory, readWriters);
  }
  const trustPath = codexTrustConfigPath(settings.home, settings.env);
  const config = readCodexHookTrust(trustPath, settings);
  const codexTrust = {path: trustPath, config, enabled: codexHooksEnabled(config, source?.directory)};
  const context = {authoritative: registration?.authoritative, gitHookDemand: registration?.gitHookDemand,
    installGitHookDemand: registration?.installGitHookDemand, leaseId, plugins: registration?.plugins, run,
    uninstall, recovering, settings, readGovernance, codexTrust, blocked: worktreeBlocked};
  const items = project ? remoteItems(snapshot).map(item => planned(item, 'skip', item.repair)) : [];
  if (project) items.push(...await projectItems(project, context, source, blocked));
  const sharedReason = includeUserFiles({user, uninstall}) ? blocked : '项目卸载保留共享底座';
  const files = globalFiles(settings, uninstall, sharedReason);
  const launcher = files.find(({item}) => item.id === 'hook-launcher');
  const hookBlocker = !uninstall && ['unknown', 'conflict'].includes(launcher.item.status)
    ? '用户级 Hook 启动器不可用：' + launcher.item.reason : sharedReason;
  const userHookContext = {...context, user: true, blocked: hookBlocker};
  const hooks = await sessionHookItems(userHookContext);
  if (launcher.change === 'remove') {
    const reason = filename => '无法确认此配置已移除对启动器的引用：' + filename;
    const retained = retainedLauncherSource(hooks, trustPath, settings, true);
    if (retained) {
      Object.assign(launcher, planned(launcher.item, 'skip', reason(retained)));
    } else {
      const remove = launcher.apply;
      launcher.apply = async () => {
        // Other tools can modify user files while the planned handlers are being removed.
        const actual = await sessionHookItems(userHookContext);
        const source = retainedLauncherSource(actual, trustPath, settings, false);
        if (source) throw new Error(reason(source));
        return remove();
      };
    }
  }
  // Publish the launcher before the commands that call it; uninstall in reverse order.
  items.push(...(uninstall ? [...hooks, ...files] : [...files, ...hooks]));
  const uninstallBlocker = uninstall && items.find(step => step.positionBlocker)?.positionBlocker;
  if (uninstallBlocker) {
    for (const step of items) {
      if (!step.apply) continue;
      step.positionBlocker = uninstallBlocker;
      step.apply = undefined;
    }
  }
  return {scope: user ? 'user' : 'project',
    ...(project && {repository: project.profile.repository, registration: project.onboardPlan}),
    keepProjectGitHooksDisabled: registration?.authoritative && registration.gitHookDemand &&
      !registration.plugins.includes(gitHooksPlugin),
    items, blockers, references};
}

const presentStep = ({item, change, reason}) => ({...item, change, skipReason: change === 'skip' ? reason : undefined});

function present(plan, action, uninstall) {
  const report = {
    scope: plan.scope,
    ...(plan.repository && {repository: plan.repository}),
    sharedDependencies: {count: plan.references.length, projects: plan.references},
    ...((action !== 'status') && {intent: uninstall ? 'uninstall' : 'install', blockers: plan.blockers}),
    items: plan.items.map(step => ({
      ...(action === 'status' ? step.item : presentStep(step)), ...step.health,
      ...(action !== 'status' && step.positionBlocker && {change: 'skip', skipReason: step.positionBlocker}),
    })),
  };
  if (action !== 'status') {
    // Hash local changes independently of read-only health observations.
    const local = plan.items.filter(({item}) => item.scope !== 'remote' &&
      item.id !== 'document-governance' && item.id !== 'user-codex-hook-trust').map(presentStep);
    report.planId = createHash('sha256').update(JSON.stringify([
      report.scope, report.repository, plan.registration, report.intent, report.blockers, local,
    ])).digest('hex');
  }
  return report;
}

function recoveryVerified(plan, report, results, readback, user) {
  if (report.expired || report.blockers.length || results.some(row => row.status === 'failed')) return false;
  // Repository recovery always checks the old Git lock. Without demand it can finish
  // removal, or verify the installation retained for a different project.
  const git = results.find(row => row.id === 'git-hooks');
  if (!user && git?.status !== 'applied' &&
      !(git?.change === 'remove' && git.status === 'retained' && !git.blockers.length)) return false;
  // User trust and remote CI are observations outside the installer's control.
  const applied = new Set(results.map(row => row.id));
  const required = readback.items.filter(item => applied.has(item.id) || (user
    ? item.scope === 'user' && item.id !== 'user-codex-hook-trust'
    : item.id === 'git-hooks' || pluginIds.includes(item.id)));
  const installedForContainer = plan.keepProjectGitHooksDisabled && git?.change === 'install' && git.status === 'applied';
  return required.every(item => (item.configurationStatus ?? item.status) === 'pass' ||
    (item.status === 'disabled' && (
      (item.id === 'git-hooks' && git?.change === 'remove' && git.status === 'applied') ||
      (item.id === gitHooksPlugin.id && installedForContainer)
    )));
}

/** The status, planning and mutation paths project the same inventory. */
export async function projectInjection(action, {
  repository, user = false, uninstall = false, recoverStaleLease = false, planId, filename, snapshot, run = command, home,
  root = controlRoot, env = process.env, health = projectHealth, readWriters = listActiveWriters, readGovernance = readLocalDocumentGovernance,
} = {}) {
  if (!['status', 'plan', 'apply'].includes(action) || Boolean(repository) === user ||
      action === 'status' && uninstall) throw new Error('请选择一个注入操作和作用域');
  if (recoverStaleLease && (action !== 'apply' || uninstall || recoverStaleLease !== true)) {
    throw new Error('显式恢复需要使用 injection apply 安装');
  }
  if (planId !== undefined && (action !== 'apply' || typeof planId !== 'string' || !/^[a-f0-9]{64}$/.test(planId))) {
    throw new Error('请提供要确认的完整注入计划 ID');
  }
  filename ??= await projectStorePath();
  const settings = {home, controlRoot: path.resolve(root), filename, env};
  const exists = existsSync(filename);
  if (!user && !exists) throw new Error('项目尚未登记');
  const context = {repository, user, run, uninstall, settings, snapshot, readWriters, readGovernance};
  async function loadSnapshot() {
    if (user || snapshot) return;
    const project = withStore(filename, true, store => store.get(repository));
    if (!project) throw new Error('项目尚未登记');
    if (project.state !== 'removed') context.snapshot = await health(project);
  }

  if (action !== 'apply') {
    await loadSnapshot();
    return present(await build({...context, observe: action === 'status'}), action, uninstall);
  }

  const store = openProjectStore(filename);
  try {
    const lease = await acquireLease(store, {repository, intent: uninstall ? 'uninstall' : 'install', recoverStaleLease});
    let needsRecovery = lease.recovering;
    try {
      await loadSnapshot();
      const plan = await build({...context, leaseId: lease.leaseId, recovering: lease.recovering, busyRepositories: lease.busyRepositories});
      const report = present(plan, 'apply', uninstall);
      const results = [];
      if (planId !== undefined && report.planId !== planId) report.expired = true;
      else if (lease.leaseId && !plan.blockers.length) {
        for (const item of plan.items) {
          if (!item.apply) continue;
          const result = {id: item.item.id, scope: item.item.scope, change: item.change};
          if (uninstall) needsRecovery = true;
          try {
            const after = await item.apply();
            if (after?.positionBlocker) {
              results.push({...result, status: 'failed', reason: after.positionBlocker});
              if (uninstall) break;
              continue;
            }
            if ((!after?.changed && ['conflict', 'unknown'].includes(after?.status)) ||
                (after?.change === 'none' && after?.status === 'drifted')) throw new Error(after.reason);
            results.push(after?.status === 'retained' ? {...result, status: 'retained', demanders: after.demanders, blockers: after.blockers} : {...result, status: 'applied'});
          } catch (error) {
            results.push({...result, status: 'failed', reason: error.message});
            if (uninstall) break;
          }
        }
      }
      const readback = present(await build({...context, uninstall: false, observe: true}), 'status', false);
      if (lease.recovering && !recoveryVerified(plan, report, results, readback, user)) {
        throw Object.assign(new Error('uninstall-recovery-required: 安装回读未通过'), {reason: 'uninstall-recovery-required'});
      }
      needsRecovery = uninstall && needsRecovery && results.some(row => row.status === 'failed');
      return {...report, results, readback, ...(needsRecovery && {reason: 'uninstall-recovery-required'})};
    } finally {
      if (needsRecovery) store.requireInjectionRecovery(lease.leaseId);
      else if (lease.leaseId) store.releaseInjectionLease(lease.leaseId);
    }
  } finally { store.close(); }
}
