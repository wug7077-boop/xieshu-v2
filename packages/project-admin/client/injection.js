const q = (id) => document.getElementById(id);
const statuses = {
  pass: ['就绪', 'pass'],
  missing: ['缺失', 'warn'],
  drifted: ['已漂移', 'warn'],
  conflict: ['冲突', 'fail'],
  disabled: ['已停用', 'neutral'],
  unknown: ['待核实', 'warn'],
};
const hookStatuses = {
  trusted: statuses.pass,
  untrusted: ['待信任', 'warn'],
  modified: ['待重新信任', 'warn'],
  disabled: statuses.disabled,
  unknown: statuses.unknown,
};

export function hookRuntimeDetail({configurationStatus, runtimeStatus}) {
  if (!configurationStatus || configurationStatus === 'pass') return;
  return runtimeStatus === 'trusted' ? '已信任' : hookStatuses[runtimeStatus]?.[0];
}
const changes = { enable: '启用', disable: '停用', install: '安装', update: '更新', remove: '移除', skip: '跳过' };
const labels = {
  'git-hooks': '项目级 Git 钩子',
  'requirement-clarification': '需求澄清',
  'project-git-hooks': '项目级 Git 钩子开关',
  'agent-stop-guard': 'Agent 交卷自检开关',
  'agent-pretool-guard': '工具执行前护栏开关',
  'document-governance': '文档治理',
  onboarding: '项目接入',
  'github-access': 'GitHub 访问',
  ci: '项目 CI',
  'dependency-ci': '项目依赖',
  cli: '全局 xieshu 命令',
  'hook-launcher': '用户级 Hook 启动器',
  'user-codex-hook-trust': 'Codex 用户级 Hook 授权',
};
const protectionSwitches = ['requirement-clarification', 'project-git-hooks', 'agent-stop-guard', 'agent-pretool-guard'];
const agentNames = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const communicationEvents = {
  preinvocation: '调用前',
  pretooluse: '工具调用前',
  sessionstart: '会话开始',
  userpromptsubmit: '提交用户提示词',
  stop: '停止响应',
  sessionend: '会话结束',
  stopfailure: '停止失败',
  interrupt: '中断',
};
export const reasons = {
  'not-installed': '尚未安装',
  'externally-managed': '由 Magpie 分发，内容一致，仅核对',
  'managed-file-differs': '托管文件内容或权限有变化',
  'unmanaged-file': '目标位置已有非托管文件或链接',
  'other-entry-with-same-name': '其他位置已有同名入口',
  'unmanaged-skill-directory': 'Skill 目录已有非托管内容',
  'parent-not-directory': '上级路径不是普通目录',
  'parent-symlink': '上级目录为符号链接，协枢不会沿链接写入',
  'launcher-directory-not-on-path': '启动器目录尚未加入 PATH',
  installed: '已安装',
};
const explain = (reason) => reasons[reason] ?? reason;
const projectTarget = (repository) => ({ scope: 'project', repository });
const sharedTarget = { scope: 'user' };
const isShared = (item) => item.scope === 'user';
const isRemote = (item) => item.scope === 'remote' || item.id === 'document-governance';
const needsAttention = (item) => !isRemote(item) && !item.advisory && item.status !== 'pass';
const referenceCount = ({ count }) => count + ' 个受管项目引用';

export function itemLabel(item) {
  const hook = /^(user-)?(clarification|stop|pretool)-hook-(claude|codex|antigravity)$/.exec(item.id);
  if (hook) {
    const [, user, kind, agent] = hook;
    const name = {clarification: '澄清 Hook', stop: ' Stop Hook', pretool: ' PreToolUse 护栏'}[kind];
    return (user ? '' : '仓级兼容 · ') + agentNames[agent] + name;
  }
  const communication = /^user-communication-hook-(claude|codex|antigravity)-([a-z]+)$/.exec(item.id);
  if (communication) {
    const [, agent, event] = communication;
    return agentNames[agent] + ' 任务通信 · ' + (communicationEvents[event] ?? item.event ?? event);
  }
  const skill = /^(governance-)?skill-(claude|codex|antigravity)$/.exec(item.id);
  if (skill) return agentNames[skill[2]] + (skill[1] ? ' xieshu-governance Skill' : ' xieshu-flow Skill');
  return labels[item.id] ?? item.id;
}

