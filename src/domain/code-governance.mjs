import { assessGatePlan, buildGatePlans, GATE_PLAN_PATH, parseExecution } from './gate-plan.mjs';
/**
 * C0 纯领域模块：代码治理契约、跨语言通用模板、控制端对账、双保险漏登记哨兵与 4 维接管健康归并。
 * 约束：零文件系统/网络/子进程 I/O，零外部运行时依赖，所有外部事实通过显式纯数据对象传入。
 */

export const SCHEMA_VERSION = 1;

export const PILLARS = Object.freeze([
  'typed-api',
  'typecheck',
  'lint',
  'architecture',
  'hook',
  'test',
  'ci',
]);

export const TIMINGS = Object.freeze([
  'authoring',
  'pretool',
  'pre-commit',
  'submit',
  'local-ci',
  'pr-ci',
  'merge-queue',
]);

export const TIERS = Object.freeze([
  'observe',
  'standard',
  'strict',
]);

export const TIER_RANK = Object.freeze({
  observe: 0,
  standard: 1,
  strict: 2,
});

export const TAKEOVER_STATUSES = Object.freeze([
  'healthy',
  'pending-verification',
  'observing',
  'needs-attention',
  'drifted',
  'unknown',
]);

export const GATE_STATUSES = Object.freeze([
  'pass',
  'fail',
  'warn',
  'skipped',
  'error',
]);

export const VERIFICATION_MODES = Object.freeze(['local', 'ci']);

export const VIOLATION_CODES = Object.freeze({
  INVALID_BINDING: 'invalid-binding',
  INVALID_WAIVER: 'invalid-waiver',
  INVALID_MANIFEST: 'invalid-manifest',
  INVALID_GATE_REPORT: 'invalid-gate-report',
  INVALID_REPO_SNAPSHOT: 'invalid-repo-snapshot',
  MISSING_GATE_REPORT: 'missing-gate-report',
  BINDING_MISMATCH: 'binding-mismatch',
  UNAPPROVED_WAIVER: 'unapproved-waiver',
  PROTECTED_PATH_NARROWED: 'protected-path-narrowed',
  MISSING_REQUIRED_SLOT: 'missing-required-slot',
  MISSING_ANCHOR: 'missing-anchor',
  MISSING_GATE_TESTS: 'missing-gate-tests',
  UNREGISTERED_GATE: 'unregistered-gate',
  REPORT_SHA_MISMATCH: 'report-sha-mismatch',
  UNEXPECTED_SKIPPED_GATE: 'unexpected-skipped-gate',
  MISSING_GATE_RESULT: 'missing-gate-result',
  GATE_FAILED: 'gate-failed',
});

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_NAME_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const SHA40_RE = /^[a-f0-9]{40}$/;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const CONFLICT_MARKER_RE = /^(?:<{7}(?: .*)?|={7}|>{7}(?: .*)?)$/m;
const WORKFLOW_PATH_RE = /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

const PILLAR_SET = new Set(PILLARS);
const TIMING_SET = new Set(TIMINGS);
const TIER_SET = new Set(TIERS);
const GATE_STATUS_SET = new Set(GATE_STATUSES);

const MANIFEST_KEYS = new Set([
  'schemaVersion',
  'template',
  'traits',
  'tier',
  'entrypoints',
  'watchGlobs',
  'protectedPaths',
  'orchestrators',
  'gates',
  'extraGates',
  'ciBindings',
  'waivers',
]);

const BINDING_KEYS = new Set([
  'schemaVersion',
  'repository',
  'template',
  'traits',
  'tier',
  'protectedPaths',
  'manifestPath',
  'revision',
  'bindingVersion',
  'boundAt',
  'boundBy',
]);

const WAIVER_KEYS = new Set([
  'id',
  'repository',
  'gateId',
  'rule',
  'reason',
  'expiresAt',
  'approvedBy',
  'approvedAt',
  'signature',
]);

const GATE_KEYS = new Set([
  'id',
  'slot',
  'slots',
  'pillar',
  'timings',
  'tier',
  'kind',
  'custom',
  'command',
  'script',
  'anchor',
  'anchors',
  'workflow',
  'job',
  'testFiles',
  'description',
]);

const ORCHESTRATOR_KEYS = new Set([
  'id',
  'script',
  'anchor',
  'workflow',
  'job',
  'command',
  'timings',
  'gates',
  'description',
]);

const CI_BINDING_KEYS = new Set([
  'id',
  'workflow',
  'job',
  'timings',
  'gates',
  'reportPath',
  'required',
]);

const GATE_REPORT_KEYS = new Set([
  'execution',
  'schemaVersion',
  'commitSha',
  'repository',
  'generatedAt',
  'mode',
  'gates',
]);

const GATE_REPORT_ENTRY_KEYS = new Set([
  'scope',
  'counts',
  'id',
  'status',
  'durationMs',
  'violations',
  'skipped',
  'skipReason',
  'command',
  'script',
  'anchor',
]);

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

/**
 * 跨语言通用治理模板注册表。
 * 严格禁止包含任何单仓特化名称、路径或业务规则；项目特化检查统一通过 extraGates 登记。
 */
export const TEMPLATES = deepFreeze({
  'generic-repo@1': {
    id: 'generic-repo@1',
    extends: null,
    description: '跨语言通用代码治理底座：必选治理契约与 typecheck / hygiene / architecture / test 通用槽位',
    supportedTraits: [],
    requiredContract: ['docs/code-governance.json'],
    slots: {
      typecheck: {
        id: 'typecheck',
        pillar: 'typecheck',
        required: true,
        timings: ['local-ci', 'pr-ci'],
        description: '静态类型、接口或契约一致性检查槽位',
      },
      hygiene: {
        id: 'hygiene',
        pillar: 'lint',
        required: true,
        timings: ['pre-commit', 'local-ci', 'pr-ci'],
        description: '代码卫生、静态规范与基础质量检查槽位',
      },
      architecture: {
        id: 'architecture',
        pillar: 'architecture',
        required: true,
        timings: ['local-ci', 'pr-ci'],
        description: '模块边界与依赖方向检查槽位',
      },
      test: {
        id: 'test',
        pillar: 'test',
        required: true,
        timings: ['local-ci', 'pr-ci', 'merge-queue'],
        description: '自动化测试验证槽位',
      },
    },
    traits: {},
  },
  'node-js-ts@1': {
    id: 'node-js-ts@1',
    extends: 'generic-repo@1',
    description: 'Node.js / JavaScript / TypeScript 通用模板，继承 generic-repo@1 并追加 JS/TS 卫生与静态类型槽位',
    supportedTraits: ['publishable'],
    requiredContract: ['docs/code-governance.json', 'package.json'],
    slots: {
      'hygiene.no-test-only': {
        id: 'hygiene.no-test-only',
        parentSlot: 'hygiene',
        pillar: 'lint',
        required: true,
        timings: ['pre-commit', 'local-ci', 'pr-ci'],
        description: '禁止遗留 .only 等独占测试标记',
      },
      'hygiene.lockfile-integrity': {
        id: 'hygiene.lockfile-integrity',
        parentSlot: 'hygiene',
        pillar: 'ci',
        required: true,
        timings: ['local-ci', 'pr-ci'],
        description: '依赖清单与锁文件完整性校验',
      },
      'typecheck.static-js-ts': {
        id: 'typecheck.static-js-ts',
        parentSlot: 'typecheck',
        pillar: 'typecheck',
        required: true,
        timings: ['local-ci', 'pr-ci'],
        description: 'JS / TS 静态类型或 JSDoc 类型检查',
      },
    },
    traits: {
      publishable: {
        id: 'publishable',
        description: '可发布包可选特征：追加 exports、files 与 npm pack 校验槽位',
        slots: {
          'publishable.exports': {
            id: 'publishable.exports',
            pillar: 'typed-api',
            required: true,
            timings: ['local-ci', 'pr-ci'],
            description: 'package.json#exports 公开导出映射与目标存在性校验',
          },
          'publishable.files': {
            id: 'publishable.files',
            pillar: 'lint',
            required: true,
            timings: ['local-ci', 'pr-ci'],
            description: 'package.json#files 发布白名单完整性校验',
          },
          'publishable.npm-pack': {
            id: 'publishable.npm-pack',
            pillar: 'ci',
            required: true,
            timings: ['local-ci', 'pr-ci', 'merge-queue'],
            description: 'npm pack 产物清单与打包可复现校验',
          },
        },
      },
    },
  },
});

export function listGovernanceTemplates() {
  return Object.freeze(Object.keys(TEMPLATES));
}

export function getGovernanceTemplate(templateId) {
  if (typeof templateId !== 'string' || !Object.hasOwn(TEMPLATES, templateId)) {
    return undefined;
  }
  return TEMPLATES[templateId];
}

function templateLineage(templateId) {
  const chain = [];
  const seen = new Set();
  let current = getGovernanceTemplate(templateId);
  while (current) {
    if (seen.has(current.id)) {
      throw new TypeError(`Governance template inheritance cycle detected at ${current.id}`);
    }
    seen.add(current.id);
    chain.unshift(current);
    current = current.extends ? getGovernanceTemplate(current.extends) : undefined;
  }
  return chain;
}

export function isTemplateDowngrade(fromTemplateId, toTemplateId) {
  if (fromTemplateId === toTemplateId) return false;
  const lineage = templateLineage(fromTemplateId);
  return lineage.some((tpl) => tpl.id === toTemplateId);
}

export function resolveGovernanceTemplate(templateId, traits = []) {
  const tpl = getGovernanceTemplate(templateId);
  if (!tpl) {
    throw new TypeError(`Unknown governance template: ${String(templateId)}`);
  }
  if (!Array.isArray(traits)) {
    throw new TypeError('traits must be an array of strings');
  }
  const chain = templateLineage(templateId);
  const supportedTraits = new Set();
  const traitDefs = new Map();
  const requiredContract = new Set();
  const slots = {};

  for (const node of chain) {
    for (const contractPath of node.requiredContract) {
      requiredContract.add(contractPath);
    }
    for (const traitName of node.supportedTraits) {
      supportedTraits.add(traitName);
    }
    for (const [traitName, traitDef] of Object.entries(node.traits ?? {})) {
      traitDefs.set(traitName, traitDef);
    }
    for (const [slotId, slotDef] of Object.entries(node.slots)) {
      slots[slotId] = slotDef;
    }
  }

  const normalizedTraits = [];
  const seenTraits = new Set();
  for (const rawTrait of traits) {
    if (typeof rawTrait !== 'string' || !supportedTraits.has(rawTrait)) {
      throw new TypeError(`Unsupported trait "${String(rawTrait)}" for template "${templateId}"`);
    }
    if (!seenTraits.has(rawTrait)) {
      seenTraits.add(rawTrait);
      normalizedTraits.push(rawTrait);
    }
  }
  normalizedTraits.sort();

  for (const traitName of normalizedTraits) {
    const traitDef = traitDefs.get(traitName);
    if (traitDef?.slots) {
      for (const [slotId, slotDef] of Object.entries(traitDef.slots)) {
        slots[slotId] = slotDef;
      }
    }
  }

  const requiredSlotIds = Object.values(slots)
    .filter((slot) => slot.required)
    .map((slot) => slot.id)
    .sort();

  return deepFreeze({
    id: tpl.id,
    lineage: chain.map((node) => node.id),
    supportedTraits: [...supportedTraits].sort(),
    traits: normalizedTraits,
    requiredContract: [...requiredContract].sort(),
    slots,
    requiredSlotIds,
  });
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(obj, allowed, context) {
  if (!isPlainObject(obj)) {
    throw new TypeError(`${context}: expected a plain object`);
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new TypeError(`${context}: unknown field "${key}"`);
    }
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidRepository(repository) {
  if (typeof repository !== 'string') return false;
  const parts = repository.split('/');
  return parts.length === 2
    && OWNER_RE.test(parts[0])
    && REPO_NAME_RE.test(parts[1])
    && !parts[1].includes('..');
}

function isValidTimestamp(value) {
  return typeof value === 'string'
    && ISO_TIMESTAMP_RE.test(value)
    && Number.isFinite(Date.parse(value));
}

function isValidRepoRelativePath(value, { allowTrailingSlash = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false;
  if (value.startsWith('/') || value.includes('\\') || /[\x00-\x1f\x7f\uFFFD]/.test(value)) return false;
  const trimmed = allowTrailingSlash && value.endsWith('/') ? value.slice(0, -1) : value;
  if (trimmed.length === 0) return false;
  const parts = trimmed.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    return false;
  }
  return true;
}

function isValidWatchGlob(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false;
  if (value.startsWith('/') || value.includes('\\') || /[\x00-\x1f\x7f\uFFFD]/.test(value)) return false;
  const parts = value.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    return false;
  }
  return true;
}

function normalizePath(value) {
  let result = String(value).trim();
  while (result.startsWith('./')) {
    result = result.slice(2);
  }
  return result;
}

function parseUniqueStringArray(value, context, validator) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${context}: expected an array`);
  }
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!validator(item)) {
      throw new TypeError(`${context}: invalid item "${String(item)}"`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.sort();
}

function parseTimings(value, context) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${context}: timings must be a non-empty array`);
  }
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !TIMING_SET.has(item)) {
      throw new TypeError(`${context}: invalid timing "${String(item)}"`);
    }
    seen.add(item);
  }
  return TIMINGS.filter((timing) => seen.has(timing));
}

