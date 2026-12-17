/**
 * 代码治理云端 CI gate-report.json Artifact 只读持久化缓存：
 * - 按不可变键 (repository, commitSha) 落盘缓存，同一 SHA 命中后零重复拉取
 * - 未命中时支持异步后台补拉（peekOrSchedule），不阻塞工作台首屏渲染
 * - 同键并发补拉合并为单次拉取；卸载/关闭时可取消在途拉取并等待排干
 * - 仅使用只读 GitHub Actions Artifact 查询接口，绝不执行任何写操作
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { parseGateReport, SCHEMA_VERSION } from '../domain/code-governance.mjs';
import { joinGateReports } from '../domain/gate-plan.mjs';
import { isValidRepository } from '../domain/project.mjs';
import { repositoryKey } from './project-store.mjs';

const exec = promisify(execFile);
const SHA40_RE = /^[a-f0-9]{40}$/;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_ZIP_BYTES = 8 * 1024 * 1024;
const ARTIFACT_NAME_RE = /gate-report/i;

function normalizeKey(repository, commitSha) {
  if (!isValidRepository(repository)) {
    throw new TypeError(`非法仓库名称：${String(repository)}`);
  }
  if (typeof commitSha !== 'string' || !SHA40_RE.test(commitSha)) {
    throw new TypeError(`非法 40 位提交 SHA：${String(commitSha)}`);
  }
  return {
    repoKey: repositoryKey(repository),
    repoSlug: repositoryKey(repository).replace('/', '--'),
    commitSha,
    cacheKey: `${repositoryKey(repository)}@${commitSha}`,
  };
}

export function defaultCacheDir({ statePath, env = process.env } = {}) {
  if (env.XIESHU_CODE_GOVERNANCE_CACHE_DIR) {
    return path.resolve(env.XIESHU_CODE_GOVERNANCE_CACHE_DIR);
  }
  if (statePath && statePath !== ':memory:' && path.isAbsolute(statePath)) {
    return path.join(path.dirname(statePath), 'code-governance-cache');
  }
  const stateRoot = env.XIESHU_STATE_DIR
    || (env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, 'xieshu-v2') : path.join(os.homedir(), '.local', 'state', 'xieshu-v2'));
  return path.join(stateRoot, 'code-governance-cache');
}

/**
 * 轻量纯 Node.js ZIP 读取器：从 GitHub Actions Artifact zip 中安全抽取 gate-report.json。
 * 限制总大小与单文件解压上限，拒绝符号链接、路径穿越与加密条目。
 */
export function extractGateReportFromZip(zipBuffer) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22 || buf.length > MAX_ZIP_BYTES) {
    throw new Error('Artifact ZIP 体积不合法');
  }
  // Locate End of Central Directory (EOCD: 0x06054b50) from the end of buffer
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 归档：未找到中央目录结束标记');

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('无效的 ZIP 归档：中央目录越界');

  let cursor = cdOffset;
  let matched = null;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('无效的 ZIP 归档：中央目录头损坏');
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const fileName = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    cursor = nameStart + nameLen + extraLen + commentLen;

    // Reject symlinks (Unix file type 0o120000 in upper 16 bits of external attributes)
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) continue;
    if (fileName.includes('..') || fileName.startsWith('/')) continue;

    const base = path.posix.basename(fileName);
    if (base !== 'gate-report.json') continue;
    if (flags & 0x1) throw new Error('拒绝加密的 gate-report.json Artifact');
    if (uncompressedSize > MAX_REPORT_BYTES || compressedSize > MAX_ZIP_BYTES) {
      throw new Error('gate-report.json 超出体积限制');
    }
    matched = { fileName, method, compressedSize, uncompressedSize, localOffset };
    break;
  }

  if (!matched) throw new Error('Artifact 中未包含 gate-report.json');
  const { localOffset, method, compressedSize, uncompressedSize } = matched;
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error('无效的 ZIP 本地文件头');
  }
  const localNameLen = buf.readUInt16LE(localOffset + 26);
  const localExtraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > buf.length) throw new Error('ZIP 条目数据越界');

  const rawSlice = buf.subarray(dataStart, dataEnd);
  let content;
  if (method === 0) {
    content = rawSlice;
  } else if (method === 8) {
    content = inflateRawSync(rawSlice, { maxOutputLength: MAX_REPORT_BYTES });
  } else {
    throw new Error(`不支持的 ZIP 压缩方式：${method}`);
  }
  if (uncompressedSize > 0 && content.length !== uncompressedSize) {
    throw new Error('gate-report.json 解压体积校验不匹配');
  }
  return JSON.parse(content.toString('utf8'));
}