function healthLabel(items) {
  const notices = items.filter(needsAttention);
  if (notices.some(item => item.status === 'conflict')) return ['注入存在冲突', 'fail'];
  if (protectionSwitches.every(id => items.some(item => item.id === id && item.status === 'disabled')))
    return ['项目防护开关已停用', 'neutral'];
  const gaps = notices.filter(item => item.status !== 'unknown').length;
  if (gaps) return ['注入待补齐（' + gaps + ' 项）', 'warn'];
  if (notices.length) return ['注入有待核实项', 'warn'];
  return [items.some(item => item.runtimeStatus === 'unknown') ? '注入配置完整' : '注入完整', 'pass'];
}

export function injectionPanel({ request, add, badge, onChange }) {
  const card = q('injection-card');
  const dialog = q('injection-dialog');
  const dialogTitle = q('injection-dialog-title');
  const dialogStatus = q('injection-dialog-status');
  const content = q('injection-dialog-content');
  const actions = q('injection-dialog-actions');
  const close = q('close-injection');
  const refresh = q('refresh-injection');
  const install = q('install-injection');
  const uninstall = q('uninstall-injection');
  const reports = new Map();
  let repository;
  let shared;
  let sequence = 0;
  let scanVersion = 0;
  let view;

  const stopPanel = q('stop-guard-panel');
  const stopTree = q('stop-guard-tree');
  const stopReport = q('stop-guard-report');
  let stopRevision = 0;

  async function readStopGuard(reloadTrees) {
    const revision = ++stopRevision;
    const target = {action: 'stop-guard', repository};
    const selected = stopTree.value;
    if (!repository || !stopPanel.open) return;
    stopReport.textContent = '正在核对…';
    try {
      if (reloadTrees) {
        stopTree.disabled = true;
        const trees = await request(target);
        if (revision !== stopRevision) return;
        stopTree.replaceChildren(new Option(trees.length ? '请选择工作树' : '暂无本地工作树', ''),
          ...trees.map(tree => new Option(tree.name || tree.branch, tree.identity)));
        stopTree.value = trees.some(tree => tree.identity === selected) ? selected : '';
        stopTree.disabled = !trees.length;
      }
      if (!stopTree.value) {
        stopReport.textContent = '';
        return;
      }
      const report = await request({...target, identity: stopTree.value});
      if (revision !== stopRevision) return;
      const row = report.gates['agent-stop-guard'] ?? report;
      stopReport.textContent = [row.statusLabel, row.detail, row.observedAt ?? report.generatedAt].filter(Boolean).join(' · ');
    } catch (error) {
      if (revision === stopRevision) stopReport.textContent = '读取失败 · ' + error.message;
    }
  }
  stopPanel.ontoggle = () => void readStopGuard(true);
  stopTree.onchange = () => void readStopGuard(false);
  q('refresh-stop-guard').onclick = () => void readStopGuard(true);

  function items(list, entries, plan = false) {
    list.replaceChildren();
    for (const item of entries) {
      const row = add(list, 'li', '', 'injection-item');
      Object.assign(row.dataset, { item: item.id, scope: item.scope, status: item.status });
      const description = add(row, 'div');
      add(description, 'strong', itemLabel(item));
      if (item.reason) add(description, 'p', explain(item.reason));
      if (plan) add(description, 'p', item.change === 'skip'
        ? '跳过 · ' + explain(item.skipReason)
        : changes[item.change] ?? item.change);
      if (item.key) add(description, 'code', item.key, 'check-meta');
      if (item.path) add(description, 'code', item.path, 'check-meta');
      if (item.runtimePath) add(description, 'p', 'Codex 加载路径 · ' + item.runtimePath, 'check-meta');
      if (item.conflictPath && item.conflictPath !== item.path)
        add(description, 'code', item.conflictPath, 'check-meta');
      if (item.repair && item.status !== 'pass') add(description, 'p', '处理建议 · ' + item.repair);
      const detail = hookRuntimeDetail(item);
      if (detail) add(description, 'p', 'Codex 运行时 · ' + detail, 'check-meta');
      const status = item.configurationStatus === 'disabled' ? ['配置停用', 'neutral'] :
        item.configurationStatus === 'pass' ? hookStatuses[item.runtimeStatus] : null;
      badge(add(row, 'span'), status ?? statuses[item.status] ?? statuses.unknown);
    }
  }

  function projectItems(snapshot) {
    return snapshot.items.filter(item => !isShared(item) && !isRemote(item));
  }

  function sharedItems(snapshot) {
    // The same user Hook can have different effective features.hooks settings in each project.
    const projectHooks = new Map(snapshot.items.filter(item => isShared(item) && item.id.includes('-hook-codex'))
      .map(item => [item.id, item]));
    return shared.items.map(item => projectHooks.get(item.id) ?? item);
  }

  function projectHealth(repo) {
    const record = reports.get(repo);
    if (record?.error) return ['注入检查失败', 'warn'];
    if (!record?.snapshot) return ['读取注入状态…', 'neutral'];
    return healthLabel([...projectItems(record.snapshot), ...sharedItems(record.snapshot)]);
  }

  function paintProject() {
    card.hidden = !repository;
    const snapshot = reports.get(repository)?.snapshot;
    const governance = snapshot?.items.filter(item => item.id === 'document-governance') ?? [];
    const governanceList = q('document-governance-status');
    governanceList.hidden = !governance.length;
    items(governanceList, governance);
    if (!repository) return;
    const record = reports.get(repository);
    refresh.disabled = Boolean(record?.loading);
    install.disabled = uninstall.disabled = !snapshot || Boolean(record.loading);
    badge(q('injection-state'), projectHealth(repository));
    q('injection-notice').textContent = record?.error ?? (record?.loading ? '正在读取注入状态…' : '');
    q('injection-notice').dataset.state = record?.error ? 'error' : '';
    q('injection-groups').hidden = !snapshot;
    if (!snapshot) return;
    const local = projectItems(snapshot);
    const sharedAlerts = sharedItems(snapshot).filter(needsAttention);
    q('local-injection-summary').textContent = local.length + ' 项';
    q('shared-injection-alerts').hidden = !sharedAlerts.length;
    items(q('local-injection-items'), local);
    items(q('shared-injection-items'), sharedAlerts);
  }

  function observe(snapshot, revision = ++sequence, refreshOthers = !snapshot.repository) {
    if (snapshot.repository) reports.set(snapshot.repository, { snapshot, revision });
    if (!shared || revision >= shared.revision) {
      shared = { items: snapshot.items.filter(isShared), dependencies: snapshot.sharedDependencies, revision };
    }
    onChange();
    if (refreshOthers) void refreshCachedProjects(snapshot.repository, revision);
  }

  async function refreshCachedProjects(except, revision) {
    for (const [repo, record] of reports) {
      if (repo !== except && record.revision < revision) await readProject(repo, true);
    }
  }

  async function readProject(repo, refresh = false) {
    const previous = reports.get(repo);
    if (previous?.loading && !refresh) return;
    const pending = { snapshot: previous?.snapshot, loading: true, revision: ++sequence };
    reports.set(repo, pending);
    if (repo === repository) paintProject();
    try {
      const snapshot = await request({ action: 'injection-status', ...projectTarget(repo) });
      if (reports.get(repo) === pending) observe(snapshot, pending.revision);
    } catch (error) {
      if (reports.get(repo) !== pending) return;
      reports.set(repo, { error: error.message, revision: pending.revision });
      onChange();
    }
  }

  async function scan(repositories, preferred) {
    const version = ++scanVersion;
    const started = sequence;
    const ordered = repositories.includes(preferred)
      ? [preferred, ...repositories.filter(repo => repo !== preferred)]
      : repositories;
    for (const repo of ordered) {
      if (scanVersion !== version) return;
      if (reports.get(repo)?.revision > started) continue;
      await readProject(repo);
    }
  }

  function setNotice(message, error = false) {
    dialogStatus.textContent = message;
    dialogStatus.dataset.state = error ? 'error' : '';
  }

  function button(text, handler, primary = false) {
    const control = add(actions, 'button', text, 'btn' + (primary ? ' primary' : ''));
    control.type = 'button';
    control.onclick = handler;
    return control;
  }

  function openView(title, target) {
    view = { target };
    close.disabled = false;
    dialogTitle.textContent = title;
    q('injection-target').textContent = target.repository ?? '作用域 · 本机用户级共享底座';
    content.replaceChildren();
    actions.replaceChildren();
    setNotice('');
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    dialogTitle.focus();
    return view;
  }

  const current = (pending) => dialog.open && view === pending;
  const closeView = () => {
    if (view?.applying) return;
    view = undefined;
    dialog.close();
  };
  close.onclick = closeView;
  dialog.oncancel = (event) => {
    if (view?.applying) event.preventDefault();
    else view = undefined;
  };

  function dependencies(parent, projects) {
    const list = add(parent, 'ul', '', 'injection-dependencies');
    for (const dependency of projects)
      add(list, 'li', [dependency.repository, ...dependency.reasons].filter(Boolean).join(' · '));
  }

  async function showShared() {
    const pending = openView('本机共享底座', sharedTarget);
    const revision = ++sequence;
    setNotice('正在读取底座和共享引用…');
    const reload = button('刷新检查', showShared);
    reload.disabled = true;
    try {
      const snapshot = await request({ action: 'injection-status', ...sharedTarget });
      if (!current(pending)) return;
      observe(snapshot, revision);
      setNotice(referenceCount(snapshot.sharedDependencies));
      if (snapshot.sharedDependencies.count) dependencies(content, snapshot.sharedDependencies.projects);
      items(add(content, 'ul', '', 'health injection-items'), snapshot.items);
      button('预览卸载底座', () => void preview(sharedTarget, 'uninstall'));
      button('预览注入底座', () => void preview(sharedTarget, 'install'), true);
    } catch (error) {
      if (current(pending)) setNotice(error.message, true);
    } finally {
      reload.disabled = false;
    }
  }

  function groupedItems(parent, entries) {
    for (const [heading, filter] of [
      ['本项目本地防护', item => !isShared(item) && !isRemote(item)],
      ['本机用户级共享底座', isShared],
      ['接入、CI 与文档治理', isRemote],
    ]) {
      const group = entries.filter(filter);
      if (!group.length) continue;
      add(parent, 'h4', heading);
      items(add(parent, 'ul', '', 'health injection-items'), group, true);
    }
  }

  function backToShared(target) {
    if (target.scope === 'user') button('返回共享底座', showShared);
  }

  async function preview(target, mode) {
    if (target.repository && target.repository !== repository) return;
    const removing = mode === 'uninstall';
    const sharedScope = target.scope === 'user';
    const operation = sharedScope ? (removing ? '卸载底座' : '注入底座') : (removing ? '卸载项目防护' : '项目注入');
    const pending = openView(operation + '预览', target);
    setNotice('正在生成预览…');
    backToShared(target);
    try {
      const report = await request({ action: 'injection-plan', mode, ...target });
      if (!current(pending)) return;
      const proposed = report.items.filter(item => item.change !== 'skip');
      const conflicts = report.items.filter(item => item.change === 'skip' && item.status === 'conflict');
      const skipped = report.items.filter(item => item.change === 'skip' && item.status !== 'conflict');
      const blocked = report.blockers.length > 0;
      setNotice(blocked ? '当前计划无法执行。' : proposed.length ? proposed.length + ' 项拟变更。' : '没有需要变更的项目。', blocked);
      if (blocked) dependencies(content, report.blockers);
      add(content, 'p', referenceCount(report.sharedDependencies)
        + (!sharedScope && removing ? '。项目卸载保留共享底座。' : '。'), 'subtle');
      groupedItems(content, proposed);
      if (conflicts.length) {
        add(content, 'h3', '冲突（' + conflicts.length + ' 项）');
        groupedItems(content, conflicts);
      }
      if (skipped.length) {
        const details = add(content, 'details');
        add(details, 'summary', '跳过项（' + skipped.length + ' 项）');
        groupedItems(details, skipped);
      }
      const args = (sharedScope ? '--user' : target.repository) + (removing ? ' --uninstall' : '');
      add(content, 'h3', '等价 CLI');
      add(content, 'pre', 'npm run --silent project -- injection plan ' + args + '\n'
        + 'npm run --silent project -- injection apply ' + args + ' --plan-id ' + report.planId, 'command');
      if (blocked) button('重新预览', () => void preview(target, mode));
      else button('确认' + operation, () => void applyPlan(pending, mode, report.planId), true);
    } catch (error) {
      if (!current(pending)) return;
      setNotice('预览失败 · ' + error.message, true);
      button('重新预览', () => void preview(target, mode));
    }
  }

  async function applyPlan(pending, mode, planId) {
    const { target } = pending;
    if (!current(pending) || pending.applying || (target.repository && target.repository !== repository)) return;
    pending.applying = true;
    close.disabled = true;
    actions.replaceChildren();
    setNotice('正在执行已确认的计划…');
    pending.receipt = true;
    try {
      const report = await request({ action: 'injection-apply', ...target, mode, planId, confirmed: true });
      dialogTitle.textContent = '注入操作回执';
      content.replaceChildren();
      const failed = report.results.filter(item => item.status === 'failed').length;
      const rejected = report.expired || report.blockers.length > 0;
      if (rejected) {
        setNotice(report.expired ? '预览已过期，未执行。请重新预览。' : '控制端已拒绝，未执行。', true);
        dependencies(content, report.blockers);
      } else {
        const applied = report.results.length - failed;
        setNotice(report.results.length
          ? '已执行 ' + applied + ' 项' + (failed ? '，失败 ' + failed + ' 项。' : '。')
          : '无需变更。', Boolean(failed));
        const list = add(content, 'ul', '', 'health injection-items');
        for (const result of report.results) {
          const item = report.items.find(candidate => candidate.id === result.id);
          const row = add(list, 'li', '', 'injection-item');
          const description = add(row, 'div');
          add(description, 'strong', changes[result.change] + ' · ' + itemLabel(item ?? result));
          if (result.reason) add(description, 'p', explain(result.reason));
          badge(add(row, 'span'), result.status === 'failed' ? ['失败', 'fail'] : ['已执行', 'pass']);
        }
      }
      observe(report.readback, ++sequence, true);
      if (!target.repository || target.repository === repository) void readStopGuard(true);
      add(content, 'p', '回读 · ' + referenceCount(report.readback.sharedDependencies), 'subtle');
      if (target.repository) add(content, 'p', projectHealth(target.repository)[0], 'subtle');
      else {
        const details = add(content, 'details');
        add(details, 'summary', '共享底座回读');
        items(add(details, 'ul', '', 'health injection-items'), report.readback.items);
      }
      if ((rejected || failed) && (!target.repository || target.repository === repository))
        button('重新预览', () => void preview(target, mode));
    } catch (error) {
      dialogTitle.textContent = '注入操作回执';
      content.replaceChildren();
      setNotice('未取得执行回执 · ' + error.message, true);
      if (target.repository) await readProject(target.repository);
      else {
        const revision = ++sequence;
        try {
          const snapshot = await request({ action: 'injection-status', ...sharedTarget });
          observe(snapshot, revision);
          add(content, 'p', '回读 · ' + referenceCount(snapshot.sharedDependencies), 'subtle');
        } catch (readError) {
          add(content, 'p', '回读失败 · ' + readError.message, 'subtle');
        }
      }
      if (!target.repository || target.repository === repository)
        button('重新预览', () => void preview(target, mode));
    } finally {
      pending.applying = false;
      close.disabled = false;
      backToShared(target);
      button('关闭', closeView);
      dialog.scrollTop = 0;
      dialogTitle.focus();
    }
  }

  q('shared-injection').onclick = showShared;
  refresh.onclick = () => void readProject(repository);
  install.onclick = () => void preview(projectTarget(repository), 'install');
  uninstall.onclick = () => void preview(projectTarget(repository), 'uninstall');

  return {
    scan,
    observe,
    attention(repo) {
      const [label, tone] = projectHealth(repo);
      return ['warn', 'fail'].includes(tone) || label === '项目防护开关已停用' ? label : '';
    },
    render(repo) {
      if (repository !== repo) {
        repository = repo;
        stopTree.replaceChildren();
        stopReport.textContent = '';
        void readStopGuard(true);
      }
      if (view?.target.repository && view.target.repository !== repo && !view.receipt) closeView();
      if (repo && !reports.has(repo)) void readProject(repo);
      else paintProject();
    },
  };
}
