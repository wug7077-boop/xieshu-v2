// 门禁管理的唯一规则索引：交付检查列出全部规则，项目规则与工作树 Hook 各取自己作用域的条目。
// 本模块只按所选对象推导，不碰 DOM；没有专用投影的规则按条目声明显示，不标通过。

export const stages = Object.freeze({commit: '提交前', submit: '交卷前', publish: '候选推送前', merge: '合并前'});

const scopes = Object.freeze({
  worktree: ['工作树级', '只作用于所选工作树，不改项目设置'],
  project: ['项目级', '按接入项目保存，切换工作树不变'],
  candidate: ['当前候选', '跟随当前 PR 与完整候选 SHA'],
});

// 阶段名称与「真实交付」页（experiment-workbench/client/deliveries.js）一致，由测试核对两处相同。
const phaseNames = Object.freeze({
  registered: '工单已登记',
  'awaiting-worktree-plan': '等待核对建树计划',
  launching: '正在创建工单工作树',
  'awaiting-worktree-reconciliation': '等待核对原建树回执',
  'awaiting-task-conversation': '等待接入任务对话',
  delivering: '已启动交付工作流',
  'collecting-candidates': '收集切片候选',
  'ready-for-integration': '待整合',
  'preparing-integration': '正在生成整合候选',
  'integration-blocked': '整合待核对',
  'needs-attention': '发布待处理',
  'discovering-candidate': '等待候选',
  'awaiting-review': '等待独立审查',
  publishing: '发布候选',
  'checking-ci': '等待 CI',
  'awaiting-approval': '等待批准',
  'rechecking-for-merge': '合并前复核',
  merging: '正在合并',
  merged: '已合并',
  'sending-feedback': '发送失败反馈',
  'awaiting-feedback-reconciliation': '等待反馈回执核对',
  'awaiting-repair-candidate': '等待返修候选',
  'awaiting-merge-reconciliation': '等待核对合并回执',
  'awaiting-publication-reconciliation': '等待发布回读核对',
  'awaiting-initial-push-reconciliation': '等待核对首次推送',
  'pushing-initial-candidate': '正在准备首个候选分支',
  'creating-initial-pr': '发布首个 PR',
  'awaiting-initial-publication-reconciliation': '等待找回首个 PR',
  'confirming-created-pr': '核对已创建的 PR',
  'reconciliation-required': '需要人工核对',
  'repair-budget-exhausted': '返修次数已用完',
});
const executionNames = Object.freeze({
  RUNNING: '运行中', COMPLETED: '已完成', FAILED: '执行失败', CANCELED: '已取消',
  TERMINATED: '已终止', TIMED_OUT: '已超时', CONTINUED_AS_NEW: '已续办',
});

const localHistory = '无执行记录。Hook 只将检查结果写入本次 Git 命令输出。';
const hookStates = {
  uninstalled: ['未安装'], enabled: ['已启用', 'ok'], disabled: ['已禁用'],
  unavailable: ['不可用', 'warn'], invalid: ['配置无效', 'warn'],
};
export const hookLabel = state => hookStates[state]?.[0] ?? '待核实';

// kind 决定门禁汇总如何取舍：block 是当前阻断，wait 是当前等待，其余不进入首屏。
const tag = (kind, label, tone) => ({kind, label, tone: tone ?? ''});
const chip = ([label, tone]) => ({label, tone: tone ?? ''});
const waiting = tag('none', '待核实');
const absent = tag('none', '无证据');
const unavailable = tag('none', '不可用', 'warn');
const notApplicable = tag('na', '不适用');
const unentered = tag('none', '未进入');
const unexecuted = tag('none', '尚未执行');
const noRecord = tag('none', '无执行记录');
const checks = {passed: tag('pass', '已通过', 'ok'), failed: tag('block', '未通过', 'bad'),
  pending: tag('wait', '待通过', 'warn'), stale: tag('wait', '候选已变化', 'warn')};
const sources = {index: '签收索引', history: '签收的 Temporal 历史', live: 'Temporal 在线历史'};

function policyRules(policy) {
  if (!policy) return '—';
  const rules = policy.rules.map(({id, path}) => id + ' · ' + path);
  const exceptions = policy.exceptions.map(({rule, path, taskId}) => '例外 · ' + rule + ' · ' + path + ' · ' + taskId);
  return [...rules, ...exceptions].join('\n') || '没有项目自定义规则';
}

function runEvent(state, event) {
  return [sources[state.run.evidenceSource], state.run.workflowId, 'Run ' + state.run.runId,
    '事件 #' + event.eventId].join(' · ');
}

function runStatus(state, message) {
  if (!state.task) return '请选择工单或交付 Run。';
  if (state.run?.status === 'loading') return '正在读取所选 Run…';
  return state.run?.reason || (!state.task.runId && state.deliveries?.reason) || message;
}

function missingState(state) {
  if (state.run?.status === 'unavailable' || (!state.task?.runId && state.deliveries?.status === 'unavailable')) return unavailable;
  return state.task && (!state.run || state.run.status === 'missing') ? absent : waiting;
}