function parseJsonOrObject(input, context) {
  if (typeof input === 'string') {
    if (CONFLICT_MARKER_RE.test(input)) {
      throw new TypeError(`${context}: contains git merge conflict markers`);
    }
    try {
      return JSON.parse(input);
    } catch (error) {
      throw new TypeError(`${context}: invalid JSON (${error.message})`);
    }
  }
  return input;
}

export function matchGlob(pattern, filePath) {
  if (typeof pattern !== 'string' || typeof filePath !== 'string') return false;
  const target = normalizePath(filePath);
  const pat = normalizePath(pattern);
  if (!pat || !target) return false;

  const regexSource = compileGlobToRegexSource(pat);
  return new RegExp(`^${regexSource}$`).test(target);
}

function compileGlobToRegexSource(pattern) {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // Handle **/ or /** or standalone **
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      const close = pattern.indexOf('}', i + 1);
      if (close !== -1 && !pattern.slice(i + 1, close).includes('{')) {
        const alts = pattern.slice(i + 1, close).split(',').map((alt) => compileGlobToRegexSource(alt));
        out += `(?:${alts.join('|')})`;
        i = close + 1;
        continue;
      }
    }
    if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close !== -1) {
        let body = pattern.slice(i + 1, close);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        out += `[${body}]`;
        i = close + 1;
        continue;
      }
    }
    out += ch.replace(/[.+^$|()\\[\]{}]/g, '\\$&');
    i += 1;
  }
  return out;
}

