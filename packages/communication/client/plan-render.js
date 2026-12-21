const {marked} = globalThis.marked;

// Markdown 只生成排版，拒绝回答中的原始 HTML、远程图片、脚本和任意协议。
const renderer = new marked.Renderer();
const escape = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
renderer.html = ({text})=>escape(text);
renderer.image = ({text})=>escape(text);
renderer.link = function({href,tokens}) {
  const label = this.parser.parseInline(tokens);
  if (!/^https?:\/\//i.test(href)) return label;
  return '<a rel="noopener noreferrer" target="_blank" href="'+escape(href)+'">'+label+'</a>';
};
const options = {renderer,gfm:true,async:false};

export function parse(text) {
  const container = document.createElement('template');
  container.innerHTML = marked.parse(text,options);
  return container.content;
}

export function renderMessage(node,row) {
  node.className = row.role;
  if (row.role === 'user') node.textContent = row.text;
  else {
    node.classList.add('rich');
    node.replaceChildren(parse(row.text));
  }
}

export function markChanges(node,old) {
  const a = old.textContent, b = node.textContent;
  if (a === b) return;
  let left = 0, right = 0;
  while (left < a.length && a[left] === b[left]) left++;
  while (right < Math.min(a.length,b.length)-left && a.at(-1-right) === b.at(-1-right)) right++;
  const removed = a.slice(left,a.length-right);
  const walker = document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let pos = 0, deleted = false;
  for (const leaf of nodes) {
    const text = leaf.data;
    const from = Math.max(0,left-pos), end = Math.min(text.length,b.length-right-pos);
    pos += text.length;
    if (from > end) continue;
    const frag = document.createDocumentFragment();
    frag.append(text.slice(0,from));
    if (!deleted && removed) {
      const del = document.createElement('del');
      del.textContent = removed;
      frag.append(del);
      deleted = true;
    }
    if (from < end) {
      const ins = document.createElement('ins');
      ins.textContent = text.slice(from,end);
      frag.append(ins);
    }
    frag.append(text.slice(end));
    leaf.replaceWith(frag);
  }
}

// 以两版中都只出现一次的块作锚点，取顺序一致的最长子序列。
// 避免新增的分隔线、示例或重复小标题把后面未修改的整章配错。
function align(current,old) {
  const key=node=>node.tagName+'\n'+node.textContent;
  const unique=nodes=>{
    const ids=new Map();
    nodes.forEach((node,i)=>{
      const text=key(node);
      ids.set(text,ids.has(text)?-1:i);
    });
    return ids;
  };
  const a=unique(old), b=unique(current), tails=[];
  for (const [text,i] of b) {
    const j=a.get(text);
    if (i<0 || j===undefined || j<0) continue;
    let lo=0,hi=tails.length;
    while (lo<hi) {
      const mid=(lo+hi)>>>1;
      if (tails[mid].j<j) lo=mid+1;
      else hi=mid;
    }
    tails[lo]={i,j,prev:tails[lo-1]};
  }
  const matches=[[current.length,old.length]];
  for (let p=tails.at(-1);p;p=p.prev) matches.push([p.i,p.j]);
  return matches.reverse();
}

export function compare(fragment,prior) {
  const current = [...fragment.children], old = [...prior.children];
  let a = 0, b = 0;
  for (const [i,match] of align(current,old)) {
    let end=i, until=match;
    while (end>b && until>a && old[until-1].isEqualNode(current[end-1])) {end--;until--;}
    while (a < until && b < end && old[a].tagName === current[b].tagName) {
      const next = current[b++], prev = old[a++];
      if (next.isEqualNode(prev)) continue;
      if (next.tagName === 'TABLE' && next.rows.length === prev.rows.length &&
        [...next.rows].every((tr,r)=>tr.cells.length === prev.rows[r].cells.length)) {
        for (const [r,tr] of [...next.rows].entries()) {
          for (const [c,cell] of [...tr.cells].entries()) markChanges(cell,prev.rows[r].cells[c]);
        }
      } else if (['TABLE','UL','OL'].includes(next.tagName)) {
        prev.classList.add('removed');
        next.before(prev);
        next.classList.add('added');
      } else markChanges(next,prev);
    }
    while (a < until) {
      const removed = old[a++];
      removed.classList.add('removed');
      fragment.insertBefore(removed,current[b] ?? null);
    }
    while (b < end) current[b++].classList.add('added');
    a=match+1;b=i+1;
  }
}

export function renderPlan(article,toc,plan) {
  const text = plan.preview ?? plan.text;
  toc.replaceChildren();
  if (!text) {
    article.replaceChildren();
    const p=document.createElement('p');
    p.className='empty';
    p.textContent='可以先聊，不急着写。第一份方案保存后，会出现在这里。';
    article.append(p);
    return;
  }
  const fragment = parse(text);
  const headings = [...fragment.children].filter(node=>/^H[1-6]$/.test(node.tagName));
  const min = Math.min(...headings.map(h=>Number(h.tagName[1])));
  for (const h of headings) {
    const title = h.textContent;
    if (plan.confirmations.some(lock=>lock.title.replaceAll('**','')===title)) h.classList.add('fixed');
    const entry = document.createElement('button');
    entry.textContent = title;
    if (Number(h.tagName[1]) > min) entry.className='sub';
    entry.onclick=()=>h.scrollIntoView({block:'start'});
    toc.append(entry);
  }
  const previous = plan.preview ? plan.text : plan.previous;
  if (previous && previous!==text) compare(fragment,parse(previous));
  article.replaceChildren(fragment);
}