async function defaultRunGh(args, { binary = false, signal } = {}) {
  const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', ...args], {
    encoding: binary ? 'buffer' : 'utf8',
    timeout: 30_000,
    maxBuffer: MAX_ZIP_BYTES,
    signal,
  });
  return binary ? stdout : JSON.parse(stdout);
}

// 计划仓库只接受本轮工作流的精确产物名。重测时专项由主工作流调用，不能借用第一轮的 PR 结果。
async function fetchPlannedReport(repository, commitSha, runs, sources, runGh, signal) {
  const latest = (workflow, events) => runs.filter(r => r?.head_sha === commitSha
    && r.path === workflow && events.includes(r.event)).sort((a, b) => b.id - a.id)[0];
  const main = latest(sources.main, ['pull_request', 'merge_group']);
  if (main?.status !== 'completed') return { found: false, reason: '等待本轮主流程' };
  const timing = main.event === 'merge_group' ? 'merge-queue' : 'pr-ci';
  const artifacts = new Map();
  async function part(run, role) {
    if (run?.status !== 'completed') return null;
    if (!artifacts.has(run.id)) {
      const data = await runGh([`repos/${repository}/actions/runs/${run.id}/artifacts?per_page=100`], { signal });
      artifacts.set(run.id, (data.artifacts ?? []).filter(a => !a.expired));
    }
    const name = `gate-report-${role}-${run.id}-${run.run_attempt}`;
    const matched = artifacts.get(run.id).filter(a => a.name === name);
    if (matched.length !== 1) return null;
    const zip = await runGh([`repos/${repository}/actions/artifacts/${matched[0].id}/zip`], { binary: true, signal });
    const report = parseGateReport(extractGateReportFromZip(zip));
    const e = report.execution;
    if (report.mode !== 'ci' || report.repository !== repository || report.commitSha !== commitSha
      || e?.timing !== timing || e.runId !== String(run.id) || e.attempt !== run.run_attempt
      || e.planDigest !== sources.planDigest || e.qualityRunId !== undefined
      || report.gates.some(gate => sources.mainIds.includes(gate.id) !== (role === 'main'))) {
      throw new Error(`${name} 与当前计划、工作流或运行标识不符`);
    }
    return report;
  }
  let report = await part(main, 'main');
  if (!report) return { found: false, reason: '等待主流程逐项回执' };
  if (timing === 'pr-ci' && sources.quality) {
    const run = main.run_attempt > 1 ? main : latest(sources.quality, ['pull_request']);
    const quality = await part(run, 'quality');
    if (!quality) return { found: false, reason: '等待本轮 PR 专项回执' };
    report = joinGateReports(report, quality);
  }
  const { baseSha, testedSha } = report.execution;
  const receipt = `delivery-verification-${main.id}-${main.run_attempt}-${commitSha}-${baseSha}-${testedSha}`;
  const verified = main.conclusion === 'success' && artifacts.get(main.id).some(a => a.name === receipt)
    && (timing !== 'merge-queue' || testedSha === commitSha);
  return {
    found: true, report, runId: main.id, runUrl: main.html_url,
    source: verified ? 'planned-' + timing : 'incomplete-' + timing,
    artifactName: `gate-report-main-${main.id}-${main.run_attempt}`, fetchedAt: new Date().toISOString(),
  };
}

function normalizeMergeProof(raw, expectedSha) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { mergeSha, baseSha, headSha } = raw;
  if (typeof mergeSha !== 'string' || !SHA40_RE.test(mergeSha) || mergeSha !== expectedSha) return null;
  if (typeof baseSha !== 'string' || !SHA40_RE.test(baseSha)) return null;
  if (typeof headSha !== 'string' || !SHA40_RE.test(headSha) || headSha === baseSha) return null;
  return { mergeSha, baseSha, headSha };
}

