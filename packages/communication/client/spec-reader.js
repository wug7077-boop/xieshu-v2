import {parse,compare,markChanges} from './plan-render.js';

const $=id=>document.getElementById(id);
function node(tag,text,cls) {
  const el=document.createElement(tag);
  if (text!=null) el.textContent=text;
  if (cls) el.className=cls;
  return el;
}
function button(label,run,cls='plain') {
  const el=node('button',label,cls);
  el.onclick=run;
  return el;
}
function pair(box,label,value,old) {
  if (!value && !old) return;
  const el=node('p',value??'');
  if(old!==undefined && old!==value) markChanges(el,node('p',old));
  box.append(node('h4',label),el);
}
function sourceName(s) {
  return s.messageId ? (s.role==='user'?'用户':'主 Agent')+'消息 #'+s.messageId :
    s.documentTitle+' · 第 '+s.revision+' 轮 · '+s.title;
}
function details(plan,item,open) {
  const dialog=$('spec-source'),body=$('source-detail');
  $('source-title').textContent=item.id+'　·　逐项依据';
  body.replaceChildren(node('h3',item.text));
  for(const ref of item.sources) {
    body.append(node('p',sourceName(ref),'source-label'),node('blockquote',ref.quote));
    if(ref.change) body.append(node('p',ref.change+'，请核对第 '+ref.latest+' 轮。','concern'));
    if(!ref.messageId) {
      body.append(node('small',ref.confirmed?'对应范围已定稿':'讨论稿依据'));
    }
    const jump=(latest=false)=>{
      dialog.close();
      open(ref,item.id,latest);
    };
    body.append(button(ref.messageId?'回看讨论 →':'定位当时原文 →',()=>jump()));
    if(ref.change) body.append(button('查看当前规划 →',()=>jump(true)));
  }
  const prior=plan.prior?.items.find(i=>i.id===item.id);
  for (const [key,label] of [['reason','主 Agent 的判断'],['constraint','项目约束'],
    ['counterexample','什么情况不通过'],['evidence','项目现状与证据']]) {
    pair(body,label,item[key],prior?.[key]);
  }
  if(!item.evidence) body.append(node('p','尚未附运行证据，需核实。','source-label'));
  $('source-close').onclick=()=>dialog.close();
  dialog.showModal();
  dialog.scrollTop=0;
}

function download(plan) {
  const url=URL.createObjectURL(new Blob([plan.text+'\n'],{type:'text/markdown;charset=utf-8'}));
  const a=node('a');
  a.href=url;
  a.download=plan.id+'-spec-r'+plan.revision+'.md';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url),3000);
}

export function renderSpec(article,plan,open,ask,closed) {
  const {draft,prior,checks}=plan;
  article.replaceChildren();
  const entries=[];
  $('spec-export').onclick=()=>download(plan);
  function heading(title) {
    const el=node('h2',title);
    article.append(el);
    entries.push({title,level:2,target:el});
  }
  function field(title,key) {
    const current=draft[key]??'',was=prior?.[key]??'';
    if (!current && !was)return;
    heading(title);
    const contents=parse(current);
    if(prior && current!==was)compare(contents,parse(was));
    article.append(contents);
  }
  const title=node('h1',draft.title);
  if(prior)markChanges(title,node('h1',prior.title));
  article.append(title,node('div','实施 Spec　·　讨论草稿　·　第 '+plan.revision+' 轮','spec-kicker'));
  if(checks.changed.length)article.append(node('p','规划依据待核对　'+checks.changed.join('、')+'。请先查看相关原文。','concern'));
  field('目标','goal');
  field('本次范围','scope');
  field('方案建议','solution');
  heading('验收条件');
  function renderItem(i,removed) {
    const old=prior?.items.find(p=>p.id===i.id);
    const row=node('section',null,'spec-item');
    row.id='spec-'+i.id;
    const box=node('div'),text=node('div',i.text,'spec-result');
    row.append(node('b',i.id),box);
    if(removed) row.classList.add('removed');
    else if(prior && !old)text.classList.add('added');
    else if(old)markChanges(text,node('div',old.text));
    box.append(text);
    if(!removed) {
      entries.push({title:i.id+' · '+i.text,level:3,target:row});
      const dirty=checks.changed.includes(i.id);
      const label=i.sources.length===1?sourceName(i.sources[0]):i.sources.length+' 处依据';
      const summary=button((dirty?'待核对 · ':'↗ ')+label,()=>details(plan,i,open),'plain spec-ref');
      if(dirty)summary.classList.add('concern');
      box.append(summary);
      if(old && (['reason','constraint','counterexample','evidence'].some(k=>old[k]!==i[k]) ||
        JSON.stringify(old.sources)!==JSON.stringify(i.sources.map(s=>Object.fromEntries(
          Object.entries(s).filter(([k])=>!['documentTitle','latest','change','confirmed','currentTitle'].includes(k))))))) {
        box.append(node('small','依据有修订','spec-meta'));
      }
      if(!closed && plan.latest===plan.revision) {
        box.append(button('改写',()=>ask('将实施 Spec「'+draft.title+'」第 '+plan.revision+' 轮的 '+i.id+' 改成：'+i.text,i.text),'plain spec-edit'));
      }
    }
    article.append(row);
  }
  for(const i of draft.items) renderItem(i,false);
  for(const i of prior?.items??[])if(!draft.items.some(a=>a.id===i.id))renderItem(i,true);
  field('本次排除','excluded');
  heading('协枢内部核查');
  const info=node('div',null,'spec-info');
  info.append(node('small','不随正文导出 · '+(checks.unconfirmed.length?'含讨论中依据 '+checks.unconfirmed.join('、'):'所引规划范围已确认')));
  for(const [k,t] of [['baseline','核查基准'],['findings','项目现状和缺口'],['questions','待核实事项'],['deferred','暂缓及排除理由']]) {
    pair(info,t,draft[k],prior?.[k]);
  }
  if(!draft.baseline) info.append(node('p','尚未记录目标分支的完整基准。'));
  if(checks.unverified.length) info.append(node('p','未附证据　'+checks.unverified.join('、')));
  article.append(info);
  if(!closed)article.append(button('在原会话中补充验收项',()=>ask('给实施 Spec「'+draft.title+'」补充一条验收条件：')));
  return entries;
}

// 原文定位仅用于固定轮次。无法把 Markdown 标记映射到渲染文字时，展示精确的源文本上下文。
export function locateSource(article,plan,ref) {
  const {offset,quote}=ref;
  if(plan.text.slice(offset,offset+quote.length)!==quote)return;
  const mark=node('mark',quote);
  if(plan.text.indexOf(quote)===plan.text.lastIndexOf(quote)) {
    const walker=document.createTreeWalker(article,NodeFilter.SHOW_TEXT);
    while(walker.nextNode()) {
      const leaf=walker.currentNode,at=leaf.data.indexOf(quote);
      if(at<0)continue;
      leaf.replaceWith(leaf.data.slice(0,at),mark,leaf.data.slice(at+quote.length));
      break;
    }
  }
  if(!mark.isConnected) {
    const snippet=node('blockquote',null,'spec-snippet');
    snippet.append(plan.text.slice(Math.max(0,offset-120),offset),mark,plan.text.slice(offset+quote.length,offset+quote.length+120));
    article.prepend(snippet);
  }
  mark.scrollIntoView({block:'center'});
}
