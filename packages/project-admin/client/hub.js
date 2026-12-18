import {add, badge, facts, githubLink, stamp, request} from './ui.js';
import {issueFinalizationPanel, parseIssueNumber} from './issue-finalization.js';
import {active, belongs, card, deliveryRow, inspection, issueOf, line, link, repositoryOf, taskRow, tasks, taskUrl} from './overview.js';

const $ = id => document.getElementById(id);
const {selected, href, has} = window.workbench;
const repo = selected();
const hub = $('hub');
const params = new URLSearchParams(location.search);
const issue = parseIssueNumber(params.get('issue'));
const pageNo = Math.max(1, Math.min(99999, Number.parseInt(params.get('page'),10) || 1));
const issueUrl = (repository, number) => href('issues', repository, {issue:number, page:pageNo});
const error = message => add($('warnings'), 'p', message, 'wb-note');
const empty = (panel, text) => { if (!panel.childElementCount) add(panel,'p',text,'hub-empty'); };
$('reload').onclick = () => location.reload();
$('intro').textContent = '从已有 GitHub 工单定稿、授权开工，或提出一项新任务。';

async function read(source, fn) {
  try { return await fn(); }
  catch (reason) { error(source + '读取失败 · ' + reason.message); return null; }
}
async function threads(repository) {
  const result = await request(null, '/xieshu/communication/api/threads?' + new URLSearchParams({repository}));
  return result.threads.filter(item => belongs(repository,item));
}
function attachDecision(row, panel, entry, snapshot) {
  const root = $('issue-actions');
  root.replaceChildren();
  if (!entry || entry.loading || entry.validationError || entry.issue !== issue) return;
  const revision = entry.preview?.card?.revision;
  if (entry.preview?.repository !== repo || entry.preview?.issue !== issue) return;
  if (!revision || entry.preview.status !== 'ready' || entry.preview.state !== 'open' || entry.readbackError || entry.diffError) return;
  const approved = entry.readback?.revision === revision && entry.diff?.status === 'matches';
  if (!approved && !['unapproved','changed'].includes(entry.diff?.status)) {
    add(root,'p','预览与定稿状态不一致，请刷新核对。','wb-note');
    return;
  }
  const action = (label, prompt, fn) => {
    const button = add(root,'button',label,'btn primary');
    button.onclick = async () => {
      if (!confirm([repo + ' #' + issue, entry.preview.card.title, '版本 ' + revision, prompt].join('\n'))) return;
      button.disabled = true;
      try { await fn(); }
      catch (reason) {
        error(reason.message + ' · 请先核对回执和任务记录。');
      }
    };
  };
  const storage = 'issue:' + repo + ':' + issue + ':' + revision;
  if (!approved) {
    action('确认定稿','确认已审阅此版本的目标、范围和验收条件？',async () => {
      const operationKey = sessionStorage.getItem(storage) || crypto.randomUUID();
      sessionStorage.setItem(storage,operationKey);
      await request({action:'confirm-revision',repository:repo,issue,revision,confirmed:true,operationKey});
      sessionStorage.removeItem(storage);
      await panel.query(String(issue));
    });
  } else {
    const ongoing = snapshot?.runs.filter(run => belongs(repo,run) && issueOf(run) === issue && active(run));
    if (ongoing?.length) {
      add(root,'p','此工单已有在途任务，可进入看板核对进度。','wb-note');
      for (const run of ongoing) link(root,run.context?.title || run.runId,taskUrl(run));
      return;
    }
    const saved = sessionStorage.getItem(storage + ':run');
    if (saved && has('orchestration')) {
      const check = add(root,'button','核对上次启动回执','btn');
      check.onclick = async () => {
        try {
          const previous = await request(null,'/xieshu/orchestration/api/orchestrator/runs/' + encodeURIComponent(saved));
          const existing = previous.runs.find(item => item.runId === saved && item.repository === repo && issueOf(item) === issue);
          if (!existing) throw Error('未能核实原操作，请先核对任务记录');
          location.assign(taskUrl(existing));
        } catch (reason) { error(reason.message); }
      };
      return;
    }
    const blocked = [
      [!has('orchestration'), '当前工作台未装配任务看板。'],
      [row.project.state !== 'active', '项目尚未接单，请到项目列表核对接入状态。'],
      [!row.project.profile.workflow, '此项目尚未配置单 PR 交付。'],
      [inspection(row)[1] !== 'pass', '请到项目健康检查完成巡检并处理阻塞项。'],
      [!row.admission?.requireApprovedRevision?.value, '当前项目未启用定稿准入。'],
    ].find(([condition]) => condition);
    if (blocked) {
      add(root,'p','已定稿。' + blocked[1],'wb-note');
      return;
    }
    if (!snapshot || snapshot.partial) {
      add(root,'p','任务记录未完整读取，请刷新或进入看板核对。','wb-note');
      link(root,'核对任务',href('orchestration',repo));
      return;
    }
    action('启动单 PR 交付','确认启动真实交付？将创建执行任务并可能写入仓库。',async () => {
      const runId = crypto.randomUUID();
      const base = '/xieshu/orchestration/api/orchestrator/runs';
      const [snapshot, checked, latest] = await Promise.all([
        tasks(repo), request({action:'issue-diff',repository:repo,issue}), request(),
      ]);
      const target = latest.find(item => repositoryOf(item) === repo);
      if (checked.status !== 'matches' || checked.current?.state !== 'open' || checked.current.card?.revision !== revision ||
          checked.approval?.revision !== revision || checked.repository !== repo || checked.issue !== issue)
        throw Error('工单状态或版本已变化，请重新核对定稿');
      if (!target || target.project.state !== 'active' || !target.project.profile.workflow ||
          inspection(target)[1] !== 'pass' || !target.admission?.requireApprovedRevision?.value)
        throw Error('项目准入已变化，请重新核对项目');
      if (snapshot.partial || snapshot.runs.some(run => issueOf(run) === issue && active(run))) throw Error('请先核对已有任务');
      sessionStorage.setItem(storage + ':run',runId);
      const {run} = await request({runId,flowType:'single-pr-delivery',repository:repo,externalRef:'issue:' + issue,
        input:{issue,title:entry.preview.card.title}},base);
      if (run.runId !== runId || run.repository !== repo) throw Error('启动回执不匹配');
      location.assign(taskUrl(run));
    });
  }
}
async function issues(projects, snapshot, deliveries) {
  $('issue-finalization-card').hidden = true;
  if (has('observer')) link($('commands'),'工单观察者',href('observer'));
  const list = card(hub,'工单列表');
  const detail = card(hub,'工单关联');
  const search = add(list,'input','','field');
  search.type = 'search';
  search.placeholder = '按编号、标题或项目搜索本页';
  const filter = add(list,'select','','field');
  filter.setAttribute('aria-label','工单状态');
  for (const [id,title] of [['','全部状态'],['open','开放'],['closed','已关闭'],['running','在途'],['decision','待决定'],['reply','待答复']]) filter.add(new Option(title,id));
  const results = add(list,'div','','issues-scroll');
  const render = () => {
    results.replaceChildren();
    for (const item of records) {
      if (![item.state, ...item.flags].includes(filter.value) && filter.value) continue;
      if (!(item.repository+' #'+item.number+' '+item.title).toLowerCase().includes(search.value.toLowerCase())) continue;
      const element = line(results,'#' + item.number + '  ' + item.title, item.repository,
        issueUrl(item.repository,item.number), item.flags.includes('reply') ? ['待答复','warn'] : item.flags.includes('decision') ? ['待决定','warn'] : item.flags.includes('running') ? ['在途','info'] :
        item.state === 'closed' ? ['已关闭','neutral'] : item.state === 'open' ? ['开放','pass'] : ['已关联','neutral']);
      if (item.number === issue && belongs(repo,item)) element.setAttribute('aria-current','true');
    }
    empty(results,'本页没有匹配的工单。可翻页或按编号直接查询。');
  };
  const row = projects.find(row => repo && belongs(repo,row.project.profile));
  if (row) {
    $('issue-finalization-card').hidden = false;
    const panel = issueFinalizationPanel({request, add, badge, facts, githubLink, stamp, onChange:entry => attachDecision(row,panel,entry,snapshot)});
    panel.render(row);
    $('issue-query-form').onsubmit = event => {
      event.preventDefault();
      const number = parseIssueNumber($('issue-number').value);
      if (number) location.assign(issueUrl(repo,number));
    };
    if (issue) void panel.query(String(issue));
    const config = $('container-config-link');
    if (config) config.href = href('container-config',repo);
  }
  const records = [];
  let more = false;
  await Promise.all(projects.map(async project => {
    const repository = repositoryOf(project);
    const [source, conversations] = await Promise.all([
      read(repository + ' GitHub 工单', () => request({action:'issue-list',repository,page:pageNo})),
      has('communication') ? read(repository + ' 关联对话', () => threads(repository)) : [],
    ]);
    more ||= Boolean(source?.more);
    const byNumber = new Map((source?.issues ?? []).map(item => [item.number,item]));
    for (const thread of conversations ?? []) {
      if (!thread.issue) continue;
      if (!byNumber.has(thread.issue) && !source && pageNo === 1) byNumber.set(thread.issue,{number:thread.issue,title:'任务对话中的工单'});
      if (issue === thread.issue && repo && belongs(repo,thread)) line(detail,thread.task || '任务对话',stamp(thread.updatedAt),
        href('communication',repository,{thread:thread.threadId}), [thread.releasedAt ? '已结束' : '查看对话','neutral']);
    }
    for (const item of byNumber.values()) {
      const flags = [];
      if (snapshot?.runs.some(run => belongs(repository,run) && issueOf(run) === item.number && active(run))) flags.push('running');
      if (snapshot?.waits.some(w => belongs(repository,w.run) && issueOf(w.run) === item.number)) flags.push('decision');
      if (conversations?.some(t => t.issue === item.number && t.openRequests && !t.releasedAt)) flags.push('reply');
      records.push({...item,repository,flags});
    }
  }));
  records.sort((a,b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  search.oninput = filter.onchange = render;
  render();
  const pager = add(list,'div','','wb-links');
  if (pageNo > 1) link(pager,'上一页',href('issues',repo,{page:pageNo-1}));
  add(pager,'span','第 ' + pageNo + ' 页 · 各仓按更新时间读取','subtle');
  if (more) link(pager,'下一页',href('issues',repo,{page:pageNo+1}));
  if (issue && row) {
    snapshot?.runs.filter(run => issueOf(run) === issue).forEach(run => taskRow(detail,run));
    deliveries?.filter(item => Number(item.issue) === issue).forEach(item => deliveryRow(detail,item));
    empty(detail,'暂无可核实的关联任务、对话或交付。');
    const links = add(detail,'div','','wb-links');
    githubLink(links,'GitHub #' + issue,'https://github.com/' + repo + '/issues/' + issue,'btn sm');
    link(links,'观察记录',href('observer',repo,{issue}));
    link(links,'项目调查',href('investigations',repo));
    if (has('quality')) {
      const q = new URLSearchParams({repo, view: 'developing', ticket: String(issue)});
      link(links, '测试中心', '/xieshu/quality/#' + q);
    }
  } else add(detail,'p',row ? '选择左侧工单，或在下方输入工单号查看定稿。' : '选择工单后自动进入所属项目。','hub-empty');
}

async function load() {
  const [data,snapshot,deliveries] = await Promise.all([
    request(),
    has('orchestration') ? read('任务', () => tasks(repo)) : null,
    has('deliveries') ? read('交付', async () => (await request(null,'/xieshu/experiments/api/deliveries')).filter(item => belongs(repo,item))) : null,
  ]);
  const projects = data.filter(row => belongs(repo,row.project.profile) && row.project.state !== 'removed');
  if (snapshot?.partial) error('已达到 500 条运行记录上限，当前统计仅涵盖已读取范围。');
  if (repo && !projects.length) error('未找到该受管项目，请核对链接或切换项目。');
  const {offerNewTask} = await import('./new-task.js');
  offerNewTask($('commands'), data);
  await issues(projects,snapshot,deliveries);
  $('progress').hidden = true;
}
load().catch(reason => { $('progress').textContent = '加载失败 · ' + reason.message; });
