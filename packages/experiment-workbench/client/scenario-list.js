(() => {
  const scenarios = {
    'publish-green': {
      id: 'S01', name: '正常发布',
      description: '首个候选通过 CI，批准指定 SHA 后完成合并。',
    },
    'publish-repair': {
      id: 'S02', name: '失败后修复',
      description: 'CI 失败后反馈到原会话，修复候选沿用原 PR 并重新检查和批准。',
    },
    'publish-duplicate': {
      id: 'S03', name: '重复候选',
      description: '重复报回同一失败 SHA 时只发一次反馈，继续等待新候选。',
    },
    'publish-ambiguous': {
      id: 'S04', name: '反馈回执丢失',
      description: '反馈已发送但回执丢失，重启后从原会话找回消息。',
    },
    'publish-repair-readback': {
      id: 'S05', name: '返修发布回读延迟',
      description: '修复推送后 PR 仍显示旧 SHA，等待分支与 PR 一致后检查 CI。',
    },
    'merge-receipt-lost': {
      id: 'S06', name: '合并回执丢失',
      description: '合并已生效但回执丢失，沿原批准和 PR 核对合并结果。',
    },
    'create-pr-receipt-lost': {
      id: 'S07', name: '首个 PR 创建回执丢失',
      description: '创建请求可能已生效但编号未知，找回唯一匹配的 PR。',
    },
    'initial-push-receipt-lost': {
      id: 'S08', name: '首次推送回执丢失',
      description: '远端收到候选但推送回执丢失，确认分支 SHA 后创建 PR。',
    },
    'known-pr-readback-unavailable': {
      id: 'S09', name: '已知 PR 详情暂不可读',
      description: '创建返回 PR 编号后详情暂不可读，重启后核对同一个 PR。',
    },
    'parallel-slice-collection': {
      id: 'S13', name: '双切片候选归集',
      description: '两个切片各用独立工作树。A 先交候选，Worker 重启后接回原 Run，拒绝串单和重复回报，收齐后待整合。',
    },
    'slice-pr-split': {
      id: 'S14a', name: '切片分开发布 PR',
      description: '两个已验收切片各用原候选发布和检查。分别批准对应的 PR 与完整 SHA，发布进程重启后接回原 Run。',
    },
    'slice-pr-combined': {
      id: 'S14b', name: '切片合成发布 PR',
      description: '在独立工作树合成一个候选，只发布一个 PR，检查和批准覆盖新的完整 SHA。',
    },
    'slice-pr-split-repair': {
      id: 'S15', name: '分开 PR 的单切片返修',
      description: 'A 已合并，B 的 CI 失败。重启后沿 B 的原会话和 PR 验证修复，只批准新 SHA。',
    },
    'writer-contention': {
      id: 'S12', name: '工作树写入排他',
      description: '两个切片争用同一工作树，检查原进程重启、拒绝释放与持有者移交的资源端账本。',
    },
    'issue-worktree-intake': {
      id: 'S11', name: '工单绑定工作树',
      description: '同一工单并发启动，建树回执丢失后接回原树、会话和单 PR 任务。',
    },
    'approved-ci-pending': {
      id: 'S10', name: '获批候选等待 CI',
      description: '批准后的 CI 暂时待定，重启后沿用原批准复核，同一 SHA 转绿才合并。',
    },
  };

  function node(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = value;
    return element;
  }

  const v2 = {
    'publish-duplicate': {description: '原会话用不同报告 ID 重复提交同一失败 SHA，保留原 PR 和反馈意图，只发送一次反馈。'},
    'publish-ambiguous': {name: '作者反馈回执丢失', description: '失败反馈已发送，首次回读待定。重启后沿原键确认，外发次数保持一次。'},
    'publish-repair-readback': {name: '返修推送回执丢失', description: '远端分支已推进，PR 详情仍返回旧 SHA。重启后沿原键确认修复 SHA，随后才开始该 SHA 的 CI。'},
    'known-pr-readback-unavailable': {description: '保存已经收到的 PR 编号，详情恢复后按原编号核对。'},
    'issue-worktree-intake': {description: '在同一个 V2 Run 中找回工作树和会话、接入任务对话，再发布并核对关联工单的 PR。'},
  };
  const initialV2 = {
    'publish-duplicate': {description: '原会话换报告 ID 再次提交已通过 CI 的 SHA，沿用原发布意图和 PR。'},
    'publish-ambiguous': {name: '越界候选被拦截', description: '候选更改超出允许路径，门禁在推送和创建 PR 前拦截。'},
    'publish-repair-readback': {name: '返修推送回执丢失', description: '原 PR 详情暂不可读，重启后沿原键确认修复 SHA，再继续 CI。'},
  };
  window.scenarioInfo = (key, workflow, behavior) => {
    if (!Object.hasOwn(scenarios, key)) return null;
    const info = scenarios[key];
    if (workflow !== 'deliveryCoreV2' || !Object.hasOwn(v2, key)) return info;
    if (!Object.hasOwn(initialV2, key) || behavior === 'current') return {...info, ...v2[key]};
    if (behavior === 'initial') return {...info, ...initialV2[key]};
    return {...info, name: key === 'publish-ambiguous' ? '候选门禁' : info.name, description: '本轮行为以记录的步骤为准。'};
  };

  window.scenarioDifference = comparison => {
    const diff = comparison?.firstDifference;
    const finalState = diff?.previous?.stage === 'final-state' || diff?.current?.stage === 'final-state';
    const index = !finalState && Number.isInteger(diff?.index) && diff.index >= 0 ? diff.index : null;
    const labels = {same: '业务一致', changed: '业务有变化'};
    let differenceLabel = labels[comparison?.status] ?? '不可比较';
    if (finalState) differenceLabel = '最终状态不同';
    else if (index !== null) differenceLabel = '第 ' + (index + 1) + ' 步分叉';
    return {finalState, index, differenceLabel, differenceKind: comparison?.status, canJump: finalState || index !== null};
  };

  window.scenarioEventIndex = (step, rows) => {
    if (step?.eventId == null || !Array.isArray(rows)) return -1;
    return rows.findIndex(row => row.eventId != null && String(row.eventId) === String(step.eventId));
  };

  window.renderScenarioList = (container, rows, callbacks) => {
    const list = node('div', 'scenario-list');
    for (const row of rows) {
      const info = window.scenarioInfo(row.key, row.workflow, row.behavior);
      const label = info ? `${info.id} ${info.name}` : row.key;
      const item = node('div', 'scenario-row' + (row.selected ? ' active' : ''));
      const select = node('button', 'scenario-select');
      select.type = 'button';
      select.setAttribute('aria-pressed', String(row.selected));
      select.setAttribute('aria-label', `选择场景 ${label}`);
      select.addEventListener('click', () => callbacks.onSelect(row.key));

      const identity = node('span', 'scenario-identity');
      if (info) identity.append(node('span', 'scenario-number', info.id));
      identity.append(node('strong', 'scenario-name', info?.name ?? row.key));
      select.append(identity, node('span', 'scenario-description', info?.description ?? '暂无场景说明'));
      item.append(select);

      const status = node('div', 'scenario-result');
      status.append(node('span', 'scenario-field-label', '试验结果'),
        node('span', 'scenario-result-value ' + (row.resultKind || ''), row.resultLabel));
      item.append(status);

      const difference = node('div', 'scenario-difference');
      difference.append(node('span', 'scenario-field-label', '版本差异'));
      if (row.canJump) {
        const jump = node('button', 'scenario-difference-link ' + (row.differenceKind || ''), row.differenceLabel);
        jump.type = 'button';
        jump.setAttribute('aria-label', `查看 ${label} 的${row.differenceLabel}`);
        jump.addEventListener('click', () => callbacks.onJump(row.key));
        difference.append(jump);
      } else {
        difference.append(node('span', 'scenario-difference-value ' + (row.differenceKind || ''), row.differenceLabel));
      }
      item.append(difference);
      list.append(item);
    }
    if (!rows.length) list.append(node('p', 'empty-inline', '此轮次没有场景记录。'));
    container.replaceChildren(list);
  };
})();
