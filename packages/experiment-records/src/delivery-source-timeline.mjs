import { createHash } from 'node:crypto';

function invalid(file) {
  throw Object.assign(new Error(file + ' 与本单的签收证据不符'), {
    status: 422,
  });
}

function fingerprint(value) {
  return typeof value === 'string' && value
    ? createHash('sha256').update(value).digest('hex').slice(0, 12)
    : null;
}

function utcTime(value, file) {
  if (value == null) return null;
  if (typeof value === 'number') {
    const instant = new Date(value);
    if (!Number.isSafeInteger(value) || !Number.isFinite(instant.getTime()))
      invalid(file);
    return instant.toISOString();
  }
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    invalid(file);
  return value;
}

function presentation(source, key, fields) {
  if (source === 'orca') {
    const records = {
      'orca-worktree-created': {
        icon: '✓',
        status: '已创建',
        tone: 'success',
        description: 'Orca 为本任务创建了已绑定的工作树。',
      },
      'orca-session-bound': {
        icon: '↩',
        status: '已回执',
        tone: 'info',
        description: 'Orca 返回了已绑定会话的启动回执。',
      },
      'orca-candidate-reported': {
        icon: '✓',
        status: '已回报',
        tone: 'success',
        description: '原会话回报了与本次签收一致的候选 SHA。',
      },
    };
    return records[key] ?? {
      icon: '•',
      status: '已记录',
      tone: 'neutral',
      description: '已记录与此任务绑定的 Orca 信息。',
    };
  }

  if (source !== 'github') {
    return {
      icon: '•',
      status: '已记录',
      tone: 'neutral',
      description: '已记录来源信息。',
    };
  }

  const conclusion = fields.conclusion;
  if (key === 'github-merged') {
    return {
      icon: '◆',
      status: '已合并',
      tone: 'success',
      description: 'GitHub 回读确认该候选已合入目标分支。',
    };
  }
  if (key === 'github-check-started') {
    return {
      icon: '▶',
      status: '已开始',
      tone: 'info',
      description: 'GitHub 已开始本次候选要求的检查。',
    };
  }
  if (key === 'github-check-step-' + fields.stepNumber) {
    if (!conclusion) {
      return {
        icon: '▶',
        status: '进行中',
        tone: 'info',
        description: '该检查步骤已开始，尚无完成结论。',
      };
    }
  }
  if (key === 'github-check-completed' || conclusion) {
    const results = {
      success: {
        icon: '✓',
        status: '已通过',
        tone: 'success',
        description: 'GitHub 记录该检查成功完成。',
      },
      failure: {
        icon: '×',
        status: '失败',
        tone: 'danger',
        description: 'GitHub 记录该检查执行失败。',
      },
      neutral: {
        icon: '•',
        status: '已结束',
        tone: 'neutral',
        description: 'GitHub 记录该检查结束，结论为 neutral。',
      },
      cancelled: {
        icon: '⊘',
        status: '已取消',
        tone: 'waiting',
        description: 'GitHub 记录该检查被取消。',
      },
      skipped: {
        icon: '↷',
        status: '已跳过',
        tone: 'waiting',
        description: 'GitHub 记录该检查被跳过。',
      },
      timed_out: {
        icon: '⌛',
        status: '超时',
        tone: 'danger',
        description: 'GitHub 记录该检查执行超时。',
      },
      action_required: {
        icon: '!',
        status: '需处理',
        tone: 'waiting',
        description: 'GitHub 记录该检查仍需人工处理。',
      },
      stale: {
        icon: '!',
        status: '已过期',
        tone: 'waiting',
        description: 'GitHub 记录该检查结论已过期。',
      },
      startup_failure: {
        icon: '×',
        status: '启动失败',
        tone: 'danger',
        description: 'GitHub 记录该检查启动失败。',
      },
    };
    if (results[conclusion]) return results[conclusion];
  }
  return {
    icon: '•',
    status: '已记录',
    tone: 'neutral',
    description: '已记录 GitHub 检查信息。',
  };
}

