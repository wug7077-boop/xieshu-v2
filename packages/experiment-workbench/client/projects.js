const notice = document.querySelector('#project-notice');
const items = document.querySelector('#project-items');
const planning = document.querySelector('#project-planning');
const preview = document.querySelector('#project-preview');
const endpoint = 'api/projects';
const phases = {
  installing: '待验证', active: '已接入', paused: '暂停接单',
  removing: '待清理', removed: '已卸载',
};
const statuses = {
  blocked: '阻塞', unknown: '待核实', pass: '通过', failed: '失败',
  stale: '已过期', pending: '等待结果', unconfigured: '未配置',
};

function element(tag, text, parent) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function githubLink(parent, title, value) {
  if (typeof value !== 'string' || !value.startsWith('https://github.com/')) return;
  const link = element('a', title, parent);
  link.href = value;
}

async function request(body) {
  const response = await fetch(endpoint, body ? {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function showPlan(input) {
  const data = await request(input);
  document.querySelector('#project-command').textContent = 'npm run project -- apply ' + data.id;
  document.querySelector('#project-plan').textContent = JSON.stringify(data, null, 2);
  preview.hidden = false;
  notice.textContent = '已生成计划';
}

function run(action) {
  notice.textContent = '正在处理…';
  void action().catch(error => { notice.textContent = error.message; });
}

function render({project, stale, outstanding}) {
  const repo = project.profile.repository;
  const panel = element('article', '', items);
  panel.className = 'delivery-panel';
  const blocked = project.health?.checks.some(check => check.blocking !== false && check.status !== 'pass');
  const phase = project.state === 'active' && blocked ? '暂停准入' : phases[project.state];
  element('h2', repo + ' · ' + phase, panel);
  element('p', project.profile.baseBranch + ' · ' + project.profile.workflow + ' · ' + project.profile.job, panel);
  if (project.health) {
    element('p', '最近巡检 ' + new Date(project.health.checkedAt).toLocaleString() + (stale ? '（已过期）' : ''), panel);
    const checks = element('ul', '', panel);
    for (const check of project.health.checks) {
      const row = element('li', check.name + ' · ' + statuses[check.status] + ' · ' + check.detail + ' ', checks);
      if (check.evidence?.updatedAt) element('span', new Date(check.evidence.updatedAt).toLocaleString() + ' ', row);
      if (check.evidence?.sha) element('code', check.evidence.sha.slice(0, 12) + ' ', row);
      githubLink(row, '查看检查', check.evidence?.url);
    }
  }
  if (project.evidence) {
    const evidence = element('p', '接入验证 ' + project.evidence.sha + ' ', panel);
    githubLink(evidence, '查看 CI', project.evidence.checkUrl);
  }
  for (const receipt of [...(project.receipts ?? []), ...(project.removalReceipts ?? [])]) {
    const row = element('p', receipt.repository + ' · ' + receipt.path + ' · ' + receipt.state + ' ', panel);
    githubLink(row, '查看 PR #' + receipt.number, receipt.url);
  }
  const tasks = element('ul', '', panel);
  for (const task of outstanding) {
    const label = task.type === 'writer' ? '工作树写入占用' : task.state === 'awaiting-publication' ? '待发布切片' : '在途或待核对';
    element('li', task.state === 'unknown' ? '工作树写入占用待核实' : label + ' · ' + task.workflowId, tasks);
  }
  if (project.state !== 'removed') {
    const refresh = element('button', '立即巡检', panel);
    refresh.className = 'refresh';
    refresh.onclick = () => run(async () => { await request({action: 'doctor', repository: repo}); await load(); });
  }
  if (project.state === 'paused') {
    const offboard = element('button', '生成卸载计划', panel);
    offboard.className = 'refresh';
    offboard.onclick = () => run(() => showPlan({action: 'offboard', repository: repo}));
  }
}

async function load() {
  const rows = await request();
  items.replaceChildren();
  for (const row of rows) render(row);
  planning.hidden = false;
  notice.textContent = rows.length ? '' : '还没有受管项目';
}

document.querySelector('#project-refresh').onclick = () => run(load);
document.querySelector('#project-draft').onsubmit = event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget));
  data.allowedPaths = data.allowedPaths.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
  run(() => showPlan({...data, action: 'onboard'}));
};
run(load);