function candidateScope(state) {
  const {run} = state;
  return run?.candidateSha ? [run.pr || '尚无可核对的 PR', run.candidateSha].join('\n') : '暂无候选 SHA';
}

function pin({task, run}) {
  const snapshot = task?.policy;
  const digest = run?.gateEvidence?.pathPolicyDigest;
  if (digest && digest !== snapshot?.digest) return {state:'unavailable', reason:'所选 Run 的策略摘要与项目登记快照无法核对'};
  if (digest === null && snapshot?.state === 'pinned') return {state:'off', reason:'所选 Run 启动时未绑定敏感路径策略'};
  if (!snapshot && digest === null) return {state:'off'};
  return snapshot ?? {state:'unknown'};
}

function pinnedPolicy(policy) {
  if (policy.reason) return policy.reason;
  if (policy.state === 'pinned') return policy.version + '\n绑定摘要 ' + policy.digest;
  return policy.state === 'off' ? '未配置固定策略' : '待核实';
}

const pathModes = {open: '一般路径模式', strict: '严格白名单'};
const pathModesNote = '当前设置只影响之后登记的新普通工单。普通工单在登记时固定白名单开关、实际路径清单和敏感路径策略，' +
  '并沿用整个交付：开关关闭时只按敏感路径门禁核对，开启时另按固定的清单逐文件核对。模式引入前登记的工单沿用原判断；' +
  '编辑清单、切换开关、返修或重启 Worker 不改变已登记的范围，并行切片沿用冻结范围。';

/** 普通工单登记时固定的路径模式；legacy 表示引入路径模式前的登记。 */
function pinnedMode(policy) {
  if (policy.state === 'pinned') return pathModes[policy.mode] ? policy.mode : 'legacy';
  return policy.state === 'off' ? 'legacy' : 'unknown';
}

function fixedAllowlist(policy) {
  if (policy.reason) return policy.reason;
  if (policy.mode === 'strict') return '严格白名单 开启 · ' + policy.allowlist.length + ' 条路径\n' + policy.allowlist.join('\n');
  return {open: '严格白名单 关闭 · 按敏感路径门禁核对',
    legacy: policy.state === 'pinned' ? '模式引入前登记：已固定敏感路径策略，不核对路径白名单'
      : '模式引入前登记：未固定路径策略，按原交付项目清单逐文件核对',
    unknown: '待核实'}[pinnedMode(policy)];
}

/** 所选 Run 启动时实际固定的路径模式；缺证据或与登记对不上时说明待核实的原因。 */
function runPathMode(state, policy) {
  const {run} = state;
  if (!run) return state.task ? '此工单尚无可读取的交付 Run。' : '选择交付 Run 后核对其启动时的路径模式。';
  if (run.status === 'loading') return '正在读取所选 Run…';
  if (run.status !== 'available') return run.reason || '待核实。';
  const {pathMode} = run.gateEvidence ?? {};
  if (pathMode === undefined) return '执行来源缺少路径模式，此 Run 实际采用的路径检查待核实。';
  if (policy.state === 'unavailable' || (policy.state === 'off' && policy.reason)) {
    return '所选 Run 与工单登记的策略摘要无法核对，待核实。';
  }
  if (pathMode === null) return pinnedMode(policy) === 'legacy'
    ? '启动时未固定路径模式，按原判断执行。' : '启动时未固定路径模式，与登记不符，待核实。';
  return pathMode === policy.mode ? '启动时固定为' + pathModes[pathMode] + '，与登记一致。'
    : '启动时固定为' + pathModes[pathMode] + '，与登记不符，待核实。';
}

function pathScope(state, policy) {
  if (state.task?.sliceCollection) return {status: ['适用'], details:
    '收集时按各切片冻结计划的允许路径验收。发布范围随交付方式确定，请选择对应的发布子 Run 核对。'};
  // 登记为已固定策略、所选 Run 却未绑定策略时，原判断无法核对。
  if (policy.state === 'unavailable' || (policy.state === 'off' && policy.reason)) {
    return {status: unavailable, details: policy.reason};
  }
  if (state.run?.slicePrChild) {
    const {run, project} = state;
    const scopedProfile = project && run?.gateEvidence?.profileDigest === project.profileDigest;
    const source = '收集任务 ' + run.sourceWorkflowId + '\nRun ' + run.sourceRunId +
      '\n' + run.sourceSlices.map(slice => slice.id + ' · ' + slice.sha).join('\n');
    const mode = run.mode === 'split' ? '分开发布' : '合成发布';
    const paths = run.slicePathScope === 'frozen'
      ? (run.frozenPaths?.map(({id, candidateEventId, allowedPaths}) =>
          id + ' · 收集事件 #' + candidateEventId + '\n' + allowedPaths.join('\n')).join('\n\n') ||
        '按原切片冻结计划的允许路径检查。完整路径清单暂不可核对。')
      : scopedProfile ? '原交付绑定的项目清单路径\n' + project.allowedPaths.join('\n')
        : '使用原交付项目清单。当前未核实原项目清单版本。';
    return {status: ['适用'], details: mode + ' · 核对候选与收集回执的绑定。\n' + source + '\n' + paths};
  }
  const fixed = pinnedMode(policy);
  if (fixed === 'unknown') return {status: waiting, details: policy.reason || '待核实'};
  const {run, project} = state;
  const scoped = project && run?.gateEvidence?.profileDigest === project.profileDigest;
  if (fixed === 'strict') {
    return {status: ['适用'], details: '登记时固定的路径白名单\n' + policy.allowlist.join('\n')};
  }
  if (fixed === 'legacy' && policy.state === 'off') {
    // 模式引入前登记且未固定策略的工单，按原交付项目清单逐文件核对。
    return {status: ['适用'], details: scoped ? '原交付项目清单路径\n' + project.allowedPaths.join('\n')
      : '使用交付登记时的项目清单。当前未核实原项目清单版本。'};
  }
  return {status: notApplicable, details: fixed === 'open' ? '不核对路径白名单，敏感路径门禁仍适用。'
    : '按原判断，不核对路径白名单。'};
}

