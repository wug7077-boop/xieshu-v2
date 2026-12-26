// Markdown 可以从任意级别开始，也可以跳级。只从前面实际存在的标题中找父级。
export function outlineTree(entries) {
  const roots=[], stack=[];
  for (const entry of entries) {
    while (stack.length && stack.at(-1).level>=entry.level) stack.pop();
    const branch={...entry,children:[]};
    (stack.at(-1)?.children ?? roots).push(branch);
    stack.push(branch);
  }
  return roots;
}

// 只在正文滚动时查找可视区上沿对应的章节。长稿无需逐个测量全部标题。
export function readingIndex(count,topAt,edge) {
  let start=0, end=count;
  while (start<end) {
    const middle=Math.floor((start+end)/2);
    if (topAt(middle)<=edge) start=middle+1;
    else end=middle;
  }
  return count ? Math.max(0,start-1) : -1;
}

function element(tag,className,text) {
  const el=document.createElement(tag);
  if (className) el.className=className;
  if (text) el.textContent=text;
  return el;
}

export function createOutline(outline,paper) {
  const nav=outline.querySelector('nav');
  const summary=outline.querySelector('summary');
  const current=outline.querySelector('#reading-section');
  let rows=[],active,frame,jump;

  function reveal(row) {
    for (let parent=row.parent;parent;parent=parent.parent) parent.expand(true);
    const box=nav.getBoundingClientRect(), item=row.link.getBoundingClientRect();
    if (item.top<box.top) nav.scrollTop+=item.top-box.top-4;
    else if (item.bottom>box.bottom) nav.scrollTop+=item.bottom-box.bottom+4;
  }

  function track(force=false) {
    if (!rows.length || !paper.clientHeight) return;
    // 文末可能有几个很短的小节，滚动到底时仍应标出用户刚点的那一节。
    if (jump && paper.scrollTop!==jump.top) jump=null;
    const end=paper.scrollTop>0 && paper.scrollTop+paper.clientHeight>=paper.scrollHeight-1;
    const index=end ? rows.length-1 : readingIndex(rows.length,
      i=>rows[i].target.getBoundingClientRect().top,paper.getBoundingClientRect().top+24);
    const row=jump?.row ?? rows[index];
    if (!force && active===row) return;
    active?.link.removeAttribute('aria-current');
    active=row;
    active.link.setAttribute('aria-current','location');
    current.textContent=active.title;
    if (outline.open) reveal(row);
  }

  function schedule() {
    if (frame) return;
    frame=requestAnimationFrame(()=>{frame=null;track();});
  }
  paper.addEventListener('scroll',schedule,{passive:true});
  new ResizeObserver(schedule).observe(paper);
  outline.ontoggle=()=>{if (outline.open) track(true);};
  outline.onkeydown=event=>{
    if (event.key==='Escape' && outline.open) {
      outline.open=false;
      summary.focus({preventScroll:true});
    }
  };

  function group(branches,parent) {
    const list=element('ul');
    for (const branch of branches) {
      const {title,target,children}=branch;
      const li=element('li'), line=element('div','toc-row');
      const link=element('button','toc-link',title);
      link.title=title;
      const row={title,target,link,parent};
      rows.push(row);
      link.onclick=()=>{
        if (paper.clientWidth<520) {
          outline.open=false;
          summary.focus({preventScroll:true});
        }
        paper.scrollTop+=target.getBoundingClientRect().top-paper.getBoundingClientRect().top-16;
        jump={row,top:paper.scrollTop};
        track(true);
      };
      li.append(line);
      if (children.length) {
        const toggle=element('button','toc-toggle');
        const key='chapter-'+rows.length;
        toggle.setAttribute('aria-controls',key);
        const nested=group(children,row);
        nested.id=key;
        row.expand=open=>{
          nested.hidden=!open;
          toggle.setAttribute('aria-expanded',String(open));
          toggle.setAttribute('aria-label',(open?'收起':'展开')+title);
        };
        row.expand(branches.length===1);
        toggle.onclick=()=>row.expand(nested.hidden);
        line.append(toggle,link,element('span','toc-count',children.length+' 节'));
        li.append(nested);
      } else line.append(link);
      list.append(li);
    }
    return list;
  }

  return entries=>{
    rows=[];
    active=null;
    jump=null;
    current.textContent='';
    nav.replaceChildren();
    outline.hidden=!entries.length;
    if (!entries.length) return;
    nav.append(group(outlineTree(entries)));
    nav.scrollTop=0;
    schedule();
  };
}
