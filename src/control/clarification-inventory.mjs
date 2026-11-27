import { createHash } from 'node:crypto';
import { isValidBranch, isValidPath } from '../domain/project.mjs';
import { draftPath, readTopicFile, sha, topicGit } from './clarification-files.mjs';

function blobId(bytes) {
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

function legacyEvidenceLocation(bytes) {
  const text = bytes?.toString('utf8');
  const fence = text?.match(/\n(`{3,})\n?$/)?.[1];
  if (!fence) return null;
  // recordFinding chooses a fence longer than every backtick run in the raw evidence.
  // Locate its opening from the footer so a quoted example in the conclusion is ignored.
  const opening = text.lastIndexOf('\n' + fence + 'text\n');
  if (opening < 0) return null;
  const location = text.slice(0, opening).match(/\n## 原始证据\n\n来源：("(?:[^"\\\n]|\\.)*")\n$/)?.[1];
  if (!location) return null;
  try { return JSON.parse(location); } catch { return null; }
}

function trackedBlobs(root, revision, relative) {
  const entries = topicGit(root, ['--literal-pathspecs', 'ls-tree', '-rz', revision, '--', relative]);
  const blobs = new Map();
  for (const entry of entries.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, , oid] = entry.slice(0, tab).split(' ');
    blobs.set(entry.slice(tab + 1), ['100644', '100755'].includes(mode) ? oid : null);
  }
  return blobs;
}

/** Local read only. Include index additions and recorded findings even if HEAD has no such path. */
export function collectInventory(record) {
  const root = record.tree.path;
  const prefix = '.scratch/' + record.topic + '/';
  const head = topicGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const blobs = trackedBlobs(root, head, prefix);
  const findings = new Map(record.findings.map(finding => [finding.path, finding]));
  const index = topicGit(root, ['--literal-pathspecs', 'ls-files', '-z', '--', prefix]);
  const paths = new Set([...blobs.keys(), ...index.split('\0').filter(Boolean), ...findings.keys()]);
  if (record.version) paths.add(draftPath(record.topic));

  return [...paths].sort().map(path => {
    if (!path.startsWith(prefix) || !isValidPath(path)) throw new Error('主题资料路径无效：' + path);
    const bytes = readTopicFile(root, path, null);
    const blobSha = blobs.get(path) ?? null;
    // An unrelated commit at HEAD should not give every material a new source identity.
    const commit = blobSha ? topicGit(root, ['--literal-pathspecs', 'log', '-1', '--format=%H', head, '--', path]).trim() : null;
    const finding = findings.get(path);
    return {path, commit, blobSha, workingBlobSha: bytes === null ? null : blobId(bytes), finding: !!finding,
      ...(finding && {evidenceLocation: finding.evidenceLocation ?? legacyEvidenceLocation(bytes)})};
  });
}

function exactObject(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) throw new TypeError(label + ' 格式无效');
}

function validSha(value) {
  return typeof value === 'string' && value.length === 40 && sha.test(value);
}

function normalizeDestination(repository, value) {
  if (value?.repository !== undefined && (typeof value.repository !== 'string' ||
      value.repository.toLowerCase() !== repository.toLowerCase())) throw new TypeError('去向必须属于原登记仓库');
  switch (value?.kind) {
    case 'target-branch': {
      exactObject(value, ['kind', 'repository', 'pr', 'base', 'reviewedHead'], '目标分支去向');
      const {pr, base, reviewedHead} = value;
      if (!Number.isSafeInteger(pr) || pr <= 0 || !isValidBranch(base) || !validSha(reviewedHead)) {
        throw new TypeError('目标分支需要原 PR 编号、base 和完整评审版本 reviewedHead');
      }
      return {kind: value.kind, pr, base, reviewedHead};
    }
    case 'fixed-ref': {
      exactObject(value, ['kind', 'repository', 'ref', 'commit'], '归档去向');
      const refName = typeof value.ref === 'string' && /^refs\/(heads|tags)\/(.+)$/.exec(value.ref);
      if (!refName || !isValidBranch(refName[2]) || !validSha(value.commit)) {
        throw new TypeError('归档需要远端完整 refs/heads 或 refs/tags 引用及固定提交');
      }
      return {kind: value.kind, ref: value.ref, commit: value.commit};
    }
    case 'waived':
      exactObject(value, ['kind', 'reason'], '放弃处置');
      if (typeof value.reason !== 'string' || !value.reason.trim()) throw new TypeError('放弃资料请填写 reason');
      return {kind: value.kind, reason: value.reason.trim()};
    default:
      throw new TypeError('未知资料去向');
  }
}

function normalizeFile(root, file, entry) {
  const commit = file.commit ?? entry.commit;
  const blobSha = file.blobSha ?? entry.blobSha;
  if (!validSha(commit) || !validSha(blobSha) || entry.workingBlobSha !== blobSha) {
    throw new Error('须先固定与原树内容一致的提交和 blob：' + entry.path);
  }
  // Explicit pins may refer to an earlier source commit. Verify the path and type there too.
  if (commit !== entry.commit || blobSha !== entry.blobSha) {
    if (topicGit(root, ['cat-file', '-t', commit]).trim() !== 'commit' ||
        trackedBlobs(root, commit, entry.path).get(entry.path) !== blobSha) {
      throw new Error('来源提交、路径和 blob 不匹配：' + entry.path);
    }
  }
  const targetPath = file.targetPath ?? entry.path;
  if (!isValidPath(targetPath)) throw new Error('目标路径无效：' + targetPath);
  return {path: entry.path, commit, blobSha, targetPath};
}

export function normalizeAgreement(record, inventory, input) {
  exactObject(input, ['groups'], '资料约定');
  if (!Array.isArray(input.groups) || !input.groups.length) throw new TypeError('请逐项或同目的地成组登记资料');
  const remaining = new Map(inventory.map(entry => [entry.path, entry]));
  const groups = input.groups.map(group => {
    exactObject(group, ['owner', 'destination', 'readerPath', 'files'], '资料组');
    if (typeof group.owner !== 'string' || !group.owner.trim()) throw new TypeError('资料组须登记负责人 owner');
    const destination = normalizeDestination(record.repository, group.destination);
    const readerPath = group.readerPath ?? null;
    if (readerPath === null ? destination.kind === 'target-branch' : !isValidPath(readerPath)) {
      throw new TypeError('请提供仓库内的读者入口 readerPath');
    }
    if (!Array.isArray(group.files) || !group.files.length) throw new TypeError('资料组的 files 不能为空');
    const targets = new Set();
    const files = group.files.map(file => {
      exactObject(file, ['path', 'commit', 'blobSha', 'targetPath'], '资料项');
      const entry = remaining.get(file.path);
      if (!entry) throw new Error('清单外或重复登记的资料：' + file.path);
      remaining.delete(file.path);
      const normalized = normalizeFile(record.tree.path, file, entry);
      if (targets.has(normalized.targetPath)) throw new Error('同组目标路径重复：' + normalized.targetPath);
      targets.add(normalized.targetPath);
      return normalized;
    });
    return {owner: group.owner.trim(), destination, readerPath, files};
  });
  if (remaining.size) throw new Error('以下主题资料或 finding 尚未登记去向：' + [...remaining.keys()].join('、'));
  return groups;
}
