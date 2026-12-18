import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { parse } from 'yaml';
import {
  auditLiveDocuments,
  budgetForLiveDoc,
  DEFAULT_FORBIDDEN_LINKS,
  GOVERNANCE_READ_LIMIT,
} from './document-audit.mjs';
import { issueTemplateField, issueTemplateFields } from './issue-card.mjs';

const agents = 'AGENTS.md';
const governance = 'docs/document-governance.md';
const issueGuide = 'docs/agents/issue-tracker.md';
const taskCard = 'docs/agents/task-card.md';
const triage = 'docs/agents/triage-labels.md';
const domain = 'docs/agents/domain.md';
const issueTemplate = '.github/ISSUE_TEMPLATE/delivery.md';
const legacyConfig = 'docs/agents/governance.json';
const plans = 'docs/explanation/design';
const research = 'docs/explanation/research';
const other = 'docs/other';
const requiredFields = ['goal', 'scope', 'acceptance'];

const layout = [
  [agents,'Agent 入口','required'],
  ['README.md','项目目标、边界与用法','required'],
  ['GLOSSARY.md','领域术语','optional'],
  ['.out-of-scope','明确拒绝的提案','directory'],
  ['docs','项目文档','directory'],
  [governance,'文档治理总图','required'],
  ['docs/agents','技能与交付规则','directory'],
  [issueGuide,'工单、方案与交付口径','required'],
  [taskCard,'任务卡要求','required'],
  [triage,'分诊标签','required'],
  [domain,'术语与 ADR 约定','required'],
  ['docs/adr','长期决策','directory'],
  ['docs/tutorials','教程','directory'],
  ['docs/how-to','操作指南','directory'],
  ['docs/reference','接口、约束与登记','directory'],
  ['docs/explanation','解释与设计取舍','directory'],
  [plans,'独立方案','directory'],
  [research,'跨任务调研','directory'],
  ['docs/history','历史归档','directory'],
  [other,'其他文档','directory'],
  ['.github/ISSUE_TEMPLATE','GitHub Issue 模板','github'],
  ['.scratch','主题草稿或本地 Markdown tracker','scratch'],
];
const legacyFiles = {
  'GOVERNANCE.md':governance,
  'docs/architecture.md':'docs/reference/architecture.md',
  'docs/dsh-plugins.md':'docs/reference/dsh-plugins.md',
  'docs/plugins.md':'docs/reference/plugins.md',
  'docs/product-flows.md':'docs/reference/product-flows.md',
  'docs/product-flows.json':'docs/reference/product-flows.json',
  'docs/progress.md':other+'/progress.md',
  [legacyConfig]:other+'/legacy-governance.json',
};
const legacyDirectories = new Map([
  ['docs/plans',plans], ['docs/design',plans], ['docs/specs',plans], ['specs',plans],
  ['docs/research',research], ['research',research],
]);
const canonical = new Set(layout.map(([path])=>path));
const topics = new Set(layout.filter(([, ,kind])=>kind==='directory').map(([path])=>path)
  .filter(path=>!['docs','docs/agents'].includes(path)));
const scaffold = [...topics].filter(path=>![...topics].some(child=>child.startsWith(path+'/')));
const document = /\.(?:md|mdx|markdown|rst|adoc|txt)$/i;
const dedicated = /^(?:README|AGENTS|CLAUDE|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT|LICENSE|COPYING|NOTICE|CHANGELOG)(?:\.\w+)?$/i;
const templatePath = /^\.github\/ISSUE_TEMPLATE\/[^/]+\.(?:md|ya?ml)$/i;

export function isGovernanceInput(path) {
  if (Object.hasOwn(legacyFiles,path) || canonical.has(path) || templatePath.test(path)) return true;
  if (/(?:^|\/)(?:licenses?|vendor|third[_-]party)(?:\/|$)/i.test(path)) return false;
  // Runtime skill discovery, test fixtures and script-side guides depend on these exact paths.
  if (/^(?:(?:\.agents\/)?skills\/[^/]+\/SKILL\.md$|tests?\/fixtures\/|scripts\/(?:diagnostics|verify)\/)/.test(path)) return false;
  const basename = posix.basename(path);
  if (/^(?:AGENTS|CLAUDE)\.md$/i.test(basename)) return false;
  if (dedicated.test(basename) && !path.startsWith('docs/') &&
      ![...legacyDirectories.keys()].some(directory=>path.startsWith(directory+'/'))) return false;
  return document.test(path) && !path.startsWith('.scratch/') && !path.startsWith('docs/history/') &&
    (!/\.txt$/i.test(path) || path.startsWith('docs/'));
}