/** 原 Run 的绑定只给出分支与工作树指纹；只有本项目工作树列表里唯一对应的那一棵才算核实到原工作树。 */
export function originalWorktree(state) {
  const binding = state.run?.binding;
  const matched = binding ? (state.trees ?? []).filter(tree =>
    tree.workspaceFingerprint === binding.workspaceFingerprint && tree.branch === binding.branch) : [];
  return matched.length === 1 ? matched[0] : null;
}

export function originalWorktreeNote(state) {
  if (state.run?.status !== 'available') return '选择交付 Run 后，按其证据定位原工作树。';
  const tree = originalWorktree(state);
  if (tree) return tree.name || tree.branch;
  if (!state.run.binding) return '原 Run 的证据没有保留工作树绑定，无法定位。';
  if (state.treesError) return '本项目的可选工作树暂不可读，无法核对原工作树。';
  if (!state.trees) return '正在读取本项目的可选工作树…';
  return '原 Run 的工作树已清理，或不在本项目当前的工作树列表里；没有自动选择其他工作树。';
}

/** 所选 Run 沿用的策略记录是工单开工时固定的内容，不是项目当前设置。 */
export function policyRecord(state) {
  const policy = pin(state);
  if (policy.reason) return policy.reason;
  if (policy.state !== 'pinned') return state.task?.sliceCollection || state.run?.slicePrChild
    ? '并行切片沿用收集时冻结的范围' : '未固定路径策略';
  const mode = pinnedMode(policy);
  return mode === 'strict' ? '工单开工时固定 · 严格白名单 开启 · ' + policy.allowlist.length + ' 条路径'
    : mode === 'open' ? '工单开工时固定 · 严格白名单 关闭' : '工单开工时固定 · 模式引入前的登记';
}

/** 所选工作树上一条本地规则的状态；控制端未给出分规则状态时，整棵 Hook 都按 staged-diff 的状态显示。 */
export const ruleState = (state, rule) => state.hook?.rules?.[rule] ?? state.hook;
// 树级 reason 是整棵 Hook 最先发现的问题，可能出自另一条规则：规则装了不生效，或因工作树不可启用而未安装时，
// 才把控制端给出的原因归给这条规则；自身正常的规则只显示自己的状态。
const brokenRule = (state, rule) => {
  const current = ruleState(state, rule);
  return !state.hookError && current && (current.effective === 'unavailable' ||
    (current.effective === 'uninstalled' && !state.hook.canEnable));
};
const worktreeState = (state, rule) => state.hookError ||
  (brokenRule(state, rule) && state.hook.reason) || hookLabel(ruleState(state, rule)?.effective);
function localState(state, rule = 'staged-diff', sensitive = false) {
  if (state.hookError) return ['不可用', 'warn'];
  if (!state.hook) return ['待核实'];
  const current = ruleState(state, rule);
  if (current.effective === 'unavailable' || (!state.hook.canEnable && state.hook.reason &&
      current.effective === 'uninstalled')) return ['不可用', 'warn'];
  if (sensitive && !state.hook.pathPolicy) return ['不适用'];
  return hookStates[current.effective] ?? ['待核实'];
}

/** 工作树级规则的执行不随 Run 保存：交付视图只说明原工作树，当前 Hook 状态到工作树视图查看。 */
function localDelivery(state) {
  return {status: state.run?.status === 'available' ? noRecord : null, facts: [
    ['原工作树', originalWorktreeNote(state), true],
    ['说明', 'Hook 的执行记录不随交付 Run 保存。当前 Hook 状态在「工作树 Hook」视图按原工作树查看。', true],
  ]};
}

function latestBlock(state, blocks) {
  const published = state.run?.gateEvidence?.publication;
  const last = blocks.at(-1);
  return last && (!published || published.eventId < last.eventId) ? last : null;
}

function publicationEvidence(state, blocks, showSuccess = true) {
  const published = showSuccess && state.run?.gateEvidence?.publication;
  const lines = blocks.map(block => runEvent(state, block) + ' · ' + block.activity +
    '\n被拦截候选 ' + block.candidateSha + '\n基线 ' + block.baseSha +
    '\n策略版本 ' + block.version + '\n' + block.violations.map(({path, rule}) => rule + ' · ' + path).join('\n') +
    (block.feedbackEventId ? '\n原会话反馈送达 · 事件 #' + block.feedbackEventId : ''));
  if (published) lines.push(runEvent(state, published) + '\n候选 ' + state.run.candidateSha);
  return lines.join('\n\n') || runStatus(state, '无可核对的发布阻断或成功记录。');
}