// These labels identify external receipts within a delivery, independently of
// the available artifacts and the order in which the UI filters the timeline.
const receiptLabels = {
  'orca-worktree-created': 'Orca #1',
  'orca-session-bound': 'Orca #2',
  'orca-candidate-reported': 'Orca #3',
  'github-check-started': 'GitHub #1',
  'github-check-completed': 'GitHub #2',
  'github-merged': 'GitHub #3',
};

function entry(source, evidenceFile, key, title, time, fields) {
  return {
    key,
    displayId: fields.stepNumber == null ? receiptLabels[key] : 'GitHub #1.' + fields.stepNumber,
    layer: source === 'orca' ? 'pattern' : 'domain',
    source,
    title,
    time,
    highlighted: false,
    fields,
    evidenceFile,
    presentation: presentation(source, key, fields),
  };
}

function launchEvents(index, receipt) {
  const file = 'orca-create.json';
  const { binding, repository } = index;
  const { worktree, launch } = receipt.result ?? {};
  if (
    receipt.ok !== true ||
    !worktree?.id ||
    launch?.worktreeId !== worktree.id ||
    worktree.projectId !== 'github:' + repository ||
    worktree.branch !== 'refs/heads/' + binding.branch ||
    worktree.head !== binding.initialHead ||
    worktree.createdWithAgent !== binding.agent ||
    fingerprint(worktree.identity?.key) !== binding.workspaceFingerprint ||
    launch.outcome?.kind !== binding.sessionKind ||
    fingerprint(launch.outcome?.sessionId) !== binding.sessionFingerprint
  )
    invalid(file);
  return [
    entry(
      'orca',
      file,
      'orca-worktree-created',
      'Orca 创建任务工作树',
      utcTime(worktree.createdAt, file),
      {
        repository,
        branch: binding.branch,
        initialHead: binding.initialHead,
        workspaceFingerprint: binding.workspaceFingerprint,
      },
    ),
    entry('orca', file, 'orca-session-bound', 'Orca 返回会话启动回执', null, {
      agent: binding.agent,
      sessionKind: binding.sessionKind,
      workspaceFingerprint: binding.workspaceFingerprint,
      sessionFingerprint: binding.sessionFingerprint,
    }),
  ];
}

function candidateEvent(index, receipt) {
  const file = 'session-candidate.json';
  const session = receipt.result;
  if (
    receipt.ok !== true ||
    session?.state !== 'done' ||
    session.agent !== index.binding.agent ||
    fingerprint(session.orcaSessionId) !== index.binding.sessionFingerprint ||
    !Array.isArray(session.entries)
  )
    invalid(file);
  // The Orca adapter accepts the final line of the last assistant message in a finished session.
  const report = session.entries.findLast(
    (e) => e?.kind === 'message' && e.role === 'assistant',
  );
  const finalLine =
    typeof report?.text === 'string'
      ? report.text.trimEnd().split(/\r?\n/).at(-1).trim()
      : '';
  if (
    finalLine !== `XIESHU_CANDIDATE ${index.workflowId} ${index.candidateSha}`
  )
    invalid(file);
  return entry(
    'orca',
    file,
    'orca-candidate-reported',
    '原会话回报候选 SHA',
    null,
    {
      agent: index.binding.agent,
      sessionFingerprint: index.binding.sessionFingerprint,
      candidateSha: index.candidateSha,
    },
  );
}

const CHECK_CONCLUSIONS = new Set([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
]);

function stepLabel(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 80 ||
    /[\r\n]/.test(name)
  )
    return null;
  // GitHub can use the literal shell command as the default step name.
  if (/^(?:Post )?Run /.test(name)) {
    if (
      /^(?:Post )?Run actions\/[a-z][a-z\d-]*@v\d+(?:\.\d+){0,2}$/.test(name) ||
      ['Run node --test', 'Run npm test'].includes(name)
    )
      return name;
    return null;
  }
  if (
    !/^[\p{L}\p{N}][\p{L}\p{N} ()-]*$/u.test(name) ||
    /[A-Za-z0-9]{24}/.test(name)
  )
    return null;
  return name;
}

