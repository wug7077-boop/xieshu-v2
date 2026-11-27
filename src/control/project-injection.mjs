import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../agents/native-orca.mjs';
import { listActiveWriters } from '../agents/writer-claims.mjs';
import { FLOW_PLUGIN_CATALOG } from './flow-plugins.mjs';
import { worktreeGit } from './gate-health.mjs';
import { readLocalDocumentGovernance } from './document-governance.mjs';
import { applyGlobalTrigger, globalTriggerItems } from './global-trigger.mjs';
import { manageClarificationHooks, planClarificationHooks } from './clarification-hook.mjs';
import { manageStopGuardHooks, planStopGuardHooks } from './stop-guard-hook.mjs';
import { precommitGate } from './precommit-gate.mjs';
import { projectHealth } from './project-health.mjs';
import { projectPrecommit, projectPrecommitTarget, projectWorktreeConfig } from './project-precommit.mjs';
import { openProjectStore, projectStorePath, repositoryKey } from './project-store.mjs';

const controlRoot = fileURLToPath(new URL('../../', import.meta.url));
const projectStates = ['active', 'paused'];
const pluginIds = ['requirement-clarification', 'worktree-git-hooks', 'agent-stop-guard'];
const injectionPlugins = FLOW_PLUGIN_CATALOG.filter(entry => pluginIds.includes(entry.id));
const gitRules = ['staged-diff', 'block-direct-push'];
const hookTypes = [
  {id: 'clarification-hook', plan: planClarificationHooks, apply: manageClarificationHooks},
  {id: 'stop-hook', plan: planStopGuardHooks, apply: manageStopGuardHooks},
];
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

function remoteItems(snapshot) {
  return [...remoteChecks].map(([name, id]) => {
    const check = snapshot?.checks.find(value => value.name === name);
    const status = check?.injectionStatus ?? {
      pass: 'pass', failed: 'drifted', stale: 'drifted', blocked: 'conflict', unconfigured: 'missing',
    }[check?.status] ?? 'unknown';
    return entry(id, 'remote', status, check?.detail ?? '当前阶段暂无接入或 CI 证据', {
      evidence: check?.evidence,
      repair: '通过项目接入和 GitHub PR 核对配置与 CI',
    });
  });
}