function requiredJob(state) {
  const {project, run} = state;
  const configured = project ? project.workflow + ' · ' + project.job : '待选择项目';
  return run?.requiredJob || (project && run?.gateEvidence?.profileDigest === project.profileDigest
    ? configured : '原工作流与检查名称待核实');
}

const stagedDiff = {
  id: 'staged-diff', stage: 'commit', scope: 'worktree',
  name: 'Staged Diff · 暂存差异检查', title: '暂存差异检查',
  purpose: '检查本次提交中的冲突标记和空白问题。', effect: ['阻断提交', 'bad'],
  timing: 'git commit 读取本次提交的暂存索引时',
  records: 'git commit 的标准错误与退出码，没有长期执行记录。',
  source: '工作树 Git 私有配置 config.worktree 与 xieshu-precommit/pre-commit。',
  delivery: localDelivery,
  worktree: state => ({status: chip(localState(state)), facts: [
    ['工作树状态', worktreeState(state, 'staged-diff')],
    ['配置落盘', [state.hook?.configFile, state.hook?.managedHookFile].filter(Boolean).join('\n') || stagedDiff.source, true],
    ['规则版本', '内置 staged-diff。控制端核对工作树 Hook 脚本内容。'],
    ['执行记录', localHistory, true],
  ]}),
};

const sensitiveHint = {
  id: 'sensitive-hint', stage: 'commit', scope: 'worktree',
  name: 'Sensitive Paths · 敏感路径提示', title: '敏感路径提示',
  purpose: '提示本次暂存改动命中的工单保护路径。', effect: ['仅提示', 'warn'],
  timing: 'git commit 执行协枢 pre-commit Hook 时',
  records: 'git commit 的标准错误与退出码，没有长期执行记录。',
  source: '工作树 Git 私有目录 xieshu-precommit/path-policy.json，由可信控制端按工单绑定。',
  delivery: localDelivery,
  worktree(state) {
    const binding = state.hook?.pathPolicy;
    const snapshot = state.project?.tasks.find(row => row.workflowId === binding?.taskId &&
      row.policy.version === binding?.version)?.policy;
    return {status: chip(localState(state, 'staged-diff', true)), facts: [
      ['工作树状态', worktreeState(state, 'staged-diff')],
      ['工作树绑定的策略', binding ? binding.taskId + '\n' + binding.version
        : '未读到工作树绑定的敏感路径策略', true],
      ['绑定的项目规则及例外', snapshot ? policyRules(snapshot) : '—', true],
      ['策略落盘', state.hook?.managedPolicyFile || sensitiveHint.source, true],
      ['执行记录', localHistory, true],
    ]};
  },
};

const blockDirectPush = {
  id: 'block-direct-push', stage: 'publish', scope: 'worktree',
  name: 'Block Direct Push · 直接推送阻断', title: '直接推送阻断',
  purpose: '拒绝在工作树里直接 git push，候选只由平台受控发布。', effect: ['阻断推送', 'bad'],
  timing: '当前工作树运行 git push 时，早于任何远端写入。',
  records: 'git push 的标准错误与退出码，没有长期执行记录。',
  source: '工作树 Git 私有配置 config.worktree 与 xieshu-precommit/pre-push；放行令牌只保存在同一私有目录。',
  delivery: localDelivery,
  worktree(state) {
    return {status: chip(localState(state, 'block-direct-push')), facts: [
      ['工作树状态', worktreeState(state, 'block-direct-push')],
      ['配置落盘', [state.hook?.configFile, state.hook?.hooksPath].filter(Boolean).join('\n') || blockDirectPush.source, true],
      ['放行方式', '平台读取工作树私有的放行令牌后经环境变量放行受控发布；令牌不显示在页面上。', true],
      ['执行记录', localHistory, true],
    ]};
  },
};

