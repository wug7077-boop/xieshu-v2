import assert from 'node:assert/strict';
import test from 'node:test';
import {
  diffStatusBadge,
  formatFieldValue,
  formatIssuePolicy,
  formatRevisionAdmission,
  issueFinalizationPanel,
  parseIssueNumber,
  previewStatusBadge,
} from '../packages/project-admin/client/issue-finalization.js';

test('工单编号与准入策略格式化覆盖全部来源与边界', () => {
  assert.equal(parseIssueNumber('419'), 419);
  assert.equal(parseIssueNumber(' 17 '), 17);
  assert.equal(parseIssueNumber(8), 8);
  for (const invalid of ['', '0', '-1', '1.5', '17a', null, undefined, 0, -3, 1.2]) {
    assert.equal(parseIssueNumber(invalid), null);
  }

  assert.equal(
    formatIssuePolicy({ admission: { issuePolicy: { value: 'required', source: 'project' } } }).text,
    '开启（required） · 来源：项目策略',
  );
  assert.equal(
    formatIssuePolicy({ admission: { issuePolicy: { value: 'required', source: 'profile' } } }).text,
    '开启（required） · 来源：项目清单',
  );
  assert.equal(
    formatIssuePolicy({ project: { profile: { repository: 'a/b' } } }).text,
    '关闭（off） · 来源：默认',
  );

  assert.equal(
    formatRevisionAdmission({ admission: { requireApprovedRevision: { value: true, source: 'container' } } }).text,
    '开启（只读） · 来源：容器覆盖',
  );
  assert.equal(
    formatRevisionAdmission({ admission: { requireApprovedRevision: { value: true, source: 'project' } } }).text,
    '开启（只读） · 来源：项目配置',
  );
  assert.equal(
    formatRevisionAdmission({ admission: { requireApprovedRevision: { value: false, source: 'default' } } }).text,
    '关闭（只读） · 来源：平台默认',
  );
  assert.equal(formatRevisionAdmission({}).text, '待核实（只读）');

  assert.deepEqual(previewStatusBadge('ready'), ['就绪', 'pass']);
  assert.deepEqual(previewStatusBadge('needs-attention'), ['需关注', 'fail']);
  assert.deepEqual(diffStatusBadge('matches'), ['与获批一致', 'pass']);
  assert.deepEqual(diffStatusBadge('changed'), ['已变化', 'warn']);
  assert.deepEqual(diffStatusBadge('unapproved'), ['未批准', 'warn']);
  assert.equal(formatFieldValue(null), '（空）');
  assert.equal(formatFieldValue('abc'), 'abc');
  assert.equal(formatFieldValue({ a: 1 }), '{"a":1}');
});

