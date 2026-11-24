import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { parse } from 'yaml';
import { issueTemplateField, issueTemplateFields } from './issue-card.mjs';

const agents = 'AGENTS.md';
const governance = 'GOVERNANCE.md';
const issueGuide = 'docs/agents/issue-tracker.md';
const taskCard = 'docs/agents/task-card.md';
const issueTemplate = '.github/ISSUE_TEMPLATE/delivery.md';
export const governanceLayoutPath = 'docs/agents/governance.json';
const extraDefaults = ['docs/agents/domain.md','docs/agents/triage-labels.md','docs/agents/skills.md','GLOSSARY.md'];
const extraDirectories = ['docs/adr','.out-of-scope'];
const layoutRoles = ['rules','issueGuide','taskCard','plans','research'];
const requiredFields = ['goal', 'scope', 'acceptance'];

export function parseGovernanceLayout(text) {
  if (text === undefined) return {};
  const layout = JSON.parse(text);
  const safe = path => typeof path === 'string' && path.length <= 180 &&
    !/^\.github\/workflows(?:\/|$)/i.test(path) &&
    path.split('/').every(part=>/^[\p{L}\p{N}_.-]+$/u.test(part) && !['.','..','.git'].includes(part.toLowerCase()));
  if (!layout || Array.isArray(layout) || typeof layout !== 'object' ||
      !Object.keys(layout).every(key=>layoutRoles.includes(key) || key === 'extra') ||
      !layoutRoles.filter(role=>layout[role] !== undefined).every(role=>safe(layout[role]) &&
        (['plans','research'].includes(role) || /\.md$/i.test(layout[role]))) ||
      (layout.extra !== undefined && (!Array.isArray(layout.extra) || layout.extra.length>12 ||
        !layout.extra.every(safe)))) {
    throw new Error('文档落点配置需使用仓库内路径，规则文件须为 Markdown');
  }
  const assigned = layoutRoles.map(role=>layout[role]).filter(Boolean);
  if (assigned.includes(agents) || new Set(assigned).size !== assigned.length) {
    throw new Error('各类文档落点须独立，AGENTS.md 保留为根入口');
  }
  return layout;
}

export function isGovernanceInput(path, layout = {}) {
  return [agents, governance, 'docs/document-governance.md', issueGuide, taskCard, governanceLayoutPath,
    ...extraDefaults, ...layoutRoles.map(role=>layout[role]).filter(Boolean), ...(layout.extra ?? [])].includes(path) ||
    /^\.github\/ISSUE_TEMPLATE\/[^/]+\.(?:md|ya?ml)$/i.test(path) && !/\/config\.ya?ml$/i.test(path);
}

function compatibleTemplate(path, text) {
  try {
    if (/\.md$/i.test(path)) {
      const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      if (!frontMatter) return false;
      const header = parse(frontMatter[1], {maxAliasCount: 0});
      if (!header?.name || !header.about) return false;
      const fields = issueTemplateFields(text.slice(frontMatter[0].length));
      return requiredFields.every(field => fields.includes(field));
    }
    const form = parse(text, {maxAliasCount: 0});
    if (!form?.name || !form.description || !Array.isArray(form.body)) return false;
    const fields = form.body.flatMap(item =>
      ['input', 'textarea', 'dropdown'].includes(item?.type) && item.validations?.required === true ?
        [issueTemplateField(item.attributes?.label)] : []);
    return requiredFields.every(field => fields.includes(field));
  } catch {
    return false;
  }
}

const mattRequirement = '正式方案须使用 Matt Pocock 的 /to-spec 编写并发布到项目的 GitHub Issue。正式方案确认后，须使用 $mattpocock-skills:implement-spec 按工单和依赖推进实现、测试与评审。由协枢管理的登记、派发、PR 和合并沿原交付流程办理。';

