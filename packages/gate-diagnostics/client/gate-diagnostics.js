const el = id => document.getElementById(id);
const statusText = (vocabulary, key) => vocabulary?.status?.[key] ?? key;
const verdictText = (vocabulary, key) => vocabulary?.verdict?.[key] ?? key;
const outcomeText = (vocabulary, key) => vocabulary?.outcome?.[key] ?? key;
const expectedText = (vocabulary, key) => vocabulary?.expected?.[key] ?? key;
const ruleStates = {enabled: '已启用', disabled: '已禁用', uninstalled: '未安装', invalid: '配置失效', unavailable: '不可用'};

async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `请求失败 ${response.status}`);
  return result;
}

let catalog;
let selectionRevision = 0;
let treeRevision = 0;
const gateName = id => catalog?.gates.find(gate => gate.id === id)?.name ?? id;

function renderCatalog() {
  el('catalog-note').textContent = catalog.note;
  el('catalog').replaceChildren();
  for (const [key, label] of Object.entries(catalog.timings)) {
    const section = document.createElement('section');
    section.className = 'timing';
    const title = document.createElement('h3');
    title.textContent = label;
    section.append(title);
    const gates = catalog.gates.filter(item => item.timings.some(use => use.at === key))
      .sort((a, b) => Number(b.status === 'ready') - Number(a.status === 'ready'));
    if (!gates.length) {
      const empty = document.createElement('p');
      empty.textContent = '待接入 · 这个阶段暂无可用的诊断。';
      section.append(empty);
    }
    for (const gate of gates) {
      const use = gate.timings.find(item => item.at === key);
      const card = document.createElement('article');
      card.className = 'gate-card';
      const heading = document.createElement('h4');
      heading.textContent = gate.name;
      const badge = document.createElement('span');
      badge.className = 'status status-' + gate.status;
      badge.textContent = catalog.vocabulary.catalog[gate.status] ?? gate.status;
      heading.append(badge);
      const facts = [
        ['作用', gate.purpose],
        ['执行时机', use.label],
        ['命中后果', use.effect],
        ['配置与记录落点', use.records],
        ['诊断能力', [gate.capabilities.health && '真实健康', gate.capabilities.smoke && '隔离冒烟'].filter(Boolean).join(' · ') || '待接入'],
      ];
      const list = document.createElement('dl');
      for (const [name, value] of facts) {
        const dt = document.createElement('dt');
        dt.textContent = name;
        const dd = document.createElement('dd');
        dd.textContent = value || gate.reason || '暂无证据';
        list.append(dt, dd);
      }
      card.append(heading, list);
      section.append(card);
    }
    el('catalog').append(section);
  }
  for (const gate of catalog.gates.filter(item => !item.timings.length)) {
    const failure = document.createElement('p');
    failure.textContent = gate.name + ' · 不可用 · ' + gate.reason;
    el('catalog').append(failure);
  }
  el('smoke-gate').replaceChildren(new Option('全部支持的门禁', ''),
    ...catalog.gates.filter(gate => gate.capabilities.smoke).map(gate => new Option(gate.name, gate.id)));
}

