import {add, request, badge} from './ui.js';

export const repositoryOf = row => row.project.profile.repository;
export const belongs = (repo, item) => !repo || item.repository?.toLowerCase() === repo.toLowerCase();
export const issueOf = run => Number(run.context?.issue ?? /^issue:(\d+)$/.exec(run.externalRef)?.[1]);
export const active = run => ['running','queued','waiting','cancelling'].includes(run.status);
export function inspection(row) {
  if (!row.project.health) return ['待巡检', 'neutral'];
  const blocked = row.project.health.checks.some(c => c.blocking !== false && c.status !== 'pass');
  if (row.stale) return [blocked ? '上次异常 · 待复检' : '巡检已过期', 'warn'];
  return blocked ? ['接入检查异常', 'fail'] : ['接入检查通过', 'pass'];
}

export function needsInspection(row) {
  return row.project.state !== 'removed' && inspection(row)[1] !== 'pass';
}

export function link(parent, label, url, style = 'btn sm') {
  if (!url) return;
  const anchor = add(parent, 'a', label, style);
  anchor.href = url;
  return anchor;
}
export function card(root, title, target) {
  const section = add(root, 'section', '', 'card');
  const header = add(section, 'div', '', 'card-h');
  add(header, 'h2', title);
  if (target) link(header, '查看全部 →', target, 'hub-more');
  return add(section, 'div', '', 'hub-body');
}
export function line(root, name, description, href, state) {
  const row = add(root, href ? 'a' : 'div', '', 'hub-row');
  if (href) row.href = href;
  const text = add(row, 'div');
  add(text, 'strong', name);
  add(text, 'p', description, 'subtle');
  if (state) badge(add(row, 'span'), state);
  return row;
}
export const taskUrl = run => window.workbench.href('orchestration', run.repository) + '#run=' + encodeURIComponent(run.runId);
export function deliveryUrl(item) {
  return window.workbench.href('deliveries', item.repository, {delivery:item.workflowId, runId:item.runId});
}
export function projection(data, repo) {
  const runs = data.runs.filter(run => belongs(repo, run));
  const runIndex = new Map(runs.map(run => [run.runId, run]));
  return {runs, waits: data.openWaits.filter(w => w.status === 'open' && runIndex.has(w.runId) &&
    ['approval','review_risk','review_protocol_error','user_input'].includes(w.kind)).map(w => ({...w, run:runIndex.get(w.runId)})),
    partial: data.runs.length >= 500, stats:data.stats};
}
export async function tasks(repo) {
  const query = new URLSearchParams({limit:'500'});
  if (repo) query.set('repository',repo.toLowerCase());
  return projection(await request(null, '/xieshu/orchestration/api/orchestrator/runs?' + query), repo);
}
export function taskRow(root, run) {
  const label = {queued:'排队',running:'执行中',waiting:'等待中',completed:'已完成',failed:'失败',cancelled:'已取消'};
  line(root, run.context?.title || run.externalRef || run.flowType, run.repository + ' · ' + (run.currentStep || run.flowType),
    taskUrl(run), [label[run.status] || run.status, run.status === 'failed' ? 'fail' : active(run) ? 'info' : 'neutral']);
}
export function deliveryRow(root, item) {
  line(root, item.issue ? '工单 #' + item.issue : item.workflowId, item.repository + (item.pr ? ' · PR #' + String(item.pr).split('/').pop() : ''),
    deliveryUrl(item), item.mergeSha ? ['已合并','pass'] : ['查看交付','neutral']);
}
export function resourceSummary(rows, check) {
  const counts = new Map();
  for (const {type,state} of rows) {
    const label = type === 'writer' ? state === 'held' ? '写入占用' : '写入预留' :
      type === 'issueTaskIntake' ? '工单启动预留' : type === 'documentGovernance' ? '文档治理预留' : '其他记录';
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const summary = [...counts].map(([label,count]) => label + ' ' + count).join(' · ');
  if (!summary) return '无占用或待核对记录';
  if (!check) return summary;
  return summary + '。按运行标识核对，仍在途 ' + check.live + '，已终止或完成 ' + check.terminal + '，未匹配 ' + check.unmatched + '。';
}
