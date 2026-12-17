/**
 * 代码治理控制端核心实现：
 * - 只读采集仓库静态快照（文件树、package.json#scripts、.github/workflows/*.yml、本地回执）
 * - plan-adapt / init / apply-manifest（含冲突标记覆写）/ gate register|update|remove / waiver sync / run-gates / verify
 * - 多仓 matrix 聚合与 4330 HTTP 控制面适配器
 * 所有规则判定统一委托给 src/domain/code-governance.mjs 纯函数，不加载 DSH/Cordis。
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readlinkSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import { assessGatePlan, buildGatePlans, GATE_PLAN_PATH, joinGateReports } from '../domain/gate-plan.mjs';
import {
  listGovernanceTemplates,
  parseCodeGovernanceManifest,
  parseGateReport,
  resolveGovernanceTemplate,
  SCHEMA_VERSION,
  summarizeCandidateCodeGovernance,
  summarizeTakeoverHealth,
  validateManifestUpdate,
  verifyGovernanceCompliance,
} from '../domain/code-governance.mjs';
import { repositoryKey } from './project-store.mjs';

export const DEFAULT_MANIFEST_PATH = 'docs/code-governance.json';
export const DEFAULT_GATE_REPORT_PATH = '.xieshu/gate-report.json';

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i;
const SHA40_RE = /^[a-f0-9]{40}$/;
const CONFLICT_MARKER_RE = /^(?:<{7}(?: .*)?|={7}|>{7}(?: .*)?)$/m;
const GATE_SCRIPT_RE = /^(?:test|lint|typecheck|type-check|check|verify|validate|audit|guard|arch|governance|hygiene)(?:$|[:._-])/i;
const FIX_SCRIPT_RE = /(?:^|[:._-])fix$/i;

const SLOT_SCRIPT_PATTERNS = Object.freeze({
  typecheck: [/^(?:typecheck|type-check|check:types?|tsc)$/i, /typecheck|tsc\b/i],
  'typecheck.static-js-ts': [/^(?:typecheck|type-check|check:types?|tsc)$/i, /typecheck|tsc\b/i],
  hygiene: [/^(?:lint|hygiene|check:hygiene|check:lint|format:check)$/i, /\blint\b|hygiene|biome\s+check|oxlint/i],
  'hygiene.no-test-only': [/^(?:check:no-test-only|no-test-only|hygiene|lint|check:hygiene)$/i, /test-only|no-test-only|hygiene|\blint\b/i],
  'hygiene.lockfile-integrity': [/^(?:check:lockfile|lockfile|hygiene|check:hygiene)$/i, /lockfile|package-lock|hygiene/i],
  architecture: [/^(?:check:architecture|architecture|arch|check:arch|depcruise)$/i, /architecture|depcruise|dependency-cruiser/i],
  test: [/^test$/i, /^test:(?:unit|all)$/i],
  'publishable.exports': [/^(?:check:exports|exports|publint|attw)$/i, /exports|publint|attw/i],
  'publishable.files': [/^(?:check:files|files|check:pack-files)$/i, /check.*files/i],
  'publishable.npm-pack': [/^(?:check:pack|npm-pack|pack:check|pack)$/i, /npm\s+pack/i],
});

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function readGitOutput(cwd, args) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function walkFilesFallback(rootDir, currentDir = rootDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFilesFallback(rootDir, full, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(toPosix(path.relative(rootDir, full)));
    }
  }
  return out;
}

/**
 * 轻量解析 GitHub Actions workflow YAML 中的 jobs 与每个 job 下的 steps[].run。
 * 零外部依赖，兼容常见缩进与多行块标量（|、|-、>、>-）。
 */
