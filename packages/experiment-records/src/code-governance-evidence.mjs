import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  parseCodeGovernanceManifest,
  parseGateReport,
  summarizeCandidateCodeGovernance,
} from '@xieshu-v2/domain/code-governance';

const SHA40_RE = /^[a-f0-9]{40}$/;
const DEFAULT_MANIFEST_PATH = 'docs/code-governance.json';
const DEFAULT_GATE_REPORT_PATH = '.xieshu/gate-report.json';
const GATE_REPORT_READ_LIMIT = 2 * 1024 * 1024;
const GITHUB_REMOTE_RE = /(?:github\.com[:/])([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i;

function readGitOutput(cwd, args) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function readSafeBytes(filePath, limit = GATE_REPORT_READ_LIMIT) {
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return null;
    const bytes = readFileSync(fd);
    return bytes.length <= limit ? bytes : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function safeConfinedPath(rootDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)) return null;
  const base = path.resolve(rootDir);
  const resolved = path.resolve(base, relativePath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

function isDirectory(dir) {
  if (typeof dir !== 'string' || !dir) return false;
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function gitRemoteRepository(cwd) {
  const remote = readGitOutput(cwd, ['remote', 'get-url', 'origin'])?.trim();
  if (!remote) return null;
  return GITHUB_REMOTE_RE.exec(remote)?.[1] ?? null;
}

function resolveStatePath(explicitStatePath, repoDir) {
  if (explicitStatePath === null) return null;
  if (typeof explicitStatePath === 'string' && explicitStatePath.trim()) {
    return existsSync(explicitStatePath) ? explicitStatePath : null;
  }
  if (!isDirectory(repoDir)) return null;
  const commonDir = readGitOutput(repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])?.trim();
  if (!commonDir) return null;
  const candidate = path.join(commonDir, 'xieshu-v2', 'projects', 'registry.sqlite');
  return existsSync(candidate) ? candidate : null;
}

function readAuthorityFromRegistry(statePath, repository) {
  if (!statePath || !existsSync(statePath)) return { binding: null, approvedWaivers: [], worktreePaths: [] };
  let db;
  try {
    db = new DatabaseSync(statePath, { timeout: 2000, readOnly: true });
    const hasTable = (name) => Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
    );
    const repoKey = repository.toLowerCase();
    let binding = null;
    if (hasTable('code_governance_bindings')) {
      const row = db.prepare(`SELECT repository_display AS repositoryDisplay, schema_version AS schemaVersion,
        template, traits_json AS traitsJson, tier, protected_paths_json AS protectedPathsJson,
        manifest_path AS manifestPath, revision, binding_version AS bindingVersion,
        bound_at AS boundAt, bound_by AS boundBy
        FROM code_governance_bindings WHERE repository=?`).get(repoKey);
      if (row) {
        binding = {
          schemaVersion: row.schemaVersion,
          repository: row.repositoryDisplay,
          template: row.template,
          traits: JSON.parse(row.traitsJson),
          tier: row.tier,
          protectedPaths: JSON.parse(row.protectedPathsJson),
          manifestPath: row.manifestPath,
          revision: row.revision,
          ...(row.bindingVersion !== null && { bindingVersion: row.bindingVersion }),
          boundAt: row.boundAt,
          ...(row.boundBy !== null && { boundBy: row.boundBy }),
        };
      }
    }

    let approvedWaivers = [];
    if (binding && hasTable('code_governance_waivers')) {
      approvedWaivers = db.prepare(`SELECT waiver_id AS id, repository_display AS repositoryDisplay,
        gate_id AS gateId, rule, reason, expires_at AS expiresAt,
        decided_by AS decidedBy, decided_at AS decidedAt, signature
        FROM code_governance_waivers WHERE repository=? AND status='approved' ORDER BY waiver_id`)
        .all(repoKey)
        .map((row) => ({
          id: row.id,
          repository: row.repositoryDisplay,
          gateId: row.gateId,
          ...(row.rule !== null && { rule: row.rule }),
          reason: row.reason,
          expiresAt: row.expiresAt,
          approvedBy: row.decidedBy,
          ...(row.decidedAt !== null && { approvedAt: row.decidedAt }),
          ...(row.signature !== null && { signature: row.signature }),
        }));
    }

    const worktreePaths = [];
    if (hasTable('worktree_names')) {
      const rows = db.prepare('SELECT data FROM worktree_names WHERE repository=?').all(repoKey);
      for (const row of rows) {
        try {
          const data = JSON.parse(row.data);
          if (typeof data?.path === 'string' && path.isAbsolute(data.path)) worktreePaths.push(data.path);
        } catch { /* ignore malformed row */ }
      }
    }
    return { binding, approvedWaivers, worktreePaths };
  } catch {
    return { binding: null, approvedWaivers: [], worktreePaths: [] };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function readReportCandidate(filePath, { candidateSha, repository, expectedHash } = {}) {
  const bytes = readSafeBytes(filePath);
  if (!bytes) return null;
  if (expectedHash !== undefined) {
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== expectedHash) return null;
  }
  try {
    const parsed = parseGateReport(bytes.toString('utf8'));
    if (parsed.commitSha !== candidateSha) return null;
    if (parsed.repository !== undefined && repository && parsed.repository.toLowerCase() !== repository.toLowerCase()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 为「真实交付」只读采集匹配当前完整 40 位 candidateSha 的代码治理门禁摘要与绑定冲突结论。
 * - 缺失、SHA 不一致或不可读时返回 null，绝不抛错或阻断交付记录读取。
 */
export function readDeliveryCodeGovernanceSummary({
  repository,
  candidateSha,
  repoDir,
  signoffDir,
  worktreePath,
  hashes,
  statePath,
  now = new Date().toISOString(),
} = {}) {
  if (typeof candidateSha !== 'string' || !SHA40_RE.test(candidateSha)) return null;
  if (typeof repository !== 'string' || !repository) return null;

  const resolvedStatePath = resolveStatePath(statePath, repoDir);
  const { binding, approvedWaivers, worktreePaths } = readAuthorityFromRegistry(resolvedStatePath, repository);
  const manifestPath = binding?.manifestPath ?? DEFAULT_MANIFEST_PATH;

  const dirs = [];
  const seenDirs = new Set();
  const addDir = (dir) => {
    if (!isDirectory(dir)) return;
    const resolved = path.resolve(dir);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);
    dirs.push(resolved);
  };
  if (worktreePath) addDir(worktreePath);
  for (const p of worktreePaths) addDir(p);
  if (isDirectory(repoDir)) {
    const remote = gitRemoteRepository(repoDir);
    if (!remote || remote.toLowerCase() === repository.toLowerCase()) {
      addDir(repoDir);
    }
  }

  let manifestRaw = null;
  for (const dir of dirs) {
    if (readGitOutput(dir, ['cat-file', '-e', `${candidateSha}^{commit}`]) === null) continue;
    manifestRaw = readGitOutput(dir, ['show', `${candidateSha}:${manifestPath}`]);
    break;
  }

  const extraReportRelPaths = new Set([DEFAULT_GATE_REPORT_PATH]);
  if (manifestRaw !== null) {
    try {
      const parsedManifest = parseCodeGovernanceManifest(manifestRaw);
      for (const ci of parsedManifest.ciBindings ?? []) {
        if (ci.reportPath) extraReportRelPaths.add(ci.reportPath);
      }
    } catch { /* 损坏清单交由 summarizeCandidateCodeGovernance 呈现 */ }
  }

  const candidates = [];
  if (isDirectory(signoffDir)) {
    const hasHash = hashes && Object.hasOwn(hashes, 'gate-report.json');
    candidates.push({
      filePath: path.join(signoffDir, 'gate-report.json'),
      expectedHash: hasHash ? hashes['gate-report.json'] : undefined,
    });
  }
  for (const dir of dirs) {
    for (const relPath of extraReportRelPaths) {
      const safe = safeConfinedPath(dir, relPath);
      if (safe) candidates.push({ filePath: safe });
    }
  }

  let matchedReport = null;
  const seenFiles = new Set();
  for (const item of candidates) {
    const resolved = path.resolve(item.filePath);
    if (seenFiles.has(resolved)) continue;
    seenFiles.add(resolved);
    const parsed = readReportCandidate(resolved, {
      candidateSha,
      repository,
      expectedHash: item.expectedHash,
    });
    if (!parsed) continue;
    if (parsed.mode === 'ci') {
      matchedReport = parsed;
      break;
    }
    matchedReport ??= parsed;
  }

  return summarizeCandidateCodeGovernance({
    candidateSha,
    repository: binding?.repository ?? repository,
    report: matchedReport,
    binding,
    approvedWaivers,
    manifest: manifestRaw,
    now,
  });
}