const sensitiveGate = {
  id: 'sensitive-path', stage: 'publish', scope: 'project',
  name: 'Sensitive Paths · 敏感路径门禁', title: '敏感路径门禁',
  purpose: '按工单固定策略检查净差异与待发布的提交历史。', effect: ['阻断发布', 'bad'],
  timing: '协枢推送候选及发布 PR 前复核，命中时向原交付会话反馈。',
  records: 'Temporal 历史里发布活动的失败事件与反馈回执；签收索引不保留这些事件。',
  source: '可信控制端 CLI：npm run project -- path-policy <owner/repo> <policy.json>。本页不提供编辑。',
  delivery(state) {
    const policy = pin(state);
    const active = policy.state === 'pinned';
    const excluded = policy.state === 'off' || state.task?.sliceCollection || state.run?.slicePrChild;
    const applicability = active ? '适用' : excluded ? '不适用' : '待核实';
    const confirmed = active && state.run?.gateEvidence?.pathPolicyDigest === policy.digest;
    const blocks = confirmed
      ? (state.run.gateEvidence.blocks ?? []).filter(block => block.version === policy.version)
      : [];
    const published = confirmed && state.run.gateEvidence.publication;
    const available = state.run?.status === 'available';
    return {status: !state.task ? null : policy.state === 'unavailable' ? unavailable : excluded ? notApplicable
      : !available ? missingState(state) : !confirmed ? waiting : latestBlock(state, blocks) ? tag('block', '已拦截', 'bad')
      : published ? tag('pass', '已通过', 'ok')
      : state.run.evidenceSource === 'index' ? absent : unexecuted, facts: [
      ['本工单是否适用', applicability],
      ['工单固定版本', pinnedPolicy(policy), true],
      ['平台规则', '保护 .github/workflows，并拒绝无效 Git 路径；新登记的普通工单始终适用。', true],
      ['固定的项目规则及例外', active ? policyRules(policy) : '—', true],
      ['配置落盘', state.project?.registry || '控制端项目登记 registry.sqlite', true],
      ['发布执行记录', policy.state === 'off' ? '此交付未绑定敏感路径策略。' : !confirmed && available
        ? '执行来源缺少策略摘要，无法核对发布时的策略版本。' : publicationEvidence(state, blocks, confirmed), true],
    ], events: [...blocks, published].filter(Boolean).map(row => row.eventId)};
  },
  focus(state) {
    const policy = pin(state);
    const block = latestBlock(state, state.run.gateEvidence.blocks.filter(row => row.version === policy.version));
    if (!block) return null;
    return {title: '敏感路径门禁拦截 · 候选推送前', reason: '候选 ' + block.candidateSha + ' 在推送前被拒。', event: {
      eventId: block.eventId, title: '事件 #' + block.eventId + ' · ' + block.activity + ' · 敏感路径门禁',
      detail: ['基线 ' + block.baseSha, '策略版本 ' + block.version,
        ...block.violations.map(({path, rule}) => '命中 ' + rule + ' · ' + path)].join('\n'),
      next: (block.feedbackEventId ? '原会话已收到反馈（事件 #' + block.feedbackEventId + '）。' : '未核到反馈送达回执。') +
        '按命中路径核对工单范围与这次候选的差异，由原会话回报新候选。'}};
  },
  project: state => ({summary: !state.project ? ['待选择项目'] : state.project.pathPolicy ? ['已配置', 'ok'] : ['未配置'], facts: [
    ['当前设置', state.project ? state.project.pathPolicy ? '开启 · 版本 ' + state.project.pathPolicy.version : '关闭'
      : state.projectError || '请选择接入项目，读取当前设置。', true],
    ['项目规则及例外', policyRules(state.project?.pathPolicy), true],
    ['命中后果', '命中时阻断发布，并沿原交付会话反馈命中的路径、规则与策略版本。', true],
    ['生效范围', '只影响之后登记的新工单；已登记工单沿用开工时固定的版本与例外，平台规则始终适用。', true],
  ]}),
};

const allowedPaths = {
  id: 'allowed-paths', stage: 'publish', scope: 'project',
  name: 'Allowed Paths · 路径范围检查', title: '路径范围检查',
  purpose: '普通工单默认只按敏感路径核对；严格白名单按工单开工时固定的清单逐文件核对，切片按冻结范围核对。',
  effect: ['阻断发布', 'bad'],
  timing: '协枢推送候选前核对净变更；严格白名单的工作树 Hook 另在本地提交时拦截清单外的改动。',
  records: 'Temporal 历史里发布活动的拒绝事件；拒绝只保留原因，不保存清单外的具体路径。',
  source: '项目登记内的路径白名单。控制端命令 npm run project -- path-allowlist <owner/repo> on|off <清单>。',
  edit: 'allowlist',
  delivery(state) {
    const policy = pin(state);
    const scope = pathScope(state, policy);
    const sliced = Boolean(state.task?.sliceCollection || state.run?.slicePrChild);
    const applicability = [unavailable, waiting].includes(scope.status) ? '待核实'
      : scope.status === notApplicable ? '不适用' : '适用';
    const available = state.run?.status === 'available';
    const rejections = available ? state.run.gateEvidence.scopeRejections ?? [] : [];
    const published = state.run?.gateEvidence?.publication;
    const lines = rejections.map(row => runEvent(state, row) + ' · ' + row.activity + '\n被拒候选 ' + row.candidateSha +
      '\n' + row.reason + '\n历史只保留拒绝原因，没有清单外的具体路径。');
    return {status: !state.task ? null : [unavailable, notApplicable].includes(scope.status) ? scope.status
      : !available ? missingState(state)
      : latestBlock(state, rejections) ? tag('block', '已拦截', 'bad') : published ? tag('pass', '已通过', 'ok')
      : scope.status === waiting ? waiting : state.run.evidenceSource === 'index' ? absent : unexecuted, facts: [
      ['本工单是否适用', applicability],
      ['工单开工时固定的设置', !state.task ? '请选择工单或交付 Run。'
        : sliced ? '并行切片沿用收集时冻结的允许路径。' : fixedAllowlist(policy), 'wide scroll'],
      ['所选 Run 的实际路径模式', sliced ? '切片发布子 Run 沿用冻结范围，见下方本单范围。'
        : runPathMode(state, policy), true],
      ['本单范围', scope.details, 'wide scroll'],
      ['发布执行记录', scope.status === notApplicable ? '本单不核对路径白名单。'
        : [...lines, ...(published ? [runEvent(state, published) + '\n候选 ' + state.run.candidateSha] : [])]
          .join('\n\n') || runStatus(state, '无可核对的发布阻断或成功记录。'), true],
    ], events: [...rejections, published].filter(Boolean).map(row => row.eventId)};
  },
  focus(state) {
    const row = state.run.gateEvidence.scopeRejections?.at(-1);
    if (!row) return null;
    return {title: '路径范围检查拦截 · 候选推送前', reason: '候选 ' + row.candidateSha + ' 没有通过工单开工时固定的范围核对。', event: {
      eventId: row.eventId, title: '事件 #' + row.eventId + ' · ' + row.activity + ' · 路径范围检查',
      detail: '拒绝原因：' + row.reason + '\n历史只保留拒绝原因，没有清单外的具体路径。',
      next: state.run.phase === 'reconciliation-required'
        ? '这个候选没有推送，原 Run 停在「需要人工核对」，也不另发反馈。对照固定的清单核对候选净差异后，再决定续办方式。'
        : '这个候选没有推送。按固定的范围返修后，由原会话回报新候选。'}};
  },
  project(state) {
    const {enabled, paths} = state.project?.pathAllowlist ?? {};
    const setting = state.project ? '严格白名单 ' + (enabled ? '开启' : '关闭') + ' · ' + paths.length + ' 条路径'
      : state.projectError || '请选择接入项目，读取当前设置。';
    return {summary: !state.project ? ['待选择项目'] : [(enabled ? '开启' : '关闭') + ' · ' + paths.length + ' 条路径'], facts: [
      ['当前设置', setting, true],
      ['命中后果', '开启时按工单开工时固定的清单逐文件核对，清单外的改动在候选推送前被拒，已挂载工作树 Hook 时本地提交同样被拦；关闭时只按敏感路径门禁核对。', true],
      ['生效范围', pathModesNote, true],
    ]};
  },
};

