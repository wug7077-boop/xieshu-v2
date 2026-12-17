/* CI 全景：多项目 GitHub Actions 观察，轮询实时刷新。 */
'use strict';

const API = {
  overview: '/xieshu/ci/api/overview',
  projects: '/xieshu/ci/api/projects',
};

const state = {
  data: null,
  view: globalThis.workbench?.selected() || 'all',
  interval: 30000,
  timer: null,
  loading: false,
  queued: false,
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function css(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name);
  return (value && value.trim()) || fallback;
}

let themeCache = null;
function theme() {
  if (!themeCache) themeCache = {
    card: css('--card', '#fff'),
    border: css('--border', '#e5e5e4'),
    foreground: css('--foreground', '#171717'),
    muted: css('--muted-foreground', '#71717a'),
  };
  return themeCache;
}

// 只接受 http(s)，其余链接降级为 '#'，避免 javascript: 等协议被点击。
function safeUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '#';
  } catch {
    return '#';
  }
}

let paletteCache = null;
function palette() {
  if (!paletteCache) paletteCache = [
    css('--chart-1', '#2563eb'), css('--chart-2', '#d97706'), css('--chart-3', '#0d9488'),
    css('--chart-4', '#9333ea'), css('--chart-5', '#db2777'),
  ];
  return paletteCache;
}

const COLORS = { muted: '#a1a1aa' };
function colorOf(index) {
  const list = palette();
  return index < list.length ? list[index] : COLORS.muted;
}

// 成功/失败/跳过/进行中之外的结论（如取消）也要在图例和卡片中交代。
function otherCount(w) {
  const counts = w.byConclusion ?? {};
  const known = ['success', 'failure', 'skipped', 'running']
    .reduce((sum, key) => sum + (counts[key] ?? 0), 0);
  return Math.max(0, w.windowSize - known);
}

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function fmtSpan(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false });
}

/* ---------- 项目 chips 与表单 ---------- */

function renderChips(projects) {
  const box = document.getElementById('chips');
  const current = state.view;
  const chips = [
    `<button type="button" class="chip chip-all ${current === 'all' ? 'active' : ''}" data-view="all">全部项目（${projects.length}）</button>`,
    ...projects.map((p) =>
      `<span class="chip ${current === p.repository ? 'active' : ''}" data-repository="${esc(p.repository)}">` +
      `<button type="button" class="chip-open" data-view="${esc(p.repository)}" title="只看此项目">${esc(p.repository)}</button>` +
      (p.registered ? '' : `<button type="button" class="x" data-remove="${esc(p.repository)}" title="从清单移除">×</button>`) +
      `</span>`),
  ];
  box.innerHTML = chips.join('');
  box.querySelectorAll('[data-view]').forEach((el) =>
    el.addEventListener('click', () => { state.view = el.dataset.view; globalThis.workbench?.select(state.view === 'all' ? '' : state.view); renderAll(); }));
  box.querySelectorAll('.x').forEach((el) =>
    el.addEventListener('click', () => removeProject(el.dataset.remove)));
}

async function addProject(form) {
  const repository = form.repository.value.trim();
  const role = form.role.value.trim();
  const button = document.getElementById('add-submit');
  const message = document.getElementById('poll-status');
  button.disabled = true;
  message.textContent = '正在验证 ' + repository + ' …';
  try {
    const response = await fetch(API.projects, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repository, role: role || undefined }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '添加失败');
    form.reset();
    state.view = body.project.repository;
    globalThis.workbench?.select(state.view);
    await load();
  } catch (error) {
    message.textContent = '添加失败：' + error.message;
  } finally {
    button.disabled = false;
  }
}

async function removeProject(repository) {
  if (!confirm('从观察清单移除 ' + repository + '？此操作只改本机清单，不影响仓库。')) return;
  try {
    const response = await fetch(API.projects + '?repo=' + encodeURIComponent(repository), { method: 'DELETE' });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '移除失败');
    if (state.view === repository) { state.view = 'all'; globalThis.workbench?.select(''); }
    await load();
  } catch (error) {
    document.getElementById('poll-status').textContent = '移除失败：' + error.message;
  }
}

/* ---------- 单项目渲染 ---------- */

