import { createHash } from 'node:crypto';

const headings = new Map([
  ['目标', 'goal'], ['problem statement', 'goal'], ['goal', 'goal'],
  ['范围', 'scope'], ['implementation decisions', 'scope'], ['scope', 'scope'],
  ['验收条件', 'acceptance'], ['testing decisions', 'acceptance'], ['acceptance criteria', 'acceptance'],
  ['方案', 'solution'], ['solution', 'solution'],
  ['方案文档', 'document'], ['design document', 'document'],
  ['排除', 'excluded'], ['排除项', 'excluded'], ['排除范围', 'excluded'], ['排除边界', 'excluded'],
  ['非目标', 'excluded'], ['out of scope', 'excluded'], ['excluded', 'excluded'],
]);
const excludedHeading = /^(?:排除(?:项|范围|边界)?|非目标|out of scope|excluded)[\s（(:：/—–-]/;
const required = [['goal', '目标'], ['scope', '范围'], ['acceptance', '验收条件']];

export function issueTemplateField(label) {
  if (typeof label !== 'string') return undefined;
  const normalized = label.trim().toLowerCase();
  return headings.get(normalized) ?? (excludedHeading.test(normalized) ? 'excluded' : undefined);
}

// Ignore Issue template comments in prose. Inside an example even an unclosed
// HTML comment is literal input, not a reason to drop the rest of the card.
function withoutTemplateComments(line, lines) {
  let text = '';
  for (let start = line.indexOf('<!--'); start >= 0; start = line.indexOf('<!--')) {
    text += line.slice(0, start);
    line = line.slice(start + 4);
    while (!line.includes('-->')) {
      const next = lines.next();
      if (next.done) return text;
      line = next.value;
    }
    line = line.slice(line.indexOf('-->') + 3);
  }
  return text + line;
}

function issueSections(body) {
  const sections = new Map();
  let current;
  let fence;
  const markdown = typeof body === 'string' ? body : '';
  const lines = markdown.split(/\r?\n/).values();
  for (const raw of lines) {
    const line = fence ? raw : withoutTemplateComments(raw, lines);
    const delimiter = /^ {0,3}(~{3,}|\x60{3,})(.*)$/.exec(line);
    const opening = !fence && delimiter && (delimiter[1][0] === '~' || !delimiter[2].includes('`'));
    if (fence || opening) {
      const closing = fence && delimiter?.[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim();
      if (opening) fence = delimiter[1];
      if (closing) fence = undefined;
      // Examples belong to the frozen card, but cannot declare a heading or AC.
      // An independent plan still accepts only its permanent link outside fences.
      if (current && current.key !== 'document') {
        sections.get(current.key).push({line, fenced: true, delimiter: opening || closing});
      }
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const candidate = issueTemplateField(heading[2]);
      const key = current && level > current.level && (candidate === 'excluded' || current.key === 'excluded') ? undefined : candidate;
      if (key || !current || level <= current.level) {
        current = key ? {key, level} : undefined;
        if (current && sections.has(key)) throw new Error('工单包含重复的段落：' + heading[2]);
        if (current) sections.set(key, []);
        continue;
      }
    }
    if (current) sections.get(current.key).push({line});
  }
  return sections;
}

function sectionText(key, entries) {
  const meaningful = entries.some(({line, fenced, delimiter}) =>
    (!fenced || (key === 'excluded' && !delimiter)) &&
    !/^\s*(?:_No response_|(?:[-*+]|\d+[.)])\s*(?:\[[ xX]\]\s*)?)?\s*$/i.test(line));
  return meaningful ? entries.map(({line}) => line).join('\n').trim() : '';
}

export function issueTemplateFields(body) {
  return [...issueSections(body).keys()];
}

function parsePlanLink(repository, text) {
  const url = /^\[[^\]\n]+\]\(([^()\s]+)\)$/.exec(text)?.[1] ?? text;
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([0-9a-f]{40})\/([^?#\s]+)$/.exec(url);
  const invalid = () => new Error('方案文档需要一条本项目 GitHub 文件永久链接，含完整提交 SHA 和文件路径');
  if (!match || match[1].toLowerCase() !== repository.toLowerCase()) throw invalid();
  let segments;
  try { segments = match[3].split('/').map(decodeURIComponent); }
  catch { throw invalid(); }
  if (segments.some(part => !part || part === '.' || part === '..' || /[/\\\x00-\x1f\x7f]/.test(part))) throw invalid();
  return {commit: match[2], path: segments.join('/'),
    url: 'https://github.com/' + repository + '/blob/' + match[2] + '/' + segments.map(encodeURIComponent).join('/')};
}

export function issueRevision(issue) {
  return createHash('sha256').update(JSON.stringify(issue)).digest('hex');
}

function acceptanceItems(entries) {
  const acceptance = {};
  for (const {line, fenced} of entries) {
    if (fenced) continue;
    const item = /^\s*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?(AC[1-9]\d*)(?:[：:]|\s+-)\s*(\S.*)$/.exec(line);
    if (!item) continue;
    if (Object.hasOwn(acceptance, item[1])) throw new Error('工单包含重复验收项：' + item[1]);
    acceptance[item[1]] = item[2].trim();
  }
  return acceptance;
}

// Keep legacy unnumbered cards unchanged. AC1 names the whole acceptance text
// only in delivery reports, never in the approved Issue snapshot.
export function reviewAcceptanceIds(card) {
  const ids = Object.keys(card?.acceptanceItems ?? {});
  return ids.length || !card?.acceptance?.trim() ? ids : ['AC1'];
}

export function issueCard(repository, number, issue) {
  const fields = {url: 'https://github.com/' + repository + '/issues/' + number, title: issue.title, revision: issueRevision(issue)};
  try {
    const parsed = issueSections(issue.body);
    const sections = Object.fromEntries([...parsed].map(([key, entries]) => [key, sectionText(key, entries)]));
    for (const [key] of required) fields[key] = sections[key] || null;
    fields.solution = sections.solution || null;
    if (sections.excluded) fields.excluded = sections.excluded;
    if (!Object.hasOwn(sections, 'document')) fields.document = null;
    const missing = required.filter(([key]) => !sections[key]).map(([, label]) => label);
    fields.acceptanceItems = acceptanceItems(parsed.get('acceptance') ?? []);
    if (missing.length) throw new Error('工单缺少：' + missing.join('、'));
    if (Object.hasOwn(sections, 'document')) fields.document = parsePlanLink(repository, sections.document);
    if (!fields.solution) delete fields.solution;
    if (!fields.document) delete fields.document;
    return fields;
  } catch (error) {
    // Absent required sections are known to be missing. Unparsed fields stay absent.
    throw Object.assign(error, {issueFields: fields});
  }
}

export function issueCardBrief(card, acceptanceIds, introduction = '以下为登记时固定的工单资料。执行范围以授权边界和生效的路径策略为准。') {
  if (!card) return [];
  const items = acceptanceIds?.map(id => id + '：' + card.acceptanceItems[id]).join('\n') ?? card.acceptance;
  return [
    introduction,
    '工单版本 ' + card.revision,
    ...(card.document ? ['独立方案 ' + card.document.url] : []),
    '目标\n' + card.goal,
    ...(acceptanceIds ? [] : ['范围\n' + card.scope]),
    ...(card.excluded ? ['排除\n' + card.excluded] : []),
    ...(acceptanceIds || !card.solution ? [] : ['方案\n' + card.solution]),
    '验收条件\n' + items,
    ...(!acceptanceIds && card.acceptanceItems && !Object.keys(card.acceptanceItems).length
      ? ['以上未编号的验收条件全文按 AC1 核对。'] : []),
  ];
}
