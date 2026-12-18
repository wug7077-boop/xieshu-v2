// Snapshot first, then subscribe from its cursor. The stream carries no commands.
const endpoint = '/xieshu/communication/api/activity';
export async function pageOfEvents(repository, before, signal) {
  const query = new URLSearchParams({limit:'50'});
  if (repository) query.set('repository',repository);
  if (before) query.set('before',before);
  const response = await fetch(endpoint + '?' + query,{signal,cache:'no-store'});
  const data = await response.json();
  if (!response.ok || !Array.isArray(data.open) || !Array.isArray(data.events) || !data.cursor) {
    throw Object.assign(new Error(data.error || '控制端未返回有效的事件快照'),{status:response.status});
  }
  if (repository && [...data.events,...data.open].some(e => e.repository.toLowerCase() !== repository.toLowerCase())) {
    throw Error('事件项目与当前选择不匹配');
  }
  return data;
}

export function updateBadge(count) {
  const item = document.querySelector('.wb-item[data-page=approvals]');
  if (!item) return;
  if (count) item.dataset.count = count;
  else delete item.dataset.count;
  let badge = document.querySelector('.wb-inbox');
  if (!badge) {
    badge = document.createElement('a');
    badge.className = 'wb-inbox';
    document.querySelector('#wb-copy').before(badge);
  }
  badge.href = window.workbench.href('approvals','');
  badge.textContent = '待处理 ' + count;
  badge.hidden = !count || item.hasAttribute('aria-current');
}

const notificationsKey = 'xieshu:activity:notifications';
export function notifyEnabled() {
  try { return window.Notification?.permission === 'granted' && localStorage.getItem(notificationsKey) === 'on'; }
  catch {return false;}
}
export async function changeNotifications() {
  if (notifyEnabled()) localStorage.removeItem(notificationsKey);
  else {
    if (!window.Notification || await Notification.requestPermission() !== 'granted') {
      throw Error('浏览器未授权桌面通知，页面内仍会实时更新。');
    }
    localStorage.setItem(notificationsKey, 'on');
  }
}

function notify(row) {
  if (!notifyEnabled() || document.visibilityState !== 'hidden') return;
  try {
    // Keep questions, decisions and private task text off the lock screen.
    const note = new Notification('协枢 · 有新的待办',{body:'请打开工作台核对项目和任务。',tag:'xieshu-'+row.id});
    note.onclick = () => {
      note.close();
      window.focus();
      location.assign(window.workbench.href('approvals',row.repository,{event:row.id}));
    };
  } catch { /* Some mobile browsers only support service-worker notifications. */ }
}

export function follow({repository = '', onData, onState, onFailure}) {
  let source, request, timer, stopped = false, pending = false, known, seq = 0;
  function reset() {
    clearTimeout(timer);
    request?.abort();
    request = null;
    source?.close();
    source = null;
    seq++;
  }
  function fail(message) {
    reset();
    updateBadge(null);
    onFailure(message);
    onState('正在重连','offline');
    if (!stopped) timer = setTimeout(refresh,8000);
  }
  function subscribe(cursor) {
    const query = new URLSearchParams({after:cursor});
    if (repository) query.set('repository',repository);
    const stream = source = new EventSource(endpoint + '/stream?' + query);
    stream.onopen = () => { if (stream === source) onState('实时接收','live'); };
    stream.addEventListener('activity',() => {
      if (source !== stream) return;
      if (request) pending = true;
      else {
        clearTimeout(timer);
        timer = setTimeout(refresh,150);
      }
    });
    stream.onerror = () => {
      if (source === stream) fail('事件连接中断，重新核对权限和待办后才能继续处理。');
    };
  }
  async function refresh() {
    if (stopped || request) {pending = !stopped;return;}
    const mine = ++seq;
    clearTimeout(timer);
    const controller = request = new AbortController();
    try {
      const data = await pageOfEvents(repository,null,controller.signal);
      if (mine !== seq) return;
      const ids = new Set(data.open.map(o => o.id));
      if (known) for (const row of data.open) if (!known.has(row.id)) notify(row);
      known = ids;
      updateBadge(ids.size);
      onData(data);
      if (!source) {
        onState('连接中','connecting');
        subscribe(data.cursor);
      }
      // A periodic authoritative refresh also covers legacy data without an event.
      timer = setTimeout(refresh,60000);
    } catch (e) {
      if (mine === seq) fail(e.message);
    } finally {
      if (mine === seq) {
        request = null;
        if (pending) {pending = false;clearTimeout(timer);timer = setTimeout(refresh,100);}
      }
    }
  }
  function stop() {stopped = true;reset();}
  function resume() {stopped = false;refresh();}
  window.addEventListener('pagehide',stop);
  window.addEventListener('pageshow',e => {if (e.persisted) resume();});
  window.addEventListener('online',refresh);
  document.addEventListener('visibilitychange',() => {
    if (document.hidden && !notifyEnabled()) stop();
    else if (!document.hidden) resume();
  });
  refresh();
  return refresh;
}