function repoCard(p) {
  const note = p.description || p.githubDescription || '';
  return `<div class="repo-card card">
    <div class="name mono">${esc(p.repository)}</div>
    ${note ? `<p>${esc(note)}</p>` : ''}
    <div class="nums">
      <div><b>${esc(p.totalRuns)}</b><span>总运行</span></div>
      <div><b>${esc(p.workflowCount)}</b><span>workflow</span></div>
      <div><b>${esc(p.defaultBranch ?? '—')}</b><span>默认分支</span></div>
      <div><b>${fmtTime(p.lastRunAt)}</b><span>最近运行</span></div>
    </div>
  </div>`;
}

function flowSvg(p) {
  const workflows = Array.isArray(p.workflows) ? p.workflows : [];
  if (!workflows.length)
    return '<div class="notice">此仓库没有启用中的 workflow。</div>';
  const nodeW = 196, gap = 34, startX = 236;
  const busY = 96, labelY = 114, h = 124;
  const lastCenter = startX + (workflows.length - 1) * (nodeW + gap) + nodeW / 2;
  // 统一基准画布宽度：各项目触发链的框显示尺寸一致，workflow 多时平滑收窄。
  const width = Math.max(960, lastCenter + nodeW / 2 + 10);
  const markerId = 'arr-' + p.repository.replace(/[^A-Za-z0-9_-]/g, '-');
  const colors = theme();
  const lineColor = colors.muted;
  const parts = [];
  parts.push(`<svg viewBox="0 0 ${width} ${h}" role="img" aria-label="触发链简图">`);
  parts.push(`<defs><marker id="${markerId}" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L8,4 L0,8 Z" fill="context-stroke"/></marker></defs>`);
  // 总线布局：入口接入主干，每个 workflow 一条专属分支，事件标签归属到分支。
  parts.push(`<rect x="12" y="20" width="170" height="56" rx="10" fill="${colors.card}" stroke="${colors.border}"/>`);
  parts.push(`<text x="24" y="42" font-size="12.5" font-weight="700" fill="${colors.foreground}">GitHub 事件</text>`);
  parts.push(`<text x="24" y="60" font-size="10" fill="${lineColor}">按各分支标注的事件分派</text>`);
  parts.push(`<path d="M182,48 C196,48 192,${busY - 16} 206,${busY - 6} L206,${busY}" fill="none" stroke="${lineColor}" stroke-width="1.6"/>`);
  parts.push(`<path d="M206,${busY} H${lastCenter}" fill="none" stroke="${lineColor}" stroke-width="1.6"/>`);
  workflows.forEach((w) => {
    const x = startX + w.colorIndex * (nodeW + gap);
    const y = 16;
    const cx = x + nodeW / 2;
    const color = colorOf(w.colorIndex);
    const events = Array.isArray(w.events) ? w.events : [];
    parts.push(`<rect x="${x}" y="${y}" width="${nodeW}" height="64" rx="10" fill="${colors.card}" stroke="${colors.border}"/>`);
    parts.push(`<rect x="${x + 1.5}" y="${y + 8}" width="4" height="48" rx="2" fill="${color}"/>`);
    parts.push(`<circle cx="${x + 19.5}" cy="${y + 24}" r="3.5" fill="${color}"/>`);
    const name = w.name.length > 18 ? w.name.slice(0, 17) + '…' : w.name;
    // 9px 等宽字体下 40 字符约 172 单位，节点内宽 180，留出右侧余量。
    const path = w.path.length > 40 ? w.path.slice(0, 39) + '…' : w.path;
    parts.push(`<text x="${x + 27}" y="${y + 28}" font-size="11.5" font-weight="700" fill="${colors.foreground}">${esc(name)}</text>`);
    parts.push(`<text x="${x + 16}" y="${y + 47}" font-size="10" fill="${lineColor}">${esc(w.total)} 次运行</text>`);
    parts.push(`<text x="${x + 16}" y="${y + 62}" font-size="9" fill="${lineColor}">${esc(path)}</text>`);
    // workflow_run 的来源是本仓其他 workflow 的完成事件，用虚线区分直接触发。
    const isChained = events.includes('workflow_run') && events.length === 1;
    const dash = isChained ? ' stroke-dasharray="5 4"' : '';
    parts.push(`<path d="M${cx},${busY} V${y + 66}" fill="none" stroke="${lineColor}" stroke-width="1.6"${dash} marker-end="url(#${markerId})"/>`);
    const label = events.length
      ? (events.length > 2 ? events.slice(0, 2).join(' / ') + ' 等' : events.join(' / '))
      : '—';
    parts.push(`<text x="${cx}" y="${labelY}" font-size="9.5" fill="${lineColor}" text-anchor="middle">${esc(label)}</text>`);
  });
  parts.push('</svg>');
  return `<div class="flow-box card">${parts.join('')}<div class="flow-note">分支标注为窗口内实际出现的触发事件（超过 100 次运行的 workflow 只反映最近 100 条）；虚线分支由本仓其他 workflow 完成后的 workflow_run 事件触发。</div></div>`;
}