/**
 * 只读拉取指定 (repository, commitSha) 的云端 CI gate-report.json Artifact。
 * 仅调用 GitHub Actions 只读接口；找不到或未完成时返回 { found: false }。
 */
export async function fetchCiGateReportArtifact(repository, commitSha, { signal, runGh = defaultRunGh, sources } = {}) {
  const { repoKey } = normalizeKey(repository, commitSha);
  const runsResp = await runGh([`repos/${repository}/actions/runs?head_sha=${commitSha}&per_page=20`], { signal });
  const runs = Array.isArray(runsResp?.workflow_runs) ? runsResp.workflow_runs : [];
  if (sources) {
    const direct = await fetchPlannedReport(repository, commitSha, runs, sources, runGh, signal);
    if (direct.found) return direct;
    const mp = normalizeMergeProof(sources.mergeProof, commitSha);
    if (!mp) return direct;
    const prRunsResp = await runGh([`repos/${repository}/actions/runs?head_sha=${mp.headSha}&per_page=20`], { signal });
    const prRuns = Array.isArray(prRunsResp?.workflow_runs) ? prRunsResp.workflow_runs : [];
    const prResult = await fetchPlannedReport(repository, mp.headSha, prRuns, sources, runGh, signal);
    if (!prResult.found) return prResult;
    if (!prResult.source?.startsWith('planned-')) {
      return { found: false, reason: '合并前 PR 回执未通过完整交付核验' };
    }
    if (prResult.report.execution?.baseSha !== mp.baseSha) {
      return { found: false, reason: '合并前基线已漂移且未在当前第一父提交上重测' };
    }
    if (Array.isArray(prResult.report.execution?.unselected) && prResult.report.execution.unselected.length > 0) {
      return { found: false, reason: '合并前 PR 回执存在未选中的条件门禁，缺少主线全量实证' };
    }
    return { ...prResult, mergeProof: mp };
  }
  const completedRuns = runs
    .filter(run => run && run.head_sha === commitSha && run.status === 'completed')
    .sort((a, b) => Date.parse(b.updated_at || b.created_at || 0) - Date.parse(a.updated_at || a.created_at || 0));

  for (const run of completedRuns) {
    const artifactsResp = await runGh([`repos/${repository}/actions/runs/${run.id}/artifacts?per_page=30`], { signal });
    const artifacts = Array.isArray(artifactsResp?.artifacts) ? artifactsResp.artifacts : [];
    const candidate = artifacts.find(art => art && !art.expired && ARTIFACT_NAME_RE.test(art.name ?? ''));
    if (!candidate) continue;

    const zipBuf = await runGh([`repos/${repository}/actions/artifacts/${candidate.id}/zip`], { binary: true, signal });
    const rawReport = extractGateReportFromZip(zipBuf);
    const parsed = parseGateReport(rawReport);
    if (parsed.execution || parsed.commitSha !== commitSha) {
      continue;
    }
    if (parsed.repository && repositoryKey(parsed.repository) !== repoKey) {
      continue;
    }
    return {
      found: true,
      report: parsed,
      artifactName: candidate.name,
      runId: run.id,
      runUrl: run.html_url ?? null,
      fetchedAt: new Date().toISOString(),
    };
  }
  return { found: false, reason: '未在已完成 CI 运行中找到匹配当前 SHA 的 gate-report.json Artifact' };
}

function validateCacheEntry(raw, expectedRepoKey, expectedSha) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schemaVersion !== SCHEMA_VERSION) return null;
  if (typeof raw.repository !== 'string' || repositoryKey(raw.repository) !== expectedRepoKey) return null;
  if (raw.commitSha !== expectedSha) return null;
  if (!raw.report || typeof raw.report !== 'object') return null;
  const mergeProof = raw.mergeProof !== undefined ? normalizeMergeProof(raw.mergeProof, expectedSha) : null;
  if (raw.mergeProof !== undefined && !mergeProof) return null;
  try {
    const parsedReport = parseGateReport(raw.report);
    if (mergeProof) {
      if (parsedReport.commitSha !== mergeProof.headSha) return null;
      if (parsedReport.execution?.baseSha !== mergeProof.baseSha) return null;
      if (Array.isArray(parsedReport.execution?.unselected) && parsedReport.execution.unselected.length > 0) return null;
    } else if (parsedReport.commitSha !== expectedSha) {
      return null;
    }
    if (parsedReport.repository && repositoryKey(parsedReport.repository) !== expectedRepoKey) return null;
    return {
      schemaVersion: SCHEMA_VERSION,
      repository: raw.repository,
      commitSha: expectedSha,
      fetchedAt: typeof raw.fetchedAt === 'string' ? raw.fetchedAt : null,
      source: typeof raw.source === 'string' ? raw.source : 'ci-artifact',
      artifactName: typeof raw.artifactName === 'string' ? raw.artifactName : null,
      runId: Number.isSafeInteger(raw.runId) ? raw.runId : null,
      runUrl: typeof raw.runUrl === 'string' ? raw.runUrl : null,
      ...(mergeProof && { mergeProof }),
      report: parsedReport,
    };
  } catch {
    return null;
  }
}

