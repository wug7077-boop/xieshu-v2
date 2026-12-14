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

  // 4xx 拒绝后，下次提交生成新的 decisionId 和 operationKey。
  approveHandler = async () => {
    throw Object.assign(new Error('工单版本已变化'), { status: 409, code: 'revision-mismatch' });
  };
  await panel.approve();
  assert.equal(approveCalls.length, 3);
  assert.notEqual(approveCalls[2].decisionId, expectedDecisionId);
  assert.equal(byId('issue-approve-status').dataset.state, 'error');

  // 已卸载项目禁用批准按钮且不发请求。
  panel.render({ project: { state: 'removed', profile: { repository: 'acme/app' } } });
  assert.equal(byId('issue-approve-submit').disabled, true);
  await panel.approve();
  assert.equal(approveCalls.length, 3);
});