test('工单定稿只读面板渲染准入摘要、预览、逐字段差异、当前决定，并在切仓时隔离状态', async t => {
  const nodes = new Map();
  function createNode(tag = 'div', textContent = '') {
    return {
      tag,
      textContent,
      className: '',
      value: '',
      hidden: false,
      disabled: false,
      dataset: {},
      children: [],
      replaceChildren() { this.children = []; },
      append(...items) { this.children.push(...items); },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, createNode('div'));
    return nodes.get(id);
  }
  globalThis.document = {
    getElementById: byId,
    createElement: (tag) => createNode(tag),
  };
  t.after(() => { delete globalThis.document; });

  const calls = [];
  const responses = new Map([
    ['issue-preview:acme/one:419', {
      repository: 'acme/one', issue: 419, state: 'open', status: 'ready',
      card: {
        url: 'https://github.com/acme/one/issues/419',
        title: '工单定稿只读区',
        revision: 'a'.repeat(64),
        goal: '只读查看',
        scope: 'project-admin',
        acceptanceItems: { AC1: '预览一致', AC4: '展示来源' },
      },
    }],
    ['issue-diff:acme/one:419', {
      repository: 'acme/one', issue: 419, status: 'changed',
      differences: [{ field: 'acceptanceItems.AC1', approved: '旧文案', current: '预览一致' }],
    }],
    ['issue-readback:acme/one:419', {
      decisionId: 'dec-419',
      repository: 'acme/one',
      issue: 419,
      revision: 'b'.repeat(64),
      decidedAt: '2026-12-01T00:00:00.000Z',
      source: { type: 'project-cli', command: 'issue-approve' },
      card: {
        title: '工单定稿只读区',
        goal: '只读查看',
        scope: 'project-admin',
        acceptanceItems: { AC1: '旧文案' },
      },
    }],
  ]);

  const panel = issueFinalizationPanel({
    async request(body) {
      calls.push(body);
      const key = `${body.action}:${body.repository}:${body.issue}`;
      if (!responses.has(key)) throw new Error('unexpected ' + key);
      return responses.get(key);
    },
    add(parent, tag, text = '', className = '') {
      const child = createNode(tag, text);
      if (className) child.className = className;
      parent.append(child);
      return child;
    },
    badge(target, [label, tone]) {
      Object.assign(target, { textContent: label, className: tone });
    },
    facts(parent, entries) {
      parent.replaceChildren();
      for (const [label, value] of entries) {
        const div = createNode('div');
        div.append(createNode('dt', label), createNode('dd', value ?? '—'));
        parent.append(div);
      }
    },
    githubLink(parent, label, url) {
      const a = createNode('a', label);
      a.href = url;
      parent.append(a);
    },
    stamp(value) {
      return value ?? '—';
    },
  });

  const textOf = (node) => [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ');

  panel.render({
    project: { profile: { repository: 'acme/one' } },
    admission: {
      issuePolicy: { value: 'required', source: 'project' },
      requireApprovedRevision: { value: true, source: 'container' },
    },
  });
  assert.equal(byId('issue-policy-value').textContent, '开启（required） · 来源：项目策略');
  assert.equal(byId('revision-admission-value').textContent, '开启（只读） · 来源：容器覆盖');

  // 非法编号在前端直接拦截，不发请求。
  await panel.query('0');
  assert.equal(calls.length, 0);
  assert.equal(byId('issue-finalization-notice').dataset.state, 'error');

  // 有效编号并行查询预览、差异和回读。
  await panel.query('419');
  assert.deepEqual(calls, [
    { action: 'issue-preview', repository: 'acme/one', issue: 419 },
    { action: 'issue-diff', repository: 'acme/one', issue: 419 },
    { action: 'issue-readback', repository: 'acme/one', issue: 419 },
  ]);
  assert.equal(byId('issue-finalization-panels').hidden, false);
  assert.equal(byId('issue-preview-state').textContent, '就绪');
  assert.equal(byId('issue-diff-state').textContent, '已变化');
  assert.equal(byId('issue-readback-state').textContent, '已定稿');
  assert.match(textOf(byId('issue-preview-body')), /工单定稿只读区/);
  assert.match(textOf(byId('issue-diff-body')), /acceptanceItems\.AC1.*旧文案.*预览一致/);
  assert.match(textOf(byId('issue-readback-body')), /dec-419/);

  // 切换至另一个仓库，展示该仓配置并隐藏旧仓面板。
  panel.render({
    project: { profile: { repository: 'acme/two' } },
    admission: {
      issuePolicy: { value: 'off', source: 'default' },
      requireApprovedRevision: { value: false, source: 'default' },
    },
  });
  assert.equal(byId('issue-policy-value').textContent, '关闭（off） · 来源：默认');
  assert.equal(byId('revision-admission-value').textContent, '关闭（只读） · 来源：平台默认');
  assert.equal(byId('issue-finalization-panels').hidden, true);
  assert.equal(byId('issue-number').value, '');

  // 同仓后台重绘（如注入扫描完成）不清空用户输入中的工单号。
  byId('issue-number').value = '88';
  panel.render({
    project: { profile: { repository: 'acme/two' } },
    admission: {
      issuePolicy: { value: 'off', source: 'default' },
      requireApprovedRevision: { value: false, source: 'default' },
    },
  });
  assert.equal(byId('issue-number').value, '88');
});

test('查询在途切仓再切回后恢复可交互状态且不采纳迟到回执', async t => {
  const nodes = new Map();
  function createNode(tag = 'div', textContent = '') {
    return {
      tag, textContent, className: '', value: '', hidden: false, disabled: false, dataset: {}, children: [],
      replaceChildren() { this.children = []; },
      append(...items) { this.children.push(...items); },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const byId = id => (nodes.has(id) ? nodes.get(id) : (nodes.set(id, createNode()), nodes.get(id)));
  globalThis.document = { getElementById: byId, createElement: tag => createNode(tag) };
  t.after(() => { delete globalThis.document; });

  const resolvers = [];
  const panel = issueFinalizationPanel({
    request: () => new Promise(resolve => { resolvers.push(resolve); }),
    add: (p, tag, text = '') => { const c = createNode(tag, text); p.append(c); return c; },
    badge: (target, [label, tone]) => Object.assign(target, { textContent: label, className: tone }),
    facts: () => {},
    githubLink: () => {},
    stamp: value => value ?? '—',
  });

  const repoOne = { project: { profile: { repository: 'acme/one' } } };
  const repoTwo = { project: { profile: { repository: 'acme/two' } } };
  panel.render(repoOne);
  const inFlight = panel.query('12');
  assert.equal(byId('issue-query-submit').disabled, true);

  panel.render(repoTwo);
  panel.render(repoOne);
  assert.equal(byId('issue-query-submit').disabled, false);
  assert.equal(byId('issue-number').disabled, false);

  for (const resolve of resolvers) resolve(null);
  await inFlight;
  assert.equal(byId('issue-finalization-panels').hidden, true);
});

test('已有历史结果时在途查询切仓再切回，工单号、输入框、状态栏与面板统一回退到原工单', async t => {
  const nodes = new Map();
  function createNode(tag = 'div', textContent = '') {
    return {
      tag, textContent, className: '', value: '', hidden: false, disabled: false, dataset: {}, children: [],
      replaceChildren() { this.children = []; },
      append(...items) { this.children.push(...items); },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const byId = id => (nodes.has(id) ? nodes.get(id) : (nodes.set(id, createNode()), nodes.get(id)));
  globalThis.document = { getElementById: byId, createElement: tag => createNode(tag) };
  t.after(() => { delete globalThis.document; });
  const textOf = node => [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ');

  const pendingResolvers = [];
  const panel = issueFinalizationPanel({
    request(body) {
      if (body.issue === 10) {
        if (body.action === 'issue-preview') {
          return Promise.resolve({
            repository: body.repository, issue: 10, state: 'open', status: 'ready',
            card: { title: '工单十', revision: '1'.repeat(64), goal: '目标十', scope: '范围十', acceptanceItems: { AC1: '十' } },
          });
        }
        if (body.action === 'issue-diff') {
          return Promise.resolve({ repository: body.repository, issue: 10, status: 'matches', differences: [] });
        }
        return Promise.resolve({
          decisionId: 'dec-10', repository: body.repository, issue: 10, revision: '1'.repeat(64),
          decidedAt: '2026-12-01T00:00:00.000Z', source: { type: 'project-cli', command: 'issue-approve' },
          card: { title: '工单十', goal: '目标十', scope: '范围十', acceptanceItems: { AC1: '十' } },
        });
      }
      return new Promise(resolve => { pendingResolvers.push({ body, resolve }); });
    },
    add: (p, tag, text = '') => { const c = createNode(tag, text); p.append(c); return c; },
    badge: (target, [label, tone]) => Object.assign(target, { textContent: label, className: tone }),
    facts(parent, entries) {
      parent.replaceChildren();
      for (const [label, value] of entries) {
        const div = createNode('div');
        div.append(createNode('dt', label), createNode('dd', value ?? '—'));
        parent.append(div);
      }
    },
    githubLink: () => {},
    stamp: value => value ?? '—',
  });

  const repoA = { project: { profile: { repository: 'acme/alpha' } } };
  const repoB = { project: { profile: { repository: 'acme/beta' } } };
  panel.render(repoA);
  await panel.query('10');
  assert.equal(byId('issue-number').value, '10');
  assert.equal(byId('issue-finalization-notice').textContent, '已回读 acme/alpha #10。');
  assert.match(textOf(byId('issue-readback-body')), /dec-10/);

  // 场景 1：#20 在途切到 B，再切回 A（#20 在切回后才迟到返回）。
  const flight1 = panel.query('20');
  assert.equal(byId('issue-query-submit').disabled, true);
  panel.render(repoB);
  panel.render(repoA);
  assert.equal(byId('issue-query-submit').disabled, false);
  assert.equal(byId('issue-number').value, '10');
  assert.equal(byId('issue-finalization-notice').textContent, '已回读 acme/alpha #10。');
  assert.match(textOf(byId('issue-preview-body')), /#10.*工单十/);
  assert.match(textOf(byId('issue-readback-body')), /dec-10/);

  for (const item of pendingResolvers.splice(0)) {
    item.resolve(item.body.action === 'issue-readback' ? { decisionId: 'dec-20', issue: 20, revision: '2'.repeat(64) } : { status: 'unapproved', issue: 20 });
  }
  await flight1;
  assert.equal(byId('issue-number').value, '10');
  assert.equal(byId('issue-finalization-notice').textContent, '已回读 acme/alpha #10。');
  assert.doesNotMatch(textOf(byId('issue-readback-body')), /dec-20/);

  // 场景 2：#20 在途切到 B，在 B 停留期间 #20 返回，随后切回 A 仍保持 #10。
  const flight2 = panel.query('20');
  panel.render(repoB);
  for (const item of pendingResolvers.splice(0)) {
    item.resolve(item.body.action === 'issue-readback' ? { decisionId: 'dec-20', issue: 20, revision: '2'.repeat(64) } : { status: 'unapproved', issue: 20 });
  }
  await flight2;
  panel.render(repoA);
  assert.equal(byId('issue-number').value, '10');
  assert.equal(byId('issue-finalization-notice').textContent, '已回读 acme/alpha #10。');
  assert.match(textOf(byId('issue-readback-body')), /dec-10/);
});

test('工单定稿批准在预览 ready 后显示按钮、回执不明沿原决定 ID 重放，并渲染工作台批准人', async t => {
  const nodes = new Map();
  function createNode(tag = 'div', textContent = '') {
    return {
      tag, textContent, className: '', value: '', hidden: false, disabled: false, dataset: {}, children: [],
      replaceChildren() { this.children = []; },
      append(...items) { this.children.push(...items); },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const byId = id => (nodes.has(id) ? nodes.get(id) : (nodes.set(id, createNode()), nodes.get(id)));
  globalThis.document = { getElementById: byId, createElement: tag => createNode(tag) };
  t.after(() => { delete globalThis.document; });
  const textOf = node => [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ');

  const rev = 'c'.repeat(64);
  let idSeq = 0;
  const approveCalls = [];
  let approveHandler;
  let currentReadback = null;
  let currentDiffStatus = 'unapproved';

  const panel = issueFinalizationPanel({
    randomId: () => `uuid-${++idSeq}`,
    async request(body) {
      if (body.action === 'issue-preview') {
        if (body.issue === 50) {
          return {
            repository: body.repository, issue: 50, state: 'open', status: 'needs-attention',
            reason: '缺少验收条件', revision: 'd'.repeat(64), fields: { title: '未就绪' },
          };
        }
        return {
          repository: body.repository, issue: body.issue, state: 'open', status: 'ready',
          card: {
            title: '可批准工单', revision: rev, goal: '批准', scope: '工作台',
            acceptanceItems: { AC1: '通过' },
          },
        };
      }
      if (body.action === 'issue-diff') {
        return { repository: body.repository, issue: body.issue, status: currentDiffStatus, differences: [] };
      }
      if (body.action === 'issue-readback') {
        return currentReadback;
      }
      if (body.action === 'issue-approve') {
        approveCalls.push(body);
        return approveHandler(body);
      }
      throw new Error('unexpected action ' + body.action);
    },
    add: (p, tag, text = '') => { const c = createNode(tag, text); p.append(c); return c; },
    badge: (target, [label, tone]) => Object.assign(target, { textContent: label, className: tone }),
    facts(parent, entries) {
      parent.replaceChildren();
      for (const [label, value] of entries) {
        const div = createNode('div');
        div.append(createNode('dt', label), createNode('dd', value ?? '—'));
        parent.append(div);
      }
    },
    githubLink: () => {},
    stamp: value => value ?? '—',
  });

  panel.render({ project: { state: 'active', profile: { repository: 'acme/app' } } });

  // 非 ready 工单隐藏批准区。
  await panel.query('50');
  assert.equal(byId('issue-approve-bar').hidden, true);
  assert.equal(byId('issue-approve-submit').disabled, true);

  // ready 工单展示批准区与审阅版本。
  await panel.query('42');
  assert.equal(byId('issue-approve-bar').hidden, false);
  assert.equal(byId('issue-approve-revision').textContent, rev);
  assert.equal(byId('issue-approve-submit').disabled, false);

  // 首次提交返回 503 超时（回执不明），再次点击必须沿用同一 decisionId 与 operationKey。
  approveHandler = async () => {
    throw Object.assign(new Error('控制端响应超时'), { status: 503, code: 'control-end-timeout' });
  };
  await panel.approve();
  assert.equal(approveCalls.length, 1);
  assert.equal(approveCalls[0].confirmed, true);
  assert.equal(approveCalls[0].revision, rev);
  assert.equal(byId('issue-approve-status').dataset.state, 'error');
  assert.match(byId('issue-approve-submit').textContent, /重试/);

  const expectedDecisionId = approveCalls[0].decisionId;
  const expectedOperationKey = approveCalls[0].operationKey;
  approveHandler = async (body) => {
    const receipt = {
      decisionId: body.decisionId,
      repository: body.repository,
      issue: body.issue,
      revision: body.revision,
      decidedAt: '2026-12-14T00:00:00.000Z',
      source: { type: 'workbench', actorScope: 'wb-principal-99' },
      card: { title: '可批准工单', revision: rev, goal: '批准', scope: '工作台', acceptanceItems: { AC1: '通过' } },
    };
    currentReadback = receipt;
    currentDiffStatus = 'matches';
    return receipt;
  };
  await panel.approve();
  assert.equal(approveCalls.length, 2);
  assert.equal(approveCalls[1].decisionId, expectedDecisionId);
  assert.equal(approveCalls[1].operationKey, expectedOperationKey);
  assert.equal(byId('issue-diff-state').textContent, '与获批一致');
  assert.equal(byId('issue-readback-state').textContent, '已定稿');
  assert.match(textOf(byId('issue-readback-body')), /工作台（workbench）/);
  assert.match(textOf(byId('issue-readback-body')), /wb-principal-99/);
  // 同版本已有工作台定稿决定时按钮保持可点击，以便批准后才绑定任务对话的场景重新批准并推进 thread.finalization。
  assert.equal(byId('issue-approve-submit').disabled, false);
  assert.equal(byId('issue-approve-submit').textContent, '重新批准当前版本并同步任务对话');
  await panel.approve();
  assert.equal(approveCalls.length, 3);
  assert.notEqual(approveCalls[2].decisionId, expectedDecisionId);
  assert.notEqual(approveCalls[2].operationKey, expectedOperationKey);
  assert.equal(approveCalls[2].revision, rev);

  // 未批准工单 4xx 拒绝后，下次提交生成新的 decisionId 和 operationKey。
  currentReadback = null;
  currentDiffStatus = 'unapproved';
  await panel.query('45');
  approveHandler = async () => {
    throw Object.assign(new Error('工单版本已变化'), { status: 409, code: 'revision-mismatch' });
  };
  await panel.approve();
  assert.equal(approveCalls.length, 4);
  const rejectedDecisionId = approveCalls[3].decisionId;
  const rejectedOperationKey = approveCalls[3].operationKey;
  assert.equal(byId('issue-approve-status').dataset.state, 'error');
  await panel.approve();
  assert.equal(approveCalls.length, 5);
  assert.notEqual(approveCalls[4].decisionId, rejectedDecisionId);
  assert.notEqual(approveCalls[4].operationKey, rejectedOperationKey);

  // 已卸载项目禁用批准按钮且不发请求。
  panel.render({ project: { state: 'removed', profile: { repository: 'acme/app' } } });
  assert.equal(byId('issue-approve-submit').disabled, true);
  await panel.approve();
  assert.equal(approveCalls.length, 5);
});

test('回执不明在刷新工作台或预览变化后仍保留原操作键与决定 ID，直到核对落库或确认未落库', async t => {
  const nodes = new Map();
  function createNode(tag = 'div', textContent = '') {
    return {
      tag, textContent, className: '', value: '', hidden: false, disabled: false, dataset: {}, children: [],
      replaceChildren() { this.children = []; },
      append(...items) { this.children.push(...items); },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const byId = id => (nodes.has(id) ? nodes.get(id) : (nodes.set(id, createNode()), nodes.get(id)));
  globalThis.document = { getElementById: byId, createElement: tag => createNode(tag) };
  t.after(() => { delete globalThis.document; });

  const kv = new Map();
  const storage = {
    getItem: key => (kv.has(key) ? kv.get(key) : null),
    setItem: (key, value) => { kv.set(key, String(value)); },
    removeItem: key => { kv.delete(key); },
  };

  const rev1 = 'a'.repeat(64);
  const rev2 = 'b'.repeat(64);
  let idSeq = 0;
  let currentPreview = {
    repository: 'acme/app', issue: 42, state: 'open', status: 'ready',
    card: { title: '工单 R1', revision: rev1, goal: '目标', scope: '范围', acceptanceItems: { AC1: '通过' } },
  };
  let currentReadback = null;
  let currentDiffStatus = 'unapproved';
  const approveCalls = [];
  let approveHandler;

  const makePanel = () => {
    const panel = issueFinalizationPanel({
      storage,
      randomId: () => `reload-uuid-${++idSeq}`,
      async request(body) {
        if (body.action === 'issue-preview') return currentPreview;
        if (body.action === 'issue-diff') return { repository: body.repository, issue: body.issue, status: currentDiffStatus, differences: [] };
        if (body.action === 'issue-readback') return currentReadback;
        if (body.action === 'issue-approve') {
          approveCalls.push(body);
          return approveHandler(body);
        }
        throw new Error('unexpected ' + body.action);
      },
      add: (p, tag, text = '') => { const c = createNode(tag, text); p.append(c); return c; },
      badge: (target, [label, tone]) => Object.assign(target, { textContent: label, className: tone }),
      facts(parent, entries) {
        parent.replaceChildren();
        for (const [label, value] of entries) {
          const div = createNode('div');
          div.append(createNode('dt', label), createNode('dd', value ?? '—'));
          parent.append(div);
        }
      },
      githubLink: () => {},
      stamp: value => value ?? '—',
    });
    panel.render({ project: { state: 'active', profile: { repository: 'acme/app' } } });
    return panel;
  };

  // 场景 1：503 回执不明后刷新工作台（新建 panel 实例），再查 #42 并点击批准，仍沿用原 operationKey 与 decisionId。
  const panel1 = makePanel();
  await panel1.query('42');
  approveHandler = async () => {
    throw Object.assign(new Error('控制端响应超时'), { status: 503, code: 'control-end-timeout' });
  };
  await panel1.approve();
  assert.equal(approveCalls.length, 1);
  const firstOpKey = approveCalls[0].operationKey;
  const firstDecId = approveCalls[0].decisionId;
  assert.ok(kv.size > 0, 'uncertain attempt should be persisted in storage');

  // 模拟浏览器刷新：新建独立 panel 实例，仅共享 storage。
  const panel2 = makePanel();
  await panel2.query('42');
  assert.equal(byId('issue-approve-bar').hidden, false);
  assert.equal(byId('issue-approve-revision').textContent, rev1);
  assert.match(byId('issue-approve-submit').textContent, /重试/);
  assert.equal(byId('issue-approve-status').dataset.state, 'error');

  // 场景 2：如果此时工单预览已变为 R2，原待决尝试不会消失，仍要求先沿原键核对 R1，不能直接生成新 ID 批准 R2。
  currentPreview = {
    repository: 'acme/app', issue: 42, state: 'open', status: 'ready',
    card: { title: '工单 R2', revision: rev2, goal: '目标2', scope: '范围', acceptanceItems: { AC1: '通过' } },
  };
  await panel2.query('42');
  assert.equal(byId('issue-approve-bar').hidden, false);
  assert.equal(byId('issue-approve-revision').textContent, rev1);
  assert.match(byId('issue-approve-submit').textContent, /核对原待决批准回执/);

  // 点击核对发送原 (R1, firstDecId, firstOpKey)；若服务端返回 409 证明首次未落库，则清除待决并解锁 R2。
  approveHandler = async () => {
    throw Object.assign(new Error('工单版本已变化，请重新预览并定稿'), { status: 409, code: 'revision-mismatch' });
  };
  await panel2.approve();
  assert.equal(approveCalls.length, 2);
  assert.equal(approveCalls[1].revision, rev1);
  assert.equal(approveCalls[1].decisionId, firstDecId);
  assert.equal(approveCalls[1].operationKey, firstOpKey);
  assert.equal(kv.size, 0, '4xx confirms original attempt did not land and clears persisted record');
  assert.equal(byId('issue-approve-revision').textContent, rev2);
  assert.equal(byId('issue-approve-submit').textContent, '批准当前版本定稿');
  assert.match(byId('issue-approve-status').textContent, /已确认原待决批准未落库/);

  // 现在批准 R2，使用全新的 operationKey 与 decisionId，并模拟首次响应丢失但实际已落库。
  let landedReceipt;
  approveHandler = async (body) => {
    landedReceipt = {
      decisionId: body.decisionId,
      repository: body.repository,
      issue: body.issue,
      revision: body.revision,
      decidedAt: '2026-12-14T00:05:00.000Z',
      source: { type: 'workbench', actorScope: 'wb-principal-99' },
      card: currentPreview.card,
    };
    throw new Error('Failed to fetch');
  };
  await panel2.approve();
  assert.equal(approveCalls.length, 3);
  assert.equal(approveCalls[2].revision, rev2);
  assert.notEqual(approveCalls[2].decisionId, firstDecId);
  assert.notEqual(approveCalls[2].operationKey, firstOpKey);
  assert.ok(kv.size > 0);

  // 刷新工作台后，服务端 readback 已返回该 decisionId：自动核对完成并清掉持久化待办；
  // 按钮仍保持可点击，以便批准后才绑定任务对话时补推 thread.finalization。
  currentReadback = landedReceipt;
  currentDiffStatus = 'matches';
  const panel3 = makePanel();
  await panel3.query('42');
  assert.equal(kv.size, 0, 'matching readback decisionId reconciles and clears persisted attempt');
  assert.equal(byId('issue-approve-submit').disabled, false);
  assert.equal(byId('issue-approve-submit').textContent, '重新批准当前版本并同步任务对话');
  assert.match(byId('issue-approve-status').textContent, /已核对原定稿批准已落库/);

  // 场景 3：uncertain 待核对记录重试遇 403/401/408/429（授权受阻或限流）时不得清除持久化原键或声称未落库；
  // 恢复权限后再次点击仍沿原 operationKey/decisionId 核对成功。
  currentReadback = null;
  currentDiffStatus = 'unapproved';
  currentPreview = {
    repository: 'acme/app', issue: 60, state: 'open', status: 'ready',
    card: { title: '工单 60 R1', revision: rev1, goal: '目标', scope: '范围', acceptanceItems: { AC1: '通过' } },
  };
  await panel3.query('60');
  // 对照：首次（非 uncertain）即遇 403 时正常清除持久化并标为 rejected。
  approveHandler = async () => {
    throw Object.assign(new Error('凭据无权限'), { status: 403, code: 'forbidden' });
  };
  await panel3.approve();
  assert.equal(kv.size, 0, 'first-attempt 403 must not leave a pending uncertain record');
  assert.equal(byId('issue-approve-submit').textContent, '批准当前版本定稿');

  // 制造 uncertain 待决记录（503），随后预览变为 R2，重试遇 403 与 401 均保留原键且不声称未落库。
  approveHandler = async () => {
    throw Object.assign(new Error('控制端响应超时'), { status: 503, code: 'control-end-timeout' });
  };
  await panel3.approve();
  const uncertainOpKey = approveCalls.at(-1).operationKey;
  const uncertainDecId = approveCalls.at(-1).decisionId;
  assert.ok(kv.size > 0);

  currentPreview = {
    repository: 'acme/app', issue: 60, state: 'open', status: 'ready',
    card: { title: '工单 60 R2', revision: rev2, goal: '目标2', scope: '范围', acceptanceItems: { AC1: '通过' } },
  };
  const panel4 = makePanel();
  await panel4.query('60');
  for (const [status, msg] of [[403, '仓库授权已暂停'], [401, '凭据已失效'], [408, '请求超时'], [429, '请求过于频繁']]) {
    approveHandler = async () => {
      throw Object.assign(new Error(msg), { status });
    };
    await panel4.approve();
    assert.equal(approveCalls.at(-1).operationKey, uncertainOpKey);
    assert.equal(approveCalls.at(-1).decisionId, uncertainDecId);
    assert.equal(approveCalls.at(-1).revision, rev1);
    assert.ok(kv.size > 0, `status ${status} during uncertain retry must keep persisted keys`);
    assert.doesNotMatch(byId('issue-approve-status').textContent, /未落库/);
    assert.match(byId('issue-approve-status').textContent, /原操作键与决定 ID 已保留/);
    assert.match(byId('issue-approve-submit').textContent, /核对原待决批准回执/);
  }

  // 恢复权限后再次点击，沿原 operationKey/decisionId 核对成功并清除持久化记录。
  approveHandler = async (body) => ({
    decisionId: body.decisionId,
    repository: body.repository,
    issue: body.issue,
    revision: body.revision,
    decidedAt: '2026-12-14T00:10:00.000Z',
    source: { type: 'workbench', actorScope: 'wb-principal-99' },
    card: { title: '工单 60 R1', revision: rev1, goal: '目标', scope: '范围', acceptanceItems: { AC1: '通过' } },
  });
  await panel4.approve();
  assert.equal(approveCalls.at(-1).operationKey, uncertainOpKey);
  assert.equal(approveCalls.at(-1).decisionId, uncertainDecId);
  assert.equal(approveCalls.at(-1).revision, rev1);
  assert.equal(kv.size, 0, 'successful reconciliation clears persisted attempt');
});
