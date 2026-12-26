// Use the URL as the only selection. A new project always starts with a clean object URL.
(() => {
  const shell = document.querySelector('.wb');
  const current = shell.dataset.current;
  const mounted = new Set(shell.dataset.mounted.split(' '));
  const picker = document.querySelector('#wb-project');
  const links = [...shell.querySelectorAll('.wb-item')];
  const destinations = new Map(links.map(link => [link.dataset.page, link.pathname]));
  destinations.set('communication','/xieshu/communication/');
  destinations.set('investigations','/xieshu/investigations/');
  destinations.set('observer', '/xieshu/observer/');
  destinations.set('gate-diagnostics', '/xieshu/gate-diagnostics/');
  const globalPages = ['system', 'platform', 'experiments'];
  const key = page => globalPages.includes(page) ? 'context' :
    ['planning','communication', 'investigations', 'repo-governance', 'quality'].includes(page) ? 'repository' : 'repo';
  const valid = value => /^[\w.-]+\/[\w.-]+$/.test(value ?? '');
  function selected() {
    const params = new URLSearchParams(location.search);
    const repo = (current === 'quality' && new URLSearchParams(location.hash.slice(1)).get('repo')) ||
      params.get(key(current)) || params.get('repo') || params.get('repository') || '';
    return valid(repo) ? repo : '';
  }
  function href(page, repo = selected(), params = {}) {
    if (!mounted.has(page) || !destinations.has(page)) return null;
    const url = new URL(destinations.get(page), location.origin);
    if (valid(repo)) url.searchParams.set(key(page), repo);
    for (const [name, value] of Object.entries(params)) if (value != null) url.searchParams.set(name, value);
    return url.pathname + url.search;
  }
  function option(repo) {
    if (!valid(repo) || [...picker.options].some(o => o.value === repo)) return;
    picker.add(new Option(repo, repo));
  }
  const related = {
    issues: ['orchestration','deliveries'], orchestration:['issues','approvals','worktrees'],
    investigations:['issues','communication'], communication:['issues','investigations'],
    observer:['issues','communication'], worktrees:['orchestration','gate-diagnostics'],
    approvals:['orchestration','deliveries'], deliveries:['ci','gate-diagnostics'], ci:['deliveries','quality'],
    quality:['repo-governance','ci'], 'repo-governance':['quality','gate-diagnostics'],
    'gate-diagnostics':['system','deliveries'],
    'container-config':['projects','agents'], agents:['container-config','platform'],
    experiments:['system'], system:['platform'], platform:['system'],
  };
  const relatedLinks = document.querySelector('#wb-related');
  function sync() {
    const repo = selected();
    option(repo);
    picker.value = repo;
    picker.title = repo || picker.options[0].textContent;
    for (const link of links) link.href = href(link.dataset.page, repo);
    for (const link of shell.querySelectorAll('#wb-home,.wb-brand')) link.href = href('home', repo);
    relatedLinks.replaceChildren();
    for (const target of related[current] ?? []) {
      if (!mounted.has(target)) continue;
      const item = document.createElement('a');
      item.href = href(target,repo);
      item.textContent = links.find(link => link.dataset.page === target)?.textContent ?? '门禁诊断';
      relatedLinks.append(item);
    }
    const scope = globalPages.includes(current) || (current === 'agents' && !repo) ? '平台全局' : repo || '全部项目';
    const title = current === 'planning' ? '任务讨论' : document.querySelector('h1')?.textContent ?? '';
    document.querySelector('#wb-breadcrumb').textContent = [scope, current === 'home' ? '' : title].filter(Boolean).join('  /  ');
  }
  function select(repo) {
    const url = new URL(location.href);
    for (const name of ['repo', 'repository', 'context']) url.searchParams.delete(name);
    if (repo) url.searchParams.set(key(current), repo);
    history.replaceState(history.state, '', url);
    sync();
  }
  picker.onchange = () => {
    const page = current === 'observer' ? 'issues' : current;
    location.assign(href(page, picker.value));
  };
  document.querySelector('#wb-copy').onclick = async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(location.href);
      button.textContent = '已复制';
    } catch { button.textContent = '请复制地址栏链接'; }
    setTimeout(() => { button.textContent = '复制链接'; }, 2200);
  };
  window.workbench = {selected, href, select, sync, has: page => mounted.has(page)};
  sync();
  if (mounted.has('communication') && !['home', 'approvals'].includes(current)) {
    import('./activity-live.js').then(({follow}) => follow({
      onData() {}, onFailure() {}, onState() {},
    })).catch(() => { /* Individual plugin pages remain usable without the inbox. */ });
  }
  // Existing plug-ins update their own deep links with pushState/replaceState.
  if (window.navigation) navigation.addEventListener('currententrychange', sync);
  window.addEventListener('popstate', sync);
  window.addEventListener('hashchange', sync);
  document.addEventListener('DOMContentLoaded', () => {
    sync();
    const toggle = document.querySelector('#wb-menu-toggle');
    const menu = document.querySelector('#wb-menu');
    const narrow = matchMedia('(max-width:760px)');
    function showMenu(open) {
      toggle.hidden = !narrow.matches;
      toggle.setAttribute('aria-expanded', String(open));
      menu.hidden = !open;
    }
    toggle.onclick = () => showMenu(menu.hidden);
    narrow.addEventListener('change', () => showMenu(!narrow.matches));
    showMenu(!narrow.matches);
  });
  fetch('/xieshu/projects/api/repositories').then(async response => {
    if (!response.ok) throw Error();
    (await response.json()).forEach(option);
    sync();
  }).catch(() => { const error = new Option('项目列表读取失败，请刷新'); error.disabled = true; picker.add(error); });
})();
