import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {relativeFile,validateCatalog} from '@xieshu-v2/quality-center/catalog';

const key = ({file,name}) => JSON.stringify([file,name]);
const digest = value => createHash('sha256').update(value).digest('hex');

// A dirty checkout can remain dirty while a selected file is being edited.
// Bind the final write to this scan's bytes, even for cross-commit rules.
export function verifyRegistrationFiles(root,candidates,entries) {
  const hashes = new Map(candidates.map(row => [row.file,row.fileDigest]));
  for (const file of new Set(entries.map(row => row.file))) {
    let fd;
    try {
      const path = join(root,file);
      if (!relativeFile(file) || realpathSync(path) !== path) throw new Error('路径无效');
      fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 512 * 1024 || digest(readFileSync(fd)) !== hashes.get(file)) {
        throw new Error('文件不符');
      }
    } catch (cause) {
      throw new Error('登记前测试文件已变化或路径无效，请重新盘点 ' + file,{cause});
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

// Only the project supplies the business mapping. Never turn an inferred
// owner, a shared file, or a similar title into a behavioral assertion.
export function applyRegistration(catalog, candidates, entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('未选择待登记的用例');
  const found = new Map(candidates.map(item => [key(item),item]));
  const additions = entries.map(({id,file,name,level,behaviorIds}) => {
    if (found.get(key({file,name}))?.occurrences !== 1) throw new Error('选择器缺失、已登记或同名歧义 ' + id);
    if (level !== 'L0' && level !== 'L1') throw new Error('只能自动登记 L0 或 L1 用例');
    return {id,file,name,level,behaviorIds};
  });
  const next = {...catalog,cases:[...catalog.cases,...additions]};
  validateCatalog(next,{importOnly:true});
  return next;
}

export function registrationDraft({catalog,bytes,adapter,revision,candidates,incomplete}) {
  const related = Map.groupBy(catalog.cases,item => item.file);
  return {schemaVersion:1,mode:'registration-draft',...revision,adapter,catalogDigest:digest(bytes),incomplete,
    candidates:candidates.map(item => {
      const id = 'auto.' + digest(JSON.stringify([catalog.repository,adapter,item.file,item.name])).slice(0,24);
      const sameFile = related.get(item.file) ?? [];
      return {...item,id,level:'L1',behaviorIds:[],selected:false,
        relatedBehaviorIds:[...new Set(sameFile.flatMap(row => row.behaviorIds))]};
    })};
}

export function registerDraft(catalog,draft,review) {
  for (const field of ['schemaVersion','mode','repository','headSha','adapter','catalogDigest']) {
    if (review?.[field] !== draft[field]) throw new Error('登记草案来源不符 ' + field);
  }
  if (!Array.isArray(review.candidates) || !review.candidates.every(row => typeof row?.selected === 'boolean')) {
    throw new Error('请显式选择要登记的测试');
  }
  const found = new Map(draft.candidates.map(item => [key(item),item]));
  const entries = review.candidates.filter(item => item.selected);
  for (const item of entries) {
    const current = found.get(key(item));
    if (!current || !current.fileDigest || item.fileDigest !== current.fileDigest) {
      throw new Error('测试选择器或文件内容已变化，请重新生成草案');
    }
  }
  return applyRegistration(catalog,draft.candidates,entries);
}

// Project-owned rules persist across commits. They bind to the exact current
// selector, while a one-off draft above also binds to the inspected bytes.
export function registerRules(catalog,draft,rules) {
  if (rules?.schemaVersion !== 1 || rules.mode !== 'registration-rules' ||
      rules.repository !== catalog.repository || rules.adapter !== draft.adapter) {
    throw new Error('请使用同仓库、同适配器的登记规则');
  }
  return applyRegistration(catalog,draft.candidates,rules.entries);
}