function checkSteps(steps, fields, file) {
  if (steps == null) return [];
  if (!Array.isArray(steps)) invalid(file);
  const rows = [];
  const numbers = new Set();
  for (const step of steps) {
    if (
      !Number.isSafeInteger(step?.number) ||
      step.number < 1 ||
      numbers.has(step.number)
    )
      invalid(file);
    numbers.add(step.number);
    if (['queued', 'waiting', 'requested', 'pending'].includes(step.status))
      continue;
    if (!['in_progress', 'completed'].includes(step.status)) invalid(file);
    const time = utcTime(step.startedAt, file);
    const details = { ...fields, stepNumber: step.number };
    if (step.status === 'completed') {
      if (!CHECK_CONCLUSIONS.has(step.conclusion)) invalid(file);
      if (!time && ['skipped', 'cancelled'].includes(step.conclusion)) continue;
      details.conclusion = step.conclusion;
      details.completedAt = utcTime(step.completedAt, file);
      if (
        time &&
        details.completedAt &&
        Date.parse(time) > Date.parse(details.completedAt)
      )
        invalid(file);
    }
    const label = stepLabel(step.name);
    if (label) details.stepName = label;
    const title = `CI 步骤 ${step.number}` + (label ? ' · ' + label : '');
    rows.push(
      entry(
        'github',
        file,
        'github-check-step-' + step.number,
        title,
        time,
        details,
      ),
    );
  }
  return rows;
}

function checkEvents(index, run) {
  const file = 'candidate-ci.json';
  if (
    index.ci !== run.url ||
    run.headSha !== index.candidateSha ||
    run.headBranch !== index.binding.branch ||
    !Array.isArray(run.jobs)
  )
    invalid(file);
  const jobs = run.jobs.filter((job) => job?.name === index.requiredJob);
  if (jobs.length !== 1) invalid(file);
  const [job] = jobs;
  if (['queued', 'waiting', 'requested', 'pending'].includes(job.status))
    return [];
  if (!['in_progress', 'completed'].includes(job.status)) invalid(file);
  const start = utcTime(job.startedAt, file);
  const fields = {
    repository: index.repository,
    candidateSha: index.candidateSha,
    requiredJob: index.requiredJob,
    checkUrl: index.ci,
  };
  const started = entry(
    'github',
    file,
    'github-check-started',
    'GitHub 开始必需检查',
    start,
    fields,
  );
  const steps = checkSteps(job.steps, fields, file);
  if (job.status === 'in_progress') return [started, ...steps];
  const finish = utcTime(job.completedAt, file);
  if (start && finish && Date.parse(start) > Date.parse(finish)) invalid(file);
  if (!CHECK_CONCLUSIONS.has(job.conclusion)) invalid(file);
  const completed = entry(
    'github',
    file,
    'github-check-completed',
    'GitHub 完成必需检查',
    finish,
    { ...fields, conclusion: job.conclusion },
  );
  // A skipped or cancelled job may never have started.
  return !start && ['skipped', 'cancelled'].includes(job.conclusion)
    ? [...steps, completed]
    : [started, ...steps, completed];
}

export async function deliverySourceTimeline(
  index,
  readVerified,
  githubReadback,
) {
  const [launch, candidate, ci] = await Promise.all([
    readVerified('orca-create.json'),
    readVerified('session-candidate.json'),
    readVerified('candidate-ci.json'),
  ]);
  const result = [];
  if (launch) result.push(...launchEvents(index, launch));
  if (candidate) result.push(candidateEvent(index, candidate));
  if (ci) result.push(...checkEvents(index, ci));
  if (githubReadback) {
    result.push(
      entry(
        'github',
        'github-final.json',
        'github-merged',
        'GitHub 合入 PR',
        githubReadback.mergedAt,
        {
          repository: index.repository,
          pr: Number(index.pr.split('/').at(-1)),
          targetBranch: index.targetBranch,
          candidateSha: index.candidateSha,
          mergeSha: index.mergeSha,
        },
      ),
    );
  }
  return result;
}