export function parseWorkflowSummary(yamlText) {
  if (typeof yamlText !== 'string') return { jobs: {}, raw: '' };
  const lines = yamlText.split(/\r?\n/);
  const jobs = {};
  let inJobs = false;
  let jobsIndent = -1;
  let currentJob = null;
  let jobIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.search(/\S/);

    if (!inJobs) {
      if (/^jobs\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inJobs = true;
        jobsIndent = indent;
      }
      continue;
    }

    if (indent <= jobsIndent) {
      // Left the top-level jobs: block
      inJobs = false;
      currentJob = null;
      if (/^jobs\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inJobs = true;
        jobsIndent = indent;
      }
      continue;
    }

    if (jobIndent === -1 || indent === jobIndent) {
      const jobMatch = /^([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/.exec(trimmed);
      if (jobMatch && !['steps', 'runs-on', 'needs', 'if', 'env', 'permissions', 'strategy', 'defaults', 'outputs', 'timeout-minutes', 'concurrency'].includes(jobMatch[1])) {
        jobIndent = indent;
        currentJob = jobMatch[1];
        jobs[currentJob] ??= { steps: [], commands: [] };
        continue;
      }
    }

    if (currentJob && indent > jobIndent) {
      const runMatch = /^(?:-\s*)?run\s*:\s*(.*)$/.exec(trimmed);
      if (!runMatch) continue;
      const rest = runMatch[1].trim();
      let cmd = '';
      if (rest && !['|', '|-', '|+', '>', '>-', '>+'].includes(rest)) {
        cmd = rest.replace(/^['"]|['"]$/g, '');
      } else {
        const block = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const nextLine = lines[j];
          if (!nextLine.trim()) continue;
          const nextIndent = nextLine.search(/\S/);
          if (nextIndent <= indent) break;
          block.push(nextLine.trim());
          i = j;
        }
        cmd = block.join('\n');
      }
      if (cmd) {
        jobs[currentJob].steps.push({ run: cmd });
        jobs[currentJob].commands.push(cmd);
      }
    }
  }

  return { jobs, raw: yamlText };
}

export function resolveRepoRoot(dir) {
  const abs = path.resolve(dir);
  const top = readGitOutput(abs, ['rev-parse', '--show-toplevel'])?.trim();
  return top ? path.resolve(top) : abs;
}

function worktreeDigest(cwd) {
  // HEAD 外还要区分暂存、未暂存与新文件。只对变化的文件读取内容。
  const staged = readGitOutput(cwd, ['diff', '--cached', '--raw', '--no-abbrev', '-z', 'HEAD']);
  const changed = readGitOutput(cwd, ['ls-files', '--modified', '--others', '--exclude-standard', '-z']);
  if (staged === null || changed === null) return null;
  const hash = createHash('sha256').update(staged);
  for (const rel of changed.split('\0').filter(Boolean).sort()) {
    const file = path.join(cwd, rel);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    hash.update(JSON.stringify([rel, stat?.mode, stat?.size]));
    if (!stat) continue;
    if (stat.isSymbolicLink()) hash.update(readlinkSync(file));
    else if (stat.isFile()) {
      const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      try {
        const buffer = Buffer.allocUnsafe(Math.min(stat.size || 1, 65536));
        let size;
        while ((size = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, size));
      } finally {
        closeSync(fd);
      }
    } else return null;
  }
  return hash.digest('hex');
}

function planSnapshot(cwd, manifestPath) {
  const raw = readSafeUtf8File(path.join(cwd, GATE_PLAN_PATH));
  const manifest = readSafeUtf8File(path.join(cwd, manifestPath));
  if (!raw || !manifest) return {};
  try {
    return {
      gatePlan: JSON.parse(raw),
      planDigest: createHash('sha256').update(manifest).update('\0').update(raw).digest('hex'),
      worktreeDigest: worktreeDigest(cwd),
    };
  } catch {
    return {};
  }
}

function workflowEvents(raw) {
  try {
    const on = parseYaml(raw, { maxAliasCount: 0, logLevel: 'error' })?.on;
    return typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
  } catch {
    return [];
  }
}

export function collectRepoSnapshot(repoDir, { commitSha, manifestPath = DEFAULT_MANIFEST_PATH } = {}) {
  const cwd = resolveRepoRoot(repoDir);
  let files;
  const gitList = readGitOutput(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (gitList !== null) {
    files = gitList
      .split('\0')
      .filter(Boolean)
      .filter(rel => {
        try {
          return statSync(path.join(cwd, rel)).isFile();
        } catch {
          return false;
        }
      });
  } else {
    files = walkFilesFallback(cwd);
  }
  const fileSet = new Set(files);

  const packageScripts = {};
  if (fileSet.has('package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
      if (pkg?.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
        for (const [name, cmd] of Object.entries(pkg.scripts)) {
          if (typeof cmd === 'string') packageScripts[name] = cmd;
        }
      }
    } catch {
      // Malformed package.json leaves packageScripts empty; compliance checks report anchors accurately.
    }
  }

  const workflows = {};
  for (const rel of fileSet) {
    if (!WORKFLOW_FILE_RE.test(rel)) continue;
    try {
      const raw = readFileSync(path.join(cwd, rel), 'utf8');
      workflows[rel] = parseWorkflowSummary(raw);
      if (fileSet.has(GATE_PLAN_PATH)) workflows[rel].events = workflowEvents(raw);
    } catch {
      workflows[rel] = { jobs: {}, raw: '' };
    }
  }

  let resolvedSha = commitSha;
  if (resolvedSha === undefined) {
    const head = readGitOutput(cwd, ['rev-parse', 'HEAD'])?.trim();
    if (head && SHA40_RE.test(head)) resolvedSha = head;
  }

  return {
    files: [...fileSet].sort(),
    ...(fileSet.has(GATE_PLAN_PATH) && planSnapshot(cwd, manifestPath)),
    packageScripts,
    workflows,
    ...(resolvedSha !== undefined && { commitSha: resolvedSha }),
  };
}

function serializeGate(gate) {
  const out = { id: gate.id };
  if (Array.isArray(gate.fulfillsSlots)) {
    if (gate.fulfillsSlots.length === 1) out.slot = gate.fulfillsSlots[0];
    else if (gate.fulfillsSlots.length > 1) out.slots = [...gate.fulfillsSlots];
  } else if (gate.slot !== undefined) {
    out.slot = gate.slot;
  } else if (Array.isArray(gate.slots) && gate.slots.length > 0) {
    out.slots = [...gate.slots];
  }
  out.pillar = gate.pillar;
  out.timings = [...gate.timings];
  if (gate.tier !== undefined) out.tier = gate.tier;
  if (gate.kind !== undefined) out.kind = gate.kind;
  if (gate.custom !== undefined) out.custom = gate.custom;
  if (gate.command !== undefined) out.command = gate.command;
  if (gate.script !== undefined) out.script = gate.script;
  if (gate.anchor !== undefined) out.anchor = gate.anchor;
  if (Array.isArray(gate.anchors) && gate.anchors.length > 0) out.anchors = [...gate.anchors];
  if (gate.workflow !== undefined) out.workflow = gate.workflow;
  if (gate.job !== undefined) out.job = gate.job;
  if (Array.isArray(gate.testFiles) && gate.testFiles.length > 0) out.testFiles = [...gate.testFiles];
  if (gate.description !== undefined) out.description = gate.description;
  return out;
}

function serializeOrchestrator(orch) {
  const out = { id: orch.id, timings: [...orch.timings] };
  if (orch.script !== undefined) out.script = orch.script;
  if (orch.anchor !== undefined) out.anchor = orch.anchor;
  if (orch.workflow !== undefined) out.workflow = orch.workflow;
  if (orch.job !== undefined) out.job = orch.job;
  if (orch.command !== undefined) out.command = orch.command;
  if (Array.isArray(orch.gates) && orch.gates.length > 0) out.gates = [...orch.gates];
  if (orch.description !== undefined) out.description = orch.description;
  return out;
}

function serializeCiBinding(ci) {
  const out = {
    id: ci.id,
    workflow: ci.workflow,
    job: ci.job,
    timings: [...ci.timings],
    gates: [...ci.gates],
    required: ci.required ?? true,
  };
  if (ci.reportPath !== undefined) out.reportPath = ci.reportPath;
  return out;
}

function serializeWaiver(waiver) {
  const out = {
    id: waiver.id,
    ...(waiver.repository !== undefined && { repository: waiver.repository }),
    gateId: waiver.gateId,
    ...(waiver.rule !== undefined && { rule: waiver.rule }),
    reason: waiver.reason,
    expiresAt: waiver.expiresAt,
    ...(waiver.approvedBy !== undefined && { approvedBy: waiver.approvedBy }),
    ...(waiver.approvedAt !== undefined && { approvedAt: waiver.approvedAt }),
    ...(waiver.signature !== undefined && { signature: waiver.signature }),
  };
  return out;
}

/** 将已校验的领域 Manifest 对象序列化回严格符合 GATE_KEYS/MANIFEST_KEYS 契约的纯 JSON 对象。 */
export function serializeCodeGovernanceManifest(parsed) {
  return {
    schemaVersion: parsed.schemaVersion ?? SCHEMA_VERSION,
    template: parsed.template,
    traits: [...(parsed.traits ?? [])],
    tier: parsed.tier,
    entrypoints: [...(parsed.entrypoints ?? [])],
    watchGlobs: [...(parsed.watchGlobs ?? [])],
    protectedPaths: [...(parsed.protectedPaths ?? [])],
    orchestrators: (parsed.orchestrators ?? []).map(serializeOrchestrator),
    gates: (parsed.gates ?? []).map(serializeGate),
    extraGates: (parsed.extraGates ?? []).map(serializeGate),
    ciBindings: (parsed.ciBindings ?? []).map(serializeCiBinding),
    waivers: (parsed.waivers ?? []).map(serializeWaiver),
  };
}

function readRawManifest(cwd, manifestPath = DEFAULT_MANIFEST_PATH) {
  const abs = path.resolve(cwd, manifestPath);
  if (!existsSync(abs)) return { status: 'absent', path: abs, raw: null, manifest: null };
  const raw = readFileSync(abs, 'utf8');
  if (CONFLICT_MARKER_RE.test(raw)) {
    return { status: 'conflicted', path: abs, raw, manifest: null };
  }
  try {
    return { status: 'valid', path: abs, raw, manifest: parseCodeGovernanceManifest(raw) };
  } catch (error) {
    return { status: 'corrupted', path: abs, raw, manifest: null, error: error.message };
  }
}

function atomicWriteJson(targetPath, object) {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(object, null, 2) + '\n', 'utf8');
    renameSync(temp, targetPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

function readLocalGateReport(cwd, reportPath) {
  const explicit = reportPath !== undefined;
  const resolved = path.resolve(cwd, reportPath ?? DEFAULT_GATE_REPORT_PATH);
  if (!existsSync(resolved)) {
    if (explicit) throw new Error(`未找到门禁报告文件：${resolved}`);
    return { exists: false, path: resolved, report: null, parseError: null };
  }
  const raw = readFileSync(resolved, 'utf8');
  try {
    return { exists: true, path: resolved, report: JSON.parse(raw), parseError: null };
  } catch (error) {
    // 损坏或非 JSON 报告保留原文交由 verifyGovernanceCompliance 返回结构化 invalid-gate-report
    return { exists: true, path: resolved, report: raw, parseError: error.message };
  }
}

function extractAnchorFromScript(command, fileSet) {
  if (typeof command !== 'string') return undefined;
  for (const token of command.split(/\s+/)) {
    const clean = token.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
    if (clean && fileSet.has(clean)) return clean;
  }
  return undefined;
}

function pickScriptForSlot(slotId, packageScripts) {
  const patterns = SLOT_SCRIPT_PATTERNS[slotId] ?? [];
  const entries = Object.entries(packageScripts).filter(([name]) => !FIX_SCRIPT_RE.test(name));
  // First pass: script name match
  for (const pat of patterns) {
    const hit = entries.find(([name]) => pat.test(name));
    if (hit) return hit[0];
  }
  // Second pass: command text match
  if (patterns[1]) {
    const hit = entries.find(([, cmd]) => patterns[1].test(cmd));
    if (hit) return hit[0];
  }
  return null;
}

function scriptRunCommand(scriptName) {
  return scriptName === 'test' ? 'npm test' : `npm run ${scriptName}`;
}

function guessTestFilesForGate(gateId, scriptName, anchor, fileSet) {
  const candidates = [];
  const baseName = anchor ? path.basename(anchor, path.extname(anchor)) : null;
  for (const file of fileSet) {
    if (!/(?:^|\/)(?:test|tests|__tests__)\/|(?:\.(?:test|spec)\.[a-z]+)$/i.test(file)) continue;
    if (baseName && file.includes(baseName)) candidates.push(file);
    else if (file.includes(gateId) || (scriptName && file.includes(scriptName.replace(/:/g, '-')))) candidates.push(file);
  }
  if (candidates.length > 0) return [...new Set(candidates)].sort();
  // Fallback to any existing test file if available
  const anyTest = [...fileSet].filter(f => /(?:^|\/)test\/.+\.(?:test|spec)\.[a-z]+$/i.test(f)).sort();
  return anyTest.length > 0 ? [anyTest[0]] : [];
}

/**
 * 仓库适配规划（只读）：根据控制端绑定与静态快照推断候选 docs/code-governance.json 草稿与缺口。
 */
export function planAdaptCodeGovernance({
  cwd,
  binding = null,
  repository,
  template,
  traits,
  tier,
  manifestPath,
  commitSha,
} = {}) {
  const snapshot = collectRepoSnapshot(cwd, { commitSha });
  const fileSet = new Set(snapshot.files);
  const effectiveTemplate = template ?? binding?.template ?? (fileSet.has('package.json') ? 'node-js-ts@1' : 'generic-repo@1');
  const effectiveTraits = traits ?? binding?.traits ?? [];
  const effectiveTier = tier ?? binding?.tier ?? 'observe';
  const effectiveManifestPath = manifestPath ?? binding?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const spec = resolveGovernanceTemplate(effectiveTemplate, effectiveTraits);

  // Map required slots -> package.json scripts
  const slotsByScript = new Map();
  const missingSlots = [];
  for (const slotId of spec.requiredSlotIds) {
    const scriptName = pickScriptForSlot(slotId, snapshot.packageScripts);
    if (!scriptName) {
      missingSlots.push(slotId);
      continue;
    }
    const list = slotsByScript.get(scriptName) ?? [];
    list.push(slotId);
    slotsByScript.set(scriptName, list);
  }

  const gates = [];
  const usedScripts = new Set();
  for (const [scriptName, slotIds] of [...slotsByScript.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    usedScripts.add(scriptName);
    const primarySlot = spec.slots[slotIds[0]];
    const anchor = extractAnchorFromScript(snapshot.packageScripts[scriptName], fileSet);
    const gateId = slotIds.length === 1 ? slotIds[0] : scriptName.replace(/[^A-Za-z0-9._:@/-]/g, '-');
    const timings = [...new Set(slotIds.flatMap(id => spec.slots[id]?.timings ?? ['local-ci', 'pr-ci']))];
    gates.push({
      id: gateId,
      ...(slotIds.length === 1 ? { slot: slotIds[0] } : { slots: [...slotIds].sort() }),
      pillar: primarySlot?.pillar ?? 'test',
      timings,
      kind: 'template-slot',
      custom: false,
      command: scriptRunCommand(scriptName),
      script: scriptName,
      ...(anchor && { anchor }),
      description: `适配模板槽位 ${slotIds.join(', ')}（脚本 ${scriptName}）`,
    });
  }

  // Register remaining gate-like package.json scripts as extraGates so sentinel won't trip
  const extraGates = [];
  const existingGateIds = new Set(gates.map(g => g.id));
  for (const [scriptName, cmd] of Object.entries(snapshot.packageScripts).sort((a, b) => a[0].localeCompare(b[0]))) {
    if (usedScripts.has(scriptName) || FIX_SCRIPT_RE.test(scriptName)) continue;
    if (!GATE_SCRIPT_RE.test(scriptName)) continue;
    const gateId = existingGateIds.has(scriptName) ? `extra-${scriptName}` : scriptName;
    existingGateIds.add(gateId);
    const anchor = extractAnchorFromScript(cmd, fileSet);
    const testFiles = guessTestFilesForGate(gateId, scriptName, anchor, fileSet);
    extraGates.push({
      id: gateId,
      pillar: /arch/i.test(scriptName) ? 'architecture' : /type/i.test(scriptName) ? 'typecheck' : /lint|hygiene/i.test(scriptName) ? 'lint' : 'test',
      timings: ['local-ci', 'pr-ci'],
      kind: 'custom',
      custom: true,
      command: scriptRunCommand(scriptName),
      script: scriptName,
      ...(anchor && { anchor }),
      ...(testFiles.length > 0 && { testFiles }),
      description: `仓内检查脚本 ${scriptName}`,
    });
  }

  const allGates = [...gates, ...extraGates];
  const gateIdByScript = new Map(allGates.filter(g => g.script).map(g => [g.script, g.id]));

  // Infer CI bindings from .github/workflows/*.yml
  const ciBindings = [];
  for (const [wfPath, wfSummary] of Object.entries(snapshot.workflows).sort((a, b) => a[0].localeCompare(b[0]))) {
    const jobEntries = Object.entries(wfSummary.jobs ?? {});
    for (const [jobName, job] of jobEntries) {
      const matchedGateIds = new Set();
      for (const cmd of job.commands ?? []) {
        for (const [scriptName, gateId] of gateIdByScript.entries()) {
          const runPat = scriptName === 'test'
            ? /\b(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+test)\b/
            : new RegExp(`\\b(?:npm|pnpm|yarn|bun)\\s+run\\s+${scriptName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
          if (runPat.test(cmd)) matchedGateIds.add(gateId);
        }
      }
      if (matchedGateIds.size > 0) {
        ciBindings.push({
          id: `${wfPath}#${jobName}`,
          workflow: wfPath,
          job: jobName,
          timings: ['pr-ci'],
          gates: [...matchedGateIds].sort(),
          reportPath: DEFAULT_GATE_REPORT_PATH,
          required: true,
        });
      }
    }
  }

  const entrypoints = ['package.json', 'README.md'].filter(f => fileSet.has(f));
  const protectedPaths = [...new Set([
    ...(binding?.protectedPaths ?? []),
    effectiveManifestPath,
  ])].sort();

  const proposedManifest = {
    schemaVersion: SCHEMA_VERSION,
    template: spec.id,
    traits: [...spec.traits],
    tier: effectiveTier,
    entrypoints,
    watchGlobs: [],
    protectedPaths,
    orchestrators: [],
    gates: gates.sort((a, b) => a.id.localeCompare(b.id)),
    extraGates: extraGates.sort((a, b) => a.id.localeCompare(b.id)),
    ciBindings: ciBindings.sort((a, b) => a.id.localeCompare(b.id)),
    waivers: [],
  };

  return {
    repository: repository ?? binding?.repository ?? null,
    binding: binding ?? null,
    template: spec.id,
    traits: [...spec.traits],
    tier: effectiveTier,
    manifestPath: effectiveManifestPath,
    missingSlots,
    proposedManifest,
    snapshotSummary: {
      commitSha: snapshot.commitSha ?? null,
      fileCount: snapshot.files.length,
      scriptCount: Object.keys(snapshot.packageScripts).length,
      workflowCount: Object.keys(snapshot.workflows).length,
    },
  };
}

function resolveBindingAndWaivers({ store, repository, binding, approvedWaivers }) {
  const effectiveBinding = binding ?? (store && repository ? store.codeGovernanceBinding(repository) : null);
  if (!effectiveBinding) {
    throw new Error(`仓库 ${repository ?? '<unknown>'} 尚未在控制端绑定代码治理策略，请先运行 code-governance bind`);
  }
  const effectiveApprovedWaivers = approvedWaivers ?? (store && repository ? store.approvedCodeGovernanceWaivers(repository) : []);
  return { binding: effectiveBinding, approvedWaivers: effectiveApprovedWaivers };
}

/**
 * 检验并写入 docs/code-governance.json（支持旧清单含冲突标记或损坏时覆写）。
 */
export function applyCodeGovernanceManifest({
  cwd,
  store,
  repository,
  draft,
  binding,
  approvedWaivers,
  now = new Date().toISOString(),
} = {}) {
  const rootDir = resolveRepoRoot(cwd);
  const resolved = resolveBindingAndWaivers({ store, repository, binding, approvedWaivers });
  const manifestPath = resolved.binding.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const absPath = path.resolve(rootDir, manifestPath);
  const previous = existsSync(absPath) ? readFileSync(absPath, 'utf8') : null;

  const validation = validateManifestUpdate({
    previous,
    next: draft,
    binding: resolved.binding,
    approvedWaivers: resolved.approvedWaivers,
    now,
  });

  if (!validation.ok) {
    return {
      ok: false,
      written: false,
      manifestPath,
      previousStatus: validation.previousStatus,
      violations: validation.violations,
      waived: validation.waived,
    };
  }

  if (validation.manifest.entrypoints.includes(GATE_PLAN_PATH)) {
    const raw = readSafeUtf8File(path.join(rootDir, GATE_PLAN_PATH));
    buildGatePlans(validation.manifest, raw && JSON.parse(raw));
  }
  const serialized = serializeCodeGovernanceManifest(validation.manifest);
  atomicWriteJson(absPath, serialized);
  return {
    ok: true,
    written: true,
    manifestPath,
    previousStatus: validation.previousStatus,
    manifest: serialized,
    waived: validation.waived,
  };
}

/**
 * 初始化 docs/code-governance.json：基于 plan-adapt 生成草稿并经 validateManifestUpdate 落盘。
 */
export function initCodeGovernanceManifest({
  cwd,
  store,
  repository,
  binding,
  approvedWaivers,
  template,
  traits,
  tier,
  force = false,
  now = new Date().toISOString(),
} = {}) {
  const rootDir = resolveRepoRoot(cwd);
  const resolved = resolveBindingAndWaivers({ store, repository, binding, approvedWaivers });
  const manifestPath = resolved.binding.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const current = readRawManifest(rootDir, manifestPath);
  if (current.status === 'valid' && !force) {
    return {
      ok: false,
      written: false,
      manifestPath,
      previousStatus: current.status,
      reason: 'manifest-exists',
      violations: [{
        code: 'manifest-exists',
        message: `${manifestPath} 已存在；如需覆写请传 --force 或使用 xieshu governance apply-manifest`,
      }],
    };
  }
  const plan = planAdaptCodeGovernance({
    cwd,
    binding: resolved.binding,
    repository: resolved.binding.repository,
    template: template ?? resolved.binding.template,
    traits: traits ?? resolved.binding.traits,
    tier: tier ?? resolved.binding.tier,
    manifestPath,
  });
  const result = applyCodeGovernanceManifest({
    cwd,
    binding: resolved.binding,
    approvedWaivers: resolved.approvedWaivers,
    draft: plan.proposedManifest,
    now,
  });
  return { ...result, missingSlots: plan.missingSlots };
}

/**
 * 登记、更新或移除单条门禁（操作本分支 docs/code-governance.json，不修改控制端绑定）。
 */
export function mutateCodeGovernanceGate({
  cwd,
  store,
  repository,
  action,
  gateId,
  gateInput,
  extra = false,
  binding,
  approvedWaivers,
  now = new Date().toISOString(),
} = {}) {
  if (!['register', 'update', 'remove'].includes(action)) {
    throw new Error(`不支持的 gate 操作：${String(action)}`);
  }
  const rootDir = resolveRepoRoot(cwd);
  const resolved = resolveBindingAndWaivers({ store, repository, binding, approvedWaivers });
  const manifestPath = resolved.binding.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const current = readRawManifest(rootDir, manifestPath);
  if (current.status !== 'valid' || !current.manifest) {
    throw new Error(`${manifestPath} 状态为 ${current.status}，请先运行 init 或 apply-manifest 修复清单`);
  }
  const next = serializeCodeGovernanceManifest(current.manifest);

  if (action === 'register') {
    if (!gateInput || typeof gateInput !== 'object' || Array.isArray(gateInput)) {
      throw new Error('gate register 需要门禁 JSON 对象');
    }
    const id = typeof gateInput.id === 'string' ? gateInput.id.trim() : '';
    if (!id) throw new Error('gate register 缺少 gate.id');
    if ([...next.gates, ...next.extraGates].some(g => g.id === id)) {
      throw new Error(`门禁 "${id}" 已在清单中登记`);
    }
    if (extra) next.extraGates.push(gateInput);
    else next.gates.push(gateInput);
  } else if (action === 'update') {
    if (!gateId) throw new Error('gate update 缺少门禁 ID');
    if (!gateInput || typeof gateInput !== 'object' || Array.isArray(gateInput)) {
      throw new Error('gate update 需要补丁 JSON 对象');
    }
    let updated = false;
    for (const bucket of [next.gates, next.extraGates]) {
      const idx = bucket.findIndex(g => g.id === gateId);
      if (idx !== -1) {
        bucket[idx] = { ...bucket[idx], ...gateInput, id: gateId };
        updated = true;
        break;
      }
    }
    if (!updated) throw new Error(`清单中未找到门禁 "${gateId}"`);
  } else if (action === 'remove') {
    if (!gateId) throw new Error('gate remove 缺少门禁 ID');
    const beforeCount = next.gates.length + next.extraGates.length;
    next.gates = next.gates.filter(g => g.id !== gateId);
    next.extraGates = next.extraGates.filter(g => g.id !== gateId);
    if (next.gates.length + next.extraGates.length === beforeCount) {
      throw new Error(`清单中未找到门禁 "${gateId}"`);
    }
  }

  return applyCodeGovernanceManifest({
    cwd,
    binding: resolved.binding,
    approvedWaivers: resolved.approvedWaivers,
    draft: next,
    now,
  });
}

/**
 * 将控制端当前有效已批准的豁免同步写入本分支 docs/code-governance.json（仍经 validateManifestUpdate 校验）。
 */
export function syncCodeGovernanceWaivers({
  cwd,
  store,
  repository,
  binding,
  approvedWaivers,
  now = new Date().toISOString(),
} = {}) {
  const rootDir = resolveRepoRoot(cwd);
  const resolved = resolveBindingAndWaivers({ store, repository, binding, approvedWaivers });
  const manifestPath = resolved.binding.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const current = readRawManifest(rootDir, manifestPath);
  if (current.status !== 'valid' || !current.manifest) {
    throw new Error(`${manifestPath} 状态为 ${current.status}，请先运行 init 或 apply-manifest`);
  }
  const nowMs = Date.parse(now);
  const validApproved = resolved.approvedWaivers.filter(w => Date.parse(w.expiresAt) > nowMs);
  const next = serializeCodeGovernanceManifest(current.manifest);
  next.waivers = validApproved.map(serializeWaiver);
  return applyCodeGovernanceManifest({
    cwd,
    binding: resolved.binding,
    approvedWaivers: resolved.approvedWaivers,
    draft: next,
    now,
  });
}

function summarizeOutputTail(stdout, stderr, maxChars = 600) {
  const combined = [stderr?.trim(), stdout?.trim()].filter(Boolean).join('\n').trim();
  if (!combined) return '门禁命令返回非零退出码';
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

/**
 * 从已登记的编排器和执行计划计算指定时机应执行的门禁，不触发项目命令。
 */
export function planCodeGovernanceGates({ cwd, manifestPath = DEFAULT_MANIFEST_PATH, timing = 'local-ci' }) {
  const root = resolveRepoRoot(cwd);
  const { manifest } = readRawManifest(root, manifestPath);
  if (!manifest?.entrypoints.includes(GATE_PLAN_PATH)) throw new Error('清单尚未登记 ' + GATE_PLAN_PATH);
  const snapshot = collectRepoSnapshot(root, { manifestPath });
  const plans = buildGatePlans(manifest, snapshot.gatePlan, snapshot.workflows);
  if (!Object.hasOwn(plans, timing)) throw new Error('无效执行时机 ' + timing);
  return { ...plans[timing], commitSha: snapshot.commitSha, planDigest: snapshot.planDigest };
}

export function projectGatePlans(cwd, manifest, snapshot, repository, ciReport) {
  if (!manifest?.entrypoints.includes(GATE_PLAN_PATH)) return null;
  try {
    const plans = buildGatePlans(manifest, snapshot.gatePlan, snapshot.workflows);
    const local = readSafeUtf8File(path.join(cwd, DEFAULT_GATE_REPORT_PATH));
    let localReport;
    try { if (local) localReport = parseGateReport(local); } catch { /* 不采信损坏回执 */ }
    return Object.values(plans).map(plan => {
      const report = plan.timing === 'local-ci' ? localReport
        : ciReport?.execution?.timing === plan.timing ? ciReport : null;
      const assessed = assessGatePlan(plan, report, { ...snapshot, repository });
      return { ...assessed, hasReceipt: Boolean(report), attempt: report?.execution?.attempt, generatedAt: report?.generatedAt };
    });
  } catch (error) {
    return { error: error.message };
  }
}

function runPlannedGates({ rootDir, manifest, manifestPath, repository, outputPath, timeoutMs, env, resolvedSha }) {
  const before = collectRepoSnapshot(rootDir, { manifestPath });
  const plan = buildGatePlans(manifest, before.gatePlan, before.workflows)['local-ci'];
  if (!before.worktreeDigest) throw new Error('无法固定本机工作树摘要');
  const runId = randomUUID();
  const temp = mkdtempSync(path.join(tmpdir(), 'xieshu-gates-'));
  const file = path.join(temp, 'gate-report.json');
  const absOut = path.resolve(rootDir, outputPath);
  try {
    // 先清除上一轮的通过结论。即使入口中断、超时或不产出报告，也只会看到本轮缺证。
    atomicWriteJson(absOut, { schemaVersion: 1, mode: 'local', repository, commitSha: resolvedSha, gates: [],
      execution: { version: 1, timing: 'local-ci', runId, attempt: 1, testedSha: resolvedSha,
        planDigest: before.planDigest, worktreeDigest: before.worktreeDigest } });
    const limit = timeoutMs ?? 900_000;
    const grouped = process.platform === 'linux' && existsSync('/usr/bin/timeout');
    const args = grouped ? ['--kill-after=5s', String(limit / 1000), '/bin/sh', '-c', plan.command] : ['-c', plan.command];
    const run = spawnSync(grouped ? '/usr/bin/timeout' : '/bin/sh', args, {
      cwd: rootDir, timeout: grouped ? limit + 10_000 : limit, stdio: ['ignore', 2, 2],
      env: { ...env, XIESHU_GATE_REPORT: file, XIESHU_GATE_RUN_ID: runId,
        XIESHU_REPOSITORY: repository, XIESHU_WORKTREE_DIGEST: before.worktreeDigest },
    });
    if (run.error) throw run.error;
    const raw = readSafeUtf8File(file);
    if (!raw) throw new Error(`${plan.command} 缺少本轮逐项回执（exit=${run.status}）`);
    const report = parseGateReport(raw);
    const after = planSnapshot(rootDir, manifestPath);
    if (before.worktreeDigest !== after.worktreeDigest || before.planDigest !== after.planDigest
        || readGitOutput(rootDir, ['rev-parse', 'HEAD'])?.trim() !== resolvedSha) {
      throw new Error('执行期间工作树、提交或计划发生变化，请按新输入重跑');
    }
    const assessment = assessGatePlan(plan, report, { ...before, repository, commitSha: resolvedSha, runId, attempt: 1 });
    if (report.execution?.runId !== runId || (run.status !== 0 && assessment.ok)) {
      throw new Error('总入口退出状态或运行标识与回执不一致');
    }
    if (readLocalGateReport(rootDir, outputPath).report?.execution?.runId !== runId) {
      throw new Error('已有新一轮执行，旧回执不能覆盖');
    }
    atomicWriteJson(absOut, report);
    return { ok: assessment.ok && run.status === 0, tier: manifest.tier, mode: 'local',
      reportPath: absOut, report, problems: assessment.problems };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function runCodeGovernanceGates({
  cwd,
  manifestPath = DEFAULT_MANIFEST_PATH,
  repository,
  timings,
  gateIds,
  mode = 'local',
  outputPath = DEFAULT_GATE_REPORT_PATH,
  commitSha,
  timeoutMs,
  env = process.env,
} = {}) {
  const rootDir = resolveRepoRoot(cwd);
  const current = readRawManifest(rootDir, manifestPath);
  if (current.status !== 'valid' || !current.manifest) {
    throw new Error(`无法读取有效治理清单 ${manifestPath}（状态：${current.status}）`);
  }
  const manifest = current.manifest;
  const resolvedSha = commitSha ?? readGitOutput(rootDir, ['rev-parse', 'HEAD'])?.trim();
  if (!resolvedSha || !SHA40_RE.test(resolvedSha)) {
    throw new Error('无法解析当前 Git 提交的 40 位 commitSha，请确认工作树已有提交或显式传入 commitSha');
  }

  if (manifest.entrypoints.includes(GATE_PLAN_PATH)) {
    if (mode !== 'local' || timings?.some(t => t !== 'local-ci') || gateIds?.length) {
      throw new Error('计划仓库只通过 run-gates 运行本机总入口。单项诊断请用项目命令，云端请按事件验真');
    }
    return runPlannedGates({ rootDir, manifest, manifestPath, repository, outputPath, timeoutMs, env, resolvedSha });
  }

  const timingFilter = Array.isArray(timings) && timings.length > 0 ? new Set(timings) : null;
  const idFilter = Array.isArray(gateIds) && gateIds.length > 0 ? new Set(gateIds) : null;
  const allGates = [...manifest.gates, ...manifest.extraGates];
  const selected = allGates.filter(gate => {
    if (idFilter && !idFilter.has(gate.id)) return false;
    if (timingFilter && !gate.timings.some(t => timingFilter.has(t))) return false;
    return true;
  });

  const results = [];
  for (const gate of selected) {
    const cmd = gate.command ?? (gate.script ? scriptRunCommand(gate.script) : null);
    if (!cmd) {
      results.push({
        id: gate.id,
        status: 'skipped',
        durationMs: 0,
        violations: [],
        skipped: true,
        skipReason: 'no-local-command',
        ...(gate.anchor && { anchor: gate.anchor }),
      });
      continue;
    }
    const start = performance.now();
    const run = spawnSync('/bin/sh', ['-c', cmd], {
      cwd: rootDir,
      env,
      encoding: 'utf8',
      timeout: timeoutMs ?? 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const durationMs = Math.max(0, Math.round(performance.now() - start));
    if (run.error) {
      results.push({
        id: gate.id,
        status: 'error',
        durationMs,
        violations: [{ code: 'execution-error', message: run.error.message }],
        skipped: false,
        command: cmd,
        ...(gate.script && { script: gate.script }),
        ...(gate.anchor && { anchor: gate.anchor }),
      });
    } else if (run.status === 0) {
      results.push({
        id: gate.id,
        status: 'pass',
        durationMs,
        violations: [],
        skipped: false,
        command: cmd,
        ...(gate.script && { script: gate.script }),
        ...(gate.anchor && { anchor: gate.anchor }),
      });
    } else {
      results.push({
        id: gate.id,
        status: 'fail',
        durationMs,
        violations: [{
          code: 'exit-nonzero',
          message: `exit=${run.status ?? 'signal'}: ${summarizeOutputTail(run.stdout, run.stderr)}`,
        }],
        skipped: false,
        command: cmd,
        ...(gate.script && { script: gate.script }),
        ...(gate.anchor && { anchor: gate.anchor }),
      });
    }
  }

  const rawReport = {
    schemaVersion: SCHEMA_VERSION,
    commitSha: resolvedSha,
    ...(repository && { repository }),
    generatedAt: new Date().toISOString(),
    mode,
    gates: results,
  };
  const parsedReport = parseGateReport(rawReport);
  const absOut = path.resolve(rootDir, outputPath);
  atomicWriteJson(absOut, rawReport);

  const hasFailures = results.some(r => r.status === 'fail' || r.status === 'error');
  const ok = !hasFailures || manifest.tier === 'observe';
  return {
    ok,
    tier: manifest.tier,
    mode,
    reportPath: absOut,
    report: parsedReport,
  };
}

/**
 * 执行完整合规验真（复用 src/domain/code-governance.mjs#verifyGovernanceCompliance）。
 */
export function verifyCodeGovernance({
  cwd,
  store,
  repository,
  mode = 'local',
  reportPath,
  qualityReportPath,
  ciTiming,
  expectedExecution,
  binding,
  approvedWaivers,
  now = new Date().toISOString(),
} = {}) {
  const rootDir = resolveRepoRoot(cwd);
  const resolved = resolveBindingAndWaivers({ store, repository, binding, approvedWaivers });
  const manifestPath = resolved.binding.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const repoSnapshot = collectRepoSnapshot(rootDir, { manifestPath });
  const current = readRawManifest(rootDir, manifestPath);
  const reportInfo = readLocalGateReport(rootDir, reportPath);
  if (qualityReportPath) {
    reportInfo.report = joinGateReports(parseGateReport(reportInfo.report),
      parseGateReport(readLocalGateReport(rootDir, qualityReportPath).report));
  }
  const result = verifyGovernanceCompliance({
    binding: resolved.binding,
    approvedWaivers: resolved.approvedWaivers,
    manifest: current.raw,
    repoSnapshot,
    report: reportInfo.report,
    ciTiming, expectedExecution,
    mode,
    now,
  });
  return {
    ...result,
    repository: resolved.binding.repository,
    manifestPath,
    manifestStatus: current.status,
    reportPath: reportInfo.exists ? reportInfo.path : null,
    commitSha: repoSnapshot.commitSha ?? null,
  };
}

/**
 * 仓内只读巡检：汇总控制端绑定、豁免台账、静态快照与当前合规结果。
 */
export function inspectCodeGovernance({
  cwd,
  store,
  repository,
  reportPath,
  now = new Date().toISOString(),
} = {}) {
  const rootDir = resolveRepoRoot(cwd);
  const binding = store && repository ? store.codeGovernanceBinding(repository) : null;
  const waivers = store && repository ? store.codeGovernanceWaivers(repository) : [];
  const approvedWaivers = store && repository ? store.approvedCodeGovernanceWaivers(repository) : [];
  const manifestPath = binding?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const snapshot = collectRepoSnapshot(rootDir, { manifestPath });
  const manifestInfo = readRawManifest(rootDir, manifestPath);
  const reportInfo = readLocalGateReport(rootDir, reportPath);

  let compliance = null;
  if (binding) {
    compliance = verifyGovernanceCompliance({
      binding,
      approvedWaivers,
      manifest: manifestInfo.raw,
      repoSnapshot: snapshot,
      report: reportInfo.report,
      mode: 'local',
      now,
    });
  }

  return {
    repository: binding?.repository ?? repository ?? null,
    cwd: path.resolve(cwd),
    commitSha: snapshot.commitSha ?? null,
    binding,
    waivers,
    manifestPath,
    manifestStatus: manifestInfo.status,
    manifest: manifestInfo.manifest ? serializeCodeGovernanceManifest(manifestInfo.manifest) : null,
    ...(manifestInfo.error && { manifestError: manifestInfo.error }),
    localReport: reportInfo.exists
      ? {
          path: reportInfo.path,
          commitSha: typeof reportInfo.report === 'object' && reportInfo.report !== null ? (reportInfo.report.commitSha ?? null) : null,
          ...(reportInfo.parseError && { parseError: reportInfo.parseError }),
        }
      : null,
    snapshotSummary: {
      fileCount: snapshot.files.length,
      scripts: Object.keys(snapshot.packageScripts).sort(),
      workflows: Object.keys(snapshot.workflows).sort(),
    },
    compliance,
  };
}

/**
 * 多仓代码治理矩阵聚合（只读）。
 */
export function codeGovernanceMatrix(store, { repository, permitsRepository } = {}) {
  const projects = store.projects().filter(project => project.state !== 'removed');
  const filterKey = repository ? repositoryKey(repository) : null;
  const rows = [];

  for (const project of projects) {
    const repo = project.profile.repository;
    const key = repositoryKey(repo);
    if (filterKey && key !== filterKey) continue;
    if (permitsRepository && !permitsRepository(key)) continue;

    const binding = store.codeGovernanceBinding(repo);
    const waivers = store.codeGovernanceWaivers(repo);
    const counts = { pending: 0, approved: 0, rejected: 0, revoked: 0 };
    for (const w of waivers) {
      if (Object.hasOwn(counts, w.status)) counts[w.status] += 1;
    }

    const codeDim = !binding
      ? { status: 'missing', reason: '尚未绑定代码治理模板与档位' }
      : binding.tier === 'observe'
        ? { status: 'observing', tier: 'observe', reason: `已绑定 ${binding.template}（observe 档）` }
        : { status: 'pending-verification', tier: binding.tier, reason: `已绑定 ${binding.template}（${binding.tier} 档），待仓内与 CI 实证` };

    const takeover = summarizeTakeoverHealth({
      delivery: project.state === 'active' ? 'pass' : 'needs-attention',
      injection: 'pending-verification',
      docs: 'pending-verification',
      code: codeDim,
      hasVerifiedCiReport: false,
    });

    rows.push({
      repository: repo,
      projectState: project.state,
      bound: Boolean(binding),
      binding,
      waiverCounts: counts,
      takeover,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    templates: listGovernanceTemplates(),
    repositories: rows,
  };
}

const GATE_REPORT_READ_LIMIT = 2 * 1024 * 1024;
const GITHUB_REMOTE_RE = /(?:github\.com[:/])([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i;

function readSafeUtf8File(filePath, limit = GATE_REPORT_READ_LIMIT) {
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return null;
    const raw = readFileSync(fd, 'utf8');
    return Buffer.byteLength(raw, 'utf8') <= limit ? raw : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close error */ }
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

function gitRemoteRepository(cwd) {
  const remote = readGitOutput(cwd, ['remote', 'get-url', 'origin'])?.trim();
  if (!remote) return null;
  return GITHUB_REMOTE_RE.exec(remote)?.[1] ?? null;
}

function inferRepoDirFromStorePath(storePath, repository) {
  if (typeof storePath !== 'string' || !path.isAbsolute(storePath)) return null;
  // 典型路径：<repo>/.git/xieshu-v2/projects/registry.sqlite
  const projectsDir = path.dirname(storePath);
  const xieshuDir = path.dirname(projectsDir);
  const gitDir = path.dirname(xieshuDir);
  if (path.basename(projectsDir) !== 'projects' || path.basename(xieshuDir) !== 'xieshu-v2') return null;
  const candidate = path.basename(gitDir) === '.git' ? path.dirname(gitDir) : gitDir;
  if (!existsSync(candidate)) return null;
  const remoteRepo = gitRemoteRepository(candidate);
  if (!remoteRepo || remoteRepo.toLowerCase() !== repository.toLowerCase()) return null;
  return candidate;
}

function collectCandidateRepoDirs({ store, storePath, repository, threadId, issue, workspaceIdentity, repoDirs = [] }) {
  const dirs = [];
  const seen = new Set();
  const addDir = (dir) => {
    if (typeof dir !== 'string' || !dir) return;
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    try {
      if (!statSync(resolved).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(resolved);
    dirs.push(resolved);
  };

  for (const dir of repoDirs) addDir(dir);

  if (store?.worktreeNames) {
    let rows = [];
    try {
      rows = store.worktreeNames(repository) ?? [];
    } catch {
      rows = [];
    }
    const rankOf = (row) => {
      if (workspaceIdentity && row.identity === workspaceIdentity) return 0;
      if (threadId && (row.initialName === threadId || row.branch === 'refs/heads/xieshu/' + threadId)) return 1;
      if (row.source === 'intake' && issue != null && row.issue === issue) return 2;
      return 3;
    };
    const sorted = [...rows].sort((a, b) => rankOf(a) - rankOf(b));
    for (const row of sorted) {
      if (typeof row.path === 'string' && path.isAbsolute(row.path)) addDir(row.path);
    }
  }

  const inferred = inferRepoDirFromStorePath(storePath, repository);
  if (inferred) addDir(inferred);
  return dirs;
}

function readCandidateManifestAtSha(dirs, candidateSha, manifestPath) {
  for (const dir of dirs) {
    if (readGitOutput(dir, ['cat-file', '-e', `${candidateSha}^{commit}`]) === null) continue;
    const blob = readGitOutput(dir, ['show', `${candidateSha}:${manifestPath}`]);
    return { commitFound: true, manifestRaw: blob };
  }
  return { commitFound: false, manifestRaw: null };
}

function pickMatchingGateReport(filePaths, candidateSha, repository) {
  let localMatch = null;
  const seen = new Set();
  for (const filePath of filePaths) {
    if (typeof filePath !== 'string' || !filePath) continue;
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const raw = readSafeUtf8File(resolved);
    if (!raw) continue;
    let parsed;
    try {
      parsed = parseGateReport(raw);
    } catch {
      continue;
    }
    if (parsed.commitSha !== candidateSha) continue;
    if (parsed.repository !== undefined && repository && parsed.repository.toLowerCase() !== repository.toLowerCase()) {
      continue;
    }
    if (parsed.mode === 'ci') return parsed;
    // 本机含暂存或未提交修改的结果只在原工作树展示。
    if (parsed.execution && parsed.execution.worktreeDigest !== createHash('sha256').digest('hex')) continue;
    localMatch ??= parsed;
  }
  return localMatch;
}

/**
 * 为合并审批卡与只读读模型采集指定完整 40 位候选 SHA 的代码治理实证摘要与绑定冲突结论：
 * - 完全只读，绝不修改工作树、SQLite 或批准原件。
 * - 严格按 candidateSha === report.commitSha 匹配 gate-report.json，SHA 不一致时一律忽略。
 * - 当控制端存在权威绑定时，直接经 `git show <candidateSha>:<manifestPath>` 读取候选提交中的清单并核对降档/未批豁免冲突。
 */
export function readCandidateCodeGovernanceSummary({
  store,
  storePath,
  repository,
  candidateSha,
  threadId,
  issue,
  workspaceIdentity,
  repoDirs = [],
  reportPaths = [],
  now = new Date().toISOString(),
} = {}) {
  if (typeof candidateSha !== 'string' || !SHA40_RE.test(candidateSha)) return null;
  if (typeof repository !== 'string' || !repository) return null;

  let binding = null;
  let approvedWaivers = [];
  if (store) {
    try {
      binding = store.codeGovernanceBinding?.(repository) ?? null;
      if (binding) {
        approvedWaivers = store.approvedCodeGovernanceWaivers?.(repository) ?? [];
      }
    } catch {
      binding = null;
      approvedWaivers = [];
    }
  }

  const dirs = collectCandidateRepoDirs({
    store,
    storePath,
    repository,
    threadId,
    issue,
    workspaceIdentity,
    repoDirs,
  });

  const manifestPath = binding?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const { manifestRaw } = readCandidateManifestAtSha(dirs, candidateSha, manifestPath);

  const extraReportRelPaths = new Set([DEFAULT_GATE_REPORT_PATH]);
  if (manifestRaw !== null) {
    try {
      const parsedManifest = parseCodeGovernanceManifest(manifestRaw);
      for (const ci of parsedManifest.ciBindings ?? []) {
        if (ci.reportPath) extraReportRelPaths.add(ci.reportPath);
      }
    } catch {
      // 损坏清单交由 summarizeCandidateCodeGovernance 报告 invalid-manifest
    }
  }

  const candidateReportFiles = [...reportPaths];
  if (store?.operation && threadId) {
    try {
      const intake = store.operation(repository, `${threadId}-intake`);
      const stateRoot = intake?.intakeRequest?.stateRoot;
      if (typeof stateRoot === 'string' && path.isAbsolute(stateRoot)) {
        candidateReportFiles.push(path.join(stateRoot, threadId, 'gate-report.json'));
      }
    } catch {
      // ignore unavailable intake metadata
    }
  }
  for (const dir of dirs) {
    for (const relPath of extraReportRelPaths) {
      const safe = safeConfinedPath(dir, relPath);
      if (safe) candidateReportFiles.push(safe);
    }
  }

  const matchedReport = pickMatchingGateReport(candidateReportFiles, candidateSha, repository);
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

/**
 * 4330 HTTP 控制面适配器（复用 project-store 事务、command_receipts 幂等与 409 冲突保护）。
 */
export function codeGovernanceControl(store, { storePath } = {}) {
  return {
    matrix({ repository, permitsRepository }) {
      return store.readSnapshot(() => codeGovernanceMatrix(store, { repository, permitsRepository }));
    },
    candidateSummary({ thread, candidateSha, repoDirs, reportPaths, now }) {
      if (!thread?.repository || typeof candidateSha !== 'string') return null;
      return store.readSnapshot(() => readCandidateCodeGovernanceSummary({
        store,
        storePath,
        repository: thread.repository,
        candidateSha,
        threadId: thread.threadId,
        issue: thread.issue,
        workspaceIdentity: thread.continuation?.workspaceIdentity,
        repoDirs,
        reportPaths,
        now,
      }));
    },
    getBindings({ repository, permitsRepository }) {
      return store.readSnapshot(() => {
        if (repository) {
          return { binding: store.codeGovernanceBinding(repository) };
        }
        const bindings = store.codeGovernanceBindings()
          .filter(row => !permitsRepository || permitsRepository(repositoryKey(row.repository)));
        return { bindings };
      });
    },
    putBinding({ operationKey, expectedRevision, ...payload }, grant, authorize) {
      return store.putCodeGovernanceBinding(payload, {
        operationKey,
        actorScope: grant.id,
        expectedRevision,
        boundBy: grant.id,
        beforeMatch: authorize,
      });
    },
    listWaivers({ repository, status, permitsRepository }) {
      return store.readSnapshot(() => {
        const waivers = store.codeGovernanceWaivers(repository, { status })
          .filter(row => !permitsRepository || permitsRepository(repositoryKey(row.repository)));
        return { waivers };
      });
    },
    proposeWaiver({ operationKey, ...payload }, grant, authorize) {
      return store.proposeCodeGovernanceWaiver(payload, {
        operationKey,
        actorScope: grant.id,
        proposedBy: grant.id,
        beforeMatch: authorize,
      });
    },
    decideWaiver(waiverId, action, { operationKey, repository, note, signature }, grant, authorize) {
      return store.decideCodeGovernanceWaiver(waiverId, action, {
        operationKey,
        actorScope: grant.id,
        actor: grant.id,
        note,
        signature,
        repository,
        beforeMatch: () => authorize(waiverId),
      });
    },
    waiverOwner(waiverId) {
      return store.codeGovernanceWaiver(waiverId)?.repository ?? null;
    },
  };
}