function singleProtectedPathCovers(cover, required) {
  if (cover === required) return true;
  const coverIsDir = cover.endsWith('/');
  const requiredIsDir = required.endsWith('/');
  if (coverIsDir) {
    const bareCover = cover.slice(0, -1);
    return required === bareCover || required.startsWith(cover);
  }
  if (!requiredIsDir && /[*?{[]/.test(cover) && !/[*?{[]/.test(required)) {
    return matchGlob(cover, required);
  }
  return false;
}

export function coversProtectedPath(coveringPatterns, requiredPattern) {
  if (!Array.isArray(coveringPatterns) || typeof requiredPattern !== 'string') return false;
  return coveringPatterns.some((cover) => singleProtectedPathCovers(cover, requiredPattern));
}

export function parseGovernanceBinding(input) {
  const raw = parseJsonOrObject(input, 'governance binding');
  assertAllowedKeys(raw, BINDING_KEYS, 'governance binding');

  const schemaVersion = raw.schemaVersion ?? SCHEMA_VERSION;
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new TypeError(`governance binding: unsupported schemaVersion "${String(schemaVersion)}"`);
  }
  if (!isValidRepository(raw.repository)) {
    throw new TypeError(`governance binding: invalid repository "${String(raw.repository)}"`);
  }
  if (typeof raw.template !== 'string' || !getGovernanceTemplate(raw.template)) {
    throw new TypeError(`governance binding: unknown template "${String(raw.template)}"`);
  }
  const resolved = resolveGovernanceTemplate(raw.template, raw.traits ?? []);
  if (typeof raw.tier !== 'string' || !TIER_SET.has(raw.tier)) {
    throw new TypeError(`governance binding: invalid tier "${String(raw.tier)}"`);
  }
  const protectedPaths = raw.protectedPaths === undefined
    ? []
    : parseUniqueStringArray(raw.protectedPaths, 'governance binding.protectedPaths', (p) =>
      isValidRepoRelativePath(p, { allowTrailingSlash: true }));

  const manifestPath = raw.manifestPath ?? 'docs/code-governance.json';
  if (!isValidRepoRelativePath(manifestPath)) {
    throw new TypeError(`governance binding: invalid manifestPath "${String(manifestPath)}"`);
  }
  if (raw.revision !== undefined && (!Number.isSafeInteger(raw.revision) || raw.revision < 1)) {
    throw new TypeError('governance binding: revision must be a positive safe integer');
  }
  if (raw.bindingVersion !== undefined && !isNonEmptyString(raw.bindingVersion)) {
    throw new TypeError('governance binding: bindingVersion must be a non-empty string');
  }
  if (raw.boundAt !== undefined && !isValidTimestamp(raw.boundAt)) {
    throw new TypeError('governance binding: boundAt must be a valid ISO-8601 timestamp');
  }
  if (raw.boundBy !== undefined && !isNonEmptyString(raw.boundBy)) {
    throw new TypeError('governance binding: boundBy must be a non-empty string');
  }

  return deepFreeze({
    schemaVersion,
    repository: raw.repository,
    template: resolved.id,
    traits: resolved.traits,
    tier: raw.tier,
    protectedPaths,
    manifestPath,
    ...(raw.revision !== undefined && { revision: raw.revision }),
    ...(raw.bindingVersion !== undefined && { bindingVersion: raw.bindingVersion.trim() }),
    ...(raw.boundAt !== undefined && { boundAt: raw.boundAt }),
    ...(raw.boundBy !== undefined && { boundBy: raw.boundBy.trim() }),
  });
}

export function parseGovernanceWaiver(input, { requireApproval = false } = {}) {
  const raw = parseJsonOrObject(input, 'governance waiver');
  assertAllowedKeys(raw, WAIVER_KEYS, 'governance waiver');

  if (!isNonEmptyString(raw.id) || !IDENTIFIER_RE.test(raw.id.trim())) {
    throw new TypeError(`governance waiver: invalid id "${String(raw.id)}"`);
  }
  if (raw.repository !== undefined && !isValidRepository(raw.repository)) {
    throw new TypeError(`governance waiver: invalid repository "${String(raw.repository)}"`);
  }
  if (!isNonEmptyString(raw.gateId)) {
    throw new TypeError('governance waiver: gateId must be a non-empty string');
  }
  if (raw.rule !== undefined && !isNonEmptyString(raw.rule)) {
    throw new TypeError('governance waiver: rule must be a non-empty string when supplied');
  }
  if (!isNonEmptyString(raw.reason)) {
    throw new TypeError('governance waiver: reason must be a non-empty string');
  }
  if (!isValidTimestamp(raw.expiresAt)) {
    throw new TypeError(`governance waiver: expiresAt must be a valid ISO-8601 timestamp, got "${String(raw.expiresAt)}"`);
  }
  if (requireApproval && !isNonEmptyString(raw.approvedBy)) {
    throw new TypeError('governance waiver: approvedBy is required for control-approved waivers');
  }
  if (raw.approvedBy !== undefined && !isNonEmptyString(raw.approvedBy)) {
    throw new TypeError('governance waiver: approvedBy must be a non-empty string');
  }
  if (raw.approvedAt !== undefined && !isValidTimestamp(raw.approvedAt)) {
    throw new TypeError('governance waiver: approvedAt must be a valid ISO-8601 timestamp');
  }
  if (raw.signature !== undefined && !isNonEmptyString(raw.signature)) {
    throw new TypeError('governance waiver: signature must be a non-empty string');
  }

  return deepFreeze({
    id: raw.id.trim(),
    ...(raw.repository !== undefined && { repository: raw.repository }),
    gateId: raw.gateId.trim(),
    ...(raw.rule !== undefined && { rule: raw.rule.trim() }),
    reason: raw.reason.trim(),
    expiresAt: raw.expiresAt,
    ...(raw.approvedBy !== undefined && { approvedBy: raw.approvedBy.trim() }),
    ...(raw.approvedAt !== undefined && { approvedAt: raw.approvedAt }),
    ...(raw.signature !== undefined && { signature: raw.signature.trim() }),
  });
}

function parseGateEntry(raw, { context, templateSpec, forceCustom }) {
  assertAllowedKeys(raw, GATE_KEYS, context);

  if (!isNonEmptyString(raw.id) || !IDENTIFIER_RE.test(raw.id.trim())) {
    throw new TypeError(`${context}: invalid id "${String(raw.id)}"`);
  }
  const id = raw.id.trim();

  if (typeof raw.pillar !== 'string' || !PILLAR_SET.has(raw.pillar)) {
    throw new TypeError(`${context}(${id}): invalid pillar "${String(raw.pillar)}"`);
  }
  const timings = parseTimings(raw.timings, `${context}(${id})`);

  if (raw.tier !== undefined && (typeof raw.tier !== 'string' || !TIER_SET.has(raw.tier))) {
    throw new TypeError(`${context}(${id}): invalid tier "${String(raw.tier)}"`);
  }
  if (raw.kind !== undefined && raw.kind !== 'template-slot' && raw.kind !== 'custom') {
    throw new TypeError(`${context}(${id}): invalid kind "${String(raw.kind)}"`);
  }
  if (raw.custom !== undefined && typeof raw.custom !== 'boolean') {
    throw new TypeError(`${context}(${id}): custom must be a boolean`);
  }

  const slotSet = new Set(Object.keys(templateSpec.slots));
  const declaredSlots = [];
  if (raw.slot !== undefined) {
    if (!isNonEmptyString(raw.slot) || !slotSet.has(raw.slot.trim())) {
      throw new TypeError(`${context}(${id}): unknown slot "${String(raw.slot)}" for template "${templateSpec.id}"`);
    }
    declaredSlots.push(raw.slot.trim());
  }
  if (raw.slots !== undefined) {
    if (!Array.isArray(raw.slots) || raw.slots.length === 0) {
      throw new TypeError(`${context}(${id}): slots must be a non-empty array when supplied`);
    }
    for (const s of raw.slots) {
      if (!isNonEmptyString(s) || !slotSet.has(s.trim())) {
        throw new TypeError(`${context}(${id}): unknown slot "${String(s)}" for template "${templateSpec.id}"`);
      }
      declaredSlots.push(s.trim());
    }
  }

  if (!forceCustom && declaredSlots.length === 0 && slotSet.has(id)) {
    declaredSlots.push(id);
  }
  const fulfillsSlots = [...new Set(declaredSlots)].sort();

  const isCustom = forceCustom
    || raw.custom === true
    || raw.kind === 'custom'
    || fulfillsSlots.length === 0;

  if (raw.command !== undefined && !isNonEmptyString(raw.command)) {
    throw new TypeError(`${context}(${id}): command must be a non-empty string`);
  }
  if (raw.script !== undefined && !isNonEmptyString(raw.script)) {
    throw new TypeError(`${context}(${id}): script must be a non-empty string`);
  }
  if (raw.anchor !== undefined && !isValidRepoRelativePath(raw.anchor)) {
    throw new TypeError(`${context}(${id}): invalid anchor path "${String(raw.anchor)}"`);
  }
  const anchors = raw.anchors === undefined
    ? []
    : parseUniqueStringArray(raw.anchors, `${context}(${id}).anchors`, (p) => isValidRepoRelativePath(p));

  if (raw.workflow !== undefined && !WORKFLOW_PATH_RE.test(raw.workflow)) {
    throw new TypeError(`${context}(${id}): invalid workflow path "${String(raw.workflow)}"`);
  }
  if (raw.job !== undefined && !isNonEmptyString(raw.job)) {
    throw new TypeError(`${context}(${id}): job must be a non-empty string`);
  }
  if (raw.job !== undefined && raw.workflow === undefined) {
    throw new TypeError(`${context}(${id}): job requires workflow to be set`);
  }

  const hasAnchor = raw.anchor !== undefined
    || anchors.length > 0
    || raw.script !== undefined
    || raw.workflow !== undefined;
  if (!hasAnchor) {
    throw new TypeError(`${context}(${id}): gate must declare at least one anchor (anchor, anchors, script, or workflow)`);
  }

  const testFiles = raw.testFiles === undefined
    ? []
    : parseUniqueStringArray(raw.testFiles, `${context}(${id}).testFiles`, (p) => isValidRepoRelativePath(p));

  if (raw.description !== undefined && !isNonEmptyString(raw.description)) {
    throw new TypeError(`${context}(${id}): description must be a non-empty string`);
  }

  return deepFreeze({
    id,
    ...(fulfillsSlots.length === 1 && { slot: fulfillsSlots[0] }),
    fulfillsSlots,
    pillar: raw.pillar,
    timings,
    ...(raw.tier !== undefined && { tier: raw.tier }),
    kind: isCustom ? 'custom' : 'template-slot',
    custom: isCustom,
    ...(raw.command !== undefined && { command: raw.command.trim() }),
    ...(raw.script !== undefined && { script: raw.script.trim() }),
    ...(raw.anchor !== undefined && { anchor: raw.anchor }),
    anchors,
    ...(raw.workflow !== undefined && { workflow: raw.workflow }),
    ...(raw.job !== undefined && { job: raw.job.trim() }),
    testFiles,
    ...(raw.description !== undefined && { description: raw.description.trim() }),
  });
}

function parseOrchestratorEntry(raw, index) {
  const context = `manifest.orchestrators[${index}]`;
  assertAllowedKeys(raw, ORCHESTRATOR_KEYS, context);

  if (!isNonEmptyString(raw.id) || !IDENTIFIER_RE.test(raw.id.trim())) {
    throw new TypeError(`${context}: invalid id "${String(raw.id)}"`);
  }
  const id = raw.id.trim();
  const timings = parseTimings(raw.timings, `${context}(${id})`);

  if (raw.script !== undefined && !isNonEmptyString(raw.script)) {
    throw new TypeError(`${context}(${id}): script must be a non-empty string`);
  }
  if (raw.anchor !== undefined && !isValidRepoRelativePath(raw.anchor)) {
    throw new TypeError(`${context}(${id}): invalid anchor path "${String(raw.anchor)}"`);
  }
  if (raw.workflow !== undefined && !WORKFLOW_PATH_RE.test(raw.workflow)) {
    throw new TypeError(`${context}(${id}): invalid workflow path "${String(raw.workflow)}"`);
  }
  if (raw.job !== undefined && (!isNonEmptyString(raw.job) || raw.workflow === undefined)) {
    throw new TypeError(`${context}(${id}): job must be a non-empty string and requires workflow`);
  }
  if (raw.command !== undefined && !isNonEmptyString(raw.command)) {
    throw new TypeError(`${context}(${id}): command must be a non-empty string`);
  }
  if (raw.script === undefined && raw.anchor === undefined && raw.workflow === undefined) {
    throw new TypeError(`${context}(${id}): orchestrator must declare script, anchor, or workflow`);
  }

  const gates = raw.gates === undefined
    ? []
    : parseUniqueStringArray(raw.gates, `${context}(${id}).gates`, (g) => isNonEmptyString(g));

  if (raw.description !== undefined && !isNonEmptyString(raw.description)) {
    throw new TypeError(`${context}(${id}): description must be a non-empty string`);
  }

  return deepFreeze({
    id,
    timings,
    ...(raw.script !== undefined && { script: raw.script.trim() }),
    ...(raw.anchor !== undefined && { anchor: raw.anchor }),
    ...(raw.workflow !== undefined && { workflow: raw.workflow }),
    ...(raw.job !== undefined && { job: raw.job.trim() }),
    ...(raw.command !== undefined && { command: raw.command.trim() }),
    gates,
    ...(raw.description !== undefined && { description: raw.description.trim() }),
  });
}

function parseCiBindingEntry(raw, index) {
  const context = `manifest.ciBindings[${index}]`;
  assertAllowedKeys(raw, CI_BINDING_KEYS, context);

  if (typeof raw.workflow !== 'string' || !WORKFLOW_PATH_RE.test(raw.workflow)) {
    throw new TypeError(`${context}: invalid workflow path "${String(raw.workflow)}"`);
  }
  if (!isNonEmptyString(raw.job)) {
    throw new TypeError(`${context}: job must be a non-empty string`);
  }
  const job = raw.job.trim();
  const id = raw.id !== undefined ? raw.id.trim() : `${raw.workflow}#${job}`;
  if (!isNonEmptyString(id)) {
    throw new TypeError(`${context}: id must be a non-empty string`);
  }
  const timings = raw.timings === undefined
    ? ['pr-ci']
    : parseTimings(raw.timings, `${context}(${id})`);

  const gates = parseUniqueStringArray(raw.gates, `${context}(${id}).gates`, (g) => isNonEmptyString(g));
  if (gates.length === 0) {
    throw new TypeError(`${context}(${id}): gates must be a non-empty array`);
  }
  if (raw.reportPath !== undefined && !isValidRepoRelativePath(raw.reportPath)) {
    throw new TypeError(`${context}(${id}): invalid reportPath "${String(raw.reportPath)}"`);
  }
  if (raw.required !== undefined && typeof raw.required !== 'boolean') {
    throw new TypeError(`${context}(${id}): required must be a boolean`);
  }

  return deepFreeze({
    id,
    workflow: raw.workflow,
    job,
    timings,
    gates,
    ...(raw.reportPath !== undefined && { reportPath: raw.reportPath }),
    required: raw.required ?? true,
  });
}

export function parseCodeGovernanceManifest(input) {
  const raw = parseJsonOrObject(input, 'code-governance manifest');
  assertAllowedKeys(raw, MANIFEST_KEYS, 'code-governance manifest');

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new TypeError(`code-governance manifest: schemaVersion must be ${SCHEMA_VERSION}`);
  }
  if (typeof raw.template !== 'string' || !getGovernanceTemplate(raw.template)) {
    throw new TypeError(`code-governance manifest: unknown template "${String(raw.template)}"`);
  }
  const templateSpec = resolveGovernanceTemplate(raw.template, raw.traits ?? []);

  if (typeof raw.tier !== 'string' || !TIER_SET.has(raw.tier)) {
    throw new TypeError(`code-governance manifest: invalid tier "${String(raw.tier)}"`);
  }

  const entrypoints = parseUniqueStringArray(
    raw.entrypoints,
    'manifest.entrypoints',
    (p) => isValidRepoRelativePath(p),
  );
  const watchGlobs = parseUniqueStringArray(
    raw.watchGlobs,
    'manifest.watchGlobs',
    (g) => isValidWatchGlob(g),
  );
  const protectedPaths = parseUniqueStringArray(
    raw.protectedPaths,
    'manifest.protectedPaths',
    (p) => isValidRepoRelativePath(p, { allowTrailingSlash: true }),
  );

  if (!Array.isArray(raw.orchestrators)) {
    throw new TypeError('manifest.orchestrators: expected an array');
  }
  const orchestratorIds = new Set();
  const orchestrators = raw.orchestrators.map((entry, idx) => {
    const parsed = parseOrchestratorEntry(entry, idx);
    if (orchestratorIds.has(parsed.id)) {
      throw new TypeError(`manifest.orchestrators: duplicate id "${parsed.id}"`);
    }
    orchestratorIds.add(parsed.id);
    return parsed;
  }).sort((a, b) => a.id.localeCompare(b.id));

  if (!Array.isArray(raw.gates)) {
    throw new TypeError('manifest.gates: expected an array');
  }
  if (raw.extraGates !== undefined && !Array.isArray(raw.extraGates)) {
    throw new TypeError('manifest.extraGates: expected an array');
  }

  const gateIds = new Set();
  const gates = raw.gates.map((entry, idx) => {
    const parsed = parseGateEntry(entry, {
      context: `manifest.gates[${idx}]`,
      templateSpec,
      forceCustom: false,
    });
    if (gateIds.has(parsed.id)) {
      throw new TypeError(`manifest.gates: duplicate gate id "${parsed.id}"`);
    }
    gateIds.add(parsed.id);
    return parsed;
  }).sort((a, b) => a.id.localeCompare(b.id));

  const extraGates = (raw.extraGates ?? []).map((entry, idx) => {
    const parsed = parseGateEntry(entry, {
      context: `manifest.extraGates[${idx}]`,
      templateSpec,
      forceCustom: true,
    });
    if (gateIds.has(parsed.id)) {
      throw new TypeError(`manifest.extraGates: duplicate gate id "${parsed.id}"`);
    }
    gateIds.add(parsed.id);
    return parsed;
  }).sort((a, b) => a.id.localeCompare(b.id));

  if (!Array.isArray(raw.ciBindings)) {
    throw new TypeError('manifest.ciBindings: expected an array');
  }
  const ciBindingIds = new Set();
  const ciBindings = raw.ciBindings.map((entry, idx) => {
    const parsed = parseCiBindingEntry(entry, idx);
    if (ciBindingIds.has(parsed.id)) {
      throw new TypeError(`manifest.ciBindings: duplicate binding id "${parsed.id}"`);
    }
    ciBindingIds.add(parsed.id);
    return parsed;
  }).sort((a, b) => a.id.localeCompare(b.id));

  if (raw.waivers !== undefined && !Array.isArray(raw.waivers)) {
    throw new TypeError('manifest.waivers: expected an array');
  }
  const waiverIds = new Set();
  const waivers = (raw.waivers ?? []).map((entry) => {
    const parsed = parseGovernanceWaiver(entry, { requireApproval: false });
    if (waiverIds.has(parsed.id)) {
      throw new TypeError(`manifest.waivers: duplicate waiver id "${parsed.id}"`);
    }
    waiverIds.add(parsed.id);
    return parsed;
  }).sort((a, b) => a.id.localeCompare(b.id));

  return deepFreeze({
    schemaVersion: SCHEMA_VERSION,
    template: templateSpec.id,
    traits: templateSpec.traits,
    tier: raw.tier,
    entrypoints,
    watchGlobs,
    protectedPaths,
    orchestrators,
    gates,
    extraGates,
    ciBindings,
    waivers,
  });
}

function parseGateReportViolation(entry, context) {
  if (typeof entry === 'string') {
    if (!entry.trim()) throw new TypeError(`${context}: violation string must be non-empty`);
    return deepFreeze({ message: entry.trim() });
  }
  if (!isPlainObject(entry)) {
    throw new TypeError(`${context}: violation must be a string or plain object`);
  }
  if (!isNonEmptyString(entry.message)) {
    throw new TypeError(`${context}: violation.message must be a non-empty string`);
  }
  const out = { message: entry.message.trim() };
  if (entry.code !== undefined) {
    if (!isNonEmptyString(entry.code)) throw new TypeError(`${context}: violation.code must be non-empty string`);
    out.code = entry.code.trim();
  }
  if (entry.path !== undefined) {
    if (typeof entry.path !== 'string' || !entry.path.trim()) {
      throw new TypeError(`${context}: violation.path must be non-empty string`);
    }
    out.path = entry.path.trim();
  }
  if (entry.line !== undefined) {
    if (!Number.isSafeInteger(entry.line) || entry.line < 1) {
      throw new TypeError(`${context}: violation.line must be a positive integer`);
    }
    out.line = entry.line;
  }
  return deepFreeze(out);
}

export function parseGateReport(input) {
  const raw = parseJsonOrObject(input, 'gate-report');
  assertAllowedKeys(raw, GATE_REPORT_KEYS, 'gate-report');

  const schemaVersion = raw.schemaVersion ?? SCHEMA_VERSION;
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new TypeError(`gate-report: unsupported schemaVersion "${String(schemaVersion)}"`);
  }
  if (typeof raw.commitSha !== 'string' || !SHA40_RE.test(raw.commitSha)) {
    throw new TypeError(`gate-report: commitSha must be a 40-char lowercase hex SHA, got "${String(raw.commitSha)}"`);
  }
  if (raw.repository !== undefined && !isValidRepository(raw.repository)) {
    throw new TypeError(`gate-report: invalid repository "${String(raw.repository)}"`);
  }
  if (raw.generatedAt !== undefined && !isValidTimestamp(raw.generatedAt)) {
    throw new TypeError('gate-report: generatedAt must be a valid ISO-8601 timestamp');
  }
  if (raw.mode !== undefined && raw.mode !== 'local' && raw.mode !== 'ci') {
    throw new TypeError(`gate-report: invalid mode "${String(raw.mode)}"`);
  }
  if (!Array.isArray(raw.gates)) {
    throw new TypeError('gate-report: gates must be an array');
  }

  const seenIds = new Set();
  const gates = raw.gates.map((entry, idx) => {
    const context = `gate-report.gates[${idx}]`;
    assertAllowedKeys(entry, GATE_REPORT_ENTRY_KEYS, context);
    if (!isNonEmptyString(entry.id) || !IDENTIFIER_RE.test(entry.id.trim())) {
      throw new TypeError(`${context}: invalid id "${String(entry.id)}"`);
    }
    const id = entry.id.trim();
    if (seenIds.has(id)) {
      throw new TypeError(`${context}: duplicate gate id "${id}"`);
    }
    seenIds.add(id);

    if (typeof entry.status !== 'string' || !GATE_STATUS_SET.has(entry.status)) {
      throw new TypeError(`${context}(${id}): invalid status "${String(entry.status)}"`);
    }
    if (typeof entry.durationMs !== 'number' || !Number.isFinite(entry.durationMs) || entry.durationMs < 0) {
      throw new TypeError(`${context}(${id}): durationMs must be a finite non-negative number`);
    }
    if (!Array.isArray(entry.violations)) {
      throw new TypeError(`${context}(${id}): violations must be an array`);
    }
    if (typeof entry.skipped !== 'boolean') {
      throw new TypeError(`${context}(${id}): skipped must be a boolean`);
    }
    if ((entry.status === 'skipped') !== entry.skipped) {
      throw new TypeError(`${context}(${id}): status="skipped" and skipped=true must agree`);
    }
    if (entry.skipReason !== undefined && !isNonEmptyString(entry.skipReason)) {
      throw new TypeError(`${context}(${id}): skipReason must be a non-empty string`);
    }
    if (entry.command !== undefined && !isNonEmptyString(entry.command)) {
      throw new TypeError(`${context}(${id}): command must be a non-empty string`);
    }
    if (entry.script !== undefined && !isNonEmptyString(entry.script)) {
      throw new TypeError(`${context}(${id}): script must be a non-empty string`);
    }
    if (entry.anchor !== undefined && !isValidRepoRelativePath(entry.anchor)) {
      throw new TypeError(`${context}(${id}): invalid anchor "${String(entry.anchor)}"`);
    }

    if (entry.counts !== undefined) {
      const keys = new Set(['files', 'pass', 'fail', 'skipped']);
      assertAllowedKeys(entry.counts, keys, context + '.counts');
      if ([...keys].some(k => !Number.isSafeInteger(entry.counts[k]) || entry.counts[k] < 0)
        || (entry.status === 'pass' && (!entry.counts.pass || !entry.counts.files || entry.counts.fail))) {
        throw new TypeError(`${context}: invalid test counts`);
      }
    }
    if (entry.scope !== undefined && !isNonEmptyString(entry.scope)) {
      throw new TypeError(`${context}: scope must be a non-empty string`);
    }
    const violations = entry.violations.map((v, vIdx) =>
      parseGateReportViolation(v, `${context}(${id}).violations[${vIdx}]`));

    return deepFreeze({
      id,
      status: entry.status,
      ...(entry.scope !== undefined && { scope: entry.scope }),
      ...(entry.counts !== undefined && { counts: { ...entry.counts } }),
      durationMs: entry.durationMs,
      violations,
      skipped: entry.skipped,
      ...(entry.skipReason !== undefined && { skipReason: entry.skipReason.trim() }),
      ...(entry.command !== undefined && { command: entry.command.trim() }),
      ...(entry.script !== undefined && { script: entry.script.trim() }),
      ...(entry.anchor !== undefined && { anchor: entry.anchor }),
    });
  });

  return deepFreeze({
    schemaVersion,
    commitSha: raw.commitSha,
    ...(raw.execution !== undefined && { execution: parseExecution(raw.execution) }),
    ...(raw.repository !== undefined && { repository: raw.repository }),
    ...(raw.generatedAt !== undefined && { generatedAt: raw.generatedAt }),
    ...(raw.mode !== undefined && { mode: raw.mode }),
    gates,
  });
}

function parseApprovedWaiverList(approvedWaivers) {
  if (approvedWaivers === undefined || approvedWaivers === null) return { ok: true, waivers: [] };
  if (!Array.isArray(approvedWaivers)) {
    return {
      ok: false,
      violations: [{
        code: VIOLATION_CODES.INVALID_WAIVER,
        message: 'approvedWaivers must be an array',
      }],
    };
  }
  const parsed = [];
  const seen = new Set();
  for (let i = 0; i < approvedWaivers.length; i += 1) {
    try {
      const w = parseGovernanceWaiver(approvedWaivers[i], { requireApproval: true });
      if (seen.has(w.id)) {
        return {
          ok: false,
          violations: [{
            code: VIOLATION_CODES.INVALID_WAIVER,
            waiverId: w.id,
            message: `duplicate approved waiver id "${w.id}"`,
          }],
        };
      }
      seen.add(w.id);
      parsed.push(w);
    } catch (error) {
      return {
        ok: false,
        violations: [{
          code: VIOLATION_CODES.INVALID_WAIVER,
          index: i,
          message: error.message,
        }],
      };
    }
  }
  return { ok: true, waivers: parsed };
}

function reconcileBinding(manifest, binding) {
  const violations = [];
  if (manifest.template !== binding.template) {
    const downgraded = isTemplateDowngrade(binding.template, manifest.template);
    violations.push({
      code: VIOLATION_CODES.BINDING_MISMATCH,
      field: 'template',
      reason: downgraded ? 'template-downgrade' : 'template-mismatch',
      expected: binding.template,
      actual: manifest.template,
      message: downgraded
        ? `禁止降级治理模板：控制端绑定 "${binding.template}"，清单声明 "${manifest.template}"`
        : `治理模板与控制端绑定不一致：期望 "${binding.template}"，实际 "${manifest.template}"`,
    });
  }

  const boundTraitSet = new Set(binding.traits);
  const manifestTraitSet = new Set(manifest.traits);
  const missingTraits = binding.traits.filter((t) => !manifestTraitSet.has(t));
  const extraTraits = manifest.traits.filter((t) => !boundTraitSet.has(t));
  if (missingTraits.length > 0 || extraTraits.length > 0) {
    violations.push({
      code: VIOLATION_CODES.BINDING_MISMATCH,
      field: 'traits',
      reason: missingTraits.length > 0 ? 'trait-disabled' : 'trait-mismatch',
      expected: binding.traits,
      actual: manifest.traits,
      missingTraits,
      extraTraits,
      message: missingTraits.length > 0
        ? `禁止关闭已绑定的模板特征：缺少 [${missingTraits.join(', ')}]`
        : `模板特征与控制端绑定不一致：多余 [${extraTraits.join(', ')}]`,
    });
  }

  if (manifest.tier !== binding.tier) {
    const downgraded = TIER_RANK[manifest.tier] < TIER_RANK[binding.tier];
    violations.push({
      code: VIOLATION_CODES.BINDING_MISMATCH,
      field: 'tier',
      reason: downgraded ? 'tier-downgrade' : 'tier-mismatch',
      expected: binding.tier,
      actual: manifest.tier,
      message: downgraded
        ? `禁止降级管控档位：控制端绑定 "${binding.tier}"，清单声明 "${manifest.tier}"`
        : `管控档位与控制端绑定不一致：期望 "${binding.tier}"，实际 "${manifest.tier}"`,
    });
  }

  for (const requiredPath of binding.protectedPaths) {
    if (!coversProtectedPath(manifest.protectedPaths, requiredPath)) {
      violations.push({
        code: VIOLATION_CODES.PROTECTED_PATH_NARROWED,
        path: requiredPath,
        source: 'binding',
        message: `protectedPaths 未覆盖控制端要求的受保护路径 "${requiredPath}"`,
      });
    }
  }

  return violations;
}

function parseNowMs(now) {
  if (now === undefined || now === null) return null;
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof now === 'number') return Number.isFinite(now) ? now : NaN;
  if (typeof now === 'string' && isValidTimestamp(now)) return Date.parse(now);
  return NaN;
}

