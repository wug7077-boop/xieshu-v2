import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// 极简页面模型：只实现任务对话脚本用到的部分，让脚本在 Node 里真实执行一遍。
// 工作台宿主测试只走 HTTP，页面脚本里的运行期错误要靠这里暴露。
// pages 列出宿主导航里已装配的页面入口，对应工作台外壳按已装配插件生成的导航。
export async function openPage(routes, { search = '', hash = '', pages = [], investigationDetails = false, observer = false } = {}) {
  const created = [];
  class Element {
    constructor(tag) {
      Object.assign(this, { tag, children: [], attributes: {}, listeners: {}, dataset: {}, className: '', text: '',
        hidden: false, disabled: false, value: '', parent: null, id: null });
      created.push(this);
    }
    get textContent() { return this.text + this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join(''); }
    set textContent(value) { this.children = []; this.text = String(value); }
    get classList() { return { add: name => { this.className += ' ' + name; } }; }
    append(...children) {
      for (let child of children) {
        // 与浏览器一致：追加 null 会得到文本「null」。
        if (child == null) child = String(child);
        if (child === this) throw new TypeError('无法把节点追加到自身');
        if (typeof child !== 'string') child.parent = this;
        this.children.push(child);
      }
    }
    replaceChildren(...children) { this.children = []; this.text = ''; this.append(...children); }
    add(option) { this.append(option); }
    insertRow() { const row = new Element('tr'); this.append(row); return row; }
    insertCell() { const cell = new Element('td'); this.append(cell); return cell; }
    setAttribute(name, value) {
      this.attributes[name] = String(value);
      const data = /^data-([\w-]+)$/.exec(name);
      if (data) this.dataset[data[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = String(value);
    }
    contains(node) {
      if (!node) return false;
      if (node === this) return true;
      return this.children.some(child => child !== this && typeof child !== 'string' && child.contains(node));
    }
    addEventListener(name, listener) { (this.listeners[name] ??= []).push(listener); }
    fire(name, event = {}) { return Promise.all((this.listeners[name] ?? []).map(listener => listener({ preventDefault() {}, ...event }))); }
    matches(selector) {
      return selector.split(',').some(part => {
        const simple = part.trim();
        const bare = simple.replace(':checked', '');
        const tag = /^[a-z]+/.exec(bare)?.[0];
        const rest = bare.slice(tag?.length ?? 0);
        const attribute = /^\[([\w-]+)="([^"]*)"\]$/.exec(rest);
        const dataPresence = /^\[data-([\w-]+)\]$/.exec(rest);
        return (!tag || this.tag === tag)
          && (!rest.startsWith('.') || this.className.split(' ').includes(rest.slice(1)))
          && (!dataPresence || dataPresence[1] in this.dataset || ('data-' + dataPresence[1]) in this.attributes)
          && (!rest.startsWith('#') || this.id === rest.slice(1))
          && (!attribute || (attribute[1].startsWith('data-')
            ? (this.attributes[attribute[1]] ?? this.dataset[attribute[1].slice(5)]) === attribute[2]
            : this.attributes[attribute[1]] === attribute[2]))
          && (!simple.endsWith(':checked') || this.checked === true);
      });
    }
    querySelectorAll(selector) {
      const found = [];
      const walk = node => {
        for (const child of node.children) {
          if (typeof child === 'string') continue;
          if (child === this) continue;
          if (child.matches(selector)) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
    focus() { document.activeElement = this; }
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    requestSubmit() { return this.fire('submit', { submittedFrom: 'keyboard' }); }
    scrollIntoView() { this.scrolled = true; }
  }
  const nodes = new Map();
  const page = Object.fromEntries(pages.map(href => [href, Object.assign(new Element('a'), { attributes: { href } })]));
  const document = {
    activeElement: null, visibilityState: 'visible',
    listeners: {}, addEventListener: Element.prototype.addEventListener, fire: Element.prototype.fire,
    createElement: tag => new Element(tag),
    createTextNode: text => Object.assign(new Element('#text'), { text }),
    getElementById(id) {
      const found = created.findLast(node => node.id === id);
      if (found) return found;
      if (!nodes.has(id)) nodes.set(id, Object.assign(new Element('div'), { id }));
      return nodes.get(id);
    },
    querySelectorAll: selector => created.concat(Object.values(page)).filter(node => node.matches(selector)),
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
  };
  const calls = [];
  const intervals = [];
  let pending = 0;
  let seed = 0;
  let holdGate = null;
  let releaseHold = null;
  let holdPredicate = null;
  const context = {
    document, URL, URLSearchParams, Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    location: { search, hash, href: 'http://127.0.0.1/xieshu/communication/' + search + hash },
    history: { replaceState(_state, _title, url) { context.location.search = new URL(url, context.location.href).search; } },
    crypto: { randomUUID: () => `key-${++seed}` },
    setInterval: listener => intervals.push(listener),
    fetch: async (url, { method = 'GET', body } = {}) => {
      pending++;
      // 真实请求隔一个事件循环才返回；脚本之后的处理都在微任务里完成。
      await new Promise(resolve => setImmediate(resolve));
      try {
        const sent = body && JSON.parse(body);
        if (holdPredicate?.(url, {method, body: sent})) await holdGate;
        calls.push({ method, url, body: sent });
        const reply = await routes.find(([pattern]) => pattern.test(url))[1](sent, { method, url });
        if (reply instanceof Error) throw reply;
        const { status = 200, body: payload } = reply;
        return { ok: status < 400, status, json: async () => payload };
      } finally {
        pending--;
      }
    },
  };
  context.window = context;
  const script = investigationDetails ? '../../packages/investigations/client/investigations.js'
    : observer ? '../../packages/issue-observer/client/observer.js' : '../../packages/communication/client/communication.js';
  const source = await readFile(new URL(script, import.meta.url), 'utf8');
  if (investigationDetails) await runInNewContext('(async () => {\n' + source + '\n})()', context);
  else runInNewContext(source, context);
  // 脚本的刷新与提交都不等待完成：等所有请求及其后续处理跑完再断言。
  const settle = async () => {
    do { await new Promise(resolve => setImmediate(resolve)); } while (pending);
  };
  await settle();
  const fireTick = () => Promise.all(intervals.map(listener => listener()));
  const tick = async () => {
    await fireTick();
    await settle();
  };
  return {
    context, calls, settle, tick, fireTick, node: id => document.getElementById(id),
    flush: async () => {
      for (let round = 0; round < 8; round += 1) await new Promise(resolve => setImmediate(resolve));
    },
    holdResponses(predicate) {
      holdPredicate = predicate;
      holdGate = new Promise(resolve => { releaseHold = resolve; });
      return () => {
        holdPredicate = null;
        releaseHold();
      };
    },
  };
}