const stopGuard = {
  id: 'agent-stop-guard', stage: 'submit', scope: 'worktree',
  name: 'Agent Stop Guard · Agent 交卷自检', title: 'Agent 交卷自检',
  purpose: '核对当前工作树绑定、Stop Hook 安装和交卷条件。', effect: ['阻断交卷', 'bad'],
  timing: 'Agent Stop 时，在回报候选前核对。',
  records: '项目登记、用户级与仓级 Stop Hook、工作树任务绑定。',
  source: '门禁诊断 Provider 只读核对所选工作树。',
  delivery: localDelivery,
  worktree(state) {
    const report = state.stopGuard;
    const row = report?.gates?.['agent-stop-guard'] ?? report;
    return {status: tag('none', row?.statusLabel ?? (state.stopGuardError ? '读取失败' : '待核对')),
      facts: [['健康检查', state.stopGuardError ?? row?.detail ?? '请选择本地工作树。', true],
        ['检查时间', row?.observedAt ?? report?.generatedAt ?? '—']]};
  },
};

const requiredCi = {
  id: 'required-ci', stage: 'merge', scope: 'project',
  name: 'Required CI · 必需 CI 检查', title: '必需 CI 检查',
  purpose: '核对同一 PR 与完整候选 SHA 对应的必需检查。', effect: ['阻断合并', 'bad'],
  timing: 'PR 建立后检查，批准及合并前复核同一候选。',
  records: 'Temporal 历史里 inspectCandidate 活动的结果，以及 GitHub Actions 的候选运行记录。',
  source: '项目接入清单的 workflow 与 job，经项目接入流程变更。本页不提供编辑。',
  delivery(state) {
    const {ci, publication} = state.run?.gateEvidence ?? {};
    // 在线 Run 已发布候选、仍在等待检查结果时，检查事件尚未回读；按阶段说明正在等待，不把无证据算成通过。
    const watching = !ci && state.run?.status === 'available' && state.run.phase === 'checking-ci' &&
      state.run.executionStatus === 'RUNNING';
    return {status: ci ? checks[ci.status] ?? waiting : !state.task ? null
      : watching ? tag('wait', '检查中', 'warn')
      : state.run?.status === 'available' && !state.run.pr ? unentered : missingState(state), facts: [
      ['交付绑定的检查', requiredJob(state)],
      ['候选范围', candidateScope(state), true],
      ['执行记录', ci ? [runEvent(state, ci), ci.checkUrl].filter(Boolean).join('\n')
        : watching ? [publication && runEvent(state, publication), '已发布候选，等待检查结果；检查事件尚未回读。']
          .filter(Boolean).join('\n')
        : runStatus(state, state.run?.evidenceSource === 'index' ? '签收索引缺少可核对此 PR 和候选的检查事件。'
          : '未读到该 PR 和候选的检查事件。'), true],
    ], events: ci ? [ci.eventId] : watching && publication ? [publication.eventId] : []};
  },
  focus(state) {
    const {ci, publication} = state.run.gateEvidence;
    if (!ci) {
      if (state.run.phase !== 'checking-ci' || state.run.executionStatus !== 'RUNNING') return null;
      return {title: '必需 CI 检查 · 检查中', reason: publication
        ? '候选 ' + state.run.candidateSha + ' 已发布，等待 ' + requiredJob(state) + ' 对同一候选出结果。'
        : 'Run 处于等待 CI 阶段，尚未回读到发布与检查事件。', event: publication && {
        eventId: publication.eventId, title: '事件 #' + publication.eventId + ' · ' + publication.activity + ' · 候选已发布',
        detail: ['检查 ' + requiredJob(state), state.run.candidateSha && '候选 ' + state.run.candidateSha].filter(Boolean).join('\n'),
        next: '检查完成后 Workflow 按同一 PR 与完整候选 SHA 复核；结果回读之前这条门禁算等待，不算通过。'}};
    }
    if (checks[ci.status]?.kind === 'pass') return null;
    const outcome = {failed: '未通过', pending: '尚未出结果', stale: '的结果属于之前的候选'}[ci.status] ?? '待核实';
    return {title: '必需 CI 检查 · ' + (checks[ci.status]?.label ?? '待核实'), reason: '检查 ' + requiredJob(state) +
      ' 对候选 ' + state.run.candidateSha + ' ' + outcome + '。', event: {
      eventId: ci.eventId, title: '事件 #' + ci.eventId + ' · inspectCandidate · 必需 CI 检查',
      detail: ['检查 ' + requiredJob(state), '状态 ' + ci.status, ci.checkUrl].filter(Boolean).join('\n'),
      next: ci.status === 'failed' ? '查看检查页定位失败步骤；返修后由原会话回报新候选，检查按新的候选 SHA 重新执行。'
        : '检查尚在运行或等待按同一候选复核。'}};
  },
  project: state => ({summary: !state.project ? ['待选择项目'] : [state.project.job], facts: [
    ['当前设置', state.project ? state.project.workflow + ' · ' + state.project.job : '待选择项目'],
    ['命中后果', 'PR 建立后检查，批准及合并前复核同一候选；未通过阻断合并。', true],
    ['候选结果', '在「交付检查」按 Run 查看检查名、状态与事件。'],
  ]}),
};