function reconcileWaivers(manifestWaivers, approvedWaivers, binding, nowMs) {
  const approvedById = new Map(approvedWaivers.map((w) => [w.id, w]));
  const violations = [];
  const activeWaivers = [];

  for (const declared of manifestWaivers) {
    const approved = approvedById.get(declared.id);
    if (!approved) {
      violations.push({
        code: VIOLATION_CODES.UNAPPROVED_WAIVER,
        waiverId: declared.id,
        gateId: declared.gateId,
        reason: 'missing-control-approval',
        message: `豁免 "${declared.id}" 未在控制端批准列表登记`,
      });
      continue;
    }

    if (approved.repository && approved.repository !== binding.repository) {
      violations.push({
        code: VIOLATION_CODES.UNAPPROVED_WAIVER,
        waiverId: declared.id,
        gateId: declared.gateId,
        reason: 'repository-mismatch',
        message: `控制端豁免 "${declared.id}" 绑定仓库 "${approved.repository}" 与当前仓库 "${binding.repository}" 不符`,
      });
      continue;
    }
    if (declared.repository && declared.repository !== binding.repository) {
      violations.push({
        code: VIOLATION_CODES.UNAPPROVED_WAIVER,
        waiverId: declared.id,
        gateId: declared.gateId,
        reason: 'repository-mismatch',
        message: `清单豁免 "${declared.id}" 仓库 "${declared.repository}" 与控制端绑定仓库 "${binding.repository}" 不符`,
      });
      continue;
    }

    const termsMatch = declared.gateId === approved.gateId
      && (declared.rule ?? null) === (approved.rule ?? null)
      && declared.expiresAt === approved.expiresAt
      && (declared.approvedBy === undefined || declared.approvedBy === approved.approvedBy)
      && (declared.signature === undefined || declared.signature === approved.signature);

    if (!termsMatch) {
      violations.push({
        code: VIOLATION_CODES.UNAPPROVED_WAIVER,
        waiverId: declared.id,
        gateId: declared.gateId,
        reason: 'terms-mismatch',
        message: `清单豁免 "${declared.id}" 的作用目标、规则、有效期或审批签名与控制端双签记录不一致`,
      });
      continue;
    }

    if (nowMs === null) {
      violations.push({
        code: VIOLATION_CODES.UNAPPROVED_WAIVER,
        waiverId: declared.id,
        gateId: declared.gateId,
        reason: 'missing-evaluation-time',
        expiresAt: approved.expiresAt,
        message: `豁免 "${declared.id}" 含有效期 (${approved.expiresAt})，缺少有效的核验时间 now，按 fail-closed 拒绝生效`,
      });
      continue;
    }

    if (Date.parse(approved.expiresAt) <= nowMs) {
      violations.push({
        code: VIOLATION_CODES.UNAPPROVED_WAIVER,
        waiverId: declared.id,
        gateId: declared.gateId,
        reason: 'expired',
        expiresAt: approved.expiresAt,
        message: `豁免 "${declared.id}" 已于 ${approved.expiresAt} 过期`,
      });
      continue;
    }

    activeWaivers.push(approved);
  }

  return { violations, activeWaivers };
}

function findMatchingWaiver(activeWaivers, gateId, rule) {
  return activeWaivers.find((waiver) =>
    waiver.gateId === gateId
    && (waiver.rule === undefined || waiver.rule === '*' || waiver.rule === rule));
}

function checkRequiredSlots(manifest, activeWaivers) {
  const templateSpec = resolveGovernanceTemplate(manifest.template, manifest.traits);
  const fulfilled = new Set();
  for (const gate of manifest.gates) {
    for (const slotId of gate.fulfillsSlots) {
      fulfilled.add(slotId);
    }
  }
  const violations = [];
  const waived = [];
  for (const slotId of templateSpec.requiredSlotIds) {
    if (fulfilled.has(slotId)) continue;
    const waiver = findMatchingWaiver(activeWaivers, slotId, VIOLATION_CODES.MISSING_REQUIRED_SLOT);
    if (waiver) {
      waived.push({ waiverId: waiver.id, gateId: slotId, rule: VIOLATION_CODES.MISSING_REQUIRED_SLOT });
      continue;
    }
    violations.push({
      code: VIOLATION_CODES.MISSING_REQUIRED_SLOT,
      slot: slotId,
      template: templateSpec.id,
      message: `模板 "${templateSpec.id}" 必选槽位 "${slotId}" 未绑定门禁且无有效双签豁免`,
    });
  }
  return { templateSpec, violations, waived };
}

function inspectPreviousManifest(previous) {
  if (previous === undefined || previous === null) {
    return { status: 'absent', manifest: null };
  }
  if (typeof previous === 'string' && CONFLICT_MARKER_RE.test(previous)) {
    return { status: 'conflicted', manifest: null };
  }
  try {
    return { status: 'valid', manifest: parseCodeGovernanceManifest(previous) };
  } catch {
    return { status: 'corrupted', manifest: null };
  }
}

/**
 * 写入前置守卫：校验 docs/code-governance.json 的更新。
 * - 允许更新全部客观结构字段及原子替换/重构必选槽位实现（按最终态判定）
 * - 允许 previous 损坏或含冲突标记时以合法 next 覆写
 * - 拒绝降级模板/关闭特征/降档位（binding-mismatch）、写入未批豁免（unapproved-waiver）、缩窄 protectedPaths（protected-path-narrowed）
 */
export function validateManifestUpdate({ previous, next, binding, approvedWaivers = [], now } = {}) {
  const violations = [];

  let parsedBinding;
  try {
    parsedBinding = parseGovernanceBinding(binding);
  } catch (error) {
    return deepFreeze({
      ok: false,
      previousStatus: inspectPreviousManifest(previous).status,
      violations: [{ code: VIOLATION_CODES.INVALID_BINDING, message: error.message }],
      waived: [],
      manifest: null,
    });
  }

  const parsedApproved = parseApprovedWaiverList(approvedWaivers);
  if (!parsedApproved.ok) {
    return deepFreeze({
      ok: false,
      previousStatus: inspectPreviousManifest(previous).status,
      violations: parsedApproved.violations,
      waived: [],
      manifest: null,
    });
  }

  const nowMs = parseNowMs(now);
  if (Number.isNaN(nowMs)) {
    return deepFreeze({
      ok: false,
      previousStatus: inspectPreviousManifest(previous).status,
      violations: [{ code: VIOLATION_CODES.INVALID_MANIFEST, message: 'invalid now timestamp' }],
      waived: [],
      manifest: null,
    });
  }

  const prev = inspectPreviousManifest(previous);

  let parsedNext;
  try {
    parsedNext = parseCodeGovernanceManifest(next);
  } catch (error) {
    return deepFreeze({
      ok: false,
      previousStatus: prev.status,
      violations: [{ code: VIOLATION_CODES.INVALID_MANIFEST, message: error.message }],
      waived: [],
      manifest: null,
    });
  }

  violations.push(...reconcileBinding(parsedNext, parsedBinding));

  const waiverCheck = reconcileWaivers(parsedNext.waivers, parsedApproved.waivers, parsedBinding, nowMs);
  violations.push(...waiverCheck.violations);

  const slotCheck = checkRequiredSlots(parsedNext, waiverCheck.activeWaivers);
  violations.push(...slotCheck.violations);

  if (prev.status === 'valid' && prev.manifest) {
    for (const prevPath of prev.manifest.protectedPaths) {
      if (!coversProtectedPath(parsedNext.protectedPaths, prevPath)) {
        violations.push({
          code: VIOLATION_CODES.PROTECTED_PATH_NARROWED,
          path: prevPath,
          source: 'previous',
          message: `禁止缩窄 protectedPaths：原有受保护路径 "${prevPath}" 未被更新后的清单覆盖`,
        });
      }
    }
  }

  return deepFreeze({
    ok: violations.length === 0,
    previousStatus: prev.status,
    violations,
    waived: slotCheck.waived,
    manifest: parsedNext,
  });
}

// --- Command & Workflow inspection helpers (pure JS, zero I/O) ---

