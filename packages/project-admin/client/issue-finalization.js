const q = (id) => document.getElementById(id);

const issuePolicyValues = {
  required: '开启（required）',
  off: '关闭（off）',
};
const issuePolicySources = {
  project: '项目策略',
  profile: '项目清单',
  default: '默认',
};
const revisionAdmissionSources = {
  container: '容器覆盖',
  project: '项目配置',
  explicit: '项目配置',
  default: '平台默认',
};
const issueStates = {
  open: '开放',
  closed: '已关闭',
};

export function parseIssueNumber(raw) {
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^[1-9]\d*$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

export function formatIssuePolicy(row) {
  const admission = row?.admission?.issuePolicy;
  let value;
  let source;
  if (admission && typeof admission.value === 'string') {
    ({ value, source } = admission);
  } else if (row?.project?.issuePolicy !== undefined) {
    value = row.project.issuePolicy;
    source = 'project';
  } else if (row?.project?.profile?.issueAdmission !== undefined) {
    value = row.project.profile.issueAdmission;
    source = 'profile';
  } else {
    value = 'off';
    source = 'default';
  }
  const valueLabel = issuePolicyValues[value] ?? String(value);
  const sourceLabel = issuePolicySources[source] ?? source ?? '默认';
  return { value, source, valueLabel, sourceLabel, text: valueLabel + ' · 来源：' + sourceLabel };
}

export function formatRevisionAdmission(row) {
  const setting = row?.admission?.requireApprovedRevision;
  if (!setting || typeof setting.value !== 'boolean') {
    return {
      value: undefined,
      source: undefined,
      valueLabel: '待核实',
      sourceLabel: '未知',
      text: '待核实（只读）',
    };
  }
  const valueLabel = setting.value ? '开启' : '关闭';
  const sourceLabel = revisionAdmissionSources[setting.source] ?? setting.source ?? '平台默认';
  return {
    value: setting.value,
    source: setting.source,
    valueLabel,
    sourceLabel,
    text: valueLabel + '（只读） · 来源：' + sourceLabel,
  };
}

export function previewStatusBadge(status) {
  if (status === 'ready') return ['就绪', 'pass'];
  if (status === 'needs-attention') return ['需关注', 'fail'];
  return ['待核实', 'neutral'];
}

export function diffStatusBadge(status) {
  switch (status) {
    case 'matches':
      return ['与获批一致', 'pass'];
    case 'changed':
      return ['已变化', 'warn'];
    case 'unapproved':
      return ['未批准', 'warn'];
    case 'needs-attention':
      return ['正文需关注', 'fail'];
    default:
      return ['待核实', 'neutral'];
  }
}

export function formatFieldValue(value) {
  if (value === null || value === undefined) return '（空）';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

const ATTEMPT_STORAGE_KEY = 'xieshu.project-admin.issue-approval-attempts.v1';

function resolveStorage(provided) {
  if (provided !== undefined) return provided;
  try {
    const candidate = globalThis.localStorage;
    if (candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function') {
      return candidate;
    }
  } catch {
    // Ignore restricted storage contexts.
  }
  return null;
}

function readStoredAttempts(store) {
  if (!store) return {};
  try {
    const raw = store.getItem(ATTEMPT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveStoredAttempt(store, key, attempt) {
  if (!store) return;
  try {
    const data = readStoredAttempts(store);
    if (attempt) {
      data[key] = {
        operationKey: attempt.operationKey,
        decisionId: attempt.decisionId,
        repository: attempt.repository,
        issue: attempt.issue,
        revision: attempt.revision,
        message: attempt.message,
      };
    } else {
      delete data[key];
    }
    if (Object.keys(data).length) {
      store.setItem(ATTEMPT_STORAGE_KEY, JSON.stringify(data));
    } else if (typeof store.removeItem === 'function') {
      store.removeItem(ATTEMPT_STORAGE_KEY);
    } else {
      store.setItem(ATTEMPT_STORAGE_KEY, '{}');
    }
  } catch {
    // Ignore storage quota or serialization errors.
  }
}

function defaultUncertainMessage(revision, decisionId) {
  return '上次定稿批准（版本 ' + revision.slice(0, 12) + '，决定 ID：' + decisionId +
    '）提交结果不明，点击将沿原操作键与决定 ID 核对回执，不会重复批准。';
}

export function issueFinalizationPanel({
  request, add, badge, facts, githubLink, stamp, randomId = () => crypto.randomUUID(), storage,
}) {
  const form = q('issue-query-form');
  const input = q('issue-number');
  const submit = q('issue-query-submit');
  const cardState = q('issue-finalization-state');
  const policyValue = q('issue-policy-value');
  const revisionValue = q('revision-admission-value');
  const notice = q('issue-finalization-notice');
  const panels = q('issue-finalization-panels');
  const previewState = q('issue-preview-state');
  const previewBody = q('issue-preview-body');
  const approveBar = q('issue-approve-bar');
  const approveRevision = q('issue-approve-revision');
  const approveSubmit = q('issue-approve-submit');
  const approveStatus = q('issue-approve-status');
  const diffState = q('issue-diff-state');
  const diffBody = q('issue-diff-body');
  const readbackState = q('issue-readback-state');
  const readbackBody = q('issue-readback-body');

  const cache = new Map();
  const approvalAttempts = new Map();
  const attemptStorage = resolveStorage(storage);
  let repository;
  let projectState;
  let sequence = 0;

  function setNotice(text, isError = false) {
    notice.textContent = text;
    notice.dataset.state = isError ? 'error' : '';
  }

  function renderCardFields(parent, card) {
    if (!card) return;
    const rows = [
      ['目标', card.goal],
      ['范围', card.scope],
      ...(card.excluded ? [['排除', card.excluded]] : []),
      ...(card.solution ? [['方案', card.solution]] : []),
    ];
    const list = add(parent, 'dl', '', 'issue-card-fields');
    for (const [label, value] of rows) {
      const row = add(list, 'div');
      add(row, 'dt', label);
      add(row, 'dd', value ?? '（缺少）', value ? undefined : 'subtle');
    }
    if (card.document) {
      const row = add(list, 'div');
      add(row, 'dt', '独立方案');
      const dd = add(row, 'dd');
      add(dd, 'code', card.document.path ?? '—');
      if (card.document.commit) add(dd, 'span', ' · 提交 ' + card.document.commit.slice(0, 12), 'subtle');
      if (card.document.blob) add(dd, 'span', ' · blob ' + card.document.blob.slice(0, 12), 'subtle');
      if (card.document.url) {
        add(dd, 'span', ' ');
        githubLink(dd, '查看方案 ↗', card.document.url, 'receipt-link');
      }
    }
    const items = card.acceptanceItems && typeof card.acceptanceItems === 'object'
      ? Object.entries(card.acceptanceItems)
      : [];
    const acRow = add(list, 'div');
    add(acRow, 'dt', '验收条件');
    const acCell = add(acRow, 'dd');
    if (items.length) {
      const ul = add(acCell, 'ul', '', 'issue-acceptance-list');
      for (const [id, desc] of items) {
        const li = add(ul, 'li');
        add(li, 'code', id);
        add(li, 'span', ' ' + desc);
      }
    } else {
      acCell.textContent = card.acceptance ?? '（缺少）';
      if (!card.acceptance) acCell.className = 'subtle';
    }
  }

  function renderPreview(entry) {
    previewBody.replaceChildren();
    if (entry.previewError) {
      badge(previewState, ['读取失败', 'fail']);
      add(previewBody, 'p', entry.previewError, 'issue-reason');
      return;
    }
    const data = entry.preview;
    if (!data) {
      badge(previewState, ['未查询', 'neutral']);
      return;
    }
    badge(previewState, previewStatusBadge(data.status));
    const card = data.card ?? data.fields;
    const meta = add(previewBody, 'dl', '', 'issue-meta');
    facts(meta, [
      ['工单编号', '#' + data.issue, true],
      ['工单状态', issueStates[data.state] ?? data.state ?? '—'],
      ['标题', card?.title ?? '—'],
      ['预览版本', card?.revision ?? data.revision ?? '—', true],
    ]);
    if (card?.url) githubLink(previewBody, '在 GitHub 查看工单 ↗', card.url, 'receipt-link');
    if (data.status === 'needs-attention' && data.reason) {
      add(previewBody, 'p', '未通过原因：' + data.reason, 'issue-reason');
    }
    renderCardFields(previewBody, card);
  }

  function renderDiff(entry) {
    diffBody.replaceChildren();
    if (entry.diffError) {
      badge(diffState, ['读取失败', 'fail']);
      add(diffBody, 'p', entry.diffError, 'issue-reason');
      return;
    }
    const data = entry.diff;
    if (!data) {
      badge(diffState, ['未查询', 'neutral']);
      return;
    }
    badge(diffState, diffStatusBadge(data.status));
    if (data.status === 'unapproved') {
      add(diffBody, 'p', '该工单尚无已批准定稿决定。', 'subtle');
    } else if (data.status === 'matches') {
      add(diffBody, 'p', '当前工单内容与已批准定稿版本完全一致，无字段差异。', 'subtle');
    } else if (data.status === 'changed') {
      add(diffBody, 'p', '当前工单内容相对已批准定稿版本已有改动，以下为逐字段差异：', 'subtle');
    } else if (data.status === 'needs-attention') {
      add(diffBody, 'p', '当前工单正文或方案解析未通过，请先修复后重新预览。', 'issue-reason');
    }
    const differences = Array.isArray(data.differences) ? data.differences : [];
    if (differences.length) {
      const table = add(diffBody, 'table', '', 'issue-diff-table');
      const headRow = add(add(table, 'thead'), 'tr');
      for (const heading of ['字段', '已批准版本', '当前版本']) add(headRow, 'th', heading);
      const tbody = add(table, 'tbody');
      for (const row of differences) {
        const tr = add(tbody, 'tr');
        const fieldCell = add(tr, 'td');
        add(fieldCell, 'code', row.field);
        if (row.reason) add(fieldCell, 'p', row.reason, 'subtle');
        add(tr, 'td', formatFieldValue(row.approved), 'code');
        add(tr, 'td', formatFieldValue(row.current), 'code');
      }
    }
    if (data.guidance) {
      const details = add(diffBody, 'details', '', 'issue-details');
      add(details, 'summary', '处理指引（CLI 只读参考）');
      add(details, 'pre', data.guidance, 'command');
    }
  }

  function renderReadback(entry) {
    readbackBody.replaceChildren();
    if (entry.readbackError) {
      badge(readbackState, ['读取失败', 'fail']);
      add(readbackBody, 'p', entry.readbackError, 'issue-reason');
      return;
    }
    const data = entry.readback;
    if (data === undefined) {
      badge(readbackState, ['未查询', 'neutral']);
      return;
    }
    if (data === null) {
      badge(readbackState, ['无定稿决定', 'neutral']);
      add(readbackBody, 'p', '当前工单在控制端尚无已批准定稿决定。', 'subtle');
      return;
    }
    badge(readbackState, ['已定稿', 'pass']);
    const sourceText = data.source?.type === 'workbench'
      ? '工作台（workbench）'
      : [data.source?.type, data.source?.command].filter(Boolean).join(' · ') || '—';
    const meta = add(readbackBody, 'dl', '', 'issue-meta');
    facts(meta, [
      ['决定 ID', data.decisionId ?? '—', true],
      ['获批版本', data.revision ?? '—', true],
      ['定稿时间', stamp(data.decidedAt)],
      ['来源', sourceText],
      ...(data.source?.actorScope ? [['批准人', data.source.actorScope, true]] : []),
    ]);
    if (data.card) {
      const details = add(readbackBody, 'details', '', 'issue-details');
      add(details, 'summary', '查看获批任务卡（只读）');
      renderCardFields(details, data.card);
    }
  }

  function readyRevisionOf(entry) {
    const rev = entry?.preview?.status === 'ready' ? entry.preview.card?.revision : null;
    return typeof rev === 'string' && /^[a-f0-9]{64}$/.test(rev) ? rev : null;
  }

  function issueAttemptKey(repo, issue) {
    return `${repo.toLowerCase()}:${issue}`;
  }

  function hydrateStoredAttempt(key) {
    const stored = readStoredAttempts(attemptStorage)[key];
    if (!stored || typeof stored.operationKey !== 'string' || typeof stored.decisionId !== 'string' ||
        typeof stored.revision !== 'string' || !/^[a-f0-9]{64}$/.test(stored.revision)) {
      return undefined;
    }
    const hydrated = {
      operationKey: stored.operationKey,
      decisionId: stored.decisionId,
      repository: stored.repository,
      issue: stored.issue,
      revision: stored.revision,
      status: 'uncertain',
      message: typeof stored.message === 'string' && stored.message
        ? stored.message
        : defaultUncertainMessage(stored.revision, stored.decisionId),
    };
    approvalAttempts.set(key, hydrated);
    return hydrated;
  }

  function getAttempt(repo, issue) {
    if (!repo || !issue) return undefined;
    const key = issueAttemptKey(repo, issue);
    return approvalAttempts.get(key) ?? hydrateStoredAttempt(key);
  }

  function activeAttempt(entry) {
    if (!repository || !entry?.issue) return undefined;
    return getAttempt(repository, entry.issue);
  }

  function reconcileWithReadback(repo, issue, readback) {
    const attempt = getAttempt(repo, issue);
    if (!attempt || attempt.status !== 'uncertain' || !readback || readback.decisionId !== attempt.decisionId) {
      return;
    }
    saveStoredAttempt(attemptStorage, issueAttemptKey(repo, issue), null);
    attempt.status = 'accepted';
    attempt.receipt = readback;
    const approver = readback.source?.actorScope ? ' · 批准人 ' + readback.source.actorScope : '';
    attempt.message = '已核对原定稿批准已落库 · 决定 ID ' + readback.decisionId + approver;
  }

  function renderApproveBar(entry) {
    const rev = readyRevisionOf(entry);
    const attempt = activeAttempt(entry);
    const pending = attempt?.status === 'uncertain' || attempt?.status === 'submitting';
    if (!rev && !pending) {
      approveBar.hidden = true;
      approveRevision.textContent = '';
      approveStatus.textContent = '';
      approveStatus.dataset.state = '';
      approveSubmit.disabled = true;
      return;
    }
    const removed = projectState === 'removed';
    const submitting = attempt?.status === 'submitting';
    if (pending) {
      const sameRevision = rev === attempt.revision;
      approveBar.hidden = false;
      approveRevision.textContent = attempt.revision;
      approveSubmit.disabled = removed || Boolean(entry.loading) || submitting;
      approveSubmit.textContent = submitting
        ? '正在核对原定稿批准…'
        : sameRevision
          ? '沿原决定 ID 重试批准'
          : '核对原待决批准回执';
      if (removed) {
        approveStatus.textContent = '项目已卸载，不可批准定稿。';
        approveStatus.dataset.state = '';
      } else if (submitting) {
        approveStatus.textContent = attempt.message;
        approveStatus.dataset.state = '';
      } else if (attempt.retryBlocked) {
        approveStatus.textContent = attempt.message;
        approveStatus.dataset.state = 'error';
      } else if (rev && !sameRevision) {
        approveStatus.textContent = '工单预览已变更为新版本（' + rev.slice(0, 12) +
          '），但上一笔版本 ' + attempt.revision.slice(0, 12) +
          ' 的批准结果仍不明（决定 ID：' + attempt.decisionId +
          '）。请先点击沿原操作键与决定 ID 核对回执，确认未落库后再批准新版本。';
        approveStatus.dataset.state = 'error';
      } else if (!rev) {
        approveStatus.textContent = '当前预览未就绪，但上一笔版本 ' + attempt.revision.slice(0, 12) +
          ' 的批准结果仍不明（决定 ID：' + attempt.decisionId +
          '）。点击将沿原操作键与决定 ID 核对回执。';
        approveStatus.dataset.state = 'error';
      } else {
        approveStatus.textContent = attempt.message;
        approveStatus.dataset.state = 'error';
      }
      return;
    }
    const alreadyApproved = entry.readback?.revision === rev && entry.diff?.status !== 'changed';
    const alreadyApprovedByWorkbench = alreadyApproved && entry.readback?.source?.type === 'workbench';
    const matchingAttempt = attempt && (attempt.revision === rev || attempt.showForRevision === rev) ? attempt : undefined;
    approveBar.hidden = false;
    approveRevision.textContent = rev;
    approveSubmit.disabled = removed || Boolean(entry.loading);
    approveSubmit.textContent = alreadyApprovedByWorkbench
      ? '重新批准当前版本并同步任务对话'
      : alreadyApproved
        ? '以工作台身份批准当前版本定稿'
        : '批准当前版本定稿';
    if (removed) {
      approveStatus.textContent = '项目已卸载，不可批准定稿。';
      approveStatus.dataset.state = '';
    } else if (matchingAttempt?.message) {
      approveStatus.textContent = matchingAttempt.message;
      approveStatus.dataset.state = matchingAttempt.status === 'rejected' ? 'error' : '';
    } else if (alreadyApprovedByWorkbench) {
      approveStatus.textContent = '当前预览版本已由工作台批准定稿（决定 ID：' + (entry.readback.decisionId ?? '—') +
        '）；若该工单在批准后才绑定任务对话，点击将以工作台身份生成新决定 ID 现拉校验并显式推进 thread.finalization。';
      approveStatus.dataset.state = '';
    } else if (alreadyApproved) {
      approveStatus.textContent = '当前预览版本已有 CLI 定稿记录（决定 ID：' + (entry.readback.decisionId ?? '—') +
        '）；点击可以工作台身份生成新决定 ID 批准并推进任务对话。';
      approveStatus.dataset.state = '';
    } else {
      approveStatus.textContent = '确认审阅上述完整预览版本后点击批准；若已绑定任务对话将同步推进定稿。';
      approveStatus.dataset.state = '';
    }
  }

  function paint({ syncInput = false } = {}) {
    const entry = repository ? cache.get(repository) : undefined;
    const submitting = activeAttempt(entry)?.status === 'submitting';
    if (syncInput) input.value = entry?.issueText ?? '';
    submit.disabled = !repository || Boolean(entry?.loading) || submitting;
    input.disabled = !repository || Boolean(entry?.loading) || submitting;
    if (!entry) {
      badge(cardState, ['待查询', 'neutral']);
      setNotice('输入工单号查看预览、与获批版本的差异和当前定稿决定；预览就绪后可直接批准定稿。');
      panels.hidden = true;
      renderApproveBar(undefined);
      return;
    }
    if (entry.loading) {
      badge(cardState, ['读取中…', 'info']);
      setNotice('正在读取 ' + repository + ' #' + entry.issue + ' 的预览、差异与定稿决定…');
      panels.hidden = !entry.hasResult;
      if (entry.hasResult) renderApproveBar(entry);
      return;
    }
    if (entry.validationError) {
      badge(cardState, ['输入无效', 'warn']);
      setNotice(entry.validationError, true);
      panels.hidden = !entry.hasResult;
      if (entry.hasResult) renderApproveBar(entry);
      return;
    }
    const headerStatus = entry.diff
      ? diffStatusBadge(entry.diff.status)
      : entry.preview
        ? previewStatusBadge(entry.preview.status)
        : ['读取失败', 'fail'];
    badge(cardState, headerStatus);
    const errors = [entry.previewError, entry.diffError, entry.readbackError].filter(Boolean);
    setNotice(
      errors.length
        ? repository + ' #' + entry.issue + ' 部分项读取失败，其余已回读结果保留。'
        : '已回读 ' + repository + ' #' + entry.issue + '。',
      Boolean(errors.length),
    );
    panels.hidden = false;
    renderPreview(entry);
    renderApproveBar(entry);
    renderDiff(entry);
    renderReadback(entry);
  }

  function cancelPending(repo) {
    const current = cache.get(repo);
    if (!current?.loading) return;
    if (current.restore) cache.set(repo, current.restore);
    else cache.delete(repo);
  }

  async function query(rawIssue) {
    if (!repository) return;
    const repo = repository;
    const issueText = typeof rawIssue === 'string' ? rawIssue.trim() : String(rawIssue ?? '');
    const issue = parseIssueNumber(issueText);
    const previous = cache.get(repo);
    const stablePrevious = previous?.loading
      ? previous.restore
      : previous?.hasResult
        ? { ...previous, loading: false, validationError: undefined, restore: undefined }
        : undefined;
    if (!issue) {
      cache.set(repo, {
        ...(stablePrevious ?? {}),
        issueText,
        loading: false,
        validationError: '请输入正整数工单编号。',
      });
      paint({ syncInput: true });
      return;
    }
    const runId = ++sequence;
    const pending = {
      ...(stablePrevious ?? {}),
      issue,
      issueText: String(issue),
      loading: true,
      restore: stablePrevious,
      validationError: undefined,
    };
    cache.set(repo, pending);
    paint({ syncInput: true });

    const [previewRes, diffRes, readbackRes] = await Promise.allSettled([
      request({ action: 'issue-preview', repository: repo, issue }),
      request({ action: 'issue-diff', repository: repo, issue }),
      request({ action: 'issue-readback', repository: repo, issue }),
    ]);
    if (runId !== sequence) {
      if (cache.get(repo) === pending) cancelPending(repo);
      return;
    }
    const readback = readbackRes.status === 'fulfilled' ? readbackRes.value : undefined;
    cache.set(repo, {
      issue,
      issueText: String(issue),
      loading: false,
      hasResult: true,
      preview: previewRes.status === 'fulfilled' ? previewRes.value : undefined,
      previewError: previewRes.status === 'rejected' ? previewRes.reason.message : undefined,
      diff: diffRes.status === 'fulfilled' ? diffRes.value : undefined,
      diffError: diffRes.status === 'rejected' ? diffRes.reason.message : undefined,
      readback,
      readbackError: readbackRes.status === 'rejected' ? readbackRes.reason.message : undefined,
    });
    reconcileWithReadback(repo, issue, readback);
    if (repository === repo) paint({ syncInput: true });
  }

  async function approve() {
    if (!repository || projectState === 'removed') return;
    const repo = repository;
    const entry = cache.get(repo);
    if (!entry || entry.loading || !entry.issue) return;
    const issue = entry.issue;
    const key = issueAttemptKey(repo, issue);
    const readyRev = readyRevisionOf(entry);
    let current = getAttempt(repo, issue);
    let reconcilingOtherRevision = false;
    const retryingUncertain = current?.status === 'uncertain';
    if (current?.status === 'submitting') {
      return;
    }
    if (retryingUncertain) {
      reconcilingOtherRevision = Boolean(readyRev && readyRev !== current.revision);
      delete current.retryBlocked;
      current.status = 'submitting';
      current.message = '正在沿原决定 ID（' + current.decisionId + '）核对定稿批准…';
    } else {
      if (!readyRev) return;
      current = {
        operationKey: randomId(),
        decisionId: 'issue-' + randomId(),
        repository: repo,
        issue,
        revision: readyRev,
        status: 'submitting',
        message: '正在向控制端提交定稿批准…',
      };
      approvalAttempts.set(key, current);
    }
    saveStoredAttempt(attemptStorage, key, {
      ...current,
      message: defaultUncertainMessage(current.revision, current.decisionId),
    });
    if (repository === repo) paint();
    try {
      const receipt = await request({
        action: 'issue-approve',
        confirmed: true,
        repository: repo,
        issue,
        revision: current.revision,
        decisionId: current.decisionId,
        operationKey: current.operationKey,
      });
      saveStoredAttempt(attemptStorage, key, null);
      current.status = 'accepted';
      current.receipt = receipt;
      delete current.showForRevision;
      const approver = receipt.source?.actorScope ? ' · 批准人 ' + receipt.source.actorScope : '';
      current.message = '已批准定稿 · 决定 ID ' + receipt.decisionId + approver;
      const latest = cache.get(repo);
      if (latest && latest.issue === issue && !latest.loading) {
        cache.set(repo, {
          ...latest,
          readback: receipt,
          readbackError: undefined,
          ...(latest.preview?.card?.revision === receipt.revision
            ? { diff: { repository: repo, issue, status: 'matches', differences: [] }, diffError: undefined }
            : {}),
        });
      }
      if (repository === repo) {
        paint();
        setNotice('已批准 ' + repo + ' #' + issue + ' 定稿（决定 ID：' + receipt.decisionId + '）。');
      }
      const runId = sequence;
      const [diffRes, readbackRes] = await Promise.allSettled([
        request({ action: 'issue-diff', repository: repo, issue }),
        request({ action: 'issue-readback', repository: repo, issue }),
      ]);
      if (runId === sequence) {
        const after = cache.get(repo);
        if (after && after.issue === issue && !after.loading) {
          cache.set(repo, {
            ...after,
            ...(diffRes.status === 'fulfilled' ? { diff: diffRes.value, diffError: undefined } : {}),
            ...(readbackRes.status === 'fulfilled' ? { readback: readbackRes.value, readbackError: undefined } : {}),
          });
          if (repository === repo) {
            paint();
            setNotice('已批准 ' + repo + ' #' + issue + ' 定稿（决定 ID：' + receipt.decisionId + '）。');
          }
        }
      }
    } catch (error) {
      const inconclusiveRetry = retryingUncertain && [401, 403, 408, 429].includes(error.status);
      if (!error.status || error.status >= 500 || inconclusiveRetry) {
        current.status = 'uncertain';
        if (error.operationKey) current.operationKey = error.operationKey;
        if (inconclusiveRetry) {
          current.retryBlocked = true;
          current.message = (error.message || '授权或请求受阻') +
            ' 未能核对原待决批准回执（决定 ID：' + current.decisionId +
            '），原操作键与决定 ID 已保留；恢复权限或稍后再次点击将继续沿原键核对。';
        } else {
          delete current.retryBlocked;
          current.message = (error.message || '控制端响应超时') +
            ' 提交结果不明，再次点击将沿用原决定 ID（' + current.decisionId + '）重放，不会重复批准。';
        }
        saveStoredAttempt(attemptStorage, key, current);
      } else {
        saveStoredAttempt(attemptStorage, key, null);
        delete current.retryBlocked;
        current.status = 'rejected';
        const latestReady = readyRevisionOf(cache.get(repo));
        if (reconcilingOtherRevision && latestReady) current.showForRevision = latestReady;
        current.message = (error.message || '定稿批准被拒绝') +
          (reconcilingOtherRevision ? '（已确认原待决批准未落库，可按当前预览重新批准。）' : '');
      }
      if (repository === repo) {
        paint();
        setNotice(current.message, true);
      }
    }
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    void query(input.value);
  };
  approveSubmit.onclick = () => {
    void approve();
  };

  function render(row) {
    const nextRepo = row?.project?.profile?.repository;
    projectState = row?.project?.state;
    const switched = nextRepo !== repository;
    if (switched) {
      if (repository) cancelPending(repository);
      sequence++;
      repository = nextRepo;
    }
    const policy = formatIssuePolicy(row);
    policyValue.textContent = policy.text;
    policyValue.dataset.value = policy.value;
    policyValue.dataset.source = policy.source;

    const revision = formatRevisionAdmission(row);
    revisionValue.textContent = revision.text;
    revisionValue.dataset.value = revision.value === undefined ? '' : String(revision.value);
    revisionValue.dataset.source = revision.source ?? '';

    paint({ syncInput: switched });
  }

  return { render, query, approve };
}