/** 候选还没有 PR，或必需 CI 未通过时，合并批准尚未进入；签收索引没有这些事件，按无证据处理。 */
function unenteredApproval(state) {
  return state.run?.status === 'available' && state.run.evidenceSource !== 'index' &&
    (!state.run.pr || state.run.gateEvidence?.ci?.status === 'failed');
}

const mergeApproval = {
  id: 'merge-approval', stage: 'merge', scope: 'candidate',
  name: 'Merge Approval · 合并批准', title: '合并批准',
  purpose: '核对操作员批准的仓库、PR 与完整候选 SHA。', effect: ['阻断合并', 'bad'],
  timing: '协枢发起合并前',
  records: 'Temporal 历史里的批准更新与合并回执；交付状态目录中的 approval.json。',
  source: '操作员对同一 PR 与完整候选 SHA 的批准决定。本页不提供批准操作。',
  delivery(state) {
    const {approval, merge} = state.run?.gateEvidence ?? {};
    return {status: approval && merge ? tag('pass', '已批准 · 已合并', 'ok') : approval ? tag('wait', '批准已接收', 'warn')
      : !state.task ? null : unenteredApproval(state) ? unentered
      : state.run?.gateEvidence?.ci?.status === 'passed' ? tag('wait', '等待批准', 'warn') : missingState(state), facts: [
      ['落盘位置', state.run?.workflowId
        ? '交付状态目录/' + state.run.workflowId + '/approval.json' : '交付状态目录中的 approval.json'],
      ['候选范围', candidateScope(state), true],
      ['批准记录', approval ? runEvent(state, approval) + '\n决定 ' + approval.decisionId +
        (merge ? '' : '\n批准记录与合并结果待核实。')
        : runStatus(state, state.run?.evidenceSource === 'index' ? '签收索引缺少可核对此 PR 和候选的操作员批准。'
          : '未读到该 PR 和候选的操作员批准。'), true],
      ['合并回执', merge ? runEvent(state, merge) + '\n合并 SHA ' + merge.sha : '暂无可核对的合并回执', true],
    ], events: [approval, merge].filter(Boolean).map(row => row.eventId)};
  },
  focus(state) {
    const {approval, merge, ci} = state.run.gateEvidence;
    if (merge) return {title: '候选已合并', reason: '合并回执与批准绑定同一 PR 和候选 SHA。', event: {
      eventId: merge.eventId, title: '事件 #' + merge.eventId + ' · 合并回执', detail: '合并 SHA ' + merge.sha,
      next: '这条执行记录可按原 Run 回读。'}};
    const passed = ci?.status === 'passed';
    return {title: approval ? '合并批准 · 批准已接收' : '合并批准 · 等待操作员批准',
      reason: approval ? '操作员已批准这个 PR 与候选，合并回执尚未核对到。'
        : '必需 CI 已通过，尚未收到操作员对同一 PR 与完整候选 SHA 的批准。',
      event: approval ? {eventId: approval.eventId, title: '事件 #' + approval.eventId + ' · 批准已接收',
        detail: '决定 ' + approval.decisionId, next: 'Workflow 收到批准后复核检查并合并，回执绑定同一 PR 与候选 SHA。'}
      : passed ? {eventId: ci.eventId, title: '事件 #' + ci.eventId + ' · inspectCandidate · 必需 CI 检查',
        detail: '检查 ' + requiredJob(state) + ' 对候选 ' + state.run.candidateSha + ' 已通过。',
        next: '操作员对同一 PR 和完整候选 SHA 批准后，Workflow 复核检查并合并。'} : null};
  },
};