const GATE_SCRIPT_NAME_RE = /^(?:test|lint|typecheck|type-check|check|verify|validate|audit|guard|arch|governance|hygiene)(?:$|[:._-])/i;
const MUTATING_FIX_SCRIPT_RE = /(?:^|[:._-])fix$/i;
const DIRECT_GATE_TOOL_RE = /\b(?:node\s+--test|tsc\b|tsgo\b|eslint\b|biome\s+check\b|oxlint\b|depcruise\b|dependency-cruiser\b|vitest\b|jest\b|pytest\b|cargo\s+test\b|go\s+test\b|npm\s+pack\b|publint\b|attw\b)/i;
const FILE_RUNNER_RE = /^(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:node|bash|sh|python|python3|tsx|ts-node)\s+(.+)$/;
const DIRECT_EXEC_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*\.\/([^\s'"`|;&]+)/;
const NPM_SCRIPT_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:npm|pnpm|yarn|bun)\s+(?:(test|t)\b|(?:run|run-script)\s+(.+))$/;

function splitShellSegments(command) {
  if (typeof command !== 'string') return [];
  const out = [];
  for (const rawLine of command.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    for (const part of trimmed.split(/\s*(?:&&|\|\||;)\s*/)) {
      const seg = part.trim();
      if (seg) out.push(seg);
    }
  }
  return out;
}

function extractInvokedFileFromRunner(argsText, fileSet) {
  const tokens = argsText.split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i].replace(/^['"]|['"]$/g, '');
    if (!tok) continue;
    if (tok === '--') break;
    if (tok.startsWith('-')) {
      // Skip value-bearing node flags like -e / --eval / --loader / --import
      if (['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '-c'].includes(tok)) {
        i += 1;
      }
      continue;
    }
    const candidate = normalizePath(tok);
    if (fileSet.has(candidate)) return candidate;
    break;
  }
  return null;
}

function extractNpmScriptName(argsText) {
  const tokens = argsText.split(/\s+/);
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^['"]|['"]$/g, '');
    if (!tok || tok === '--') break;
    if (tok.startsWith('-')) continue;
    return tok;
  }
  return null;
}

function inspectShellCommand(command, fileSet) {
  const scripts = new Set();
  const files = new Set();
  let hasGateTool = false;

  for (const seg of splitShellSegments(command)) {
    if (DIRECT_GATE_TOOL_RE.test(seg) || /\s--check(?:\s|$)/.test(seg)) {
      hasGateTool = true;
    }
    const npmMatch = NPM_SCRIPT_RE.exec(seg);
    if (npmMatch) {
      if (npmMatch[1]) {
        scripts.add('test');
        hasGateTool = true;
      } else if (npmMatch[2]) {
        const scriptName = extractNpmScriptName(npmMatch[2]);
        if (scriptName) scripts.add(scriptName);
      }
      continue;
    }
    const directExec = DIRECT_EXEC_RE.exec(seg);
    if (directExec) {
      const candidate = normalizePath(directExec[1]);
      if (fileSet.has(candidate)) files.add(candidate);
      continue;
    }
    const runnerMatch = FILE_RUNNER_RE.exec(seg);
    if (runnerMatch) {
      const invokedFile = extractInvokedFileFromRunner(runnerMatch[1], fileSet);
      if (invokedFile) files.add(invokedFile);
    }
  }

  return { scripts: [...scripts], files: [...files], hasGateTool };
}

function isGateLikePackageScript(scriptName, command, watchGlobs, fileSet) {
  if (typeof scriptName !== 'string') return false;
  if (MUTATING_FIX_SCRIPT_RE.test(scriptName)) return false;
  if (GATE_SCRIPT_NAME_RE.test(scriptName)) return true;
  if (typeof command === 'string') {
    if (DIRECT_GATE_TOOL_RE.test(command) || /\s--check(?:\s|$)/.test(command)) return true;
    const inspected = inspectShellCommand(command, fileSet);
    if (inspected.files.some((file) => watchGlobs.some((glob) => matchGlob(glob, file)))) {
      return true;
    }
  }
  return false;
}

function extractRawYamlCommands(raw) {
  if (typeof raw !== 'string') return [];
  const commands = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\s*(?:-\s*)?run\s*:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const rest = match[1].trim();
    if (rest && rest !== '|' && rest !== '>' && rest !== '|-' && rest !== '>-') {
      commands.push(rest.replace(/^['"]|['"]$/g, ''));
      continue;
    }
    // Multiline block scalar
    const baseIndent = lines[i].search(/\S/);
    const block = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextLine = lines[j];
      if (!nextLine.trim()) continue;
      const indent = nextLine.search(/\S/);
      if (indent <= baseIndent) break;
      block.push(nextLine.trim());
      i = j;
    }
    if (block.length > 0) commands.push(block.join('\n'));
  }
  return commands;
}

function normalizeWorkflowJobs(workflowSummary) {
  const jobs = new Map();
  if (!workflowSummary || typeof workflowSummary !== 'object') {
    return { jobs, hasJobMap: false, topCommands: [] };
  }

  const topCommands = [];
  if (Array.isArray(workflowSummary.commands)) {
    for (const cmd of workflowSummary.commands) {
      if (typeof cmd === 'string') topCommands.push(cmd);
    }
  }
  if (typeof workflowSummary.raw === 'string') {
    topCommands.push(...extractRawYamlCommands(workflowSummary.raw));
  }

  if (Array.isArray(workflowSummary.jobs)) {
    for (const entry of workflowSummary.jobs) {
      if (typeof entry === 'string') {
        jobs.set(entry, { commands: [], scripts: [], files: [] });
      } else if (isPlainObject(entry) && isNonEmptyString(entry.id ?? entry.name)) {
        const jobName = (entry.id ?? entry.name).trim();
        jobs.set(jobName, extractJobDetails(entry));
      }
    }
    return { jobs, hasJobMap: true, topCommands };
  }

  if (isPlainObject(workflowSummary.jobs)) {
    for (const [jobName, jobDef] of Object.entries(workflowSummary.jobs)) {
      jobs.set(jobName, extractJobDetails(jobDef));
    }
    return { jobs, hasJobMap: true, topCommands };
  }

  return { jobs, hasJobMap: false, topCommands };
}

function extractJobDetails(jobDef) {
  const commands = [];
  const scripts = [];
  const files = [];
  if (!jobDef || typeof jobDef !== 'object') {
    return { commands, scripts, files };
  }
  if (Array.isArray(jobDef.steps)) {
    for (const step of jobDef.steps) {
      if (step && typeof step.run === 'string') commands.push(step.run);
    }
  }
  if (Array.isArray(jobDef.commands)) {
    for (const cmd of jobDef.commands) {
      if (typeof cmd === 'string') commands.push(cmd);
    }
  }
  if (Array.isArray(jobDef.scripts)) {
    for (const s of jobDef.scripts) {
      if (typeof s === 'string' && s.trim()) scripts.push(s.trim());
    }
  }
  if (Array.isArray(jobDef.files)) {
    for (const f of jobDef.files) {
      if (typeof f === 'string' && f.trim()) files.push(normalizePath(f));
    }
  }
  return { commands, scripts, files };
}

function normalizeRepoSnapshot(repoSnapshot) {
  if (!isPlainObject(repoSnapshot)) {
    throw new TypeError('repoSnapshot must be a plain object');
  }
  const rawFiles = repoSnapshot.files instanceof Set
    ? [...repoSnapshot.files]
    : Array.isArray(repoSnapshot.files)
      ? repoSnapshot.files
      : null;
  if (!rawFiles) {
    throw new TypeError('repoSnapshot.files must be an array or Set of repo-relative paths');
  }

  const fileSet = new Set();
  for (const file of rawFiles) {
    if (typeof file !== 'string' || !file.trim()) {
      throw new TypeError(`repoSnapshot.files contains invalid path "${String(file)}"`);
    }
    fileSet.add(normalizePath(file));
  }

  const packageScripts = {};
  if (repoSnapshot.packageScripts !== undefined) {
    if (!isPlainObject(repoSnapshot.packageScripts)) {
      throw new TypeError('repoSnapshot.packageScripts must be a plain object');
    }
    for (const [name, cmd] of Object.entries(repoSnapshot.packageScripts)) {
      if (typeof cmd !== 'string') {
        throw new TypeError(`repoSnapshot.packageScripts["${name}"] must be a string`);
      }
      packageScripts[name] = cmd;
    }
  }

  const workflows = {};
  if (repoSnapshot.workflows !== undefined) {
    if (!isPlainObject(repoSnapshot.workflows)) {
      throw new TypeError('repoSnapshot.workflows must be a plain object');
    }
    for (const [wfPath, summary] of Object.entries(repoSnapshot.workflows)) {
      workflows[normalizePath(wfPath)] = summary;
    }
  }

  let commitSha;
  if (repoSnapshot.commitSha !== undefined) {
    if (typeof repoSnapshot.commitSha !== 'string' || !SHA40_RE.test(repoSnapshot.commitSha)) {
      throw new TypeError(`repoSnapshot.commitSha must be a 40-char lowercase hex SHA, got "${String(repoSnapshot.commitSha)}"`);
    }
    commitSha = repoSnapshot.commitSha;
  }

  let mergeProof;
  if (repoSnapshot.mergeProof !== undefined) {
    if (!isPlainObject(repoSnapshot.mergeProof)) {
      throw new TypeError('repoSnapshot.mergeProof must be a plain object');
    }
    const { mergeSha, baseSha, headSha } = repoSnapshot.mergeProof;
    if (typeof mergeSha !== 'string' || !SHA40_RE.test(mergeSha)
      || typeof baseSha !== 'string' || !SHA40_RE.test(baseSha)
      || typeof headSha !== 'string' || !SHA40_RE.test(headSha)
      || baseSha === headSha
      || (commitSha !== undefined && mergeSha !== commitSha)) {
      throw new TypeError('repoSnapshot.mergeProof must contain valid 40-char mergeSha, baseSha and headSha matching commitSha');
    }
    mergeProof = { mergeSha, baseSha, headSha };
  }

  return { fileSet, packageScripts, workflows, commitSha, mergeProof };
}

function normalizeVerificationMode(mode) {
  if (mode === undefined || mode === null || mode === 'local') return 'local';
  if (mode === 'ci' || mode === '--ci') return 'ci';
  throw new TypeError(`Invalid verification mode "${String(mode)}" (expected "local" or "ci")`);
}

/**
 * 全量验真纯函数：
 * 1. Schema 校验与规范化
 * 2. 控制端权威绑定与豁免双签对账
 * 3. 必选槽位完备性核对
 * 4. 所有登记锚点（文件/脚本/workflow/job/entrypoint）存在性核对（missing-anchor）
 * 5. standard/strict 档自定义门禁 testFiles 必填且存在（missing-gate-tests）
 * 6. 双保险漏登记哨兵（.github/workflows/*.yml、package.json#scripts、gate-report.json 反推 + watchGlobs 匹配，unregistered-gate）
 * 7. --ci 模式 gate-report.json 的 commitSha 一致性、必选结果完备性与零意外 skipped
 */
export function verifyGovernanceCompliance({
  binding,
  approvedWaivers = [],
  manifest,
  repoSnapshot,
  report,
  ciTiming = 'pr-ci',
  expectedExecution = {},
  mode = 'local',
  now,
} = {}) {
  const violations = [];
  const warnings = [];
  const waived = [];

  let normalizedMode;
  try {
    normalizedMode = normalizeVerificationMode(mode);
  } catch (error) {
    return deepFreeze({
      ok: false,
      mode: 'local',
      tier: null,
      template: null,
      traits: [],
      violations: [{ code: VIOLATION_CODES.INVALID_MANIFEST, message: error.message }],
      warnings,
      waived,
      summary: { requiredSlots: [], registeredGates: [], customGates: [], ciVerified: false },
    });
  }

  let parsedBinding;
  try {
    parsedBinding = parseGovernanceBinding(binding);
  } catch (error) {
    return deepFreeze({
      ok: false,
      mode: normalizedMode,
      tier: null,
      template: null,
      traits: [],
      violations: [{ code: VIOLATION_CODES.INVALID_BINDING, message: error.message }],
      warnings,
      waived,
      summary: { requiredSlots: [], registeredGates: [], customGates: [], ciVerified: false },
    });
  }

  const parsedApproved = parseApprovedWaiverList(approvedWaivers);
  if (!parsedApproved.ok) {
    return deepFreeze({
      ok: false,
      mode: normalizedMode,
      tier: parsedBinding.tier,
      template: parsedBinding.template,
      traits: parsedBinding.traits,
      violations: parsedApproved.violations,
      warnings,
      waived,
      summary: { requiredSlots: [], registeredGates: [], customGates: [], ciVerified: false },
    });
  }

  const nowMs = parseNowMs(now);
  if (Number.isNaN(nowMs)) {
    return deepFreeze({
      ok: false,
      mode: normalizedMode,
      tier: parsedBinding.tier,
      template: parsedBinding.template,
      traits: parsedBinding.traits,
      violations: [{ code: VIOLATION_CODES.INVALID_MANIFEST, message: 'invalid now timestamp' }],
      warnings,
      waived,
      summary: { requiredSlots: [], registeredGates: [], customGates: [], ciVerified: false },
    });
  }

  let parsedManifest;
  try {
    parsedManifest = parseCodeGovernanceManifest(manifest);
  } catch (error) {
    return deepFreeze({
      ok: false,
      mode: normalizedMode,
      tier: parsedBinding.tier,
      template: parsedBinding.template,
      traits: parsedBinding.traits,
      violations: [{ code: VIOLATION_CODES.INVALID_MANIFEST, message: error.message }],
      warnings,
      waived,
      summary: { requiredSlots: [], registeredGates: [], customGates: [], ciVerified: false },
    });
  }

  let snapshot;
  try {
    snapshot = normalizeRepoSnapshot(repoSnapshot);
  } catch (error) {
    return deepFreeze({
      ok: false,
      mode: normalizedMode,
      tier: parsedManifest.tier,
      template: parsedManifest.template,
      traits: parsedManifest.traits,
      violations: [{ code: VIOLATION_CODES.INVALID_REPO_SNAPSHOT, message: error.message }],
      warnings,
      waived,
      summary: { requiredSlots: [], registeredGates: [], customGates: [], ciVerified: false },
    });
  }

  // Stage 2: Binding & dual-signed waivers
  violations.push(...reconcileBinding(parsedManifest, parsedBinding));
  const waiverCheck = reconcileWaivers(parsedManifest.waivers, parsedApproved.waivers, parsedBinding, nowMs);
  violations.push(...waiverCheck.violations);
  const activeWaivers = waiverCheck.activeWaivers;

  // Stage 3: Required template slots
  const slotCheck = checkRequiredSlots(parsedManifest, activeWaivers);
  violations.push(...slotCheck.violations);
  waived.push(...slotCheck.waived);

  const allGates = [...parsedManifest.gates, ...parsedManifest.extraGates];
  const registeredGateIds = new Set(allGates.map((g) => g.id));
  const registeredOrchestratorIds = new Set(parsedManifest.orchestrators.map((o) => o.id));
  const registeredAllIds = new Set([...registeredGateIds, ...registeredOrchestratorIds]);
  const registeredScripts = new Set();
  const registeredFiles = new Set([parsedBinding.manifestPath]);
  const registeredWorkflows = new Set();
  const registeredWorkflowJobs = new Set();

  const workflowJobMaps = new Map();
  for (const [wfPath, wfSummary] of Object.entries(snapshot.workflows)) {
    workflowJobMaps.set(wfPath, normalizeWorkflowJobs(wfSummary));
  }

  // Stage 4: Anchor existence (missing-anchor)
  for (const ep of parsedManifest.entrypoints) {
    registeredFiles.add(ep);
    if (!snapshot.fileSet.has(ep)) {
      violations.push({
        code: VIOLATION_CODES.MISSING_ANCHOR,
        kind: 'entrypoint',
        path: ep,
        message: `登记入口文件 "${ep}" 不存在`,
      });
    }
  }

  for (const gate of allGates) {
    const anchorFiles = [];
    if (gate.anchor) anchorFiles.push(gate.anchor);
    for (const extraAnchor of gate.anchors) anchorFiles.push(extraAnchor);

    for (const file of anchorFiles) {
      registeredFiles.add(file);
      if (!snapshot.fileSet.has(file)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'gate-file',
          gateId: gate.id,
          path: file,
          message: `门禁 "${gate.id}" 登记的锚点文件 "${file}" 不存在`,
        });
      }
    }

    if (gate.script) {
      registeredScripts.add(gate.script);
      if (!Object.hasOwn(snapshot.packageScripts, gate.script)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'gate-script',
          gateId: gate.id,
          script: gate.script,
          message: `门禁 "${gate.id}" 登记的 package.json#scripts["${gate.script}"] 不存在`,
        });
      } else {
        const scriptInfo = inspectShellCommand(snapshot.packageScripts[gate.script], snapshot.fileSet);
        for (const f of scriptInfo.files) registeredFiles.add(f);
      }
    }

    if (gate.workflow) {
      registeredWorkflows.add(gate.workflow);
      registeredFiles.add(gate.workflow);
      if (gate.job) registeredWorkflowJobs.add(`${gate.workflow}::${gate.job}`);
      if (!snapshot.fileSet.has(gate.workflow)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'gate-workflow',
          gateId: gate.id,
          workflow: gate.workflow,
          message: `门禁 "${gate.id}" 登记的 workflow "${gate.workflow}" 不存在`,
        });
      } else if (gate.job) {
        const wfInfo = workflowJobMaps.get(gate.workflow);
        if (wfInfo?.hasJobMap && !wfInfo.jobs.has(gate.job)) {
          violations.push({
            code: VIOLATION_CODES.MISSING_ANCHOR,
            kind: 'gate-workflow-job',
            gateId: gate.id,
            workflow: gate.workflow,
            job: gate.job,
            message: `门禁 "${gate.id}" 登记的 workflow job "${gate.workflow}#${gate.job}" 不存在`,
          });
        }
      }
    }

    for (const tf of gate.testFiles) {
      registeredFiles.add(tf);
    }
  }

  for (const orch of parsedManifest.orchestrators) {
    if (orch.anchor) {
      registeredFiles.add(orch.anchor);
      if (!snapshot.fileSet.has(orch.anchor)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'orchestrator-file',
          orchestratorId: orch.id,
          path: orch.anchor,
          message: `编排器 "${orch.id}" 登记的文件 "${orch.anchor}" 不存在`,
        });
      }
    }
    if (orch.script) {
      registeredScripts.add(orch.script);
      if (!Object.hasOwn(snapshot.packageScripts, orch.script)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'orchestrator-script',
          orchestratorId: orch.id,
          script: orch.script,
          message: `编排器 "${orch.id}" 登记的脚本 "${orch.script}" 不存在`,
        });
      } else {
        const scriptInfo = inspectShellCommand(snapshot.packageScripts[orch.script], snapshot.fileSet);
        for (const f of scriptInfo.files) registeredFiles.add(f);
      }
    }
    if (orch.workflow) {
      registeredWorkflows.add(orch.workflow);
      registeredFiles.add(orch.workflow);
      if (orch.job) registeredWorkflowJobs.add(`${orch.workflow}::${orch.job}`);
      if (!snapshot.fileSet.has(orch.workflow)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'orchestrator-workflow',
          orchestratorId: orch.id,
          workflow: orch.workflow,
          message: `编排器 "${orch.id}" 登记的 workflow "${orch.workflow}" 不存在`,
        });
      } else if (orch.job) {
        const wfInfo = workflowJobMaps.get(orch.workflow);
        if (wfInfo?.hasJobMap && !wfInfo.jobs.has(orch.job)) {
          violations.push({
            code: VIOLATION_CODES.MISSING_ANCHOR,
            kind: 'orchestrator-workflow-job',
            orchestratorId: orch.id,
            workflow: orch.workflow,
            job: orch.job,
            message: `编排器 "${orch.id}" 登记的 workflow job "${orch.workflow}#${orch.job}" 不存在`,
          });
        }
      }
    }
    for (const refGateId of orch.gates) {
      if (!registeredGateIds.has(refGateId)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'orchestrator-gate-ref',
          orchestratorId: orch.id,
          gateId: refGateId,
          message: `编排器 "${orch.id}" 引用了未登记门禁 "${refGateId}"`,
        });
      }
    }
  }

  for (const ci of parsedManifest.ciBindings) {
    registeredWorkflows.add(ci.workflow);
    registeredFiles.add(ci.workflow);
    registeredWorkflowJobs.add(`${ci.workflow}::${ci.job}`);

    if (!snapshot.fileSet.has(ci.workflow)) {
      violations.push({
        code: VIOLATION_CODES.MISSING_ANCHOR,
        kind: 'ci-workflow',
        bindingId: ci.id,
        workflow: ci.workflow,
        message: `CI 绑定 "${ci.id}" 登记的 workflow "${ci.workflow}" 不存在`,
      });
    } else {
      const wfInfo = workflowJobMaps.get(ci.workflow);
      if (wfInfo?.hasJobMap && !wfInfo.jobs.has(ci.job)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'ci-workflow-job',
          bindingId: ci.id,
          workflow: ci.workflow,
          job: ci.job,
          message: `CI 绑定 "${ci.id}" 登记的 job "${ci.job}" 在 "${ci.workflow}" 中不存在`,
        });
      }
    }

    for (const refId of ci.gates) {
      if (!registeredAllIds.has(refId)) {
        violations.push({
          code: VIOLATION_CODES.MISSING_ANCHOR,
          kind: 'ci-gate-ref',
          bindingId: ci.id,
          gateId: refId,
          message: `CI 绑定 "${ci.id}" 引用了未登记门禁或编排器 "${refId}"`,
        });
      }
    }
  }

  // Stage 5: Custom gate testFiles strong validation (missing-gate-tests)
  const requireCustomTests = parsedManifest.tier === 'standard' || parsedManifest.tier === 'strict';
  for (const gate of allGates) {
    if (gate.custom && requireCustomTests && gate.testFiles.length === 0) {
      const waiver = findMatchingWaiver(activeWaivers, gate.id, VIOLATION_CODES.MISSING_GATE_TESTS);
      if (waiver) {
        waived.push({ waiverId: waiver.id, gateId: gate.id, rule: VIOLATION_CODES.MISSING_GATE_TESTS });
      } else {
        violations.push({
          code: VIOLATION_CODES.MISSING_GATE_TESTS,
          gateId: gate.id,
          tier: parsedManifest.tier,
          message: `${parsedManifest.tier} 档自定义门禁 "${gate.id}" 必须声明非空 testFiles`,
        });
      }
      continue;
    }

    for (const testFile of gate.testFiles) {
      if (!snapshot.fileSet.has(testFile)) {
        const waiver = findMatchingWaiver(activeWaivers, gate.id, VIOLATION_CODES.MISSING_GATE_TESTS);
        if (waiver) {
          waived.push({ waiverId: waiver.id, gateId: gate.id, rule: VIOLATION_CODES.MISSING_GATE_TESTS });
        } else {
          violations.push({
            code: VIOLATION_CODES.MISSING_GATE_TESTS,
            gateId: gate.id,
            path: testFile,
            message: `门禁 "${gate.id}" 声明的测试文件 "${testFile}" 不存在`,
          });
        }
      }
    }
  }

  // Parse gate-report if supplied (needed both for sentinel reverse-inference and --ci verification)
  let parsedReport = null;
  if (report !== undefined && report !== null) {
    try {
      parsedReport = parseGateReport(report);
    } catch (error) {
      violations.push({
        code: VIOLATION_CODES.INVALID_GATE_REPORT,
        message: error.message,
      });
    }
  } else if (normalizedMode === 'ci') {
    violations.push({
      code: VIOLATION_CODES.MISSING_GATE_REPORT,
      message: '--ci 验真模式要求提供有效的 gate-report.json',
    });
  }

  // Stage 6: Double-insurance unregistered-gate sentinel
  const reportedUnregisteredKeys = new Set();
  function pushUnregistered(key, violation) {
    if (reportedUnregisteredKeys.has(key)) return;
    const targetId = violation.gateId ?? violation.path ?? violation.script ?? `${violation.workflow}#${violation.job}`;
    const waiver = findMatchingWaiver(activeWaivers, targetId, VIOLATION_CODES.UNREGISTERED_GATE);
    if (waiver) {
      waived.push({ waiverId: waiver.id, gateId: targetId, rule: VIOLATION_CODES.UNREGISTERED_GATE });
      return;
    }
    reportedUnregisteredKeys.add(key);
    violations.push({
      code: VIOLATION_CODES.UNREGISTERED_GATE,
      ...violation,
    });
  }

  // 6a. Fixed entry #1: .github/workflows/*.yml / *.yaml reverse-inference
  for (const [wfPath, wfInfo] of workflowJobMaps.entries()) {
    if (!WORKFLOW_PATH_RE.test(wfPath)) continue;

    // Inspect each job in workflow
    for (const [jobName, job] of wfInfo.jobs.entries()) {
      const invokedScripts = new Set(job.scripts);
      const invokedFiles = new Set(job.files.filter((f) => snapshot.fileSet.has(f)));
      let hasGateSignal = invokedScripts.size > 0 || invokedFiles.size > 0;

      for (const cmd of job.commands) {
        const inspected = inspectShellCommand(cmd, snapshot.fileSet);
        for (const s of inspected.scripts) invokedScripts.add(s);
        for (const f of inspected.files) invokedFiles.add(f);
        if (inspected.hasGateTool || inspected.files.length > 0) hasGateSignal = true;
      }

      for (const scriptName of invokedScripts) {
        const scriptCmd = snapshot.packageScripts[scriptName];
        const gateLike = isGateLikePackageScript(scriptName, scriptCmd, parsedManifest.watchGlobs, snapshot.fileSet);
        if (gateLike) hasGateSignal = true;
        if (!registeredScripts.has(scriptName) && gateLike) {
          pushUnregistered(`script:${scriptName}`, {
            source: 'workflow',
            workflow: wfPath,
            job: jobName,
            script: scriptName,
            message: `workflow "${wfPath}#${jobName}" 调用了未登记门禁脚本 "${scriptName}"`,
          });
        }
        if (typeof scriptCmd === 'string' && !registeredScripts.has(scriptName)) {
          const nested = inspectShellCommand(scriptCmd, snapshot.fileSet);
          for (const nestedFile of nested.files) {
            if (!registeredFiles.has(nestedFile)) {
              hasGateSignal = true;
              pushUnregistered(`file:${nestedFile}`, {
                source: 'workflow',
                workflow: wfPath,
                job: jobName,
                script: scriptName,
                path: nestedFile,
                message: `workflow "${wfPath}#${jobName}" 经脚本 "${scriptName}" 执行了未登记仓内脚本 "${nestedFile}"`,
              });
            }
          }
        }
      }

      for (const invokedFile of invokedFiles) {
        if (!registeredFiles.has(invokedFile)) {
          pushUnregistered(`file:${invokedFile}`, {
            source: 'workflow',
            workflow: wfPath,
            job: jobName,
            path: invokedFile,
            message: `workflow "${wfPath}#${jobName}" 直接执行了未登记仓内脚本 "${invokedFile}"`,
          });
        }
      }

      if (hasGateSignal && !registeredWorkflowJobs.has(`${wfPath}::${jobName}`)) {
        pushUnregistered(`wfjob:${wfPath}::${jobName}`, {
          source: 'workflow',
          workflow: wfPath,
          job: jobName,
          message: `workflow "${wfPath}" 的检查任务 "${jobName}" 未在 ciBindings 中登记`,
        });
      }
    }

    // Inspect top-level workflow commands (e.g. raw YAML without structured job map)
    if (!wfInfo.hasJobMap && wfInfo.topCommands.length > 0) {
      let hasGateSignal = false;
      for (const cmd of wfInfo.topCommands) {
        const inspected = inspectShellCommand(cmd, snapshot.fileSet);
        if (inspected.hasGateTool || inspected.files.length > 0) hasGateSignal = true;
        for (const scriptName of inspected.scripts) {
          const scriptCmd = snapshot.packageScripts[scriptName];
          if (isGateLikePackageScript(scriptName, scriptCmd, parsedManifest.watchGlobs, snapshot.fileSet)) {
            hasGateSignal = true;
            if (!registeredScripts.has(scriptName)) {
              pushUnregistered(`script:${scriptName}`, {
                source: 'workflow',
                workflow: wfPath,
                script: scriptName,
                message: `workflow "${wfPath}" 调用了未登记门禁脚本 "${scriptName}"`,
              });
            }
          }
        }
        for (const invokedFile of inspected.files) {
          if (!registeredFiles.has(invokedFile)) {
            pushUnregistered(`file:${invokedFile}`, {
              source: 'workflow',
              workflow: wfPath,
              path: invokedFile,
              message: `workflow "${wfPath}" 直接执行了未登记仓内脚本 "${invokedFile}"`,
            });
          }
        }
      }
      if (hasGateSignal && !registeredWorkflows.has(wfPath)) {
        pushUnregistered(`wf:${wfPath}`, {
          source: 'workflow',
          workflow: wfPath,
          message: `包含检查命令的 workflow "${wfPath}" 未在 ciBindings 中登记`,
        });
      }
    }
  }

  // 6b. Fixed entry #2: package.json#scripts reverse-inference
  for (const [scriptName, scriptCmd] of Object.entries(snapshot.packageScripts)) {
    if (registeredScripts.has(scriptName)) continue;
    if (isGateLikePackageScript(scriptName, scriptCmd, parsedManifest.watchGlobs, snapshot.fileSet)) {
      pushUnregistered(`script:${scriptName}`, {
        source: 'package-scripts',
        script: scriptName,
        command: scriptCmd,
        message: `package.json#scripts["${scriptName}"] 属于检查类脚本但未在治理清单登记`,
      });
    }
  }

  // 6c. Fixed entry #3: gate-report.json reverse-inference
  if (parsedReport) {
    for (const entry of parsedReport.gates) {
      if (!registeredAllIds.has(entry.id)) {
        pushUnregistered(`report:${entry.id}`, {
          source: 'gate-report',
          gateId: entry.id,
          message: `gate-report.json 包含未在治理清单登记的门禁 "${entry.id}"`,
        });
      }
    }
  }

  // 6d. Insurance #2: watchGlobs file matching (non-matching helper scripts in mixed dirs are NOT flagged)
  for (const file of snapshot.fileSet) {
    if (registeredFiles.has(file) || registeredWorkflows.has(file)) continue;
    if (parsedManifest.watchGlobs.some((glob) => matchGlob(glob, file))) {
      pushUnregistered(`file:${file}`, {
        source: 'watch-globs',
        path: file,
        message: `命中 watchGlobs 的文件 "${file}" 未在治理清单中登记`,
      });
    }
  }

  const usingMergeProof = Boolean(
    normalizedMode === 'ci'
    && parsedReport
    && snapshot.mergeProof
    && parsedReport.commitSha === snapshot.mergeProof.headSha
  );
  const expectedReportSha = usingMergeProof ? snapshot.mergeProof.headSha : snapshot.commitSha;

  const optedIn = parsedManifest.entrypoints.includes(GATE_PLAN_PATH);
  let assessment;
  if (optedIn) {
    try {
      const plans = buildGatePlans(parsedManifest, repoSnapshot.gatePlan, repoSnapshot.workflows);
      const timing = normalizedMode === 'ci' ? ciTiming : 'local-ci';
      if (!Object.hasOwn(plans, timing) || (normalizedMode === 'ci' && timing === 'local-ci')) {
        throw new Error('无效的 CI 执行时机');
      }
      if (parsedReport) {
        assessment = assessGatePlan(plans[timing], parsedReport, {
          ...expectedExecution,
          repository: parsedBinding.repository,
          commitSha: expectedReportSha,
          ...(usingMergeProof && { baseSha: snapshot.mergeProof.baseSha }),
          planDigest: repoSnapshot.planDigest,
          worktreeDigest: repoSnapshot.worktreeDigest,
        });
        if (normalizedMode === 'ci' && (!expectedExecution?.baseSha || !expectedExecution?.testedSha
          || !expectedExecution?.runId || !expectedExecution?.attempt)) {
          assessment.ok = false;
          assessment.problems.push('缺少外部指定的基线、受测提交、运行号或尝试次数');
        }
        if (usingMergeProof && Array.isArray(parsedReport.execution?.unselected) && parsedReport.execution.unselected.length > 0) {
          assessment.ok = false;
          assessment.problems.push('合并主线实证不接受含未选中条件门禁的 PR 首轮回执');
        }
        if (!assessment.ok) {
          const issue = { code: VIOLATION_CODES.INVALID_GATE_REPORT, message: assessment.problems.join('；') };
          if (parsedManifest.tier === 'observe') warnings.push(issue);
          else violations.push(issue);
        }
      }
    } catch (error) {
      violations.push({ code: VIOLATION_CODES.INVALID_MANIFEST, message: error.message });
    }
  }

  // Stage 7: gate-report.json repository/mode/SHA consistency, zero unexpected skipped, and CI completeness
  let reportShaMatched = false;
  const expectedCiGateIds = new Set();
  if (parsedReport) {
    if (parsedReport.repository !== undefined && parsedReport.repository !== parsedBinding.repository) {
      violations.push({
        code: VIOLATION_CODES.INVALID_GATE_REPORT,
        field: 'repository',
        reason: 'repository-mismatch',
        expected: parsedBinding.repository,
        actual: parsedReport.repository,
        message: `gate-report.json 的 repository (${parsedReport.repository}) 与控制端绑定仓库 (${parsedBinding.repository}) 不一致`,
      });
    }

    if (normalizedMode === 'ci' && parsedReport.mode !== undefined && parsedReport.mode !== 'ci') {
      violations.push({
        code: VIOLATION_CODES.INVALID_GATE_REPORT,
        field: 'mode',
        reason: 'mode-mismatch',
        expected: 'ci',
        actual: parsedReport.mode,
        message: `--ci 模式下拒绝非 CI 报告（gate-report.json.mode="${parsedReport.mode}"）`,
      });
    }

    if (snapshot.commitSha !== undefined) {
      if (usingMergeProof) {
        if (parsedReport.execution?.baseSha !== snapshot.mergeProof.baseSha) {
          violations.push({
            code: VIOLATION_CODES.REPORT_SHA_MISMATCH,
            expected: snapshot.mergeProof.baseSha,
            actual: parsedReport.execution?.baseSha ?? null,
            message: `合并提交 PR 回执的 baseSha (${parsedReport.execution?.baseSha ?? '缺失'}) 与第一父提交 (${snapshot.mergeProof.baseSha}) 不一致`,
          });
        } else if (Array.isArray(parsedReport.execution?.unselected) && parsedReport.execution.unselected.length > 0) {
          violations.push({
            code: VIOLATION_CODES.INVALID_GATE_REPORT,
            field: 'execution.unselected',
            reason: 'merge-proof-unselected-gates',
            message: `合并主线实证不接受含未选中条件门禁（${parsedReport.execution.unselected.join(', ')}）的 PR 首轮回执`,
          });
        } else {
          reportShaMatched = true;
        }
      } else if (parsedReport.commitSha !== snapshot.commitSha) {
        violations.push({
          code: VIOLATION_CODES.REPORT_SHA_MISMATCH,
          expected: snapshot.commitSha,
          actual: parsedReport.commitSha,
          message: `gate-report.json 的 commitSha (${parsedReport.commitSha}) 与当前提交 (${snapshot.commitSha}) 不一致`,
        });
      } else {
        reportShaMatched = true;
      }
    } else if (normalizedMode === 'ci') {
      violations.push({
        code: VIOLATION_CODES.REPORT_SHA_MISMATCH,
        expected: null,
        actual: parsedReport.commitSha,
        message: '--ci 模式缺少 repoSnapshot.commitSha，无法核对 gate-report.json 的 commitSha 一致性',
      });
    }

    if (normalizedMode === 'ci') {
      const reportByGateId = new Map(parsedReport.gates.map((g) => [g.id, g]));

      for (const entry of parsedReport.gates) {
        if (entry.skipped || entry.status === 'skipped') {
          const waiver = findMatchingWaiver(activeWaivers, entry.id, VIOLATION_CODES.UNEXPECTED_SKIPPED_GATE);
          if (waiver) {
            waived.push({ waiverId: waiver.id, gateId: entry.id, rule: VIOLATION_CODES.UNEXPECTED_SKIPPED_GATE });
          } else {
            violations.push({
              code: VIOLATION_CODES.UNEXPECTED_SKIPPED_GATE,
              gateId: entry.id,
              ...(entry.skipReason && { skipReason: entry.skipReason }),
              message: `--ci 模式下门禁 "${entry.id}" 出现未经双签豁免的 skipped 状态`,
            });
          }
          continue;
        }

        if (entry.status === 'fail' || entry.status === 'error') {
          if (parsedManifest.tier === 'observe') {
            warnings.push({
              code: VIOLATION_CODES.GATE_FAILED,
              gateId: entry.id,
              status: entry.status,
              violations: entry.violations,
              message: `observe 档门禁 "${entry.id}" 执行结果为 ${entry.status}（仅观察记录）`,
            });
          } else {
            const waiver = findMatchingWaiver(activeWaivers, entry.id, VIOLATION_CODES.GATE_FAILED);
            if (waiver) {
              waived.push({ waiverId: waiver.id, gateId: entry.id, rule: VIOLATION_CODES.GATE_FAILED });
            } else {
              violations.push({
                code: VIOLATION_CODES.GATE_FAILED,
                gateId: entry.id,
                status: entry.status,
                violations: entry.violations,
                message: `门禁 "${entry.id}" 执行失败（status=${entry.status}）`,
              });
            }
          }
        }
      }

      // Collect all gates bound to required CI jobs (directly or via orchestrator.gates)
      for (const ci of parsedManifest.ciBindings) {
        if (!ci.required || (optedIn && !ci.timings.includes(ciTiming))) continue;
        for (const refId of ci.gates) {
          if (registeredGateIds.has(refId)) {
            expectedCiGateIds.add(refId);
          } else {
            const orch = parsedManifest.orchestrators.find((o) => o.id === refId);
            if (orch) {
              for (const g of orch.gates) expectedCiGateIds.add(g);
            }
          }
        }
      }

      // Every required pr-ci template slot (unless slot itself is waived) must be bound in required ciBindings
      const waivedSlots = new Set(
        slotCheck.waived
          .filter((item) => item.rule === VIOLATION_CODES.MISSING_REQUIRED_SLOT)
          .map((item) => item.gateId),
      );
      for (const slotId of slotCheck.templateSpec.requiredSlotIds) {
        const slotDef = slotCheck.templateSpec.slots[slotId];
        if (!slotDef?.timings?.includes(optedIn ? ciTiming : 'pr-ci') || waivedSlots.has(slotId)) continue;
        const fulfillingGates = parsedManifest.gates.filter((g) => g.fulfillsSlots.includes(slotId));
        if (fulfillingGates.length === 0) continue; // already reported as missing-required-slot
        const boundFulfilling = fulfillingGates.filter((g) => expectedCiGateIds.has(g.id));
        if (boundFulfilling.length === 0) {
          const waiver = findMatchingWaiver(activeWaivers, slotId, VIOLATION_CODES.MISSING_GATE_RESULT);
          if (waiver) {
            waived.push({ waiverId: waiver.id, gateId: slotId, rule: VIOLATION_CODES.MISSING_GATE_RESULT });
          } else {
            violations.push({
              code: VIOLATION_CODES.MISSING_GATE_RESULT,
              slot: slotId,
              reason: 'unbound-ci-slot',
              message: `--ci 模式下必选 pr-ci 槽位 "${slotId}" 未绑定到任何 required ciBindings`,
            });
          }
        }
      }

      if (expectedCiGateIds.size === 0) {
        violations.push({
          code: VIOLATION_CODES.MISSING_GATE_RESULT,
          reason: 'no-required-ci-gates',
          message: '--ci 模式下缺少有效的必选 CI 门禁绑定（ciBindings 为空、无 required 绑定或仅引用空门禁编排器）',
        });
      }

      if (parsedReport.gates.length === 0) {
        violations.push({
          code: VIOLATION_CODES.MISSING_GATE_RESULT,
          reason: 'empty-gate-report',
          message: '--ci 模式下 gate-report.json 的 gates 不能为空',
        });
      }

      for (const gateId of expectedCiGateIds) {
        if (reportByGateId.has(gateId)) continue;
        const waiver = findMatchingWaiver(activeWaivers, gateId, VIOLATION_CODES.MISSING_GATE_RESULT);
        if (waiver) {
          waived.push({ waiverId: waiver.id, gateId, rule: VIOLATION_CODES.MISSING_GATE_RESULT });
        } else {
          violations.push({
            code: VIOLATION_CODES.MISSING_GATE_RESULT,
            gateId,
            message: `--ci 模式下必选 CI 门禁 "${gateId}" 缺少 gate-report.json 执行结果`,
          });
        }
      }
    }
  }

  const ok = violations.length === 0;
  const ciVerified = normalizedMode === 'ci'
    && ok
    && parsedReport !== null
    && reportShaMatched
    && (!optedIn || assessment?.ok === true)
    && expectedCiGateIds.size > 0
    && parsedReport.gates.length > 0;

  return deepFreeze({
    ok,
    mode: normalizedMode,
    tier: parsedManifest.tier,
    template: parsedManifest.template,
    traits: parsedManifest.traits,
    violations,
    warnings,
    waived,
    summary: {
      requiredSlots: slotCheck.templateSpec.requiredSlotIds,
      registeredGates: allGates.map((g) => g.id).sort(),
      customGates: allGates.filter((g) => g.custom).map((g) => g.id).sort(),
      ciVerified,
      ...(optedIn && { executionVerified: assessment?.ok === true }),
    },
  });
}