function defaults({rules, guide, card, plans, research}) {
  const reference = (from,to) => posix.relative(posix.dirname(from),to);
  return {
    [rules]: [
      '# 文档治理', '',
      '本页规定项目资料的落点和维护顺序。目录或职责调整时，同步更新本页及 AGENTS.md 的入口。', '',
      '| 资料 | 落点 |',
      '| --- | --- |',
      '| 稳定规则与命令 | [AGENTS.md](' + reference(rules,agents) + ') 链接现行规则和开发命令 |',
      '| 需求、方案与验收 | [工单约定](' + reference(rules,guide) + ') 指导 Issue 的写法 |',
      '| 执行要求 | [任务卡要求](' + reference(rules,card) + ') |',
      '| 方案与调研 | [独立方案](' + reference(rules,plans) + ') · [调研](' + reference(rules,research) + ') |',
      '| 项目用法、进度与技债 | 沿用项目已有主落点，状态变化时更新对应入口 |',
      '| 历史和交付证据 | 保留 Issue、PR、Actions 和 Temporal 原件；验收摘要引用仓库、完整 SHA 和对应事件 |', '',
      '从 AGENTS.md 进入，先看本页，再读当前任务对应的规则和 Issue。复用现有资料，历史证据结档后保留原件。', '',
      mattRequirement, '',
    ].join('\n'),
    [guide]: [
      '# GitHub 工单与方案', '',
      '本页维护可交付工单的结构和方案落点。模板和验收字段变化时同步更新。', '',
      '- ' + mattRequirement + '用 Problem Statement、Implementation Decisions 和 Testing Decisions 写清目标、范围和验收条件。',
      '- 短方案写在 Issue 的 Solution 段。需要独立评审的方案沿用项目文档目录，在 Issue 的 Design Document 段引用本仓文件的完整提交永久链接。',
      '- 同一工单并行切片时，用 AC1、AC2 等编号分配验收项。需要独立跟踪的工作才使用子工单。',
      '- 修改 AGENTS.md 时使用 /agents-md。需要拆独立工单时，可在运行端显式选用 Matt Pocock 的 /to-tickets。', '',
    ].join('\n'),
    [card]: [
      '# 任务卡要求', '',
      '本页维护开工简报应包含的信息。调整字段或验收方式时同步更新工单约定和协枢接入配置。', '',
      '- 任务卡引用原 Issue、登记时固定的工单版本、目标、执行范围、允许的路径和负责的验收项。',
      '- 独立方案同时记录完整提交和文件路径。双切片共用父工单和方案版本，各自携带分配的验收项。',
      '- 续办沿原 Run、工作树与会话。候选提交、PR、CI 和合并回执由交付记录关联。', '',
    ].join('\n'),
    [plans + '/README.md']: [
      '# 独立方案', '', mattRequirement,
      '需要独立评审的实现方案放在此处，由 Issue 正文引用完整提交的文件永久链接。工单保留目标、范围和验收项。', '',
    ].join('\n'),
    [research + '/README.md']: [
      '# 调研记录', '',
      '在此保存有独立回查价值的调研。记录问题、证据来源、判断、日期和未决项，并在相关 Issue 引用。', '',
    ].join('\n'),
    [issueTemplate]: [
      '---', 'name: 交付规格', 'about: 写清目标、方案、实施范围和验收条件', '---', '',
      '## Problem Statement', '<!-- 要解决什么问题？ -->', '',
      '## Solution', '<!-- 预期的解决方案。独立方案可另加 Design Document 段，贴本仓文件的完整提交永久链接。 -->', '',
      '## User Stories', '<!-- 谁会使用，完成后得到什么？ -->', '',
      '## Implementation Decisions', '<!-- 说明实施范围、模块和已定约束。 -->', '',
      '## Testing Decisions', '<!-- 给出可判定的验收条件。切片使用 AC1、AC2 等编号。 -->', '',
      '## Out of Scope', '<!-- 记录本次范围边界。 -->', '',
    ].join('\n'),
    [agents]: ['# Agent 工作约定', '', ...agentLinks({rules,guide,card,plans,research})].join('\n'),
  };
}

