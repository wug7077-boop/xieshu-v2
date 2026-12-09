import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { parse } from 'yaml';
import { auditLiveDocuments } from './document-audit.mjs';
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
  const basename = posix.basename(path);
  if (/^(?:AGENTS|CLAUDE)\.md$/i.test(basename)) return false;
  if (dedicated.test(basename) && !path.startsWith('docs/') &&
      ![...legacyDirectories.keys()].some(directory=>path.startsWith(directory+'/'))) return false;
  return document.test(path) && !path.startsWith('.scratch/') &&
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
      '- 需求澄清与工单定稿后，按协枢工单准入要求写清目标、范围、方案与验收条件，经维护者批准后交由协枢单 PR 自动交付流程办理登记、派发、PR 与合并。',
      '- 用目标（Problem Statement / Goal）、范围（Implementation Decisions / Scope）和验收条件（Testing Decisions / Acceptance Criteria）写清交付边界。',
      '- 短方案写在 Issue 的方案（Solution）段。'+githubPlanRule,
      '- 同一工单并行切片时，用 AC1、AC2 等编号分配验收项；需要独立跟踪的工作使用子工单并声明阻塞依赖，大改动可按需选用外部拆单规程。',
      '- 修改 AGENTS.md 时使用 /agents-md。', '',
    ].join('\n'),
    [taskCard]: [
      '# 任务卡要求', '',
      '本页维护开工简报应包含的信息。调整字段或验收方式时同步更新工单约定和协枢接入配置。', '',
      '- 任务卡引用原 Issue、登记时固定的工单版本、目标、执行范围、允许的路径和负责的验收项。',
      '- 独立方案同时记录完整提交和文件路径。双切片共用父工单和方案版本，各自携带分配的验收项。',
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
      '---', 'name: 交付规格', 'about: 写清目标、方案、实施范围和验收条件', '---', '',
      '## Problem Statement', '<!-- 要解决什么问题？ -->', '',
      '## Solution', '<!-- 预期的解决方案。独立方案可另加 Design Document 段，贴本仓文件的完整提交永久链接。 -->', '',
      '## User Stories', '<!-- 谁会使用，完成后得到什么？ -->', '',
      '## Implementation Decisions', '<!-- 说明实施范围、模块和已定约束。 -->', '',
      '## Testing Decisions', '<!-- 给出可判定的验收条件。切片使用 AC1、AC2 等编号。 -->', '',
      '## Out of Scope', '<!-- 记录本次范围边界。 -->', '',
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

export function planDocumentGovernance({repository, baseBranch, baseSha, files, treePaths, fileSizes, sharedRules}) {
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
    if (rules.includes('<!-- xieshu:governance:')) {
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
        conflict(agents,'现有入口需按 agents-md 整理现有节并补齐链接。');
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
  const audit = auditLiveDocuments({files, treePaths, fileSizes});
  const id = createHash('sha256').update(JSON.stringify([repository,baseBranch,baseSha,sharedRules,diff,checks,dispatchPaths,scriptPaths])).digest('hex');
  return {report:{id,repository,baseBranch,baseSha,tracker,sharedRules,blocked,checks,resources,dispatchPaths,audit,
    changes:changes.map(({path,from,action,before,after,detail})=>({
      path,from,action,detail:detail ?? (action==='move'?'迁至统一落点，并更新可识别的引用。':'同步更新已迁移的路径引用。'),
      previous:action==='move'?before.slice(0,16_000):null,preview:after.slice(0,16_000),
    }))},patch:diff,scriptPatch,scriptPaths};
}