// --- 4-Dimension Takeover Health Aggregation ---

const STATUS_ALIASES = Object.freeze({
  healthy: 'pass',
  pass: 'pass',
  passed: 'pass',
  ok: 'pass',
  ready: 'pass',
  match: 'pass',
  observing: 'observing',
  observe: 'observing',
  pending: 'pending-verification',
  'pending-verification': 'pending-verification',
  unverified: 'pending-verification',
  drifted: 'drifted',
  stale: 'drifted',
  outdated: 'drifted',
  'needs-attention': 'needs-attention',
  fail: 'needs-attention',
  failed: 'needs-attention',
  blocked: 'needs-attention',
  conflict: 'needs-attention',
  missing: 'needs-attention',
  unconfigured: 'needs-attention',
  invalid: 'needs-attention',
  error: 'needs-attention',
  disabled: 'needs-attention',
  unknown: 'unknown',
  unreachable: 'unknown',
  unavailable: 'unknown',
});

function normalizeRawStatusToken(value) {
  if (typeof value !== 'string') return 'unknown';
  const key = value.trim().toLowerCase();
  return STATUS_ALIASES[key] ?? 'unknown';
}

function summarizeCheckItems(items) {
  const blocking = items.filter((entry) => entry && entry.blocking !== false);
  if (blocking.length === 0) {
    return { status: 'unknown', reason: '缺少可判定的阻塞级巡检项' };
  }
  const reasonsByStatus = {
    unknown: [],
    drifted: [],
    'needs-attention': [],
    'pending-verification': [],
    observing: [],
  };

  for (const item of blocking) {
    const effective = item.injectionStatus
      ? normalizeRawStatusToken(item.injectionStatus)
      : normalizeRawStatusToken(item.status);
    const label = item.name ?? item.id ?? '检查项';
    const detail = item.detail ?? item.reason;
    if (effective === 'unknown') {
      reasonsByStatus.unknown.push(`${label}: ${detail ?? '外部不可达或状态未知'}`);
    } else if (effective === 'drifted') {
      reasonsByStatus.drifted.push(`${label}: ${detail ?? '已漂移'}`);
    } else if (effective === 'needs-attention') {
      reasonsByStatus['needs-attention'].push(`${label}: ${detail ?? '需关注'}`);
    } else if (effective === 'pending-verification') {
      reasonsByStatus['pending-verification'].push(`${label}: ${detail ?? '等待实证'}`);
    } else if (effective === 'observing') {
      reasonsByStatus.observing.push(`${label}: ${detail ?? '观察档运行中'}`);
    }
  }

  for (const state of ['unknown', 'drifted', 'needs-attention', 'pending-verification', 'observing']) {
    if (reasonsByStatus[state].length > 0) {
      return { status: state, reason: reasonsByStatus[state][0] };
    }
  }
  return { status: 'pass', reason: '全部阻塞项通过' };
}

