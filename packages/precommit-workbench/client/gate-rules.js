const localHistory = '无执行记录。Hook 只将检查结果写入本次 Git 命令输出。';
const hookState = {
  uninstalled: ['未安装'], enabled: ['已启用', 'ok'], disabled: ['已禁用'],
  unavailable: ['不可用', 'warn'], invalid: ['配置无效', 'warn'],
};
export const hookLabel = state => hookState[state]?.[0] ?? '待核实';

const waiting = ['待核实'];
const absent = ['无证据'];
const unavailable = ['不可用', 'warn'];
const notApplicable = ['不适用'];
const evidenceSource = {index: '签收索引', history: '签收的 Temporal 历史', live: 'Temporal 在线历史'};

function policyRules(policy) {
  if (!policy) return '—';
  const rules = policy.rules.map(({id, path}) => id + ' · ' + path);
  const exceptions = policy.exceptions.map(({rule, path, taskId}) => '例外 · ' + rule + ' · ' + path + ' · ' + taskId);
  return [...rules, ...exceptions].join('\n') || '没有项目自定义规则';
}

function runEvent(state, event) {
  return [evidenceSource[state.run.evidenceSource], state.run.workflowId, 'Run ' + state.run.runId,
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

function bindingStatus(run, policy) {
  if (!run) return policy.state === 'pinned' ? ['工单策略已固定', 'ok'] : null;
  if (run.status === 'unavailable' || policy.state === 'unavailable') return unavailable;
  if (run.status !== 'available' || run.gateEvidence?.pathPolicyDigest === undefined) return waiting;
  if (policy.state === 'pinned') return ['已核对工单策略', 'ok'];
  return null;
}

function localState(state, sensitive = false) {
  if (state.hookError) return unavailable;
  if (!state.hook) return waiting;
  if (state.hook.effective === 'unavailable' || (!state.hook.canEnable && state.hook.reason &&
      state.hook.effective === 'uninstalled')) return unavailable;
  if (sensitive && !state.hook.pathPolicy) return notApplicable;
  return hookState[state.hook.effective] ?? waiting;
}

function currentPolicy(state) {
  const {project, projectError} = state;
  if (!project) return projectError || '请选择接入项目，读取当前设置。';
  return project.pathPolicy ? '开启 · 版本 ' + project.pathPolicy.version : '关闭';
}

function pinnedPolicy(policy) {
  if (policy.reason) return policy.reason;
  if (policy.state === 'pinned') return policy.version + '\n绑定摘要 ' + policy.digest;
  return policy.state === 'off' ? '未配置固定策略' : '待核实';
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

function pathScope(state, policy) {
  if (state.task?.sliceCollection) return {status: ['适用'], details:
    '收集时按各切片冻结计划的允许路径验收。发布范围随交付方式确定，请选择对应的发布子 Run 核对。'};
  if (policy.state === 'pinned') return {status: notApplicable, details: '此工单使用固定的敏感路径策略。'};
  if (policy.state === 'off' || state.run?.slicePrChild) {
    const {run, project} = state;
    const scopedProfile = project && run?.gateEvidence?.profileDigest === project.profileDigest;
    if (run?.slicePrChild) {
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
    return {status: ['适用'], details: scopedProfile
      ? '原交付绑定的项目清单路径\n' + project.allowedPaths.join('\n')
      : '使用交付登记时的项目清单。当前未核实原项目清单版本。'};
  }
  return {status: policy.state === 'unavailable' ? unavailable : waiting, details: pinnedPolicy(policy)};
}

const checks = {passed: ['已通过', 'ok'], failed: ['未通过', 'bad'], pending: ['待通过', 'warn'], stale: ['候选已变化', 'warn']};

const rules = [
  {
    stage: 'commit', name: 'Staged Diff · 暂存差异检查',
    purpose: '检查本次提交中的冲突标记和空白问题。', effect: ['阻断提交', 'bad'],
    view: state => [localState(state), [
      ['执行时机', 'git commit 读取本次提交的暂存索引时'],
      ['工作树状态', state.hook?.reason || state.hookError || hookLabel(state.hook?.effective)],
      ['配置落盘', [state.hook?.configFile, state.hook?.managedHookFile].filter(Boolean).join('\n') ||
        '工作树 Git 私有配置 config.worktree 与 xieshu-precommit/pre-commit', true],
      ['规则版本', '内置 staged-diff。控制端核对工作树 Hook 脚本内容。'],
      ['执行记录', localHistory, true],
    ]],
  },
  {
    stage: 'commit', name: 'Sensitive Paths · 敏感路径检查',
    purpose: '提示本次暂存改动命中的工单保护路径。', effect: ['仅提示', 'warn'],
    view(state) {
      const binding = state.hook?.pathPolicy;
      const snapshot = state.project?.tasks.find(row => row.workflowId === binding?.taskId &&
        row.policy.version === binding?.version)?.policy;
      return [localState(state, true), [
        ['执行时机', 'git commit 执行协枢 pre-commit Hook 时'],
        ['实际 Hook 状态', state.hook?.reason || state.hookError || hookLabel(state.hook?.effective)],
        ['工作树绑定的策略', binding ? binding.taskId + '\n' + binding.version
          : '未读到工作树绑定的敏感路径策略', true],
        ['绑定的项目规则及例外', snapshot ? policyRules(snapshot) : '—', true],
        ['策略落盘', state.hook?.managedPolicyFile || '工作树 Git 私有目录 xieshu-precommit/path-policy.json', true],
        ['执行记录', localHistory, true],
      ]];
    },
  },
  {
    stage: 'push', name: 'Sensitive Paths · 敏感路径门禁',
    purpose: '按工单固定策略检查净差异与待发布的提交历史。', effect: ['阻断发布', 'bad'],
    view(state) {
      const policy = pin(state);
      const active = policy.state === 'pinned';
      const excluded = policy.state === 'off' || state.task?.sliceCollection || state.run?.slicePrChild;
      const applicability = active ? '适用' : excluded ? '不适用' : '待核实';
      const confirmed = active && state.run?.gateEvidence?.pathPolicyDigest === policy.digest;
      const blocks = confirmed
        ? (state.run.gateEvidence.blocks ?? []).filter(block => block.version === policy.version)
        : [];
      const status = blocks.length ? ['曾拦截', 'bad'] : bindingStatus(state.run, policy) ??
        ({off: notApplicable, unavailable, unknown: waiting}[policy.state] ?? waiting);
      return [status, [
        ['本工单是否适用', applicability],
        ['执行时机', '协枢推送候选及发布 PR 前复核，命中时向原交付会话反馈。', true],
        ['项目当前设置', currentPolicy(state), true],
        ['当前项目规则及例外', policyRules(state.project?.pathPolicy), true],
        ['工单固定版本', pinnedPolicy(policy), true],
        ['平台规则', '工单策略启用时保护 .github/workflows，并拒绝无效 Git 路径。', true],
        ['固定的项目规则及例外', active ? policyRules(policy) : '—', true],
        ['配置落盘', state.project?.registry || '控制端项目登记 registry.sqlite', true],
        ['发布执行记录', policy.state === 'off' ? '此交付未绑定敏感路径策略。' :
          active && state.run?.status === 'available' && state.run.gateEvidence.pathPolicyDigest === undefined
            ? '执行来源缺少策略摘要，无法核对发布时的策略版本。'
            : publicationEvidence(state, blocks, confirmed), true],
      ], applicability];
    },
  },
  {
    stage: 'push', name: 'Allowed Paths · 路径范围检查',
    purpose: '按交付项目清单或冻结的切片范围核对候选。', effect: ['阻断发布', 'bad'],
    view(state) {
      const scope = pathScope(state, pin(state));
      const applicability = scope.status === unavailable ? '待核实' : scope.status[0];
      return [scope.status, [
        ['本工单是否适用', applicability],
        ['执行时机', '发布或更新候选前，检查变更范围。'],
        ['配置落盘', '原交付项目清单，或切片计划与收集 Run'],
        ['本单范围', scope.details, true],
        ['发布执行记录', scope.status === notApplicable ? '本单使用敏感路径门禁。'
          : publicationEvidence(state, []), true],
      ], applicability];
    },
  },
  {
    stage: 'merge', name: 'Required CI · 必需 CI 检查',
    purpose: '核对同一 PR 与完整候选 SHA 对应的必需检查。', effect: ['阻断合并', 'bad'],
    view(state) {
      const ci = state.run?.gateEvidence?.ci;
      const {project, run} = state;
      const configured = project ? project.workflow + ' · ' + project.job : '待选择项目';
      const job = run?.requiredJob || (project && run?.gateEvidence?.profileDigest === project.profileDigest
        ? configured : '原工作流与检查名称待核实');
      return [ci ? checks[ci.status] ?? waiting : missingState(state), [
        ['执行时机', 'PR 建立后检查，批准及合并前复核同一候选。'],
        ['项目当前设置', configured],
        ['交付绑定的检查', job],
        ['落盘位置', 'GitHub Actions 工作流定义与候选运行记录'],
        ['候选范围', candidateScope(state), true],
        ['执行记录', ci ? [runEvent(state, ci), ci.checkUrl].filter(Boolean).join('\n')
          : runStatus(state, run?.evidenceSource === 'index' ? '签收索引缺少可核对此 PR 和候选的检查事件。'
            : '未读到该 PR 和候选的检查事件。'), true],
      ]];
    },
  },
  {
    stage: 'merge', name: 'Merge Approval · 合并批准',
    purpose: '核对操作员批准的仓库、PR 与完整候选 SHA。', effect: ['阻断合并', 'bad'],
    view(state) {
      const {approval, merge} = state.run?.gateEvidence ?? {};
      return [approval && merge ? ['已批准 · 已合并', 'ok'] : approval ? ['批准已接收', 'warn'] : missingState(state), [
        ['执行时机', '协枢发起合并前'],
        ['落盘位置', state.run?.workflowId
          ? '交付状态目录/' + state.run.workflowId + '/approval.json' : '交付状态目录中的 approval.json'],
        ['候选范围', candidateScope(state), true],
        ['批准记录', approval ? runEvent(state, approval) + '\n决定 ' + approval.decisionId +
          (merge ? '' : '\n批准记录与合并结果待核实。')
          : runStatus(state, state.run?.evidenceSource === 'index' ? '签收索引缺少可核对此 PR 和候选的操作员批准。'
            : '未读到该 PR 和候选的操作员批准。'), true],
        ['合并回执', merge ? runEvent(state, merge) + '\n合并 SHA ' + merge.sha : '暂无可核对的合并回执', true],
      ]];
    },
  },
];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function mountRules() {
  const render = rules.map(({stage, name, purpose, effect, view}) => {
    const rule = element('details', '', 'rule');
    const summary = document.createElement('summary');
    const heading = document.createElement('span');
    heading.append(element('strong', name, 'rule-name'), element('span', purpose, 'rule-purpose'));
    const tags = element('span', '', 'rule-tags');
    const impact = element('span', effect[0], 'rule-tag');
    impact.dataset.tone = effect[1];
    const applicabilityTag = element('span', '', 'rule-tag');
    applicabilityTag.hidden = true;
    const status = element('span', '', 'rule-tag');
    tags.append(impact, applicabilityTag, status);
    summary.append(heading, tags);
    const body = element('dl', '', 'rule-body');
    rule.append(summary, body);
    document.querySelector('#' + stage + '-rules').append(rule);
    return state => {
      const [[label, tone], facts, applicability] = view(state);
      applicabilityTag.textContent = applicability ?? '';
      applicabilityTag.hidden = !applicability;
      status.textContent = label;
      status.dataset.tone = tone ?? '';
      status.hidden = applicability === label || applicability === '不适用';
      body.replaceChildren(...facts.map(([key, value, wide]) => {
        const pair = element('div', '', wide ? 'wide' : '');
        pair.append(element('dt', key), element('dd', value));
        return pair;
      }));
    };
  });
  return state => render.forEach(update => update(state));
}