function agentLinks({rules,guide,card,plans,research}, text = '') {
  const missing = [['文档治理',rules], ['工单约定',guide], ['任务卡要求',card], ['独立方案',plans], ['调研',research]]
    .filter(([, path]) => !text.includes('](' + path + ')') && !text.includes('](./' + path + ')'));
  return missing.length ? ['## 文档与工单入口', '',
    ...missing.map(([name,path])=>'- [' + name + '](' + path + ')'), ''] : [];
}

function patch(change) {
  const {path, before, after} = change;
  const lines = value => value ? value.replace(/\n$/, '').split('\n') : [];
  const original = lines(before);
  const updated = lines(after);
  return [
    'diff --git a/' + path + ' b/' + path,
    ...(before === null ? ['new file mode 100644'] : []),
    before === null ? '--- /dev/null' : '--- a/' + path, '+++ b/' + path,
    '@@ -' + (original.length ? '1' : '0') + ',' + original.length + ' +1,' + updated.length + ' @@',
    ...original.map(line => '-' + line),
    ...(before && !before.endsWith('\n') ? ['\\ No newline at end of file'] : []),
    ...updated.map(line => '+' + line), '',
  ].join('\n');
}

export function planDocumentGovernance({repository, baseBranch, baseSha, files, treePaths, layout = {}}) {
  const rules = layout.rules ?? (files.has(governance) || !files.has('docs/document-governance.md') ? governance : 'docs/document-governance.md');
  const guide = layout.issueGuide ?? issueGuide;
  const card = layout.taskCard ?? taskCard;
  const plans = layout.plans ?? ['docs/plans','docs/design','docs/specs','specs'].find(path=>treePaths.get(path)==='tree') ?? 'docs/plans';
  const research = layout.research ?? ['docs/research','research'].find(path=>treePaths.get(path)==='tree') ?? 'docs/research';
  const paths = {rules,guide,card,plans,research};
  const generatedPaths = [rules,guide,card,plans+'/README.md',research+'/README.md',agents,issueTemplate];
  if (new Set(generatedPaths).size !== generatedPaths.length) throw new Error('治理文件落点相互重叠，请核对配置');
  const content = defaults(paths);
  const checks = [];
  const edits = [];
  const resources = [];
  function canCreate(path) {
    if (treePaths.has(path)) return false;
    return !path.split('/').slice(0, -1).some((_, index, parts) => {
      const parent = treePaths.get(parts.slice(0,index + 1).join('/'));
      return parent && parent !== 'tree';
    });
  }
  function create(name, path, detail) {
    if (!canCreate(path)) {
      checks.push({name, path, status:'review', detail:'路径存在冲突，需维护者核对。'});
      return;
    }
    checks.push({name, path, status:'missing', detail});
    edits.push({path, before:null, after:content[path], preview:content[path]});
  }
  function showFile(name,path) {
    const text = files.get(path);
    if (typeof text === 'string') resources.push({name,path,kind:'file',preview:text.slice(0,16_000),truncated:text.length>16_000});
  }
  function showDirectory(name,directory) {
    const entries = [...treePaths].filter(([path,type])=>type === 'blob' && path.startsWith(directory+'/') && /\.md$/i.test(path))
      .map(([path])=>path).sort();
    resources.push({name,path:directory,kind:'directory',entries:entries.slice(0,12),total:entries.length});
  }
  for (const [name, path] of [['落盘规则', rules], ['工单与方案约定', guide], ['任务卡要求', card]]) {
    if (!files.has(path)) {
      create(name, path, '缺少约定文件，可生成默认内容。');
    } else {
      const readable = Boolean(files.get(path)?.trim());
      checks.push({name,path,status:readable?'ready':'review',detail:readable?'找到现有约定，保留原内容。':'文件为空或无法作为普通文本读取，需维护者核对。'});
      showFile(name,path);
    }
  }
  const issueText = files.get(guide);
  if (issueText?.trim()) {
    const requiredLines = issueText.split('\n').filter(line=>/须|必须|统一|must|required/i.test(line));
    const hasMatt = ['/to-spec','implement-spec'].every(skill=>requiredLines.some(line=>line.includes(skill)));
    if (hasMatt) checks.push({name:'Matt 方案要求',path:guide,status:'ready',detail:'已声明使用 /to-spec 和 implement-spec。'});
    else {
      const preview = '## 正式方案\n\n' + mattRequirement + '\n';
      checks.push({name:'Matt 方案要求',path:guide,status:'missing',detail:'可在原工单约定中追加正式方案规则。'});
      edits.push({path:guide,before:issueText,
        after:issueText + (issueText.endsWith('\n') ? '\n' : '\n\n') + preview,preview});
    }
  } else {
    const generated = edits.some(edit=>edit.path===guide);
    checks.push({name:'Matt 方案要求',path:guide,status:generated?'missing':'review',
      detail:generated?'默认工单约定会写入 /to-spec 和 implement-spec。':'请在项目工单约定中确认 /to-spec 和 implement-spec。'});
  }
  for (const [name, directory] of [['独立方案目录',plans], ['调研目录',research]]) {
    if (treePaths.get(directory) === 'tree') {
      checks.push({name,path:directory,status:'ready',detail:'找到项目现有落盘目录。'});
      showDirectory(name,directory);
    } else create(name,directory+'/README.md','缺少落盘目录，可生成入口说明。');
  }
  const templates = [...files.keys()].filter(path => path.startsWith('.github/ISSUE_TEMPLATE/'));
  const compatible = templates.find(path => compatibleTemplate(path, files.get(path)));
  if (compatible) checks.push({name:'GitHub Issue 模板',path:compatible,status:'ready',detail:'模板包含准入识别的目标、范围和验收条件。'});
  else if (templates.length) checks.push({name:'GitHub Issue 模板',path:templates[0],status:'review',detail:'保留现有模板，请核对目标、范围和验收条件的字段映射。'});
  else create('GitHub Issue 模板',issueTemplate,'缺少 GitHub 工单模板，可生成 Matt Pocock 风格的交付规格模板。');
  for (const template of templates) showFile('GitHub Issue 模板',template);

  const entry = files.get(agents);
  const additions = entry == null ? [] : agentLinks(paths, entry);
  const preview = additions.join('\n');
  const updatedEntry = (entry ?? '') + (entry && !entry.endsWith('\n') ? '\n' : '') + (entry ? '\n' : '') + preview;
  if (!files.has(agents)) create('Agent 入口',agents,'缺少根入口文件，可生成文档指引。');
  else if (entry != null && !additions.length) {
    checks.push({name:'Agent 入口',path:agents,status:'ready',detail:'可以从 Agent 入口找到治理、工单和任务卡约定。'});
  } else if (entry != null && !/^#{1,6}\s+文档与工单入口\s*$/m.test(entry) &&
      updatedEntry.trimEnd().split('\n').length <= 60 && (files.has(rules) || canCreate(rules))) {
    checks.push({name:'Agent 入口',path:agents,status:'missing',detail:'缺少治理入口，可保留现有指令并追加链接。'});
    edits.push({path:agents,before:entry,after:updatedEntry,preview});
  } else checks.push({name:'Agent 入口',path:agents,status:'review',detail:'请按 agents-md 核对现有入口并补充治理链接。'});
  showFile('Agent 入口',agents);
  const shown = new Set(resources.map(entry=>entry.path));
  for (const extra of new Set([governanceLayoutPath,...extraDefaults,...extraDirectories,...(layout.extra ?? [])])) {
    if (shown.has(extra)) continue;
    if (treePaths.get(extra) === 'tree') showDirectory('其他治理资料',extra);
    else showFile('其他治理资料',extra);
  }
  for (const extra of layout.extra ?? []) {
    if (treePaths.get(extra) !== 'tree' && !files.get(extra)?.trim()) {
      checks.push({name:'声明的其他治理资料',path:extra,status:'review',detail:'配置中的目录或 Markdown 文件缺失或不可读。'});
    }
  }
  const diff = edits.map(patch).join('');
  const id = createHash('sha256').update(JSON.stringify([repository,baseBranch,baseSha,diff])).digest('hex');
  return {report:{id,repository,baseBranch,baseSha,checks,resources,
    changes:edits.map(({path,before,preview})=>({path,action:before===null?'create':'append',preview}))},patch:diff};
}