function barChart(p) {
  const workflows = Array.isArray(p.workflows) ? p.workflows : [];
  if (!workflows.length) return '<div class="notice">此仓库没有启用中的 workflow。</div>';
  const max = Math.max(...workflows.map((w) => w.total), 1);
  const rows = workflows.map((w) => {
    const ok = w.byConclusion.success ?? 0;
    const bad = w.byConclusion.failure ?? 0;
    const skip = w.byConclusion.skipped ?? 0;
    const running = w.byConclusion.running ?? 0;
    const other = otherCount(w);
    const pct = (n) => (n / max * 100).toFixed(2);
    const scope = w.windowExact ? '全量' : `最近 ${w.windowSize} 条窗口`;
    const tip = `${ok} 成功 · ${bad} 失败${skip ? ' · ' + skip + ' 跳过' : ''}${running ? ' · ' + running + ' 进行中' : ''}${other ? ' · ' + other + ' 其他' : ''}（共 ${w.total} 次，${scope}）`;
    // 动态宽度与身份色经 CSSOM 设置（CSP 禁止内联 style 属性）。
    let segs = '';
    if (ok) segs += `<div class="seg" data-pct="${pct(ok)}" data-ok="${w.colorIndex}"></div>`;
    if (bad) segs += `<div class="seg bad" data-pct="${pct(bad)}"></div>`;
    if (skip) segs += `<div class="seg skip" data-pct="${pct(skip)}"></div>`;
    if (running) segs += `<div class="seg run" data-pct="${pct(running)}"></div>`;
    if (other) segs += `<div class="seg other" data-pct="${pct(other)}"></div>`;
    return `<div class="bar-row" data-idx="${w.colorIndex}">
      <div class="bar-label"><span class="dot" data-dot="${w.colorIndex}"></span>${esc(w.name)}</div>
      <div class="bar-track" data-tip="${esc(tip)}">${segs}</div>
      <div class="bar-val"><b>${esc(w.total)}</b> 次${bad ? ` · <span class="bad-ic">${bad} 失败</span>` : ''}</div>
    </div>`;
  }).join('');
  return `<div class="chart card">
    <div class="legend">
      <span class="key"><span class="sw" id="legend-ok"></span>成功（各 workflow 身份色）</span>
      <span class="key"><span class="sw bad"></span>失败</span>
      <span class="key"><span class="sw skip"></span>跳过</span>
      <span class="key"><span class="sw run"></span>进行中</span>
      <span class="key"><span class="sw other"></span>其他结论</span>
    </div>${rows}</div>`;
}