function normalizeDimension(name, input) {
  if (input === undefined || input === null) {
    return { status: 'unknown', reason: `${name} 维度缺失或不可达` };
  }
  if (typeof input === 'string') {
    const status = normalizeRawStatusToken(input);
    return {
      status,
      reason: status === 'pass' ? `${name} 正常` : `${name} 状态为 ${input}`,
    };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { status: 'unknown', reason: `${name} 维度输入无效` };
  }

  if (input.reachable === false || input.unavailable === true) {
    return { status: 'unknown', reason: input.reason ?? `${name} 外部来源不可达` };
  }

  if (input.drifted === true
    || input.workflowBlobDrifted === true
    || input.hookDrifted === true
    || (typeof input.workflowBlob === 'string'
      && typeof input.expectedWorkflowBlob === 'string'
      && input.workflowBlob !== input.expectedWorkflowBlob)) {
    return { status: 'drifted', reason: input.reason ?? `${name} 发生配置或工作流/Hook 漂移` };
  }

  if (Array.isArray(input.checks)) {
    return summarizeCheckItems(input.checks);
  }
  if (Array.isArray(input.items)) {
    return summarizeCheckItems(input.items);
  }

  if (typeof input.status === 'string') {
    let status = normalizeRawStatusToken(input.status);
    if (status === 'pass' && input.tier === 'observe') {
      status = 'observing';
    }
    return {
      status,
      ...(input.tier !== undefined && { tier: input.tier }),
      reason: input.reason ?? (status === 'pass' ? `${name} 正常` : `${name} 状态为 ${status}`),
    };
  }

  // Compatible with direct verifyGovernanceCompliance() output
  if (typeof input.ok === 'boolean') {
    if (!input.ok) {
      const firstMsg = Array.isArray(input.violations) && input.violations[0]?.message
        ? input.violations[0].message
        : `${name} 验真未通过`;
      return {
        status: 'needs-attention',
        ...(input.tier !== undefined && { tier: input.tier }),
        reason: firstMsg,
      };
    }
    if (input.tier === 'observe') {
      return {
        status: 'observing',
        tier: 'observe',
        reason: input.reason ?? `${name} 处于 observe 观察档`,
      };
    }
    return {
      status: 'pass',
      ...(input.tier !== undefined && { tier: input.tier }),
      reason: input.reason ?? `${name} 静态验真通过`,
    };
  }

  return { status: 'unknown', reason: `${name} 维度缺少可判定状态字段` };
}

