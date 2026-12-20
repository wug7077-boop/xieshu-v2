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

function parse(text) {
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

function markChanges(node,old) {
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

// 用下一处相同的内容块对齐相邻两版，避免一次插入让下方所有章节一起变色。
function compare(fragment,prior) {
  const current = [...fragment.children], old = [...prior.children];
  const index = new Map();
  for (const [n,node] of old.entries()) {
    const key = node.outerHTML;
    if (!index.has(key)) index.set(key,[]);
    index.get(key).push(n);
  }
  let a = 0, b = 0;
  for (let i = 0; i <= current.length; i++) {
    const match = i === current.length ? old.length : index.get(current[i].outerHTML)?.find(j=>j>=a);
    if (match === undefined) continue;
    while (a < match && b < i && old[a].tagName === current[b].tagName) {
      const next = current[b++], prev = old[a++];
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
    while (a < match) {
      const removed = old[a++];
      removed.classList.add('removed');
      fragment.insertBefore(removed,current[b] ?? null);
    }
    while (b < i) current[b++].classList.add('added');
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
  const headings = [...fragment.querySelectorAll('h1,h2,h3,h4,h5,h6')];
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