function timeline(p) {
  const items = Array.isArray(p.timeline) ? p.timeline.slice(0, 8) : [];
  if (!items.length) return '';
  const kinds = { 'first-run': 'first', failure: 'red', latest: '' };
  return `<div class="tl"><div class="tl-items">${items.map((item) => {
    const suffix = item.kind === 'failure' ? (item.fixed ? '（同分支后续运行成功）' : '（未见同分支后续成功）') : '';
    const href = safeUrl(item.url);
    const text = item.url && href !== '#' ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(item.text)}</a>` : esc(item.text);
    return `<div class="tl-item ${kinds[item.kind] ?? ''}"><span class="pt"></span>` +
      `<div class="t mono">${fmtTime(item.time)}</div><div class="d">${text}${suffix}</div></div>`;
  }).join('')}</div></div>`;
}

function workflowCards(p) {
  const workflows = Array.isArray(p.workflows) ? p.workflows : [];
  if (!workflows.length) return '';
  return `<div class="cards">${workflows.map((w) => {
    const ok = w.byConclusion.success ?? 0;
    const bad = w.byConclusion.failure ?? 0;
    const skip = w.byConclusion.skipped ?? 0;
    const other = otherCount(w);
    const scope = w.windowExact ? '结论分布为全量' : `结论分布为最近 ${w.windowSize} 条`;
    const failureCount = Array.isArray(w.failures) ? w.failures.length : 0;
    return `<div class="wf card" data-idx="${w.colorIndex}">
      <div class="head"><span class="dot" data-dot="${w.colorIndex}"></span><span class="nm">${esc(w.name)}</span><span class="file mono">${esc(w.path)}</span></div>
      ${w.note ? `<div class="duty">
        <p class="duty-sum">${esc(w.note.summary)}</p>
        ${w.note.items?.length ? `<ul class="duty-list">${w.note.items.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
      </div>` : ''}
      <div class="badges">${(Array.isArray(w.events) && w.events.length ? w.events : ['—']).map((e) => `<span class="badge">${esc(e)}</span>`).join('')}</div>
      <ul>
        <li>累计 <b>${esc(w.total)}</b> 次运行，${scope}</li>
        <li>首次运行 <span class="mono">${fmtSpan(w.firstRunAt) || '—'}</span>，最近 <span class="mono">${fmtSpan(w.lastRunAt) || '—'}</span></li>
        <li>窗口内最近失败 ${failureCount} 次${failureCount ? '，分支：' + esc([...new Set(w.failures.map((f) => f.branch ?? '?'))].join('、')) : ''}</li>
      </ul>
      <div class="stat"><span><b>${w.total}</b> 次</span><span><span class="ok-ic">✓ ${ok}</span> 成功</span>${bad ? `<span><span class="bad-ic">✗ ${bad}</span> 失败</span>` : ''}${skip ? `<span>⏭ ${skip} 跳过</span>` : ''}${other ? `<span>⏹ ${other} 其他</span>` : ''}</div>
    </div>`;
  }).join('')}</div>`;
}

function failureTable(p) {
  const rows = Array.isArray(p.recentFailures) ? p.recentFailures : [];
  const content = rows.length
    ? rows.map((f) => {
        const href = safeUrl(f.url);
        const runLink = href !== '#' ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">Run ↗</a>` : '—';
        return `<tr>
        <td class="mono">${fmtTime(f.createdAt)}</td>
        <td class="mono">${esc(f.branch ?? '—')}</td>
        <td>${esc(f.workflowName ?? '')}</td>
        <td><span class="res bad">✗ 失败</span></td>
        <td>${f.fixed ? '同分支后续运行成功' : '窗口内未见同分支后续成功'}</td>
        <td>${runLink}</td>
      </tr>`;
      }).join('')
    : '<tr><td colspan="6" class="empty-row">窗口内无失败记录</td></tr>';
  return `<div class="table-box card"><table>
    <thead><tr><th>时间</th><th>分支</th><th>Workflow</th><th>结果</th><th>后续</th><th>链接</th></tr></thead>
    <tbody>${content}</tbody></table></div>`;
}

function renderProject(p) {
  if (p.error) {
    return `<section class="project" data-repository="${esc(p.repository)}">
      <h2><span class="mono">${esc(p.repository)}</span>${p.role ? `<span class="role">${esc(p.role)}</span>` : ''}</h2>
      <div class="error-card">读取失败：${esc(p.error)}</div>
    </section>`;
  }
  const repoHref = safeUrl(p.htmlUrl);
  const actionsLink = repoHref !== '#' ? `<a href="${esc(repoHref)}/actions" target="_blank" rel="noreferrer">在 GitHub 打开 ↗</a>` : '';
  return `<section class="project" data-repository="${esc(p.repository)}">
    <h2><span class="mono">${esc(p.repository)}</span>${p.role ? `<span class="role">${esc(p.role)}</span>` : ''}${actionsLink}</h2>
    ${repoCard(p)}
    <div class="block-label">触发链 <span class="n">谁触发谁</span></div>
    ${flowSvg(p)}
    <div class="block-label">运行统计 <span class="n">${esc(p.totalRuns)} 次</span></div>
    ${barChart(p)}
    ${Array.isArray(p.timeline) && p.timeline.length ? `<div class="block-label">时间线 <span class="n">首跑 · 失败 · 最近</span></div>${timeline(p)}` : ''}
    ${Array.isArray(p.workflows) && p.workflows.length ? `<div class="block-label">Workflow 明细 <span class="n">${esc(p.workflows.length)} 条流水线</span></div>${workflowCards(p)}` : ''}
    <div class="block-label">失败记录 <span class="n">窗口内 ${esc(Array.isArray(p.recentFailures) ? p.recentFailures.length : 0)} 次</span></div>
    ${failureTable(p)}
  </section>`;
}

/* CSP 禁止内联 style 属性，动态宽度与身份色统一走 CSSOM。 */
function stylePass(root) {
  root.querySelectorAll('.bar-track .seg[data-pct]').forEach((seg) => {
    seg.style.width = seg.dataset.pct + '%';
  });
  root.querySelectorAll('[data-idx]').forEach((el) => {
    const color = colorOf(Number(el.dataset.idx));
    if (el.classList.contains('wf')) el.style.borderTopColor = color;
    const dot = el.querySelector(':scope > .bar-label .dot, :scope > .head .dot');
    if (dot) dot.style.background = color;
    el.querySelectorAll('.seg[data-ok]').forEach((seg) => {
      seg.style.background = colorOf(Number(seg.dataset.ok));
    });
  });
  const legendOk = root.querySelector('#legend-ok');
  if (legendOk) legendOk.style.background = colorOf(0);
}

/* ---------- 总渲染 ---------- */

function renderAll() {
  themeCache = null;
  paletteCache = null;
  if (!state.data) return;
  const projects = state.data.projects;
  renderChips(projects);
  const visible = state.view === 'all' ? projects : projects.filter((p) => p.repository === state.view);
  const container = document.getElementById('projects');
  container.innerHTML = visible.map(renderProject).join('') ||
    '<div class="notice">当前项目尚无 CI 记录。请核对清单或刷新。</div>';
  stylePass(container);
  const summary = document.getElementById('summary');
  const readable = visible.filter(project => !project.error);
  const failed = visible.length - readable.length;
  const count = readable.reduce((sum, project) => sum + (project.totalRuns ?? 0), 0);
  const runs = failed ? `已读取 ${readable.length} 个项目、${count} 次运行 · ${failed} 个读取失败` : `共 ${count} 次运行`;
  summary.textContent = `${visible.length} 个项目 · ${runs} · 更新于 ${fmtSpan(state.data.fetchedAt)}`;
}

async function load(manual = false) {
  // 在途时只排队：等当前响应落地后立刻补一轮，保证添加/移除后的清单以最新数据呈现。
  if (state.loading) {
    state.queued = true;
    return;
  }
  state.loading = true;
  const status = document.getElementById('poll-status');
  try {
    const response = await fetch(API.overview);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '读取失败');
    state.data = body;
    renderAll();
    if (manual) status.textContent = '已刷新 ' + fmtSpan(body.fetchedAt);
    else status.textContent = '';
  } catch (error) {
    status.textContent = '刷新失败：' + error.message;
  } finally {
    state.loading = false;
    if (state.queued) {
      state.queued = false;
      void load();
    }
  }
}

function schedule() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  if (state.interval > 0) state.timer = setInterval(() => load(), state.interval);
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('add-form').addEventListener('submit', (event) => {
    event.preventDefault();
    addProject(event.target);
  });
  document.getElementById('poll-select').addEventListener('change', (event) => {
    state.interval = Number(event.target.value);
    schedule();
  });
  document.getElementById('refresh-now').addEventListener('click', () => load(true));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.timer) { clearInterval(state.timer); state.timer = null; }
    else if (!document.hidden) schedule();
  });
  schedule();
  load();
});