function renderReport(node, report) {
  const lines = [];
  if (!Object.hasOwn(report, 'verdict')) {
    // 真实项目健康：安装状态与真实执行证据分开呈现，并注明读取时间与范围。
    lines.push([report.repository, report.worktree].filter(Boolean).join(' · '),
      report.generatedAt ?? '时间未知', report.scope ?? report.note ?? '',
      `总状态：${statusText(catalog?.vocabulary, report.status)}${report.detail ? '：' + report.detail : ''}`);
    for (const [id, row] of Object.entries(report.gates)) {
      lines.push(`\n${gateName(id)}：${statusText(catalog?.vocabulary, row.status)}${row.inactive ? '（按当前配置关闭，不计入总状态）' : ''}（${row.observedAt ?? '时间未知'}）— ${row.detail ?? ''}`);
      for (const [stage, status] of Object.entries(row.stages ?? {})) {
        lines.push(`${catalog.timings[stage] ?? stage} · ${statusText(catalog.vocabulary, status)}`);
      }
      const evidence = row.evidence;
      if (!evidence) continue;
      if (evidence.hooks && evidence.binding) {
        for (const [scope, installation] of Object.entries(evidence.hooks)) {
          for (const [agent, hook] of Object.entries(installation.agents ?? {})) {
            lines.push([scope === 'user' ? '用户级' : '仓级', agent, hook.reason, hook.configPath].join(' · '));
          }
        }
        const binding = evidence.binding;
        if (binding?.baseSha) lines.push('建树基准 ' + binding.baseSha);
        continue;
      }
      const {hook, publication} = evidence;
      if (!hook && !publication) {
        lines.push('来源：' + JSON.stringify(evidence, null, 2));
        continue;
      }
      if (hook) {
        lines.push(...[hook.configFile, hook.hooksPath, hook.reason].filter(Boolean));
        // 两条本地规则共用 Hook 路径：各自的意图与实际状态分开列出。
        for (const [rule, state] of Object.entries(hook.rules ?? {})) {
          lines.push(`${rule}：意图 ${ruleStates[state.intended] ?? state.intended} · 实际 ${ruleStates[state.effective] ?? state.effective}`);
        }
      }
      if (evidence.policyVersion) lines.push('工单固定版本 ' + evidence.policyVersion);
      if (publication) {
        lines.push(publication.detail, [publication.workflowId, publication.runId].filter(Boolean).join(' · '));
        for (const event of publication.events ?? []) {
          lines.push([`事件 #${event.eventId}`, event.at, event.outcome === 'blocked' ? '阻断' : '放行',
            event.sha].filter(Boolean).join(' · '));
          for (const violation of event.violations ?? []) lines.push(violation.rule + ' · ' + violation.path);
        }
      }
    }
  } else {
    lines.push(`结论：${verdictText(catalog?.vocabulary, report.verdict)}${report.detail ? '：' + report.detail : ''}`,
      report.generatedAt ?? '时间未知', report.scope ?? '');
    for (const [id, gate] of Object.entries(report.gates ?? {})) {
      lines.push(`\n${gateName(id)}：${verdictText(catalog?.vocabulary, gate.verdict)}`);
      for (const item of gate.cases ?? []) {
        lines.push(`- ${item.case}｜预期 ${expectedText(catalog?.vocabulary, item.expected)}｜实际 ${expectedText(catalog?.vocabulary, item.actual)}｜${outcomeText(catalog?.vocabulary, item.outcome)}｜${item.detail}`);
      }
      if (gate.detail) lines.push(gate.detail);
      if (gate.cleanup) lines.push('清理：' + gate.cleanup);
    }
  }
  node.textContent = lines.join('\n');
}

async function perform(button, output, pending, action, selected = () => true) {
  button.disabled = true;
  output.textContent = pending;
  try {
    const report = await action();
    if (selected()) renderReport(output, report);
  }
  catch (error) { if (selected()) output.textContent = error.message; }
  finally { button.disabled = false; }
}

async function loadWorktrees() {
  const revision = ++treeRevision;
  const repository = el('project').value;
  el('worktree').replaceChildren(new Option(repository ? '正在读取工作树…' : '请先选择项目', ''));
  if (!repository) {
    return;
  }
  const worktrees = await request('api/worktrees?repository=' + encodeURIComponent(repository));
  if (revision !== treeRevision) return;
  el('worktree').replaceChildren(new Option('请选择工作树', ''),
    ...worktrees.map(tree => new Option(`${tree.name} · ${tree.branch}`, tree.identity)));
}

async function run() {
  catalog = await request('api/catalog');
  renderCatalog();
  el('mode').textContent = `${catalog.gates.length} 个 provider · ${catalog.gates.filter(gate => gate.status === 'ready').length} 个可诊断`;
  el('project').addEventListener('change', () => {
    const revision = ++selectionRevision;
    el('health').textContent = '请选择工作树后核对健康。';
    loadWorktrees().catch(error => { if (revision === selectionRevision) el('health').textContent = error.message; });
  });
  el('worktree').addEventListener('change', () => {
    selectionRevision++;
    el('health').textContent = '可核对所选工作树。';
  });
  el('check-health').addEventListener('click', () => {
    if (!el('project').value || !el('worktree').value) {
      el('health').textContent = '请先选择登记项目与工作树。';
      return;
    }
    const revision = selectionRevision;
    perform(el('check-health'), el('health'), '正在只读核对登记、工作树与执行证据…', () => request('api/health', {
      repository: el('project').value, identity: el('worktree').value,
    }), () => revision === selectionRevision);
  });
  el('run-smoke').addEventListener('click', () => {
    const id = el('smoke-gate').value;
    perform(el('run-smoke'), el('smoke'), '执行中：仅操作隔离夹具…', () => request('api/smoke', id ? {id} : {}));
  });
  try {
    const projects = await request('api/projects');
    el('project').replaceChildren(new Option(projects.length ? '请选择项目' : '暂无已登记项目', ''),
      ...projects.map(row => new Option(`${row.repository}（${row.state}）`, row.repository)));
  } catch (error) {
    el('health').textContent = error.message;
  }
}

run().catch(error => { el('mode').textContent = '加载失败'; el('catalog').textContent = error.message; });