/**
 * 4 维接管健康归并纯函数：
 * 维度：delivery（接入/workflowBlob）、injection（Hook/注入）、docs（文档治理）、code（代码治理）。
 * 原则：
 * - 任一维度不可达/未知 -> unknown
 * - 任一维度发生 workflowBlob / Hook / 规则漂移 -> drifted
 * - 任一维度失败/缺失/冲突/合规不通过 -> needs-attention
 * - 任一维度显式等待实证，或 4 维静态全齐但 hasVerifiedCiReport !== true -> pending-verification
 * - 任一维度处于 observe 观察档 -> observing
 * - 仅当 4 维全为 pass 且 hasVerifiedCiReport === true 时才返回 healthy，绝不伪造 healthy
 */
export function summarizeTakeoverHealth({
  delivery,
  injection,
  docs,
  code,
  hasVerifiedCiReport = false,
} = {}) {
  const verifiedCi = hasVerifiedCiReport === true;
  const dimensions = {
    delivery: normalizeDimension('delivery', delivery),
    injection: normalizeDimension('injection', injection),
    docs: normalizeDimension('docs', docs),
    code: normalizeDimension('code', code),
  };

  const entries = Object.entries(dimensions);
  const byStatus = (target) => entries.filter(([, dim]) => dim.status === target);

  let status;
  let reasons;

  const unknowns = byStatus('unknown');
  const drifted = byStatus('drifted');
  const attention = byStatus('needs-attention');
  const pending = byStatus('pending-verification');
  const observing = byStatus('observing');

  if (unknowns.length > 0) {
    status = 'unknown';
    reasons = unknowns.map(([name, dim]) => `${name}: ${dim.reason}`);
  } else if (drifted.length > 0) {
    status = 'drifted';
    reasons = drifted.map(([name, dim]) => `${name}: ${dim.reason}`);
  } else if (attention.length > 0) {
    status = 'needs-attention';
    reasons = attention.map(([name, dim]) => `${name}: ${dim.reason}`);
  } else if (pending.length > 0) {
    status = 'pending-verification';
    reasons = pending.map(([name, dim]) => `${name}: ${dim.reason}`);
  } else if (observing.length > 0) {
    status = 'observing';
    reasons = observing.map(([name, dim]) => `${name}: ${dim.reason}`);
  } else if (!verifiedCi) {
    status = 'pending-verification';
    reasons = ['4 维静态检查已齐备，但尚无与当前提交 SHA 匹配的首轮 CI gate-report.json 实证'];
  } else {
    status = 'healthy';
    reasons = ['4 维接管检查全部通过，且已完成首轮提交 SHA 对齐的 CI 实证'];
  }

  return deepFreeze({
    status,
    healthy: status === 'healthy',
    hasVerifiedCiReport: verifiedCi,
    dimensions,
    reasons,
  });
}

/**
 * 为合并审批卡与真实交付构建完全只读的候选代码治理摘要（C0 纯函数）：
 * - 严格按 40 位小写 hex candidateSha 匹配 gate-report.json；SHA 或仓库不匹配时一律忽略，绝不透传旧绿灯。
 * - 当同时具备控制端权威绑定与候选提交的 docs/code-governance.json 时，运行绑定与双签豁免对账，
 *   识别绕过本机降档（binding-mismatch）、未批/篡改/过期豁免（unapproved-waiver）、缩窄受保护路径或损坏清单。
 * - 若既无匹配当前候选 SHA 的门禁回执，也无任何绑定/豁免冲突，返回 null 以便旧 PR/未接入仓库平滑降级。
 */
export function summarizeCandidateCodeGovernance({
  candidateSha,
  repository,
  report,
  binding,
  approvedWaivers = [],
  manifest,
  now,
} = {}) {
  if (typeof candidateSha !== 'string' || !SHA40_RE.test(candidateSha)) {
    return null;
  }

  let parsedBinding = null;
  if (binding !== undefined && binding !== null) {
    try {
      parsedBinding = parseGovernanceBinding(binding);
    } catch {
      parsedBinding = null;
    }
  }

  const effectiveRepository = isValidRepository(repository)
    ? repository
    : parsedBinding?.repository ?? null;

  let reportSummary = null;
  if (report !== undefined && report !== null) {
    try {
      const parsedReport = parseGateReport(report);
      const shaMatches = parsedReport.commitSha === candidateSha;
      const repoMatches = parsedReport.repository === undefined
        || effectiveRepository === null
        || parsedReport.repository.toLowerCase() === effectiveRepository.toLowerCase();
      if (shaMatches && repoMatches) {
        let passed = 0;
        let failed = 0;
        let warned = 0;
        let skipped = 0;
        let durationMs = 0;
        const gates = parsedReport.gates.map((entry) => {
          durationMs += entry.durationMs;
          if (entry.skipped || entry.status === 'skipped') skipped += 1;
          else if (entry.status === 'pass') passed += 1;
          else if (entry.status === 'warn') warned += 1;
          else if (entry.status === 'fail' || entry.status === 'error') failed += 1;
          return {
            id: entry.id,
            status: entry.status,
            durationMs: entry.durationMs,
            skipped: entry.skipped,
            ...(entry.skipReason !== undefined && { skipReason: entry.skipReason }),
            violationCount: entry.violations.length,
            ...(entry.violations.length > 0 && {
              violations: entry.violations.map((v) => ({
                code: v.code,
                message: v.message,
                ...(v.path !== undefined && { path: v.path }),
                ...(v.line !== undefined && { line: v.line }),
              })),
            }),
            ...(entry.command !== undefined && { command: entry.command }),
            ...(entry.script !== undefined && { script: entry.script }),
            ...(entry.anchor !== undefined && { anchor: entry.anchor }),
          };
        });
        reportSummary = {
          commitSha: parsedReport.commitSha,
          mode: parsedReport.mode ?? null,
          generatedAt: parsedReport.generatedAt ?? null,
          total: parsedReport.gates.length,
          passed,
          failed,
          warned,
          skipped,
          durationMs,
          gates,
        };
      }
    } catch {
      // 损坏或无法解析的 gate-report.json 在只读摘要中静默忽略，避免阻塞旧 PR 审批。
      reportSummary = null;
    }
  }

  const conflicts = [];
  if (parsedBinding && manifest !== undefined && manifest !== null) {
    let parsedManifest = null;
    try {
      parsedManifest = parseCodeGovernanceManifest(manifest);
    } catch (error) {
      conflicts.push({
        code: VIOLATION_CODES.INVALID_MANIFEST,
        message: error.message,
      });
    }
    if (parsedManifest) {
      conflicts.push(...reconcileBinding(parsedManifest, parsedBinding));
      const parsedApproved = parseApprovedWaiverList(approvedWaivers);
      const validApproved = parsedApproved.ok ? parsedApproved.waivers : [];
      const nowMs = parseNowMs(now);
      const evaluationNowMs = Number.isNaN(nowMs) ? null : nowMs;
      const waiverCheck = reconcileWaivers(parsedManifest.waivers, validApproved, parsedBinding, evaluationNowMs);
      conflicts.push(...waiverCheck.violations);
    }
  }

  if (!reportSummary && conflicts.length === 0) {
    return null;
  }

  const governanceUrl = effectiveRepository
    ? `/xieshu/repo-governance/?repository=${encodeURIComponent(effectiveRepository)}`
    : '/xieshu/repo-governance/';

  return deepFreeze({
    candidateSha,
    repository: effectiveRepository,
    governanceUrl,
    binding: parsedBinding
      ? {
          repository: parsedBinding.repository,
          template: parsedBinding.template,
          traits: [...parsedBinding.traits],
          tier: parsedBinding.tier,
          manifestPath: parsedBinding.manifestPath,
          ...(parsedBinding.revision !== undefined && { revision: parsedBinding.revision }),
        }
      : null,
    report: reportSummary,
    conflicts,
  });
}
