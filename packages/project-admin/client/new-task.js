import {add} from './ui.js';

export function draftIssue(repository,{goal,boundary,criteria}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split('/').some(x => /^\.+$/.test(x))) throw Error('请先选择项目');
  const ac = criteria.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  if (!goal.trim() || !boundary.trim() || !ac.length) throw Error('请补全任务约定');
  const title = goal.trim().split('\n')[0].slice(0,120);
  const body = ['## 目标',goal.trim(),'','## 范围',boundary.trim(),'','## 验收条件',
    ...ac.map((line,i) => '- AC'+(i+1)+': '+line)].join('\n');
  const url = 'https://github.com/' + repository + '/issues/new';
  const prefilled = url + '?' + new URLSearchParams({title,body});
  return {title,body,url,prefilled:prefilled.length <= 7500 ? prefilled : null};
}

export function offerNewTask(root,projects) {
  const open = add(root,'button','＋ 提出任务','btn primary');
  const modal = add(document.body,'dialog','','new-task');
  const form = add(modal,'form');
  const top = add(form,'div','','wb-links');
  add(top,'h2','提出任务');
  const close = add(top,'button','关闭','btn sm');
  close.type='button';
  close.onclick=()=>modal.close();
  const repository = add(add(form,'label','目标项目'),'select');
  repository.add(new Option('选择仓库',''));
  const names = projects.filter(r=>r.project.state !== 'removed').map(r=>r.project.profile.repository);
  for (const name of names) repository.add(new Option(name,name));
  repository.value = window.workbench.selected();
  repository.required = true;
  const issue = add(form,'a','关联已有 GitHub 工单');
  const fields = {};
  for (const [key,title,help] of [
    ['goal','目标','用一句话描述谁希望得到什么结果'],
    ['boundary','边界','哪些工作纳入，哪些范围或权限需要排除'],
    ['criteria','验收条件','每行一个可独立判断的结果'],
  ]) {
    const node = fields[key] = add(add(form,'label',title),'textarea');
    Object.assign(node,{required:true,rows:key==='criteria'?4:2,placeholder:help});
  }
  add(form,'p','在 GitHub 确认创建后，回到工单管理按编号定稿、授权开工。','subtle');
  const controls = add(form,'div','','wb-links');
  add(controls,'button','生成工单预览','btn primary');
  const preview = add(form,'div');
  const reset = () => {
    preview.replaceChildren();
    issue.href = window.workbench.href('issues',repository.value);
    issue.hidden = !repository.value;
  };
  form.oninput=reset;
  form.onsubmit=e=>{
    e.preventDefault();
    reset();
    try {
      const draft = draftIssue(repository.value, Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.value])));
      add(preview,'pre',draft.body);
      if (!draft.prefilled) add(preview,'p','正文过长，请复制上方内容后粘贴到 GitHub。');
      const link = add(preview,'a','在 GitHub 确认创建 ↗','btn primary');
      Object.assign(link,{href:draft.prefilled ?? draft.url,target:'_blank',rel:'noreferrer noopener'});
      add(preview,'a','返回该项目核对工单','btn').href=issue.href;
      preview.scrollIntoView({block:'nearest'});
    } catch (error) {add(preview,'p',error.message);}
  };
  reset();
  open.onclick=()=>modal.showModal();
}
