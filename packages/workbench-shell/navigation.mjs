import { readFile } from 'node:fs/promises';

// 工作台的页面入口。各插件只列出同一宿主里已装配的入口，避免指向不存在的页面。
export const entries = {
  home: {href: '/xieshu/projects/home', label: '工作台', path: '<path d="m3 10 9-7 9 7v11h-6v-7H9v7H3Z"/>'},
  issues: {href: '/xieshu/projects/issues', label: '工单管理', path: '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h4"/>'},
  approvals: {href: '/xieshu/projects/approvals', label: '审批与验收', path: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>'},
  precommit: {href: '/xieshu/precommit/', label: '门禁管理', path: '<path d="M4 21V4h16v17M9 21V9h6v12M2 21h20"/>'},
  platform: {href: '/xieshu/config/platform', label: '平台配置', path: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v4M8 21h8"/>'},
  system: {href: '/xieshu/projects/system', label: '运行与诊断', path: '<path d="M2 12h5l3-8 4 16 3-8h5"/>'},
  experiments: {
    href: '/xieshu/experiments/',
    label: '流程试验',
    path:
      '<path d="M10 2v7.3L4.7 18.6a2 2 0 0 0 1.7 3h11.2a2 2 0 0 0 1.7-3L14 9.3V2"/><path d="M8.5 2h7"/><path d="M7.5 15h9"/>',
  },
  deliveries: {
    href: '/xieshu/experiments/deliveries',
    label: '交付记录',
    path: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4Z"/>',
  },
  orchestration: {
    href: '/xieshu/orchestration/',
    label: '任务看板',
    path: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><path d="M10 6.5h4M17.5 10v4"/>',
  },
  projects: {
    href: '/xieshu/projects/',
    label: '项目列表',
    path:
      '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  },
  'repo-governance': {
    href: '/xieshu/repo-governance/',
    label: '治理中心',
    path: '<path d="M12 3 4 7v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V7l-8-4Z"/><path d="m9 12 2 2 4-4"/>',
  },
  'gate-diagnostics': {
    href: '/xieshu/gate-diagnostics/',
    label: '门禁诊断',
    path: '<path d="M9 3h6M10 3v6l-5 8a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-8V3M8 15h8"/>',
  },
  agents: {
    href: '/xieshu/agents/',
    label: 'Agent 管理',
    path: '<path d="M4 6h4m4 0h8M4 12h10m4 0h2M4 18h2m4 0h10"/><circle cx="10" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="8" cy="18" r="2"/>',
  },
  'container-config': {
    href: '/xieshu/config/',
    label: '项目配置',
    path: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-11h3m-3 6h3"/>',
  },
  investigations: {
    href: '/xieshu/investigations/',
    label: '调查研究',
    path: '<path d="M5 3h14v18H5zM8 8h8M8 12h8m-8 5 2 2 4-4"/>',
  },
  worktrees: {
    href: '/xieshu/worktrees/',
    label: '工作树',
    path:
      '<circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9"/><path d="M12 12v3"/>',
  },
  communication: {
    href: '/xieshu/communication/',
    label: '任务对话',
    path: '<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>',
  },
  observer: {
    href: '/xieshu/observer/',
    label: '观察者情报',
    path: '<path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/>',
  },
  ci: {
    href: '/xieshu/ci/',
    label: 'CI 运行',
    path:
      '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  },
  quality: {
    href: '/xieshu/quality/',
    label: '测试中心',
    path: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7 12 3 3 7-7"/>',
  },
};

const mounted = new WeakMap();
const legacyRedirects = new WeakMap();

// Scope entries to the Cordis host and remove them when the owning plugin unloads.
export function registerNavigation(ctx, ...keys) {
  const pages = mounted.get(ctx.root) ?? new Set();
  mounted.set(ctx.root, pages);
  ctx.effect(() => {
    for (const key of keys) pages.add(key);
    return () => { for (const key of keys) pages.delete(key); };
  });
  return () => Object.keys(entries).filter(key => pages.has(key));
}

export function createLegacyRedirectHandler(origin, legacyMount, targetHref) {
  const expectedHost = new URL(origin).host;
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.host !== expectedHost || (req.headers.origin && req.headers.origin !== origin)) {
      return json(403, { error: '请从本机工作台地址访问' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return json(405, { error: '不支持该操作' });
    }
    const { pathname, search } = new URL(req.url, origin);
    if (pathname === legacyMount || pathname === legacyMount + '/') {
      res.writeHead(308, { Location: targetHref + search });
      return res.end();
    }
    return json(404, { error: '路径不存在' });
  };
}

// Ref-counted legacy redirect so co-mounted bundles share one prefix route without colliding.
export function registerLegacyRedirect(ctx, host, legacyMount, targetHref) {
  let table = legacyRedirects.get(ctx.root);
  if (!table) {
    table = new Map();
    legacyRedirects.set(ctx.root, table);
  }
  ctx.effect(() => {
    let slot = table.get(legacyMount);
    if (!slot) {
      const handler = createLegacyRedirectHandler(host.getOrigin(), legacyMount, targetHref);
      const unregister = host.register({ kind: 'prefix', path: legacyMount, handler });
      slot = { count: 0, unregister };
      table.set(legacyMount, slot);
    }
    slot.count += 1;
    return () => {
      slot.count -= 1;
      if (slot.count <= 0) {
        table.delete(legacyMount);
        return slot.unregister();
      }
    };
  });
}

export function readShellCss() {
  return readFile(new URL('./shell.css', import.meta.url));
}

const sections = [
  ['', ['home']],
  ['项目管理', ['projects', 'container-config']],
  ['需求与执行', ['issues', 'observer', 'orchestration', 'investigations', 'communication', 'worktrees']],
  ['交付管理', ['deliveries', 'approvals', 'ci']],
  ['质量与治理', ['quality', 'repo-governance', 'precommit']],
  ['系统管理', ['platform', 'agents', 'system', 'gate-diagnostics', 'experiments']],
];

export function withNavigation(html, available) {
  const marker = /<!-- workbench-navigation:([\w-]+) -->/;
  const current = marker.exec(html)?.[1];
  if (!current) return html;
  const mounted = new Set(available.filter(key => Object.hasOwn(entries, key)));
  const integrated = mounted.has('home');
  const home = integrated ? entries.home.href : entries[current]?.href ?? entries[available[0]]?.href ?? '/';
  const parent = {observer: 'issues', 'gate-diagnostics': 'system'};
  const active = mounted.has(parent[current]) ? parent[current] : current;
  const items = sections.map(([name, keys]) => {
    const links = keys.filter(key => mounted.has(key) && !mounted.has(parent[key])).map(key => {
      const {href, label, path} = entries[key];
      return `<a class="wb-item" href="${href}"${active === key ? ' aria-current="page"' : ''} data-page="${key}"><svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>${label}</a>`;
    }).join('');
    return links && name ? `<details class="wb-group" open><summary>${name}</summary>${links}</details>` : links;
  }).join('');
  const scope = integrated ? `<label class="wb-scope">${['system', 'platform', 'experiments'].includes(current) ? '返回项目' : '当前项目'}<select id="wb-project" aria-label="切换项目"><option value="">${current === 'agents' ? '全局默认' : '全部项目'}</option></select></label>` : '';
  const context = integrated ? `<div class="wb-trail"><a href="${home}" id="wb-home">工作台</a><span id="wb-breadcrumb"></span><div id="wb-related" class="wb-links"></div><button class="btn sm" id="wb-copy" type="button">复制链接</button></div><script src="/xieshu/projects/workspace.js"></script>` : '';
  return html.replace(marker,
    `<div class="wb" data-current="${current}" data-mounted="${[...mounted].join(' ')}"><aside class="wb-nav"><div class="wb-nav-inner"><a class="wb-brand" href="${home}"><span class="wb-mark" aria-hidden="true">枢</span><span><b>协枢</b><small>项目工作台</small></span></a>${scope}${integrated ? '<button type="button" class="btn sm" id="wb-menu-toggle" aria-controls="wb-menu" aria-expanded="false" hidden>工作台菜单</button>' : ''}<nav id="wb-menu" class="wb-menu" aria-label="工作台导航">${items}</nav></div></aside><div class="wb-main-shell">${context}`)
    .replace('</body>', '</div></div></body>');
}