async function projectSource(project, run) {
  if (!projectStates.includes(project.state)) return {status: 'disabled', reason: '项目尚未接入验收或已退出'};
  try {
    const info = await projectWorktreeConfig(project, false, run);
    const configured = await worktreeGit(run)(info.sourceRepo,
      ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {missing: true});
    return {status: info.worktreeConfig ? 'pass' : configured === undefined ? 'missing' : 'disabled',
      reason: info.worktreeConfig ? '已启用 Git 工作树私有配置' : '源仓尚未启用 Git 工作树私有配置',
      directory: info.sourceRepo, enabled: info.worktreeConfig};
  } catch {
    return {status: 'unknown', reason: '无法核对 Orca 源仓或 Git 工作树私有配置'};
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

async function dependencies(store, run, readWriters, currentProject, currentSource) {
  const result = [];
  for (const project of store?.projects() ?? []) {
    const {repository} = project.profile;
    const reasons = [];
    if (store.operations(repository).some(operationHeld)) reasons.push('仍有在途任务或待发布切片');
    if (project.state !== 'removed') {
      const enabled = injectionPlugins.filter(plugin => pluginEnabled(store, repository, plugin));
      if (enabled.length) reasons.push('仍启用 ' + enabled.map(plugin => plugin.id).join(', '));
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

async function sessionHookItems({user, directory, settings, uninstall, blocked, git}) {
  const scope = user ? 'user' : 'repository';
  if (!user && !directory) return hookTypes.map(({id}) => planned(
    entry(id, scope, 'unknown', '源仓不可读，无法核对历史仓级 Hook', {repair: '在 Orca 核对已登记源仓及 Git origin'}),
    'skip', '需要已核实的本地源仓'));
  const mode = uninstall ? 'uninstall' : 'install';
  const common = !user && await git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const usesPortableRegistry = common && path.join(common, 'xieshu-v2', 'projects', 'registry.sqlite') === settings.filename;
  const results = [];
  for (const type of hookTypes) {
    const options = {
      user, homeDir: settings.home, controlRoot: settings.controlRoot,
      statePath: usesPortableRegistry ? undefined : settings.filename, env: settings.env,
    };
    const {agents, mode: hookMode} = type.plan(mode, directory, options);
    for (const [agent, hook] of Object.entries(agents)) {
      const item = entry((user ? 'user-' : '') + type.id + '-' + agent, scope, hook.status, hook.reason, {
        path: hook.configPath, event: hook.event,
        repair: user ? '运行 injection plan / apply --user' : '核对仓级配置，缺失时由用户级 Hook 接管',
        ...(!user && hook.status === 'missing' && {advisory: true}),
      });
      let reason = blocked;
      if (!user && !reason && hook.change !== 'none') {
        const tracked = await git(directory, ['ls-files', '--', path.relative(directory, hook.configPath)]);
        if (tracked) reason = '配置由 Git 跟踪，请经 PR 调整';
        else if (!uninstall && (!hook.installed || hookMode === 'bound-control-root')) {
          reason = '使用用户级 Hook，保留仓内便携配置';
        }
      }
      if (hook.change === 'none' || reason) {
        results.push(planned(item, 'skip', reason ?? hook.reason));
        continue;
      }
      results.push(planned(item, hook.change, hook.reason,
        () => type.apply(mode, directory, {...options, agents: [agent]}).agents[agent]));
    }
  }
  return results;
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

function gitHealth(hook, extension) {
  const rules = Object.values(hook.rules);
  if (hook.installation.conflict) return 'conflict';
  if (!hook.installation.managed) return 'missing';
  if (!extension) return 'disabled';
  if (rules.every(rule => rule.effective === 'enabled') && hook.installation.current) return 'pass';
  if (rules.some(rule => rule.effective === 'unavailable' || rule.effective === 'uninstalled') ||
      !hook.installation.current) return 'drifted';
  return 'disabled';
}

async function gitHookItems(project, source, {store, run, uninstall, blocked}) {
  const unavailable = (reason, repair, advisory = false) => [planned(
    entry('git-hooks', 'worktree', 'unknown', reason, {repair, ...(advisory && {advisory})}), 'skip', repair)];
  if (!source.directory) return unavailable(source.reason, '在 Orca 核对已登记源仓及 Git origin');
  const {repository} = project.profile;
  const readOperation = id => store.operation(repository, id);
  const out = [];
  let list;
  try {
    list = await projectPrecommit(project, 'list', undefined, run);
  } catch {
    return unavailable('无法完整回读 Orca 工作树', '在 Orca 核对源仓的工作树清单');
  }
  for (const row of list.sort((left, right) => left.identity.localeCompare(right.identity))) {
    const key = 'git-hooks:' + row.identity;
    const fields = {identity: row.identity, branch: row.branch, repair: '核对工作树占用与 Git 钩子，再运行 injection plan / apply'};
    try {
      const {options, git} = await projectPrecommitTarget(project, row.identity, run, readOperation);
      const current = await precommitGate('status', {...options, assumeWorktreeConfig: true}, git);
      // 已挂载的工作树以及能从原工单回读策略的树，可以由注入管理。
      // 其他 Orca 树仍由各自的派工入口装配，避免把直接推送阻断加到普通工作树。
      if (!current.installation.managed && !options.policy) {
        if (current.installation.conflict) {
          out.push(planned(entry(key, 'worktree', 'conflict', current.reason, fields), 'skip', current.reason));
        }
        continue;
      }
      const status = gitHealth(current, source.enabled);
      const reason = current.reason ?? {
        pass: '两条 Git 钩子均已启用', missing: '尚未安装受管 Git 钩子',
        disabled: '工作树私有配置或部分规则已停用', drifted: '受管 Git 钩子需要恢复',
      }[status];
      const item = entry(key, 'worktree', status, reason, {
        ...fields, path: current.managedHookFile, configPath: current.configFile, rules: current.rules,
      });
      const safeguard = blocked ?? (status === 'conflict' ? reason : null);
      const change = uninstall ? current.installation.managed && source.enabled && 'remove'
        : status === 'pass' || status === 'conflict' ? null
          : current.installation.managed ? 'update' : 'install';
      const skip = safeguard ?? (uninstall && !source.enabled ? '私有配置尚未启用，保留历史钩子' : reason);
      out.push(change && !safeguard ? planned(item, change, reason, async () => {
        const latest = await projectPrecommitTarget(project, row.identity, run, readOperation);
        const next = await precommitGate('status', latest.options, latest.git);
        if (next.installation?.conflict) throw new Error(next.reason);
        return precommitGate(uninstall ? 'uninstall' : 'enable',
          {...latest.options, ...(!uninstall && {rules: gitRules})}, latest.git);
      }) : planned(item, 'skip', skip));
    } catch (error) {
      const state = error.reason === 'hook-conflict' ? 'conflict' : 'unknown';
      out.push(planned(entry(key, 'worktree', state, error.message, fields), 'skip', error.message));
    }
  }
  return out.length ? out : unavailable('当前没有可核对的受管工作树', '新受管工作树由派工入口挂载', true);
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
  const {store, run, uninstall, readGovernance} = context;
  const {repository} = project.profile;
  const extension = entry('worktree-config', 'repository', source.status, source.reason, {
    path: source.directory, key: 'extensions.worktreeConfig', repair: '核对源仓后运行 injection plan / apply',
  });
  const canEnable = source.directory && !source.enabled && !uninstall && !context.blocked;
  const items = [canEnable
    ? planned(extension, 'enable', source.reason, () => projectWorktreeConfig(project, true, run))
    : planned(extension, 'skip', uninstall ? '保留项目的 Git 工作树私有配置' : context.blocked ?? source.reason)];
  items.push(...await gitHookItems(project, source, context));
  items.push(...await sessionHookItems({...context, user: false, directory: source.directory, git: worktreeGit(run), blocked}));
  items.push(await governanceItem(source.directory, readGovernance));
  for (const plugin of injectionPlugins) {
    const enabled = pluginEnabled(store, repository, plugin);
    const active = project.state !== 'removed' && enabled;
    const item = entry(plugin.id, 'repository', active ? 'pass' : 'disabled',
      project.state === 'removed' ? '项目已退出' : enabled ? '项目开关已启用' : '项目开关已停用',
      {repair: '运行 injection plan / apply 核对项目开关'});
    items.push(enabled === uninstall && !blocked
      ? planned(item, uninstall ? 'disable' : 'enable', item.reason, () =>
        store.putFlowPlugin({id: plugin.id, scope: targetScope(repository), enabled: !uninstall, updatedAt: new Date().toISOString()}))
      : planned(item, 'skip', blocked ?? item.reason));
  }
  return items;
}

async function build({repository, user, store, run, uninstall, settings, snapshot, readWriters, readGovernance, observe}) {
  const project = user ? null : store?.get(repository);
  if (!user && !project) throw new Error('项目尚未登记');
  const source = project && await projectSource(project, run);
  const references = await dependencies(store, run, readWriters, project, source);
  const blockers = [];
  let blocked;
  if (!observe && project && !projectStates.includes(project.state)) blocked = '需要已验收的项目';
  if (!observe && project?.state === 'paused' && !uninstall) blocked = '项目已暂停，先完成接入验收再补齐本地项';
  if (!observe && project && uninstall && !blocked) {
    blocked = store.operations(repository).some(operationHeld) ? '仍有在途任务或待发布切片' :
      await writerBlocker(repository, source.directory, readWriters);
  }
  if (blocked) blockers.push({repository, reasons: [blocked]});
  if (!observe && user && uninstall) {
    blockers.push(...references);
    if (blockers.length) blocked = '仍有受管项目依赖共享底座';
  }
  let worktreeBlocked = blocked;
  if (!observe && project && !worktreeBlocked && !uninstall) {
    worktreeBlocked = store.operations(repository).some(operationHeld) ? '仍有在途任务或待发布切片' :
      await writerBlocker(repository, source.directory, readWriters);
  }
  const context = {store, run, uninstall, settings, readGovernance, blocked: worktreeBlocked};
  const items = project ? remoteItems(snapshot).map(item => planned(item, 'skip', item.repair)) : [];
  if (project) items.push(...await projectItems(project, context, source, blocked));
  const sharedReason = includeUserFiles({user, uninstall}) ? blocked : '项目卸载保留共享底座';
  items.push(...await sessionHookItems({...context, user: true, blocked: sharedReason}));
  items.push(...globalFiles(settings, uninstall, sharedReason));
  return {scope: user ? 'user' : 'project',
    ...(project && {repository: project.profile.repository, registration: project.onboardPlan}),
    items, blockers, references};
}

function present(plan, action, uninstall) {
  const report = {
    scope: plan.scope,
    ...(plan.repository && {repository: plan.repository}),
    sharedDependencies: {count: plan.references.length, projects: plan.references},
    ...((action !== 'status') && {intent: uninstall ? 'uninstall' : 'install', blockers: plan.blockers}),
    items: plan.items.map(({item, change, reason}) => action === 'status' ? item : {...item, change, skipReason: change === 'skip' ? reason : undefined}),
  };
  if (action !== 'status') {
    // Changes to remote checks or PR-only governance do not invalidate a local operation.
    const local = report.items.filter(item => item.scope !== 'remote' && item.id !== 'document-governance');
    report.planId = createHash('sha256').update(JSON.stringify([
      report.scope, report.repository, plan.registration, report.intent, report.blockers, local,
    ])).digest('hex');
  }
  return report;
}

/** The status, planning and mutation paths project the same inventory. */
export async function projectInjection(action, {
  repository, user = false, uninstall = false, planId, filename, snapshot, run = command, home,
  root = controlRoot, env = process.env, health = projectHealth, readWriters = listActiveWriters, readGovernance = readLocalDocumentGovernance,
} = {}) {
  if (!['status', 'plan', 'apply'].includes(action) || Boolean(repository) === user ||
      action === 'status' && uninstall) throw new Error('请选择一个注入操作和作用域');
  if (planId !== undefined && (action !== 'apply' || typeof planId !== 'string' || !/^[a-f0-9]{64}$/.test(planId))) {
    throw new Error('请提供要确认的完整注入计划 ID');
  }
  filename ??= await projectStorePath();
  const settings = {home, controlRoot: path.resolve(root), filename, env};
  const exists = existsSync(filename);
  if (!user && !exists) throw new Error('项目尚未登记');
  if (!user && !snapshot) {
    const read = openProjectStore(filename, {readOnly: true});
    let project;
    try { project = read.get(repository); } finally { read.close(); }
    if (!project) throw new Error('项目尚未登记');
    if (project.state !== 'removed') snapshot = await health(project);
  }

  const store = action === 'apply' || exists ? openProjectStore(filename, {readOnly: action !== 'apply'}) : null;
  const context = {repository, user, store, run, uninstall, settings, snapshot, readWriters, readGovernance};
  try {
    if (action !== 'apply') return present(await build({...context, observe: action === 'status'}), action, uninstall);
    const result = await store.transactionAsync(async () => {
      const plan = await build(context);
      const report = present(plan, 'apply', uninstall);
      const results = [];
      if (planId !== undefined && report.planId !== planId) return {...report, expired: true, results};
      if (!plan.blockers.length) {
        for (const item of plan.items) {
          if (!item.apply) continue;
          try {
            const after = await item.apply();
            if ((!after?.changed && ['conflict', 'unknown'].includes(after?.status)) ||
                (after?.change === 'none' && after?.status === 'drifted')) throw new Error(after.reason);
            results.push({id: item.item.id, scope: item.item.scope, change: item.change, status: 'applied'});
          } catch (error) {
            results.push({id: item.item.id, scope: item.item.scope, change: item.change, status: 'failed', reason: error.message});
          }
        }
      }
      return {...report, results};
    });
    return {...result, readback: present(await build({...context, uninstall: false, observe: true}), 'status', false)};
  } finally { store?.close(); }
}