export const rules = Object.freeze([stagedDiff, sensitiveHint, stopGuard, blockDirectPush, sensitiveGate, allowedPaths, requiredCi, mergeApproval]);

const key = rule => rule.id + '@' + rule.stage;
const common = rule => [
  ['绑定对象', scopes[rule.scope]?.join(' · ') ?? rule.scope],
  ['执行时机', rule.timing],
];
/** 没有专用投影的规则只按声明显示：有作用域和能力描述，没有证据也不标通过。 */
const declared = (rule, status) => ({status, facts: [['命中后果', rule.effect[0] + '。'], ['记录落点', rule.records]]});

/** 交付检查：全部规则按执行时机排列，首屏汇总是最先需要处理的那一条。 */
export function deliverySummary(catalog, state) {
  const entries = catalog.map(rule => {
    const view = rule.delivery?.(state) ?? declared(rule, state.run?.status === 'available' ? absent : null);
    return {rule, key: key(rule), stage: stages[rule.stage] ?? rule.stage, status: view.status ?? null,
      facts: [...common(rule), ...view.facts], events: view.events ?? []};
  });
  return {entries, ...headline(entries, state)};
}

/** 项目规则：作用域为项目的条目平级排列，摘要显示当前配置。 */
export function projectEntries(catalog, state) {
  return catalog.filter(rule => rule.scope === 'project').map(rule => {
    const view = rule.project?.(state) ?? {summary: ['—'], facts: declared(rule).facts};
    return {rule, key: key(rule), stage: stages[rule.stage] ?? rule.stage, summary: view.summary,
      facts: [...common(rule), ...view.facts, ['策略来源', rule.source, true],
        ['已有配置操作', rule.edit === 'allowlist' ? '展开后编辑路径白名单。' : '本页不提供该规则的编辑入口。']]};
  });
}

/** 工作树 Hook：只列出作用于所选工作树的规则。 */
export function worktreeEntries(catalog, state) {
  return catalog.filter(rule => rule.scope === 'worktree').map(rule => {
    const view = rule.worktree?.(state) ?? declared(rule);
    return {rule, key: key(rule), stage: stages[rule.stage] ?? rule.stage, status: view.status ?? null,
      facts: [...common(rule), ...view.facts]};
  });
}

export function phaseLabel(run) {
  if (run?.status !== 'available') return '';
  return phaseNames[run.phase] || run.phase || (run.evidenceSource === 'live'
    ? (run.executionStatus === 'RUNNING' ? '状态暂不可用' : executionNames[run.executionStatus] ?? run.executionStatus)
    : '已签收');
}

/** 首屏汇总：按规则顺序取第一条阻断，否则第一条等待；都不存在时如实说明，不把无证据算作通过。 */
function headline(entries, state) {
  const {task, run, deliveries} = state;
  const base = {phase: phaseLabel(run), rule: null, event: null, others: []};
  if (!task) return {...base, kind: deliveries?.status === 'missing' ? 'empty' : 'idle', title: '尚未选择工单或交付 Run',
    reason: deliveries?.status === 'missing' ? '该项目当前没有交付记录。' : '选择后，这里先说明当前阶段和最先需要处理的门禁。'};
  if (run?.status === 'loading') return {...base, kind: 'loading', title: '正在读取所选 Run…', reason: ''};
  if (run?.status !== 'available') return {...base, kind: 'unavailable', title: '所选 Run 没有可核对的执行证据',
    reason: runStatus(state, '此工单尚无可读取的交付 Run。')};
  const blocked = entries.filter(entry => entry.status?.kind === 'block');
  const focus = blocked[0] ?? entries.find(entry => entry.status?.kind === 'wait');
  if (focus) {
    const {title, reason, event} = focus.rule.focus?.(state) ??
      {title: focus.rule.title + ' · ' + focus.stage, reason: '', event: null};
    return {...base, kind: focus.status.kind, rule: focus, title, reason, event, others: blocked.filter(entry => entry !== focus)};
  }
  if (run.phase === 'merged' && run.gateEvidence.merge) return {...base, kind: 'pass', ...mergeApproval.focus(state)};
  const merged = run.phase === 'merged';
  return {...base, kind: 'none', title: merged ? '已签收合并，执行事件未保留' : '没有阻断或等待中的门禁',
    reason: merged ? '签收索引只记录了合并结果，没有各条门禁的执行事件；标为无证据的条目不视为通过。'
      : '当前阶段：' + base.phase + '。现有证据里没有可定位到具体门禁的阻断或等待。'};
}