function migrationTarget(path) {
  if (Object.hasOwn(legacyFiles,path)) return legacyFiles[path];
  if (canonical.has(path) || path.startsWith('.github/') || path.startsWith('.scratch/')) return path;
  if ([...topics].some(directory=>path.startsWith(directory+'/'))) return path;
  if (path === 'docs/agents/skills.md') return path;
  for (const [from,to] of legacyDirectories) {
    if (path.startsWith(from+'/')) return to + path.slice(from.length);
  }
  return other + '/' + path.replace(/^docs\//,'');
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

const topicRules = [
  '每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：',
  '- **GitHub tracker。** 经协枢需求澄清与工单定稿后，将已确认的目标、范围、方案与验收条件发布到 GitHub Issue，并交由协枢单 PR 自动交付流程办理。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。\n' +
    '- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。',
].join('\n\n');
const legacyTopicRules = [
  '每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：',
  '- **GitHub tracker。** `/to-spec` 把已确认的规格发布到 GitHub Issue。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。\n' +
    '- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。',
].join('\n\n');
const legacyTrackerRule = '每个项目使用一个 tracker。GitHub 项目把方案、任务票和 Wayfinder 地图存入 Issue；本地 Markdown 项目把任务资料随仓库提交到 .scratch/。';
const githubPlanRule = '需要引用长方案时，在 Design Document 段贴 .scratch/<feature-slug>/spec.md 的本仓完整提交永久链接。';
const legacyGitHubPlanRule = /独立方案放 `?docs\/explanation\/design\/`?，从 Issue 的 Design Document 段引用本仓文件的完整提交永久链接。/g;

function installSharedRules(text, sharedRules) {
  // Only retire verbatim boilerplate emitted by earlier versions.
  const crlf = text.includes('\r\n') && !text.replaceAll('\r\n','').includes('\n');
  const directoryList = layout.filter(([path])=>path!=='docs' && path!==governance)
    .map(([path,name])=>'- '+path+' · '+name).join('\n');
  const legacyDirectoryList = directoryList
    .replace('- '+issueGuide+' · 工单、方案与交付口径','- '+issueGuide+' · 工单、方案与 Matt 技能');
  const legacyLocalDirectoryList = legacyDirectoryList
    .replace('- .scratch · 主题草稿或本地 Markdown tracker','- .scratch · 本地 tracker');
  const projectText = text.replaceAll('\r\n','\n')
    .replace('## 固定目录\n\n'+directoryList,'')
    .replace('## 固定目录\n\n'+legacyDirectoryList,'')
    .replace('## 固定目录\n\n'+legacyLocalDirectoryList,'')
    .replace('- .scratch · 本地 tracker\n','- .scratch · 主题草稿或本地 Markdown tracker\n')
    .replace('## 主题资料与 tracker\n\n'+topicRules,'').replace(topicRules,'')
    .replace('## 主题资料与 tracker\n\n'+legacyTopicRules,'').replace(legacyTopicRules,'')
    .replace(legacyTrackerRule,'')
    .replace('固定文档目录随改造建立，文档按实际需要写入。已有文档迁到对应固定目录，其余迁入 docs/other/。更新所有可变引用，保留固定提交的历史证据。','')
    .replace('先更新资料的主记录，再更新链接。历史结档记录提交、PR、检查及必要的 Temporal Run 和事件号。生成文件与生成命令一起迁移。','');
  const updated = append(projectText, sharedRules.replaceAll('\r\n','\n')+'\n');
  return crlf ? updated.replaceAll('\n','\r\n') : updated;
}

function defaults(repository, sharedRules) {
  return {
    [governance]: [
      '# 文档治理', '',
      '本页是项目资料落点总图。职责变化时更新本页和引用入口。', '',
      '从 [AGENTS.md](../AGENTS.md) 和 [README.md](../README.md) 进入。任务资料按 [工单及方案约定](agents/issue-tracker.md) 管理，执行按 [任务卡要求](agents/task-card.md) 留证。', '',
      sharedRules, '',
    ].join('\n'),
    [issueGuide]: [
      '# Issue tracker: GitHub', '',
      '本页维护可交付工单的结构、准入口径和方案落点。模板和验收字段变化时同步更新。', '',
      '- 项目工单在 https://github.com/' + repository + '/issues。开工和登记使用同一个 Issue。',
      '- 需求澄清按缺口开展。采用单 PR 自动交付时，由维护者确认开工，合并另按仓库、PR 和完整候选 SHA 批准。',
      '- 用目标（Problem Statement / Goal）、范围（Implementation Decisions / Scope）和验收条件（Testing Decisions / Acceptance Criteria）写清交付边界。',
      '- 方案可选，短方案写在 Issue 的方案（Solution）段。'+githubPlanRule,
      '- 建议用 AC1、AC2 等编号区分可独立验证的结果。需要独立跟踪的工作可用子工单并声明阻塞依赖。', '',
    ].join('\n'),
    [taskCard]: [
      '# 任务卡要求', '',
      '本页维护开工简报应包含的信息。调整字段或验收方式时同步更新工单约定和协枢接入配置。', '',
      '- 任务卡引用原 Issue 和登记时固定的版本，写清目标、范围、排除项和验收条件。',
      '- 独立方案记录完整提交和文件路径。Agent 在授权范围内自主选择探索顺序、工具组合和实现路径。',
      '- 每项验收结论关联完整候选 SHA 和可复核证据，说明未验证项。接受风险和跳过审查均不能记作通过。',
      '- 续办沿原 Run、工作树与会话。候选提交、PR、CI 和合并回执由交付记录关联。', '',
    ].join('\n'),
    [triage]: [
      '# Triage labels', '',
      '本页维护分诊角色与 tracker 标签的映射。标签改名或分诊职责调整时同步更新。', '',
      '| 角色 | 标签 |', '| --- | --- |',
      '| 需要分诊 | needs-triage |', '| 需要信息 | needs-info |', '| 可交给 agent | ready-for-agent |',
      '| 需要人工处理 | ready-for-human |', '| 明确搁置 | wontfix |', '',
      '由维护者确认开工，标签的存在不等同于合并批准。', '',
    ].join('\n'),
    [domain]: [
      '# Domain docs', '',
      '本页维护项目的术语与长期决策布局。领域边界或 ADR 约定变化时更新。', '',
      '- 统一项目术语写入根 GLOSSARY.md，一词一义，按需创建。',
      '- 长期决策按 docs/adr/NNNN-主题.md 递增编号，记录背景、决定、后果和来源。',
      '- 替换已生效的 ADR 时，新文档引用旧编号，并在旧记录指明接替文档。',
      '- 明确拒绝且可能再次提出的功能按概念记录到 .out-of-scope/，附原因和重议条件。', '',
    ].join('\n'),
    [issueTemplate]: [
      '---', 'name: 交付规格', 'about: 写清目标、边界和可验证的验收条件', '---', '',
      '## Problem Statement', '<!-- 谁遇到了什么问题？完成后应得到什么结果？ -->', '',
      '## Solution', '<!-- 可选，记录已确认的取舍或建议方案。独立方案可另加 Design Document 段，贴本仓文件的完整提交永久链接。 -->', '',
      '## Implementation Decisions', '<!-- 说明交付范围和必须遵守的约束。预期涉及的文件仅供定位。 -->', '',
      '## Testing Decisions', '<!-- 给出可观察的结果或反例。多项建议逐行编号，如 - AC1: 输入…时应得到… -->', '',
      '## Out of Scope', '<!-- 列出明确排除的工作和禁止触碰的边界。 -->', '',
    ].join('\n'),
  };
}

function agentLinks(text) {
  const links = [];
  const hasLink = path=>text.includes(']('+path+')') || text.includes('](./'+path+')');
  if (!hasLink(governance)) links.push('按 [文档治理]('+governance+')维护资料和证据。');
  if (!hasLink(taskCard)) links.push('交付执行按 [任务卡要求]('+taskCard+')。');
  const skills = [['Issue tracker',issueGuide,'工单与正式方案'],
    ['Triage labels',triage,'分诊标签映射'], ['Domain docs',domain,'术语和 ADR 布局']]
    .filter(([,path])=>!hasLink(path));
  if (!links.length && !skills.length) return '';
  if (skills.length && !/^## Agent skills\s*$/m.test(text)) links.push('## Agent skills');
  for (const [label,path,description] of skills) links.push('### '+label, '['+description+']('+path+')。');
  return links.join('\n\n')+'\n';
}

function quotedPath(path) {
  if (/^[a-zA-Z0-9._/-]+$/.test(path)) return path;
  const encoded = [...Buffer.from(path)].map(byte => byte === 34 || byte === 92 ? '\\' + String.fromCharCode(byte) :
    byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '\\' + byte.toString(8).padStart(3,'0'));
  return '"' + encoded.join('') + '"';
}

function patch(path, before, after) {
  const a = quotedPath('a/' + path);
  const b = quotedPath('b/' + path);
  const header = ['diff --git ' + a + ' ' + b];
  if (before === null) header.push('new file mode 100644');
  if (after === null) header.push('deleted file mode 100644');
  const lines = value => value ? value.replace(/\n$/, '').split('\n') : [];
  const original = lines(before);
  const updated = lines(after);
  if (original.length || updated.length) header.push(
    '--- ' + (before === null ? '/dev/null' : a), '+++ ' + (after === null ? '/dev/null' : b),
    '@@ -' + (original.length ? '1' : '0') + ',' + original.length +
      ' +' + (updated.length ? '1' : '0') + ',' + updated.length + ' @@',
    ...original.map(line => '-' + line),
    ...(before && !before.endsWith('\n') ? ['\\ No newline at end of file'] : []),
    ...updated.map(line => '+' + line),
    ...(after && !after.endsWith('\n') ? ['\\ No newline at end of file'] : []));
  return header.join('\n') + '\n';
}

function rewriteReferences(text, from, to, treePaths, moves) {
  function relocate(target) {
    if (/^(?:[a-z][\w+.-]*:|[/#?])/i.test(target)) return target;
    const [, pathname, suffix] = /^([^#?]+)(.*)$/.exec(target);
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return target; }
    const source = posix.normalize(posix.join(posix.dirname(from),decoded)).replace(/\/$/, '');
    const moved = moves.get(source);
    if (!moved && (from === to || !treePaths.has(source))) return target;
    const relative = posix.relative(posix.dirname(to),moved ?? source) || '.';
    const path = relative.split('/').map(token=>encodeURIComponent(token)).join('/');
    return path + (pathname.endsWith('/') ? '/' : '') + suffix;
  }
  const links = text.replace(/(\]\(<?|^[ \t]{0,3}\[[^\]\n]+\]:[ \t]+<?)([^\s)>\n]+)/gm,
    (_,open,target)=>open+relocate(target));
  if (from.startsWith('docs/history/')) return links;
  return links.replace(/\x60([^\x60\r\n#?]+)([?#][^\x60\r\n]*)?\x60/g, (match,path,suffix='')=>
    moves.has(path) ? '\x60'+moves.get(path)+suffix+'\x60' : match);
}

function append(text, addition) {
  return text.trimEnd() + '\n\n' + addition;
}

function isTemplate(path) {
  return templatePath.test(path) && !/\/config\.ya?ml$/i.test(path);
}

export function planDocumentGovernance({
  repository,
  baseBranch,
  baseSha,
  files,
  treePaths,
  fileSizes,
  sharedRules,
  forbiddenLinks = DEFAULT_FORBIDDEN_LINKS,
}) {
  const content = defaults(repository, sharedRules);
  const moves = new Map();
  const destinations = new Set();
  const checks = [];
  const resources = [];
  const proposed = new Map();
  const changes = [];
  const affected = new Map();
  const conflict = (path, detail, from) => checks.push({path,from,status:'conflict',detail});

  function hasSpace(path) {
    if (treePaths.has(path)) return false;
    for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
      if (treePaths.has(parent) && treePaths.get(parent) !== 'tree') return false;
    }
    return true;
  }

  for (const [from,text] of files) {
    const path = migrationTarget(from);
    if (path === from) continue;
    if (text === null || /[\x00-\x1f\x7f]/.test(path)) {
      conflict(path,'原文件无法安全读取并迁移，需在独立工作树核对。',from);
    } else if (!hasSpace(path) || destinations.has(path)) {
      conflict(path,'目标路径被占用，需先核对原文及目标内容。',from);
    } else {
      moves.set(from,path);
      destinations.add(path);
    }
  }
  for (const [from,text] of files) {
    if (typeof text !== 'string') continue;
    const path = moves.get(from) ?? from;
    let after = document.test(from) ? rewriteReferences(text,from,path,treePaths,moves) : text;
    if (path===governance) after = after
      .replace('，沿用现有目录。','，按本页固定目录归档。')
      .replace('目录按实际内容创建。','固定文档目录随改造建立，文档按实际需要写入。');
    proposed.set(path,after);
    if (path !== from || after !== text) {
      const record = {path,from,before:text,after,action:path===from?'update':'move'};
      affected.set(path,record);
      changes.push(record);
    }
  }

  function edit(path, text, detail) {
    const previous = affected.get(path);
    if (previous) {
      previous.after = text;
      previous.detail = detail;
    } else {
      const before = files.get(path) ?? null;
      changes.push({path,from:path,before,after:text,action:before===null?'create':'update',detail});
    }
    proposed.set(path,text);
  }

  for (const path of [governance,issueGuide,taskCard,triage,domain,agents]) {
    if (proposed.has(path) || treePaths.has(path)) continue;
    if (!hasSpace(path)) conflict(path,'上级目录被占用。');
    else if (path !== agents) edit(path,content[path],'缺少固定规则，生成项目内约定。');
  }
  const rules = proposed.get(governance);
  const normalizedShared = sharedRules.replaceAll('\r\n','\n');
  const normalizedRules = rules?.replaceAll('\r\n','\n');
  const sharedBlocks = normalizedRules?.match(/^<!-- xieshu:governance:(?:start|end) -->$/gm);
  if (rules && !(sharedBlocks?.length===2 && normalizedRules.includes(normalizedShared))) {
    // Upgrade only an untouched previous release. Customized or ambiguous
    // blocks still require the project owner to resolve the conflict.
    const previous = sharedBlocks?.length === 2 &&
      /^<!-- xieshu:governance:start -->$[\s\S]*?^<!-- xieshu:governance:end -->$/m.exec(rules)?.[0];
    if (previous && createHash('sha256').update(previous.replaceAll('\r\n','\n')).digest('hex') ===
        'efcd8ae37e2a5b470fef89bf8524d7e96fd2265fb3d00e02e6e121febfe1a0bb') {
      const eol = previous.includes('\r\n') ? '\r\n' : '\n';
      edit(governance, rules.replace(previous, () => normalizedShared.replaceAll('\n', eol)),
        '更新上一版共用规则，保留项目细则。');
    } else if (rules.includes('<!-- xieshu:governance:')) {
      conflict(governance,'共用规则与本次派工规范不同。核对差异，将项目细则保留在共用段外，并同步完整共用段。');
    } else {
      edit(governance,installSharedRules(rules,normalizedShared),'保留项目细则并补齐共用治理规范。');
    }
  }

  const issueText = proposed.get(issueGuide);
  const tracker = /^# Issue tracker:\s*Local(?: Markdown|-markdown)?\s*$/im.test(issueText ?? '') ? 'local' : 'github';
  if (issueText?.trim()) {
    if (tracker === 'github') {
      const current = proposed.get(issueGuide);
      const aligned = current.replace(legacyGitHubPlanRule,githubPlanRule);
      const hasTopicPlan = aligned.split('\n').some(line=>
        line.includes('.scratch/<feature-slug>/') && line.includes('spec.md') && line.includes('完整提交'));
      const next = hasTopicPlan ? aligned : append(aligned,'## 长方案落点\n\n'+githubPlanRule+'\n');
      if (next !== current) edit(issueGuide,next,'同步 GitHub 工单引用主题方案的路径。');
    }
    if (tracker === 'local' && !issueText.includes('.scratch/<effort>/map.md')) {
      edit(issueGuide,append(proposed.get(issueGuide),[
        '## 本地任务落点','',
        '- .scratch/<feature-slug>/spec.md 保存正式方案。',
        '- .scratch/<feature-slug>/issues/NN-<slug>.md 保存任务票，含 Status:、Blocked by: 与 ## Comments。',
        '- .scratch/<feature-slug>/research/<主题>.md 保存与任务绑定的调研。',
        '- .scratch/<feature-slug>/design.md 按需保存详细设计。',
        '- .scratch/<effort>/map.md 保存 Wayfinder 索引；决策票写入同级 issues/，含 Type:、Status:、Blocked by: 与 ## Answer。',
        '',
      ].join('\n')),'补齐本地 tracker 的固定落点。');
    }
  }
  for (const directory of tracker==='local' ? [...scaffold,'.scratch'] : scaffold) {
    if (treePaths.has(directory) || destinations.has(directory)) continue;
    if ([...destinations].some(path=>path.startsWith(directory+'/'))) continue;
    const path = directory+'/.gitkeep';
    if (!hasSpace(path)) conflict(directory,'目录落点被占用。');
    else edit(path,'','建立固定目录。');
  }
  if (tracker === 'local') {
    for (const [path,type] of treePaths) {
      if (type==='blob' && path.startsWith('.scratch/') && posix.basename(path)!=='.gitkeep' &&
          !/^\.scratch\/[^/]+\/(?:spec\.md|design\.md|map\.md|issues\/\d{2,}-[^/]+\.md|research\/[^/]+\.md)$/.test(path)) {
        conflict('.scratch','本地任务文件的路径不符合 tracker 约定，请核对后迁至标准位置。',path);
      }
    }
  }

  const templates = [...files.keys()].filter(isTemplate);
  if (tracker === 'github' && !templates.some(path=>compatibleTemplate(path,files.get(path)))) {
    if (templates.length) conflict('.github/ISSUE_TEMPLATE','已有模板的目标、范围或验收字段需要人工核对。',templates[0]);
    else if (!hasSpace(issueTemplate)) conflict(issueTemplate,'模板落点被占用。');
    else edit(issueTemplate,content[issueTemplate],'补齐 GitHub Issue 模板。');
  }

  const entry = proposed.get(agents);
  if (entry !== undefined || hasSpace(agents)) {
    const additions = agentLinks(entry ?? '');
    if (additions) {
      const text = append(entry ?? '# Agent 工作约定',additions);
      if (text.trimEnd().split('\n').length > 100 ||
          ['Issue tracker','Triage labels','Domain docs'].some(label=>
            additions.includes('### '+label) && (entry ?? '').includes('### '+label))) {
        conflict(agents,'现有入口需整理已有章节并补齐链接。');
      } else edit(agents,text,'加入治理、任务卡与工单配置入口。');
    }
  }

  changes.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  for (const [path,name,kind] of layout) {
    const existing = treePaths.get(path);
    const inside = candidate => candidate === path || candidate.startsWith(path+'/');
    const related = changes.filter(change=>inside(change.path));
    const applicable = kind!=='github' || tracker==='github';
    if (kind === 'required' && !related.length && !files.get(path)?.trim()) {
      conflict(path,path==='README.md'?'缺少项目目标和用法，需要维护者提供实际内容。':'固定约定为空或无法读取。');
    }
    if (applicable && kind !== 'required' && kind !== 'optional' && existing && existing !== 'tree') conflict(path,'应为目录，现有路径被占用。');
    const status = !applicable ? 'inapplicable' :
      checks.some(check=>inside(check.path) && check.status==='conflict') ? 'conflict' :
      related.some(change=>change.action==='move') ? 'move' :
      related.length ? 'missing' : existing ? 'ready' :
      kind === 'github' || kind === 'required' ? 'missing' : 'optional';
    resources.push({name,path,status,
      entries:existing==='tree' ? [...treePaths].filter(([entry,type])=>entry.startsWith(path+'/') && type==='blob' && posix.basename(entry)!=='.gitkeep').map(([entry])=>entry).sort().slice(0,24) : [],
      preview:files.get(path)?.slice(0,16_000) ?? null,exists:Boolean(existing),directory:kind!=='optional' && kind!=='required'});
  }
  for (const path of templates) {
    resources.push({name:'Issue 模板',path,status:'ready',entries:[],preview:files.get(path)?.slice(0,16_000) ?? null,exists:true,directory:false});
  }

  const changePatch = change=>change.action==='move' ?
    patch(change.from,change.before,null)+patch(change.path,null,change.after) :
    patch(change.path,change.before,change.after);
  const isConflictPath = path => checks.some(check=>[check.path,check.from].filter(Boolean)
    .some(target=>path===target || path.startsWith(target+'/')));
  const script = changes.filter(change=>!isConflictPath(change.path) && !isConflictPath(change.from));
  const conflictMoves = new Map(checks.filter(check=>check.from && check.from!==check.path &&
    isGovernanceInput(check.path) && !check.from.startsWith(check.path+'/')).map(check=>[check.from,check.path]));
  const paths = new Set(changes.flatMap(change=>[change.from,change.path]));
  for (const check of checks) {
    for (const candidate of [check.from,check.path]) {
      if (candidate && ((isGovernanceInput(candidate) && document.test(candidate)) ||
          (isTemplate(candidate) && files.has(candidate)))) paths.add(candidate);
    }
  }
  for (const [file,text] of files) {
    if (typeof text==='string' && document.test(file) &&
        rewriteReferences(text,file,file,treePaths,conflictMoves)!==text) paths.add(file);
  }
  const dispatchPaths = [...paths].sort();
  const diff = changes.map(changePatch).join('');
  const blocked = checks.some(check=>check.status==='conflict');
  const scriptPatch = script.map(changePatch).join('');
  const scriptPaths = [...new Set(script.flatMap(change=>[change.from,change.path]))].sort();
  const audit = auditLiveDocuments({files, treePaths, fileSizes, forbiddenLinks});
  const id = createHash('sha256').update(JSON.stringify([repository,baseBranch,baseSha,sharedRules,diff,checks,dispatchPaths,scriptPaths])).digest('hex');
  const mappedChanges = changes.map(({path,from,action,before,after,detail})=>({
    path,from,action,detail:detail ?? (action==='move'?'迁至统一落点，并更新可识别的引用。':'同步更新已迁移的路径引用。'),
    previous:action==='move'?before.slice(0,16_000):null,preview:after.slice(0,16_000),
  }));
  const report = {id,repository,baseBranch,baseSha,tracker,sharedRules,blocked,checks,resources,dispatchPaths,audit,
    changes:mappedChanges};
  report.ledger = projectDocumentLedger({report, treePaths, fileSizes, files});
  return {report,patch:diff,scriptPatch,scriptPaths};
}

export const DOCUMENT_LEDGER_ZONES = Object.freeze([
  {
    id: 'resident-entries',
    index: 1,
    label: '① 常驻入口',
    description: 'Agent 与项目根入口文档（AGENTS.md / CLAUDE.md / README.md / HANDOFF.md / GLOSSARY.md）',
  },
  {
    id: 'governance-rules',
    index: 2,
    label: '② 治理与规则',
    description: '文档治理总图、Agent 专题规则与 Issue 模板（docs/document-governance.md、docs/agents/*、.github/ISSUE_TEMPLATE/*）',
  },
  {
    id: 'live-docs',
    index: 3,
    label: '③ 活文档',
    description: '随代码同步维护的长期知识与设计文档（docs/reference/、docs/how-to/、docs/adr/、docs/explanation/、docs/tutorials/）',
  },
  {
    id: 'frozen-drafts',
    index: 4,
    label: '④ 冻结与草稿',
    description: '只读冻结归档、主题草稿与拒绝提案（docs/history/、.scratch/、.out-of-scope/，不计入 160 份待核对上限）',
  },
  {
    id: 'actionable-issues',
    index: 5,
    label: '⑤ 待治理与异常',
    description: '冲突、待同步变更、超预算文档、断链/停用引用与 docs/other/ 积压（可勾选联动入口 ② / ③）',
  },
]);

const RESIDENT_ENTRY_PATHS = Object.freeze([
  ['AGENTS.md', 'Agent 入口', true],
  ['CLAUDE.md', 'Claude 入口', false],
  ['README.md', '项目 README', true],
  ['HANDOFF.md', '交接摘要', false],
  ['GLOSSARY.md', '领域术语表', false],
]);

const LIVE_DOC_CATEGORIES = Object.freeze([
  ['docs/reference/', '参考文档'],
  ['docs/how-to/', '操作指南'],
  ['docs/adr/', '架构决策 (ADR)'],
  ['docs/explanation/', '设计与解释说明'],
  ['docs/tutorials/', '入门教程'],
]);

const FROZEN_DRAFT_DIRS = Object.freeze([
  ['docs/history', '历史归档（冻结，不计入 160 份上限）', 'frozen'],
  ['.scratch', '主题草稿 / 本地 Markdown tracker', 'draft'],
  ['.out-of-scope', '明确拒绝的提案', 'frozen'],
]);

function computeBudgetRatio(bytes, maxBytes, lines, maxLines, unreadOverLimit) {
  if (unreadOverLimit) return 1;
  const ratios = [];
  if (maxBytes && maxBytes > 0) ratios.push(bytes / maxBytes);
  if (maxLines && maxLines > 0 && typeof lines === 'number') ratios.push(lines / maxLines);
  if (ratios.length === 0) return null;
  return Number(Math.max(...ratios).toFixed(4));
}

function normalizeEntryStatus({ exists, required, hasConflict, hasChange, overBudget, brokenCount, inapplicable }) {
  if (inapplicable) return 'disabled';
  if (hasConflict) return 'conflict';
  if (overBudget || brokenCount > 0) return 'needs-attention';
  if (hasChange) return 'drifted';
  if (exists) return 'pass';
  return required ? 'missing' : 'disabled';
}

function summarizeZoneStatus(entries, fallback = 'pass') {
  if (!entries.length) return fallback;
  const order = ['conflict', 'fail', 'error', 'needs-attention', 'drifted', 'missing', 'unknown', 'pass', 'disabled'];
  const statuses = entries.map(item => item.status);
  for (const candidate of order) {
    if (statuses.includes(candidate)) return candidate;
  }
  return fallback;
}

export function projectDocumentLedger({ report, treePaths = new Map(), fileSizes = new Map(), files = new Map() } = {}) {
  const audit = report?.audit ?? {
    summary: {
      liveDocCount: 0,
      totalLiveBytes: 0,
      sizeWarningCount: 0,
      brokenLinkCount: 0,
      unreadLargeCount: 0,
      explanationDocCount: 0,
      explanationBytes: 0,
      explanationOverBudgetCount: 0,
      otherBacklogCount: 0,
      otherBacklogBytes: 0,
    },
    inventory: [],
    sizeWarnings: [],
    brokenLinks: [],
    otherBacklog: [],
  };
  const inventoryByPath = new Map((audit.inventory ?? []).map(item => [item.path, item]));
  const brokenBySource = new Map();
  for (const link of audit.brokenLinks ?? []) {
    const list = brokenBySource.get(link.source) ?? [];
    list.push(link);
    brokenBySource.set(link.source, list);
  }
  const conflictPaths = new Set();
  for (const check of report?.checks ?? []) {
    if (check.status !== 'conflict') continue;
    if (check.path) conflictPaths.add(check.path);
    if (check.from) conflictPaths.add(check.from);
  }
  const changeByPath = new Map();
  for (const change of report?.changes ?? []) {
    changeByPath.set(change.path, change);
    if (change.from && change.from !== change.path) changeByPath.set(change.from, change);
  }
  const blobEntries = [];
  if (treePaths instanceof Map) {
    for (const [entryPath, type] of treePaths.entries()) {
      if (type === 'blob') blobEntries.push(entryPath);
    }
  } else if (treePaths) {
    for (const entryPath of treePaths) blobEntries.push(entryPath);
  }
  blobEntries.sort();
  const blobSet = new Set(blobEntries);

  const fileRecord = (filePath, label, { required = false, inapplicable = false, category = null } = {}) => {
    const inv = inventoryByPath.get(filePath);
    const exists = blobSet.has(filePath) || inv !== undefined || files.has(filePath);
    const bytes = inv?.bytes ?? fileSizes.get(filePath) ?? (typeof files.get(filePath) === 'string' ? Buffer.byteLength(files.get(filePath)) : 0);
    const lines = inv?.lines ?? null;
    const budget = budgetForLiveDoc(filePath);
    const maxBytes = inv?.maxBytes ?? budget?.maxBytes ?? null;
    const maxLines = inv?.maxLines ?? budget?.maxLines ?? null;
    const unreadOverLimit = inv?.unreadOverLimit ?? bytes > GOVERNANCE_READ_LIMIT;
    const overBudget = inv?.overBudget ?? (unreadOverLimit || (maxBytes !== null && bytes > maxBytes) || (maxLines !== null && lines !== null && lines > maxLines));
    const brokenLinks = brokenBySource.get(filePath) ?? [];
    const change = changeByPath.get(filePath) ?? null;
    const hasConflict = conflictPaths.has(filePath);
    const status = normalizeEntryStatus({
      exists,
      required,
      hasConflict,
      hasChange: Boolean(change),
      overBudget,
      brokenCount: brokenLinks.length,
      inapplicable,
    });
    return {
      path: filePath,
      label,
      category,
      exists,
      required,
      status,
      bytes,
      lines,
      budgetId: inv?.budgetId ?? budget?.id ?? null,
      maxBytes,
      maxLines,
      budgetRatio: exists ? computeBudgetRatio(bytes, maxBytes, lines, maxLines, unreadOverLimit) : null,
      unreadOverLimit,
      overBudget,
      brokenLinkCount: brokenLinks.length,
      changeAction: change?.action ?? null,
      detail: hasConflict
        ? (report?.checks ?? []).find(c => c.path === filePath || c.from === filePath)?.detail ?? '存在治理冲突'
        : change?.detail ?? (overBudget ? '超出文档上下文预算' : brokenLinks.length > 0 ? `存在 ${brokenLinks.length} 处失效/停用链接` : exists ? '已就绪' : (inapplicable ? '当前 tracker 不适用' : required ? '缺失必需文档' : '按需创建')),
    };
  };

  // Zone 1: 常驻入口
  const residentEntries = RESIDENT_ENTRY_PATHS
    .filter(([filePath, , required]) => required || blobSet.has(filePath) || inventoryByPath.has(filePath) || changeByPath.has(filePath))
    .map(([filePath, label, required]) => fileRecord(filePath, label, { required }));

  // Zone 2: 治理与规则
  const governanceRuleFiles = [
    [governance, '文档治理总图', true],
    [issueGuide, '工单、方案与交付口径', true],
    [taskCard, '任务卡要求', true],
    [triage, '分诊标签', true],
    [domain, '术语与 ADR 约定', true],
  ];
  const seenRulePaths = new Set(governanceRuleFiles.map(([p]) => p));
  for (const entryPath of blobEntries) {
    if (entryPath.startsWith('docs/agents/') && entryPath.endsWith('.md') && !seenRulePaths.has(entryPath)) {
      governanceRuleFiles.push([entryPath, 'Agent 专题规则', false]);
      seenRulePaths.add(entryPath);
    }
  }
  const governanceEntries = governanceRuleFiles.map(([filePath, label, required]) =>
    fileRecord(filePath, label, { required }),
  );
  const templateFiles = blobEntries.filter(isTemplate);
  const trackerIsGithub = (report?.tracker ?? 'github') === 'github';
  if (templateFiles.length > 0) {
    for (const tplPath of templateFiles) {
      governanceEntries.push(fileRecord(tplPath, 'GitHub Issue 模板', {
        required: trackerIsGithub,
        inapplicable: !trackerIsGithub,
      }));
    }
  } else {
    governanceEntries.push(fileRecord(issueTemplate, 'GitHub Issue 模板', {
      required: trackerIsGithub,
      inapplicable: !trackerIsGithub,
    }));
  }

  // Zone 3: 活文档
  const liveDocEntries = [];
  for (const [prefix, categoryLabel] of LIVE_DOC_CATEGORIES) {
    const matched = (audit.inventory ?? [])
      .filter(item => item.path.startsWith(prefix))
      .sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const item of matched) {
      liveDocEntries.push(fileRecord(item.path, categoryLabel, { required: false, category: prefix.replace(/\/$/, '') }));
    }
  }

  // Zone 4: 冻结与草稿
  const frozenDraftEntries = FROZEN_DRAFT_DIRS.map(([dirPath, label, mode]) => {
    const prefix = dirPath + '/';
    const matched = blobEntries.filter(p => p.startsWith(prefix) && posix.basename(p) !== '.gitkeep');
    const totalBytes = matched.reduce((sum, p) => sum + (fileSizes.get(p) ?? 0), 0);
    const hasDirConflict = conflictPaths.has(dirPath);
    return {
      path: dirPath,
      label,
      mode,
      exists: (treePaths instanceof Map ? treePaths.has(dirPath) : false) || matched.length > 0,
      status: hasDirConflict ? 'conflict' : 'pass',
      fileCount: matched.length,
      totalBytes,
      excludedFromLimit: dirPath === 'docs/history' || dirPath === '.scratch',
      samplePaths: matched.slice(0, 12),
      detail: hasDirConflict
        ? (report?.checks ?? []).find(c => c.path === dirPath)?.detail ?? '目录路径存在冲突'
        : matched.length > 0
          ? `共 ${matched.length} 份文件（只读冻结/草稿，不计入 160 份待核对上限）`
          : '目录暂无归档或草稿文件',
    };
  });

  // Zone 5: 待治理与异常 (selectable actionable items for Entry ② / ③)
  const actionableItems = [];
  const seenActionIds = new Set();
  const pushAction = (item) => {
    if (seenActionIds.has(item.id)) return;
    seenActionIds.add(item.id);
    actionableItems.push(item);
  };

  for (const check of report?.checks ?? []) {
    if (check.status !== 'conflict') continue;
    const targetPath = check.from ? `${check.from} -> ${check.path}` : check.path;
    pushAction({
      id: `docs:conflict:${check.path}${check.from ? `:${check.from}` : ''}`,
      kind: 'conflict',
      pillar: 'docs',
      title: `文档治理冲突：${targetPath}`,
      path: check.path,
      sourcePath: check.from ?? check.path,
      anchor: check.path,
      status: 'conflict',
      detail: check.detail,
      selectable: true,
    });
  }

  for (const change of report?.changes ?? []) {
    const titlePrefix = change.action === 'move'
      ? `待迁移：${change.from} → ${change.path}`
      : change.action === 'create'
        ? `待补齐：${change.path}`
        : `待同步：${change.path}`;
    pushAction({
      id: `docs:change:${change.action}:${change.path}`,
      kind: 'change',
      pillar: 'docs',
      title: titlePrefix,
      path: change.path,
      from: change.from,
      action: change.action,
      anchor: change.path,
      status: change.action === 'create' ? 'missing' : 'drifted',
      detail: change.detail,
      selectable: true,
    });
  }

  for (const warn of audit.sizeWarnings ?? []) {
    pushAction({
      id: `docs:budget:${warn.path}`,
      kind: 'size-warning',
      pillar: 'docs',
      title: `文档超预算：${warn.path}`,
      path: warn.path,
      anchor: warn.path,
      status: warn.unreadOverLimit ? 'fail' : 'needs-attention',
      bytes: warn.bytes,
      lines: warn.lines,
      maxBytes: warn.maxBytes,
      maxLines: warn.maxLines,
      unreadOverLimit: warn.unreadOverLimit,
      detail: warn.detail,
      selectable: true,
    });
  }

  for (const link of audit.brokenLinks ?? []) {
    const label = link.reason === 'forbidden-target'
      ? '引用已停用文档'
      : link.reason === 'missing-anchor'
        ? '失效锚点'
        : '断链';
    pushAction({
      id: `docs:link:${link.source}::${link.target}`,
      kind: 'broken-link',
      pillar: 'docs',
      title: `${label}：${link.source} → ${link.target}`,
      path: link.source,
      source: link.source,
      target: link.target,
      resolved: link.resolved,
      reason: link.reason,
      anchor: link.source,
      status: link.reason === 'forbidden-target' ? 'fail' : 'needs-attention',
      detail: link.detail,
      selectable: true,
    });
  }

  for (const backlog of audit.otherBacklog ?? []) {
    pushAction({
      id: `docs:other:${backlog.path}`,
      kind: 'other-backlog',
      pillar: 'docs',
      title: `docs/other/ 待归类积压：${backlog.path}`,
      path: backlog.path,
      anchor: backlog.path,
      status: 'needs-attention',
      bytes: backlog.bytes,
      detail: `积压于 docs/other/（${backlog.bytes} B），请核对后迁入固定活文档目录、归档至 docs/history/ 或删除`,
      selectable: true,
    });
  }

  const zones = [
    {
      ...DOCUMENT_LEDGER_ZONES[0],
      status: summarizeZoneStatus(residentEntries, 'missing'),
      count: residentEntries.length,
      entries: residentEntries,
    },
    {
      ...DOCUMENT_LEDGER_ZONES[1],
      status: summarizeZoneStatus(governanceEntries, 'missing'),
      count: governanceEntries.length,
      entries: governanceEntries,
    },
    {
      ...DOCUMENT_LEDGER_ZONES[2],
      status: summarizeZoneStatus(liveDocEntries, 'pass'),
      count: liveDocEntries.length,
      entries: liveDocEntries,
    },
    {
      ...DOCUMENT_LEDGER_ZONES[3],
      status: summarizeZoneStatus(frozenDraftEntries, 'pass'),
      count: frozenDraftEntries.reduce((sum, item) => sum + item.fileCount, 0),
      entries: frozenDraftEntries,
    },
    {
      ...DOCUMENT_LEDGER_ZONES[4],
      status: actionableItems.length === 0 ? 'pass' : summarizeZoneStatus(actionableItems, 'needs-attention'),
      count: actionableItems.length,
      entries: actionableItems,
    },
  ];

  return {
    zones,
    actionableItems,
    summary: {
      ...audit.summary,
      conflictCount: (report?.checks ?? []).filter(c => c.status === 'conflict').length,
      pendingChangeCount: (report?.changes ?? []).length,
      actionableCount: actionableItems.length,
      frozenHistoryCount: frozenDraftEntries[0]?.fileCount ?? 0,
      scratchCount: frozenDraftEntries[1]?.fileCount ?? 0,
      outOfScopeCount: frozenDraftEntries[2]?.fileCount ?? 0,
    },
  };
}

export function projectDocumentInjectionStatus({ report = null, injectionReport = null, repoReachable = true } = {}) {
  const rawItems = injectionReport?.items ?? [];
  const worst = (statuses, fallback) => {
    if (!statuses.length) return fallback;
    const order = ['conflict', 'fail', 'error', 'drifted', 'missing', 'unknown', 'pass'];
    for (const candidate of order) {
      if (statuses.includes(candidate)) return candidate;
    }
    return fallback;
  };

  const flowSkills = rawItems.filter(row => row.id.startsWith('skill-'));
  const govSkills = rawItems.filter(row => row.id.startsWith('governance-skill-'));

  const flowStatus = worst(flowSkills.map(r => r.status), injectionReport ? 'missing' : 'unknown');
  const govSkillStatus = worst(govSkills.map(r => r.status), injectionReport ? 'missing' : 'unknown');

  let sharedRulesStatus = repoReachable ? 'unknown' : 'unknown';
  let sharedRulesDetail = repoReachable ? '尚未读取 docs/document-governance.md' : '本机源仓不可达，无法核对共用治理规则段';
  let entryRulesStatus = repoReachable ? 'unknown' : 'unknown';
  let entryRulesDetail = repoReachable ? '尚未核对 AGENTS.md 与 docs/agents/*' : '本机源仓不可达，无法核对入口与专题规则';

  if (report) {
    const rulesConflict = (report.checks ?? []).find(c => c.status === 'conflict' && c.path === governance);
    const rulesChange = (report.changes ?? []).find(c => c.path === governance);
    if (rulesConflict) {
      sharedRulesStatus = 'conflict';
      sharedRulesDetail = rulesConflict.detail;
    } else if (rulesChange) {
      sharedRulesStatus = rulesChange.action === 'create' ? 'missing' : 'drifted';
      sharedRulesDetail = rulesChange.detail;
    } else {
      sharedRulesStatus = 'pass';
      sharedRulesDetail = 'docs/document-governance.md 共用治理规范段与本版一致';
    }

    const ruleTargets = [agents, issueGuide, taskCard, triage, domain, '.github/ISSUE_TEMPLATE'];
    const isRulePath = p => ruleTargets.some(target => p === target || p.startsWith(target + '/'));
    const entryConflicts = (report.checks ?? []).filter(c => c.status === 'conflict' && isRulePath(c.path));
    const entryChanges = (report.changes ?? []).filter(c => isRulePath(c.path));
    if (entryConflicts.length > 0) {
      entryRulesStatus = 'conflict';
      entryRulesDetail = entryConflicts.map(c => `${c.path}: ${c.detail}`).join('；');
    } else if (entryChanges.length > 0) {
      entryRulesStatus = entryChanges.some(c => c.action === 'create') ? 'missing' : 'drifted';
      entryRulesDetail = `存在 ${entryChanges.length} 项入口或专题规则待补齐/同步`;
    } else {
      entryRulesStatus = 'pass';
      entryRulesDetail = `AGENTS.md、docs/agents/* 与模板已对齐（tracker: ${report.tracker ?? 'github'}）`;
    }
  }

  const items = [
    {
      id: 'doc-inj:xieshu-flow-skill',
      label: 'xieshu-flow 三端技能',
      scope: 'user',
      status: flowStatus,
      detail: flowSkills.length > 0
        ? flowSkills.map(r => `${r.id.replace('skill-', '')}: ${r.status}`).join(' · ')
        : '尚未核对 Claude / Codex / Antigravity xieshu-flow 技能注入',
      localFixable: ['missing', 'drifted'].includes(flowStatus),
    },
    {
      id: 'doc-inj:xieshu-governance-skill',
      label: 'xieshu-governance 三端技能',
      scope: 'user',
      status: govSkillStatus,
      detail: govSkills.length > 0
        ? govSkills.map(r => `${r.id.replace('governance-skill-', '')}: ${r.status}`).join(' · ')
        : '尚未核对 Claude / Codex / Antigravity xieshu-governance 技能注入',
      localFixable: ['missing', 'drifted'].includes(govSkillStatus),
    },
    {
      id: 'doc-inj:shared-governance-rules',
      label: '仓内共用治理规则段',
      scope: 'repository',
      status: sharedRulesStatus,
      detail: sharedRulesDetail,
      localFixable: false,
    },
    {
      id: 'doc-inj:entry-and-agent-rules',
      label: 'Agent 入口与专题规则',
      scope: 'repository',
      status: entryRulesStatus,
      detail: entryRulesDetail,
      localFixable: false,
    },
  ];

  return {
    status: worst(items.map(i => i.status), 'unknown'),
    items,
  };
}