function atomicWriteJson(targetPath, payload) {
  mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, targetPath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * 创建按不可变 (repository, commitSha) 索引的本机持久化只读缓存。
 */
export function createCodeGovernanceReportCache({
  cacheDir,
  statePath,
  env = process.env,
  fetcher = fetchCiGateReportArtifact,
} = {}) {
  const baseDir = cacheDir ? path.resolve(cacheDir) : defaultCacheDir({ statePath, env });
  const inFlight = new Map();
  const lastErrors = new Map();
  const lifecycle = new AbortController();

  function cacheFilePath(repository, commitSha) {
    const { repoSlug } = normalizeKey(repository, commitSha);
    return path.join(baseDir, repoSlug, `${commitSha}.json`);
  }

  function readCached(repository, commitSha) {
    const { repoKey, cacheKey } = normalizeKey(repository, commitSha);
    const file = cacheFilePath(repository, commitSha);
    if (!existsSync(file)) {
      return {
        hit: false,
        entry: null,
        pending: inFlight.has(cacheKey),
        lastError: lastErrors.get(cacheKey) ?? null,
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const entry = validateCacheEntry(parsed, repoKey, commitSha);
      if (entry) {
        lastErrors.delete(cacheKey);
        return { hit: true, entry, pending: false, lastError: null };
      }
    } catch {
      // Corrupted cache entry is treated as a miss so a fresh fetch can replace it.
    }
    return {
      hit: false,
      entry: null,
      pending: inFlight.has(cacheKey),
      lastError: lastErrors.get(cacheKey) ?? null,
    };
  }

  function writeCached(repository, commitSha, payload) {
    const { repoKey, cacheKey } = normalizeKey(repository, commitSha);
    const parsedReport = parseGateReport(payload.report);
    const mergeProof = payload.mergeProof !== undefined ? normalizeMergeProof(payload.mergeProof, commitSha) : null;
    if (payload.mergeProof !== undefined && !mergeProof) {
      throw new Error('无效的合并提交实证 mergeProof');
    }
    if (mergeProof) {
      if (parsedReport.commitSha !== mergeProof.headSha) {
        throw new Error(`合并提交回执的 commitSha (${parsedReport.commitSha}) 与第二父提交 (${mergeProof.headSha}) 不一致`);
      }
      if (parsedReport.execution?.baseSha !== mergeProof.baseSha) {
        throw new Error(`合并提交回执的 baseSha (${parsedReport.execution?.baseSha ?? '缺失'}) 与第一父提交 (${mergeProof.baseSha}) 不一致`);
      }
      if (Array.isArray(parsedReport.execution?.unselected) && parsedReport.execution.unselected.length > 0) {
        throw new Error('合并主线实证缓存拒绝含未选中条件门禁的 PR 回执');
      }
    } else if (parsedReport.commitSha !== commitSha) {
      throw new Error(`gate-report.json 的 commitSha (${parsedReport.commitSha}) 与缓存键 (${commitSha}) 不一致`);
    }
    if (parsedReport.repository && repositoryKey(parsedReport.repository) !== repoKey) {
      throw new Error(`gate-report.json 的 repository (${parsedReport.repository}) 与缓存键 (${repository}) 不一致`);
    }
    const entry = {
      schemaVersion: SCHEMA_VERSION,
      repository,
      commitSha,
      fetchedAt: payload.fetchedAt ?? new Date().toISOString(),
      source: payload.source ?? 'ci-artifact',
      artifactName: payload.artifactName ?? null,
      runId: Number.isSafeInteger(payload.runId) ? payload.runId : null,
      runUrl: typeof payload.runUrl === 'string' ? payload.runUrl : null,
      ...(mergeProof && { mergeProof }),
      report: parsedReport,
    };
    atomicWriteJson(cacheFilePath(repository, commitSha), entry);
    lastErrors.delete(cacheKey);
    return entry;
  }

  function startFetch(repository, commitSha, sources) {
    const { cacheKey } = normalizeKey(repository, commitSha);
    if (inFlight.has(cacheKey)) {
      return { scheduled: false, promise: inFlight.get(cacheKey) };
    }
    const promise = Promise.resolve()
      .then(() => fetcher(repository, commitSha, { signal: lifecycle.signal, sources }))
      .then(result => {
        if (result?.found && result.report) {
          const entry = writeCached(repository, commitSha, result);
          return { hit: false, fetched: true, entry, reason: null, error: null };
        }
        const reason = result?.reason ?? '未找到匹配的云端 CI 回执';
        return { hit: false, fetched: false, entry: null, reason, error: null };
      })
      .catch(error => {
        const message = error?.message || '拉取云端 CI 回执失败';
        lastErrors.set(cacheKey, message);
        return { hit: false, fetched: false, entry: null, reason: message, error: message };
      })
      .finally(() => {
        inFlight.delete(cacheKey);
      });
    inFlight.set(cacheKey, promise);
    return { scheduled: true, promise };
  }

  /**
   * 非阻塞首屏读取：
   * - 命中本机缓存立即返回 entry，零外部拉取
   * - 未命中时可选触发后台异步补拉，不阻塞调用方返回
   */
  function peekOrSchedule(repository, commitSha, { schedule = true, sources } = {}) {
    const cached = readCached(repository, commitSha);
    // 同一候选也可能在新基线上重测。计划仓库的缓存是短期快照；合并提交实证还须与当前工作树干净合并证明一致。
    const entryMerge = cached.entry?.mergeProof;
    const sourceMerge = sources ? normalizeMergeProof(sources.mergeProof, commitSha) : null;
    const mergeProofOk = !entryMerge || (Boolean(sourceMerge)
      && entryMerge.mergeSha === sourceMerge.mergeSha
      && entryMerge.baseSha === sourceMerge.baseSha
      && entryMerge.headSha === sourceMerge.headSha);
    const fresh = mergeProofOk && (!sources || (sources.planDigest && cached.entry?.report.execution?.planDigest === sources.planDigest
      && Date.now() - Date.parse(cached.entry.fetchedAt) < 60_000));
    if (cached.hit && fresh) {
      return {
        status: 'hit',
        hit: true,
        entry: cached.entry,
        scheduled: false,
        pending: false,
        lastError: null,
      };
    }
    if (!schedule || lifecycle.signal.aborted) {
      return {
        status: cached.pending ? 'fetching' : 'miss',
        hit: false,
        entry: null,
        scheduled: false,
        pending: cached.pending,
        lastError: cached.lastError,
      };
    }
    const { scheduled } = startFetch(repository, commitSha, sources);
    return {
      status: 'fetching',
      hit: false,
      entry: null,
      scheduled,
      pending: true,
      lastError: cached.lastError,
    };
  }

  /**
   * 同步语义获取：命中缓存直接返回零外部拉取，未命中则等待单次拉取并落盘。
   */
  async function getOrFetch(repository, commitSha, { sources } = {}) {
    const cached = peekOrSchedule(repository, commitSha, { schedule: false, sources });
    if (cached.hit) {
      return { hit: true, fetched: false, entry: cached.entry, reason: null, error: null };
    }
    if (lifecycle.signal.aborted) {
      return { hit: false, fetched: false, entry: null, reason: '缓存已停止', error: '缓存已停止' };
    }
    const { promise } = startFetch(repository, commitSha, sources);
    return promise;
  }

  async function waitForIdle() {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight.values()]);
    }
  }

  async function dispose() {
    lifecycle.abort();
    await waitForIdle();
  }

  return {
    baseDir,
    cacheFilePath,
    readCached,
    writeCached,
    peekOrSchedule,
    getOrFetch,
    waitForIdle,
    dispose,
  };
}
