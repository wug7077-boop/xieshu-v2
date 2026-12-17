import assert from 'node:assert/strict';
import test from 'node:test';
import { injectionPanel } from '../packages/project-admin/client/injection.js';

test('项目扫描、切换及共享底座窗口分别呈现该作用域的 Codex Hook 和项目告警', async t => {
  const nodes = new Map();
  function element(textContent = '') {
    return {
      textContent, dataset: {}, children: [],
      replaceChildren() { this.children = []; },
      focus() {},
      showModal() { this.open = true; },
      close() { this.open = false; },
    };
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  globalThis.document = { getElementById: node };
  t.after(() => { delete globalThis.document; });

  const disabled = 'test/disabled';
  const enabled = 'test/enabled';
  const hookId = 'user-stop-hook-codex';
  let launcherStatus = 'pass';
  let installed = true;
  const requests = [];
  function request({action, scope, repository}) {
    assert.equal(action, 'injection-status');
    requests.push(repository ?? scope);
    const runtimeStatus = scope === 'user' ? 'unknown' : repository === disabled ? 'disabled' : 'trusted';
    return {
      scope, repository,
      sharedDependencies: {count: 0, projects: []},
      items: [
        ...(repository ? [
          {id: 'stop-hook-codex', scope: 'repository', status: 'missing', advisory: true},
          {id: 'document-governance', scope: 'repository', status: 'missing', advisory: true},
        ] : []),
        {id: 'hook-launcher', scope: 'user', status: launcherStatus},
        {id: 'user-codex-hook-trust', scope: 'user', status: 'pass'},
        {id: hookId, scope: 'user', event: 'Stop', ...(installed
          ? {configurationStatus: 'pass', runtimeStatus, status: runtimeStatus === 'trusted' ? 'pass' : runtimeStatus}
          : {status: 'missing'})},
      ],
    };
  }
  let selected = disabled;
  const panel = injectionPanel({
    request,
    add(parent, tag, text) {
      const child = element(text);
      parent.children.push(child);
      return child;
    },
    badge(target, [label, tone]) { Object.assign(target, {textContent: label, className: tone}); },
    onChange() { panel.render(selected); },
  });
  function select(repo) {
    selected = repo;
    panel.render(repo);
  }
  const itemStatus = (list, id) => list.children.find(row => row.dataset.item === id)?.dataset.status;
  const projectItems = node('shared-injection-items');
  const alerts = node('shared-injection-alerts');

  await panel.scan([enabled, disabled], selected);
  await t.test('扫描后两张项目卡各自采用有效的运行状态', () => {
    assert.deepEqual(requests, [disabled, enabled]);
    assert.equal(itemStatus(projectItems, hookId), 'disabled');
    assert.equal(alerts.hidden, false);
    assert.equal(itemStatus(node('document-governance-status'), 'document-governance'), 'missing');
    assert.equal(itemStatus(node('local-injection-items'), 'document-governance'), undefined);
    assert.equal(node('injection-state').className, 'warn');
    assert.equal(panel.attention(disabled), '注入待补齐（1 项）');
    assert.equal(panel.attention(enabled), '');
    select(enabled);
    assert.equal(itemStatus(projectItems, hookId), undefined);
    assert.equal(alerts.hidden, true);
    assert.equal(node('injection-state').className, 'pass');
  });

  await t.test('独立共享窗口使用用户作用域，启动器冲突同步至两个项目', async () => {
    launcherStatus = 'conflict';
    await node('shared-injection').onclick();
    const dialogItems = node('injection-dialog-content').children.at(-1);
    assert.equal(itemStatus(dialogItems, hookId), 'unknown');
    node('close-injection').onclick();
    for (const [repo, status] of [[disabled, 'disabled'], [enabled, undefined]]) {
      select(repo);
      assert.equal(itemStatus(projectItems, hookId), status);
      assert.equal(itemStatus(projectItems, 'hook-launcher'), 'conflict');
      assert.equal(alerts.hidden, false);
      assert.equal(panel.attention(repo), '注入存在冲突');
    }
  });

  await t.test('共享 Hook 移除后项目重新读取共享配置', async () => {
    installed = false;
    launcherStatus = 'pass';
    await node('shared-injection').onclick();
    await new Promise(resolve => setImmediate(resolve));
    for (const repo of [disabled, enabled]) {
      select(repo);
      assert.equal(itemStatus(projectItems, hookId), 'missing');
      assert.equal(panel.attention(repo), '注入待补齐（1 项）');
    }
  });
});
