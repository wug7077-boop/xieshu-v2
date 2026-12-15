import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import proto from '@temporalio/proto';
import ts from 'typescript';
import { createLiveDeliverySource } from '../packages/experiment-records/src/live-deliveries.mjs';
import { slicePrCoreState, slicePrProjection } from '../packages/experiment-records/src/live-slice-pr-delivery.mjs';
import { deliveryReadback } from '../packages/precommit-workbench/src/delivery-readback.mjs';
import { deliverySummary, phaseLabel, rules } from '../packages/precommit-workbench/client/gate-rules.js';
import { credentialPath } from '../src/control/communication-access.mjs';
import { threadDeliveryTerminal } from '../src/control/communication-drive.mjs';
import { runCommunicationScheduleGuard } from '../src/control/communication-schedule-guard.mjs';
import { consumeDeliveryTransitions } from '../src/control/delivery-transition-consumer.mjs';
import { issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { sliceDeliveryManifest } from '../src/control/slice-pr-activities.mjs';
import { transitionEvent } from '../src/domain/delivery-core.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { deliveryTerminalPhase, mainAgentDrive } from '../src/domain/main-agent-drive.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const deliveryCorePath = path.join(rootDir, 'src/engine/delivery-core-v2.ts');
const slicePrPath = path.join(rootDir, 'src/engine/slice-pr-delivery.ts');

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const SHA_M = 'd'.repeat(40);
const HASH_P = '1'.repeat(64);
const HASH_M = '2'.repeat(64);
const RUN_ID = '9aa109e4-7f5e-4af3-9d69-a797bc7e9321';
const ALT_RUN_ID = 'f0d511ae-5fb9-43ad-972f-e379d0410991';
const REPO = 'local/phase-compat';

const MALFORMED_PHASES = [
  null,
  undefined,
  '',
  ' ',
  123,
  true,
  {},
  ['merged'],
  '__proto__',
  'constructor',
  'toString',
  'MERGED',
  'merged\n',
  'awaiting-approval ',
];

const UNKNOWN_PHASES = [
  'future-delivery-phase',
  'awaiting-canary-check',
  'awaiting-slice-rebase',
];

function payload(...values) {
  return {
    payloads: values.map(value => ({
      metadata: { encoding: 'anNvbi9wbGFpbg==' },
      data: Buffer.from(JSON.stringify(value)).toString('base64'),
    })),
  };
}

function fakeConnection() {
  return { async ensureConnected() {}, async close() {} };
}

function stringLiteral(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function stringArrayLiteral(node) {
  if (!ts.isArrayLiteralExpression(node)) return null;
  const items = [];
  for (const element of node.elements) {
    const value = stringLiteral(element);
    if (value === null) return null;
    items.push(value);
  }
  return items;
}

function locationOf(node, sourceFile) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${sourceFile.fileName}:${line + 1}:${character + 1}`;
}

function isPhasePropertyName(name) {
  if (ts.isIdentifier(name)) return name.text === 'phase';
  if (stringLiteral(name) === 'phase') return true;
  if (ts.isComputedPropertyName(name)) return stringLiteral(name.expression) === 'phase';
  return false;
}

function isDirectPhaseAssignment(node) {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
  const left = unwrapParens(node.left);
  if (ts.isPropertyAccessExpression(left) && left.name.text === 'phase') return true;
  if (ts.isElementAccessExpression(left) && stringLiteral(left.argumentExpression) === 'phase') return true;
  return false;
}

function unwrapParens(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * Evaluate the gateChanged phase conditional AST against actual manifest entries so that
 * adding a gate-specific phase branch or a new stagePhase entry is discovered automatically.
 */
function evaluateGateChangedExpr(node, gate, stagePhase, sourceFile) {
  const expr = unwrapParens(node);
  const literal = stringLiteral(expr);
  if (literal !== null) return literal;

  if (ts.isConditionalExpression(expr)) {
    const cond = unwrapParens(expr.condition);
    let matched = null;
    // ['candidate-review', 'merge-review'].includes(context.gate.id)
    if (ts.isCallExpression(cond) &&
        ts.isPropertyAccessExpression(cond.expression) &&
        cond.expression.name.text === 'includes' &&
        cond.arguments.length === 1 &&
        cond.arguments[0].getText(sourceFile) === 'context.gate.id') {
      const list = stringArrayLiteral(cond.expression.expression);
      if (list) matched = list.includes(gate.id);
    }
    // context.gate.id === 'publication-readback'
    if (matched === null && ts.isBinaryExpression(cond) &&
        cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      const leftText = cond.left.getText(sourceFile);
      const rightText = cond.right.getText(sourceFile);
      const rightLit = stringLiteral(cond.right);
      const leftLit = stringLiteral(cond.left);
      if (leftText === 'context.gate.id' && rightLit !== null) matched = gate.id === rightLit;
      else if (rightText === 'context.gate.id' && leftLit !== null) matched = gate.id === leftLit;
    }
    if (matched === null) {
      throw new Error(`无法解析 gateChanged 阶段条件: ${cond.getText(sourceFile)}`);
    }
    return evaluateGateChangedExpr(matched ? expr.whenTrue : expr.whenFalse, gate, stagePhase, sourceFile);
  }

  // stagePhase[context.stage] ?? 'evaluating-gates'
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    const left = unwrapParens(expr.left);
    const fallback = stringLiteral(expr.right);
    if (ts.isElementAccessExpression(left) && left.expression.getText(sourceFile) === 'stagePhase' && fallback !== null) {
      return Object.hasOwn(stagePhase, gate.timing) ? stagePhase[gate.timing] : fallback;
    }
  }

  throw new Error(`无法解析 gateChanged 阶段表达式: ${expr.getText(sourceFile)}`);
}

/**
 * Extract reachable state.phase values directly from src/engine/delivery-core-v2.ts AST
 * combined with the real ordinary and slice gate manifests. Fails loudly if an
 * unrecognized dynamic phase expression is introduced.
 */
function extractReachableDeliveryCorePhases(sourceText, {
  ordinaryManifest = issueDeliveryManifest,
  fixedSliceManifest = sliceDeliveryManifest(0),
  repairableSliceManifest = sliceDeliveryManifest(1),
} = {}) {
  const sourceFile = ts.createSourceFile('delivery-core-v2.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const stagePhase = {};
  let gateChangedPhaseExpr = null;

  const modes = {
    ordinary: new Set(),
    sliceFixed: new Set(),
    sliceRepairable: new Set(),
    catchPhases: new Set(),
  };

  function addTo(targets, phase) {
    for (const mode of targets) modes[mode].add(phase);
  }

  // Pass 1: collect stagePhase mapping and gateChanged phase expression.
  function scanDeclarations(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'stagePhase' &&
        node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = ts.isIdentifier(prop.name) ? prop.name.text : stringLiteral(prop.name);
        const value = stringLiteral(prop.initializer);
        if (key === null || value === null) {
          throw new Error(`无法解析 stagePhase 条目: ${prop.getText(sourceFile)}`);
        }
        stagePhase[key] = value;
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'gateChanged' && node.body) {
      const findPhaseDecl = inner => {
        if (ts.isVariableDeclaration(inner) && ts.isIdentifier(inner.name) && inner.name.text === 'phase' && inner.initializer) {
          gateChangedPhaseExpr = inner.initializer;
        }
        ts.forEachChild(inner, findPhaseDecl);
      };
      findPhaseDecl(node.body);
    }
    ts.forEachChild(node, scanDeclarations);
  }
  scanDeclarations(sourceFile);

  assert.ok(Object.keys(stagePhase).length > 0, 'delivery-core-v2.ts 必须定义 stagePhase');
  assert.ok(gateChangedPhaseExpr, 'delivery-core-v2.ts 必须定义 gateChanged phase 映射');

  // Gate-driven phases derived from actual manifests.
  const manifestByMode = [
    ['ordinary', ordinaryManifest],
    ['sliceFixed', fixedSliceManifest],
    ['sliceRepairable', repairableSliceManifest],
  ];
  for (const [mode, manifest] of manifestByMode) {
    for (const gate of manifest.entries) {
      modes[mode].add(evaluateGateChangedExpr(gateChangedPhaseExpr, gate, stagePhase, sourceFile));
    }
    for (const stage of new Set(manifest.entries.map(gate => gate.timing))) {
      modes[mode].add(Object.hasOwn(stagePhase, stage) ? stagePhase[stage] : 'evaluating-gates');
    }
  }

  // Pass 2: walk every phase property assignment & close() call with structural scope context.
  function walk(node, scope) {
    // Track enclosing named function declarations.
    if (ts.isFunctionDeclaration(node) && node.name) {
      const fn = node.name.text;
      let nextScope = { ...scope, fn };
      if (fn === 'openWorkspace') nextScope = { ...nextScope, modes: ['ordinary'] };
      else if (fn === 'evaluateSliceFeedback' || fn === 'waitForSliceRepair') nextScope = { ...nextScope, modes: ['sliceRepairable'] };
      else if (fn === 'blocked') nextScope = { ...nextScope, modes: ['sliceFixed', 'sliceRepairable'] };
      else if (fn === 'gateChanged' || fn === 'close') return; // handled via gateChangedPhaseExpr & call sites
      ts.forEachChild(node, child => walk(child, nextScope));
      return;
    }

    // setHandler(acceptReviewRisk, ...) is guarded by reviewCircuitBreaker (ordinary only).
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'setHandler' &&
        node.arguments.length >= 2 && ts.isIdentifier(node.arguments[0])) {
      const handlerName = node.arguments[0].text;
      const nextScope = handlerName === 'acceptReviewRisk'
        ? { ...scope, modes: ['ordinary'] }
        : scope;
      ts.forEachChild(node, child => walk(child, nextScope));
      return;
    }

    // Track structural if-guards in deliveryCoreV2.
    if (ts.isIfStatement(node)) {
      const condText = node.expression.getText(sourceFile);
      let thenModes = scope.modes;
      if (/\bpreparedOnly\b/.test(condText)) {
        thenModes = []; // preparedOnly is neither ordinary issue delivery nor slice publication
      } else if (/\breviewCircuitBreaker\b/.test(condText) || /\breviewRecoveryEnabled\b/.test(condText) || /\binput\.coordinationOnly\b/.test(condText)) {
        thenModes = scope.modes.filter(m => m === 'ordinary');
      } else if (/\bconcurrentSliceRepair\b/.test(condText)) {
        thenModes = scope.modes.filter(m => m === 'sliceRepairable');
      } else if (/\bslicePublication\b/.test(condText)) {
        // In checks reject-to-author branch, non-repairable slices already returned via blocked() above.
        const isPostRejectSliceWait = node.thenStatement.getText(sourceFile).includes('waitForSliceRepair');
        thenModes = isPostRejectSliceWait
          ? scope.modes.filter(m => m === 'sliceRepairable')
          : scope.modes.filter(m => m !== 'ordinary');
      }
      walk(node.thenStatement, { ...scope, modes: thenModes });
      if (node.elseStatement) walk(node.elseStatement, scope);
      return;
    }

    // Track catch clauses.
    if (ts.isCatchClause(node)) {
      // bindContinuation catch only fires when !input.target (bindDeliveryCore).
      if (scope.fn === 'bindContinuation') {
        walk(node.block, { ...scope, modes: ['ordinary'] });
      } else if (scope.fn === 'deliveryCoreV2') {
        walk(node.block, { ...scope, inTopCatch: true });
      } else {
        walk(node.block, scope);
      }
      return;
    }

    // close('merged' | 'closed' | 'reconciliation-required' | phase)
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'close' &&
        node.arguments.length >= 1) {
      const arg = unwrapParens(node.arguments[0]);
      const lit = stringLiteral(arg);
      if (lit !== null) {
        addTo(scope.modes, lit);
      } else if (scope.inTopCatch && ts.isIdentifier(arg) && arg.text === 'phase') {
        // Resolve `const phase = isCancellation(error) ? 'cancelled' : 'failed'` inside the catch block.
        const catchBlock = node.parent?.parent?.parent?.parent ?? node.parent;
        let resolved = false;
        let cursor = node;
        while (cursor && !ts.isCatchClause(cursor)) cursor = cursor.parent;
        if (cursor && ts.isCatchClause(cursor)) {
          for (const stmt of cursor.block.statements) {
            if (!ts.isVariableStatement(stmt)) continue;
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.name.text === 'phase' && decl.initializer &&
                  ts.isConditionalExpression(decl.initializer)) {
                const a = stringLiteral(decl.initializer.whenTrue);
                const b = stringLiteral(decl.initializer.whenFalse);
                if (a && b) {
                  addTo(['ordinary', 'catchPhases'], a);
                  addTo(['ordinary', 'catchPhases'], b);
                  resolved = true;
                }
              }
            }
          }
        }
        assert.ok(resolved, `无法解析 catch 中的 close(${arg.getText(sourceFile)})`);
      } else {
        throw new Error(`无法解析 close() 阶段参数: ${arg.getText(sourceFile)}`);
      }
      ts.forEachChild(node, child => walk(child, scope));
      return;
    }

    // Reject unsupported shorthand `{ phase }` outside handled helpers (gateChanged/close).
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'phase') {
      throw new Error(`发现未支持的 shorthand phase 写点 (${locationOf(node, sourceFile)}): ${node.getText(sourceFile)}`);
    }

    // Reject unsupported direct `*.phase = ...` / `*['phase'] = ...` assignments in delivery-core-v2.ts.
    if (isDirectPhaseAssignment(node)) {
      throw new Error(`发现未支持的直接 phase 赋值 (${locationOf(node, sourceFile)}): ${node.getText(sourceFile)}`);
    }

    // Object literal `{ phase: ... }` assignments (state init, transition, persist).
    // Reject quoted/computed `'phase'` keys explicitly instead of silently skipping them.
    if (ts.isPropertyAssignment(node) && isPhasePropertyName(node.name)) {
      if (!ts.isIdentifier(node.name)) {
        throw new Error(`发现未支持的带引号/计算属性 phase 写点 (${locationOf(node, sourceFile)}): ${node.getText(sourceFile)}`);
      }
      const expr = unwrapParens(node.initializer);
      const lit = stringLiteral(expr);
      if (lit !== null) {
        addTo(scope.modes, lit);
      } else if (ts.isConditionalExpression(expr)) {
        const condText = expr.condition.getText(sourceFile);
        const trueLit = stringLiteral(expr.whenTrue);
        const falseLit = stringLiteral(expr.whenFalse);
        if (trueLit === null || falseLit === null) {
          throw new Error(`无法解析条件阶段表达式 (${locationOf(node, sourceFile)}): ${expr.getText(sourceFile)}`);
        }
        if (condText === 'input.coordinationOnly') {
          addTo(scope.modes.filter(m => m === 'ordinary'), trueLit);
          addTo(scope.modes, falseLit);
        } else if (condText === 'input.target || target.reportId') {
          addTo(scope.modes, trueLit);
          addTo(scope.modes.filter(m => m === 'ordinary'), falseLit);
        } else {
          addTo(scope.modes, trueLit);
          addTo(scope.modes, falseLit);
        }
      } else if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
          expr.left.getText(sourceFile).startsWith('stagePhase[')) {
        // stage.unavailable -> already covered by manifest stages above, plus fallback literal.
        const fallback = stringLiteral(expr.right);
        assert.ok(fallback, `无法解析 stagePhase 回退值 (${locationOf(node, sourceFile)}): ${expr.getText(sourceFile)}`);
        addTo(scope.modes, fallback);
      } else {
        throw new Error(`发现未覆盖的动态 phase 赋值 (${locationOf(node, sourceFile)}): ${node.getText(sourceFile)}`);
      }
      return;
    }

    ts.forEachChild(node, child => walk(child, scope));
  }

  walk(sourceFile, { fn: 'deliveryCoreV2', modes: ['ordinary', 'sliceFixed', 'sliceRepairable'], inTopCatch: false });
  return modes;
}

/** Extract reachable state.phase values by mode directly from src/engine/slice-pr-delivery.ts AST. */
function extractReachableSlicePrParentPhases(sourceText) {
  const sourceFile = ts.createSourceFile('slice-pr-delivery.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found = { split: new Set(), combined: new Set() };

  function addTo(modes, phase) {
    for (const mode of modes) found[mode].add(phase);
  }

  function collectExpr(expr, modes) {
    const node = unwrapParens(expr);
    const lit = stringLiteral(node);
    if (lit !== null) { addTo(modes, lit); return; }
    if (ts.isConditionalExpression(node)) {
      const condText = node.condition.getText(sourceFile);
      if (condText === "mode === 'combined'") {
        collectExpr(node.whenTrue, modes.filter(m => m === 'combined'));
        collectExpr(node.whenFalse, modes.filter(m => m === 'split'));
        return;
      }
      collectExpr(node.whenTrue, modes);
      collectExpr(node.whenFalse, modes);
      return;
    }
    throw new Error(`发现未覆盖的 slicePrDelivery phase 表达式: ${node.getText(sourceFile)}`);
  }

  function walk(node, modes) {
    if (ts.isIfStatement(node)) {
      const condText = node.expression.getText(sourceFile);
      const thenModes = condText === "mode === 'combined'" ? modes.filter(m => m === 'combined') : modes;
      walk(node.thenStatement, thenModes);
      if (node.elseStatement) walk(node.elseStatement, modes);
      return;
    }
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'phase') {
      throw new Error(`发现未支持的 slicePrDelivery shorthand phase 写点 (${locationOf(node, sourceFile)}): ${node.getText(sourceFile)}`);
    }
    if (ts.isPropertyAssignment(node) && isPhasePropertyName(node.name)) {
      if (!ts.isIdentifier(node.name)) {
        throw new Error(`发现未支持的 slicePrDelivery 带引号/计算属性 phase 写点 (${locationOf(node, sourceFile)}): ${node.getText(sourceFile)}`);
      }
      collectExpr(node.initializer, modes);
      return;
    }
    if (isDirectPhaseAssignment(node)) {
      if (node.left.getText(sourceFile) !== 'state.phase') {
        throw new Error(`发现未支持的 slicePrDelivery 直接 phase 赋值 (${locationOf(node, sourceFile)}): ${node.getText(sourceFile)}`);
      }
      collectExpr(node.right, modes);
      return;
    }
    ts.forEachChild(node, child => walk(child, modes));
  }
  walk(sourceFile, ['split', 'combined']);
  return found;
}

function makeOrdinaryV2Harness({ issue = 91, status = 'RUNNING', completedResult = null } = {}) {
  const id = issueTaskId(REPO, issue);
  const intakeWorkflowId = id + '-intake';
  const taskQueue = 'xieshu-v2-' + intakeWorkflowId;
  const startInput = {
    engineVersion: 'v2',
    workflowId: id,
    repository: REPO,
    issue,
    baseBranch: 'main',
    profileDigest: HASH_P,
    maxReviewRounds: 3,
    gateManifest: issueDeliveryManifest,
  };
  const events = [
    {
      eventId: '1',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
      workflowExecutionStartedEventAttributes: {
        workflowType: { name: 'deliveryCoreV2' },
        taskQueue: { name: taskQueue },
        originalExecutionRunId: RUN_ID,
        input: payload(startInput),
      },
    },
    {
      eventId: '2',
      eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
      activityTaskScheduledEventAttributes: { activityType: { name: 'launchIssueWorkspace' } },
    },
    {
      eventId: '3',
      eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
      activityTaskCompletedEventAttributes: {
        scheduledEventId: '2',
        result: payload({
          status: 'bound',
          binding: {
            input: {
              sessionId: '22222222-2222-4222-8222-222222222291',
              branch: `xieshu/${id}`,
              baseSha: SHA_B,
              workspaceIdentity: 'wt2:local:/tmp/phase-compat-ordinary',
            },
            receipt: {},
          },
        }),
      },
    },
    {
      eventId: '4',
      eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
      activityTaskScheduledEventAttributes: { activityType: { name: 'watchDeliveryTarget' } },
    },
    {
      eventId: '5',
      eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
      activityTaskCompletedEventAttributes: {
        scheduledEventId: '4',
        result: payload({
          repository: REPO,
          pr: null,
          branch: `xieshu/${id}`,
          sha: SHA_A,
          baseSha: SHA_B,
          policyDigest: HASH_P,
          reportId: 'session:entry-1',
        }),
      },
    },
  ];
  if (status === 'COMPLETED' && completedResult !== null) {
    events.push({
      eventId: '6',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
      workflowExecutionCompletedEventAttributes: { result: payload(completedResult) },
    });
  }
  const history = proto.temporal.api.history.v1.History.fromObject({ events });
  let queryState = { engineVersion: 'v2', phase: 'registered', publishedSequence: 1 };
  const execution = {
    workflowId: intakeWorkflowId,
    runId: RUN_ID,
    type: 'deliveryCoreV2',
    taskQueue,
    status: { name: status },
    startTime: new Date('2026-12-10T10:00:00Z'),
  };
  const temporal = {
    workflow: {
      options: { namespace: 'default' },
      async withDeadline(_deadline, callback) { return callback(); },
      async *list() { yield execution; },
      workflowService: {
        async getWorkflowExecutionHistory() {
          return { history: { events: [history.events[0]] } };
        },
      },
      getHandle() {
        return {
          async describe() { return execution; },
          async fetchHistory() { return history; },
          async query() { return queryState; },
        };
      },
    },
  };
  const source = createLiveDeliverySource({
    address: 'unused-phase-compat',
    connectionFactory: fakeConnection,
    clientFactory: () => temporal,
  });
  return {
    id,
    source,
    setState(next) { queryState = next; },
    buildState(phase, extra = {}) {
      const preTarget = new Set([
        'registered', 'awaiting-worktree-plan', 'launching',
        'awaiting-worktree-reconciliation', 'awaiting-task-conversation',
        'coordinating', 'discovering-candidate',
      ]);
      if (preTarget.has(phase)) {
        return { engineVersion: 'v2', phase, publishedSequence: 2, ...extra };
      }
      const needsPr = ['confirming-created-pr', 'checking-ci', 'awaiting-approval', 'rechecking-for-merge', 'merged'].includes(phase);
      const pr = needsPr ? 19 : null;
      return {
        engineVersion: 'v2',
        phase,
        publishedSequence: 5,
        pr,
        sha: SHA_A,
        target: { repository: REPO, pr, branch: `xieshu/${id}`, sha: SHA_A, baseSha: SHA_B, policyDigest: HASH_P },
        ...(phase === 'merged' && { mergeSha: SHA_M }),
        ...extra,
      };
    },
  };
}

function makeSliceChildInput({ mode = 'split', maxRepairs = 0 } = {}) {
  const sourceWorkflowId = 'slice-source-1';
  const sourceRunId = ALT_RUN_ID;
  const parentId = 'slice-pr-' + createHash('sha256').update(JSON.stringify([sourceWorkflowId, sourceRunId])).digest('hex').slice(0, 32);
  const suffix = mode === 'combined' ? 'combined' : '1';
  const workflowId = `${parentId}-${suffix}`;
  const branch = mode === 'combined' ? 'slice/combined' : 'slice/A';
  const reportId = `${workflowId}:${SHA_A}`;
  const slices = mode === 'combined'
    ? [{ id: 'A', sha: SHA_A }, { id: 'B', sha: SHA_C }]
    : [{ id: 'A', sha: SHA_A }];
  return {
    parentId,
    taskQueue: `xieshu-v2-slice-pr/${parentId}`,
    input: {
      engineVersion: 'v2',
      workflowId,
      repository: REPO,
      baseBranch: 'main',
      branch,
      baseSha: SHA_B,
      profileDigest: HASH_P,
      workspaceIdentity: 'wt2:local:/tmp/slice-compat',
      ...(mode === 'split' && { sessionId: '33333333-3333-4333-8333-333333333333' }),
      maxRepairs,
      gateManifest: sliceDeliveryManifest(maxRepairs),
      sliceDelivery: { mode, sourceWorkflowId, sourceRunId, slices },
      target: {
        repository: REPO,
        pr: null,
        branch,
        sha: SHA_A,
        baseSha: SHA_B,
        policyDigest: HASH_P,
        reportId,
      },
    },
  };
}

function buildSliceChildState(input, phase, { attempt = 1, sha = input.target.sha, pr = null, mergeSha } = {}) {
  if (phase === 'registered' || phase === 'discovering-candidate') {
    return { engineVersion: 'v2', phase, publishedSequence: 1 };
  }
  const effectivePr = pr ?? (['confirming-created-pr', 'checking-ci', 'awaiting-approval', 'rechecking-for-merge', 'merged'].includes(phase) ? 27 : null);
  const reportId = attempt === 1 ? input.target.reportId : `repair:${sha}`;
  return {
    engineVersion: 'v2',
    phase,
    publishedSequence: 4,
    attempt,
    pr: effectivePr,
    sha,
    target: {
      ...input.target,
      pr: effectivePr,
      sha,
      reportId,
    },
    ...(phase === 'merged' && { mergeSha: mergeSha ?? SHA_M }),
    ...(phase !== 'merged' && mergeSha !== undefined && { mergeSha }),
  };
}

function makeSliceChildLiveSource({ mode = 'split', maxRepairs = 0, status = 'RUNNING', completedResult = null } = {}) {
  const { parentId, taskQueue, input } = makeSliceChildInput({ mode, maxRepairs });
  const events = [{
    eventId: '1',
    eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
    workflowExecutionStartedEventAttributes: {
      workflowType: { name: 'deliveryCoreV2' },
      taskQueue: { name: taskQueue },
      originalExecutionRunId: RUN_ID,
      parentWorkflowExecution: { workflowId: parentId, runId: ALT_RUN_ID },
      input: payload(input),
    },
  }];
  if (status === 'COMPLETED' && completedResult !== null) {
    events.push({
      eventId: '2',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
      workflowExecutionCompletedEventAttributes: { result: payload(completedResult) },
    });
  }
  const history = proto.temporal.api.history.v1.History.fromObject({ events });
  let queryState = buildSliceChildState(input, 'registered');
  const execution = {
    workflowId: input.workflowId,
    runId: RUN_ID,
    type: 'deliveryCoreV2',
    taskQueue,
    status: { name: status },
    startTime: new Date('2026-12-10T10:00:00Z'),
  };
  const temporal = {
    workflow: {
      options: { namespace: 'default' },
      async withDeadline(_deadline, callback) { return callback(); },
      async *list() { yield execution; },
      workflowService: {
        async getWorkflowExecutionHistory() {
          return { history: { events: [history.events[0]] } };
        },
      },
      getHandle() {
        return {
          async describe() { return execution; },
          async fetchHistory() { return history; },
          async query() { return queryState; },
        };
      },
    },
  };
  const source = createLiveDeliverySource({
    address: 'unused-slice-compat',
    connectionFactory: fakeConnection,
    clientFactory: () => temporal,
  });
  return { input, source, setState(next) { queryState = next; } };
}

test('AC1.1 普通单 deliveryCoreV2 全部真实可达阶段均被 live-deliveries 确认，未知/异常/伪造合入状态安全降级', async t => {
  const sourceText = await readFile(deliveryCorePath, 'utf8');
  const reachable = extractReachableDeliveryCorePhases(sourceText);

  // Sanity: AST extractor captures real core phases without a hardcoded mirror.
  assert.ok(reachable.ordinary.size >= 15, '应从 delivery-core-v2.ts 源码与普通清单提取出可达阶段');
  assert.ok(reachable.ordinary.has('awaiting-review'), '普通清单含 candidate-review/merge-review，应推导出 awaiting-review');
  assert.ok(reachable.ordinary.has('awaiting-review-risk-decision'), '普通单启用审查停损熔断，应推导出 awaiting-review-risk-decision');

  const harness = makeOrdinaryV2Harness();
  t.after(() => harness.source.close());

  for (const phase of reachable.ordinary) {
    harness.setState(harness.buildState(phase));
    const record = await harness.source.read(harness.id, RUN_ID);
    assert.equal(record.queryStatus, 'confirmed', `普通单可达阶段 ${phase} 不得被 live-deliveries 丢弃`);
    assert.equal(record.phase, phase, `普通单可达阶段 ${phase} 应原样呈现`);
    if (phase === 'merged') {
      assert.equal(record.mergeSha, SHA_M);
      assert.deepEqual(record.githubReadback, { merged: true, mergeSha: SHA_M });
    } else {
      assert.equal(record.mergeSha, null, `非 merged 阶段 ${phase} 不得产出 mergeSha`);
      assert.equal(record.githubReadback, null, `非 merged 阶段 ${phase} 不得判定已合入`);
    }
  }

  // Unknown and malformed phases must degrade safely to unavailable / null without losing verified history facts.
  for (const badPhase of [...UNKNOWN_PHASES, ...MALFORMED_PHASES]) {
    harness.setState({
      engineVersion: 'v2',
      phase: badPhase,
      verdict: 'pass',
      reason: 'internal-secret-reason',
      pr: 19,
      sha: SHA_A,
      mergeSha: SHA_M,
      target: { repository: REPO, pr: 19, branch: `xieshu/${harness.id}`, sha: SHA_A, baseSha: SHA_B, policyDigest: HASH_P },
    });
    const record = await harness.source.read(harness.id, RUN_ID);
    assert.equal(record.queryStatus, 'unavailable', `非法/未知阶段 ${String(badPhase)} 必须降级为 unavailable`);
    assert.equal(record.phase, null);
    assert.equal(record.verdict, undefined);
    assert.equal(record.reason, undefined);
    assert.equal(record.reviewCircuitBreaker, undefined);
    assert.equal(record.mergeSha, null, '未知/异常阶段即使携带 mergeSha 也不得判定已合入');
    assert.equal(record.githubReadback, null);
    // Verified history facts (binding & observed candidate) remain intact.
    assert.equal(record.binding.branch, `xieshu/${harness.id}`);
    assert.equal(record.binding.initialHead, SHA_B);
    assert.equal(record.candidateSha, SHA_A);
  }

  // Non-merged phase carrying a stray mergeSha, or merged phase missing mergeSha/pr/sha, must NOT report merged.
  const tamperedMergedStates = [
    harness.buildState('awaiting-approval', { mergeSha: SHA_M }),
    harness.buildState('checking-ci', { mergeSha: SHA_M }),
    { engineVersion: 'v2', phase: 'merged', pr: 19, sha: SHA_A, target: { repository: REPO, pr: 19, branch: `xieshu/${harness.id}`, sha: SHA_A, baseSha: SHA_B, policyDigest: HASH_P } },
    { engineVersion: 'v2', phase: 'merged', pr: null, sha: SHA_A, mergeSha: SHA_M, target: { repository: REPO, pr: null, branch: `xieshu/${harness.id}`, sha: SHA_A, baseSha: SHA_B, policyDigest: HASH_P } },
    { engineVersion: 'v2', phase: 'merged', pr: 19, sha: null, mergeSha: SHA_M },
  ];
  for (const state of tamperedMergedStates) {
    harness.setState(state);
    const record = await harness.source.read(harness.id, RUN_ID);
    assert.equal(record.queryStatus, 'unavailable', `伪造/不完整的合并状态不得通过核验: ${JSON.stringify(state)}`);
    assert.equal(record.phase, null);
    assert.equal(record.mergeSha, null);
    assert.equal(record.githubReadback, null);
  }

  // Non-string coercion attacks (e.g. [SHA] arrays or custom toString objects) must never throw or confirm merged.
  const baseMerged = harness.buildState('merged');
  const coercedStates = [
    { ...baseMerged, mergeSha: [SHA_M] },
    { ...baseMerged, sha: [SHA_A] },
    { ...baseMerged, target: { ...baseMerged.target, sha: [SHA_A] } },
    { ...baseMerged, target: { ...baseMerged.target, baseSha: [SHA_B] } },
    { ...baseMerged, target: { ...baseMerged.target, branch: [`xieshu/${harness.id}`] } },
    { ...baseMerged, mergeSha: { toString: () => SHA_M } },
    { ...baseMerged, sha: { toString: () => SHA_A } },
    { ...harness.buildState('awaiting-review-risk-decision'), reviewCircuitBreaker: { sha: [SHA_A] } },
  ];
  for (const state of coercedStates) {
    harness.setState(state);
    const record = await harness.source.read(harness.id, RUN_ID);
    assert.equal(record.queryStatus, 'unavailable', '非字符串数组/可强转对象不得通过普通单状态校验');
    assert.equal(record.phase, null);
    assert.equal(record.mergeSha, null);
    assert.equal(record.githubReadback, null);
  }

  // Completed ordinary Run with unknown phase in result degrades cleanly without claiming merged.
  const corruptedCompleted = makeOrdinaryV2Harness({
    issue: 92,
    status: 'COMPLETED',
    completedResult: { engineVersion: 'v2', phase: 'future-terminal-phase', pr: 20, sha: SHA_A, mergeSha: SHA_M },
  });
  t.after(() => corruptedCompleted.source.close());
  const terminal = await corruptedCompleted.source.read(corruptedCompleted.id, RUN_ID);
  assert.equal(terminal.queryStatus, 'terminal');
  assert.equal(terminal.phase, null);
  assert.equal(terminal.mergeSha, null);
  assert.equal(terminal.githubReadback, null);

  // Joint-acceptance regression (#191-#196): conflicting/missing/unknown COMPLETED ordinary deliveryCoreV2
  // must NEVER project phase='merged' into events, timeline, event detail, or precommit delivery-readback.
  const validTarget = {
    repository: REPO,
    branch: 'feat/qa-real',
    baseSha: SHA_B,
    sha: SHA_A,
    pr: 27,
    policyDigest: HASH_P,
    reportId: 'qa:' + SHA_A,
  };
  const validCompletedPayload = {
    engineVersion: 'v2',
    attempt: 1,
    phase: 'merged',
    sha: SHA_A,
    pr: 27,
    target: validTarget,
    mergeSha: SHA_M,
  };
  const unverifiedTerminals = [
    ['wrongPR', 191, { ...validCompletedPayload, target: { ...validTarget, pr: 73 } }],
    ['wrongSHA', 192, { ...validCompletedPayload, target: { ...validTarget, sha: SHA_C } }],
    ['missingMergeSha', 193, { ...validCompletedPayload, mergeSha: undefined }],
    ['unknownPhase', 195, { engineVersion: 'v2', attempt: 1, phase: 'future-qa-check', sha: SHA_A, pr: 27, target: validTarget }],
    ['badBreaker', 201, { ...validCompletedPayload, reviewCircuitBreaker: { sha: [SHA_A] } }],
    ['badShape', 202, { ...validCompletedPayload, reviewCircuitBreaker: true }],
    ['invalidOldPhase', 205, { engineVersion: 'v2', attempt: 1, phase: 'repair-budget-exhausted', sha: SHA_A, pr: 27, target: validTarget }],
    ['badAttempt', 206, { ...validCompletedPayload, attempt: -1 }],
  ];
  for (const [label, issueNumber, completedResult] of unverifiedTerminals) {
    const h = makeOrdinaryV2Harness({ issue: issueNumber, status: 'COMPLETED', completedResult });
    t.after(() => h.source.close());
    const rec = await h.source.read(h.id, RUN_ID);
    assert.equal(rec.phase, null, `${label}: 顶层 phase 必须为 null`);
    assert.equal(rec.mergeSha, null, `${label}: 不得返回 mergeSha`);
    assert.equal(rec.githubReadback, null, `${label}: 不得返回 githubReadback`);
    assert.equal(
      rec.events.some(event => event.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED'),
      false,
      `${label}: 核验失败的完成事件不得被投影进 events`,
    );
    const completionRow = rec.timeline.find(row => row.eventId === 6);
    assert.ok(completionRow, `${label}: 时间线应保留可审计的完成事件行 #6`);
    assert.equal(completionRow.highlighted, false, `${label}: 核验失败的完成事件不得高亮为业务终态`);
    assert.notEqual(completionRow.presentation.status, '已合并', `${label}: 时间线不得展示“已合并”`);
    const detail = await h.source.event(h.id, 6, RUN_ID);
    assert.equal(detail.fields.phase, undefined, `${label}: 事件详情不得暴露未核验 phase`);
    assert.equal(detail.fields.mergeSha, undefined, `${label}: 事件详情不得暴露未核验 mergeSha`);
    assert.notEqual(detail.step?.output?.phase, 'merged', `${label}: step.output 不得暴露未核验 merged`);

    // Precommit gate-run readback & gate-rules must also stay degraded (never merged).
    const readback = deliveryReadback(() => h.source, message => { throw new Error(message); });
    const run = await readback.run(REPO, h.id, RUN_ID);
    assert.equal(run.status, 'available');
    assert.equal(run.phase, null, `${label}: deliveryReadback 不得从 events 回退成 merged`);
    assert.equal(phaseLabel(run), '运行已结束 · 状态待核对', `${label}: gate-rules 阶段应区分运行结束与业务待核对`);
    const summary = deliverySummary(rules, {
      task: { workflowId: h.id, runId: RUN_ID },
      run,
      deliveries: { status: 'available', runs: [] },
    });
    assert.notEqual(summary.title, '已签收合并，执行事件未保留', `${label}: 门禁检查不得误报已签收合并`);
  }

  // Positive controls: #194 valid (both outer & inner), #203 onlyOuter (no target), #204 onlyInner (target only), and #196 stopped.
  for (const [label, issueNumber, completedResult] of [
    ['valid', 194, validCompletedPayload],
    ['onlyOuter', 203, { engineVersion: 'v2', attempt: 1, phase: 'merged', pr: 27, sha: SHA_A, mergeSha: SHA_M }],
    ['onlyInner', 204, { engineVersion: 'v2', attempt: 1, phase: 'merged', target: validTarget, mergeSha: SHA_M }],
  ]) {
    const validH = makeOrdinaryV2Harness({ issue: issueNumber, status: 'COMPLETED', completedResult });
    t.after(() => validH.source.close());
    const validRec = await validH.source.read(validH.id, RUN_ID);
    assert.equal(validRec.phase, 'merged', `${label}: 顶层 phase 应为 merged`);
    assert.equal(validRec.mergeSha, SHA_M, `${label}: 应保留 mergeSha`);
    assert.deepEqual(validRec.githubReadback, { merged: true, mergeSha: SHA_M });
    assert.equal(validRec.events.find(e => e.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED')?.phase, 'merged',
      `${label}: 有效完成态应在 events 中投影为 merged`);
    assert.equal(validRec.timeline.find(row => row.eventId === 6).presentation.status, '已合并');
    const validDetail = await validH.source.event(validH.id, 6, RUN_ID);
    assert.equal(validDetail.fields.phase, 'merged');
    assert.equal(validDetail.step?.output?.phase, 'merged');
    const validReadback = await deliveryReadback(() => validH.source, m => { throw new Error(m); }).run(REPO, validH.id, RUN_ID);
    assert.equal(validReadback.phase, 'merged');
    assert.equal(phaseLabel(validReadback), '已合并');
  }

  const closedH = makeOrdinaryV2Harness({
    issue: 196,
    status: 'COMPLETED',
    completedResult: { engineVersion: 'v2', attempt: 1, phase: 'closed', sha: SHA_A, pr: 27, target: validTarget },
  });
  t.after(() => closedH.source.close());
  const closedRec = await closedH.source.read(closedH.id, RUN_ID);
  assert.equal(closedRec.phase, 'closed');
  assert.equal(closedRec.mergeSha, null);
  const closedDetail = await closedH.source.event(closedH.id, 6, RUN_ID);
  assert.equal(closedDetail.step?.output?.phase, 'closed', '已核验合法 closed 完成事件的 step.output.phase 应为 closed，不得带 unrecognized: 前缀');
  const closedReadback = await deliveryReadback(() => closedH.source, m => { throw new Error(m); }).run(REPO, closedH.id, RUN_ID);
  assert.equal(closedReadback.phase, 'closed');
  assert.equal(phaseLabel(closedReadback), '已关闭（未合并）');
});

test('AC1.2 切片父子 Run 区分固定与可修复差异，禁止开放不可达阶段，未知与异常状态安全降级', async t => {
  const coreText = await readFile(deliveryCorePath, 'utf8');
  const parentText = await readFile(slicePrPath, 'utf8');
  const reachable = extractReachableDeliveryCorePhases(coreText);
  const parentPhases = extractReachableSlicePrParentPhases(parentText);

  // Repairable split slice must strictly expand fixed slice with repair phases, and neither may include review phases.
  assert.ok(reachable.sliceRepairable.has('sending-feedback'));
  assert.ok(reachable.sliceRepairable.has('awaiting-repair-candidate'));
  assert.equal(reachable.sliceFixed.has('sending-feedback'), false);
  assert.equal(reachable.sliceFixed.has('awaiting-repair-candidate'), false);
  assert.equal(reachable.sliceFixed.has('awaiting-review'), false);
  assert.equal(reachable.sliceFixed.has('awaiting-review-risk-decision'), false);
  assert.equal(reachable.sliceRepairable.has('awaiting-review'), false);
  assert.equal(reachable.sliceRepairable.has('awaiting-review-risk-decision'), false);

  // Fixed slices (combined & split maxRepairs=0): accept every reachable fixed phase, reject repair & ordinary-only phases.
  for (const mode of ['combined', 'split']) {
    const live = makeSliceChildLiveSource({ mode, maxRepairs: 0 });
    t.after(() => live.source.close());

    for (const phase of reachable.sliceFixed) {
      const state = buildSliceChildState(live.input, phase);
      assert.ok(slicePrCoreState(state, live.input), `固定切片(${mode}) 应接受可达阶段 ${phase}`);
      live.setState(state);
      const record = await live.source.read(live.input.workflowId, RUN_ID);
      assert.equal(record.queryStatus, 'confirmed', `固定切片(${mode}) 在线读取应确认 ${phase}`);
      assert.equal(record.phase, phase);
    }

    const unreachableForFixed = [
      'sending-feedback',
      'awaiting-repair-candidate',
      'awaiting-review',
      'awaiting-review-risk-decision',
      'awaiting-worktree-plan',
      'launching',
      'awaiting-worktree-reconciliation',
      'awaiting-task-conversation',
      'coordinating',
      'closed',
    ];
    for (const phase of unreachableForFixed) {
      const state = buildSliceChildState(live.input, phase);
      assert.equal(slicePrCoreState(state, live.input), null, `固定切片(${mode}) 不得接受不可达阶段 ${phase}`);
      live.setState(state);
      const record = await live.source.read(live.input.workflowId, RUN_ID);
      assert.equal(record.queryStatus, 'unavailable');
      assert.equal(record.phase, null);
      assert.equal(record.mergeSha, null);
      assert.equal(record.githubReadback, null);
    }

    // Fixed slice must reject attempt=2 repair candidate.
    assert.equal(
      slicePrCoreState(buildSliceChildState(live.input, 'checking-ci', { attempt: 2, sha: SHA_C, pr: 27 }), live.input),
      null,
      `固定切片(${mode}) 不得接受 attempt=2 返修候选`,
    );
  }

  // Repairable split slice (split maxRepairs=1): accepts repair phases & attempt=2 repair, still rejects review/ordinary-only phases.
  const repairable = makeSliceChildLiveSource({ mode: 'split', maxRepairs: 1 });
  t.after(() => repairable.source.close());
  for (const phase of reachable.sliceRepairable) {
    const state = buildSliceChildState(repairable.input, phase);
    assert.ok(slicePrCoreState(state, repairable.input), `可修复切片应接受可达阶段 ${phase}`);
    repairable.setState(state);
    const record = await repairable.source.read(repairable.input.workflowId, RUN_ID);
    assert.equal(record.queryStatus, 'confirmed');
    assert.equal(record.phase, phase);
  }
  assert.ok(
    slicePrCoreState(buildSliceChildState(repairable.input, 'checking-ci', { attempt: 2, sha: SHA_C, pr: 27 }), repairable.input),
    '可修复切片应接受 attempt=2 的合法返修候选',
  );
  for (const phase of ['awaiting-review', 'awaiting-review-risk-decision', 'awaiting-worktree-plan', 'closed']) {
    assert.equal(
      slicePrCoreState(buildSliceChildState(repairable.input, phase), repairable.input),
      null,
      `可修复切片不得接受不可达阶段 ${phase}`,
    );
  }
  // Unknown, malformed, and tampered-merge states on slice child degrade safely.
  for (const badPhase of [...UNKNOWN_PHASES, ...MALFORMED_PHASES]) {
    const state = {
      ...buildSliceChildState(repairable.input, 'checking-ci'),
      phase: badPhase,
      mergeSha: SHA_M,
    };
    assert.equal(slicePrCoreState(state, repairable.input), null);
    repairable.setState(state);
    const record = await repairable.source.read(repairable.input.workflowId, RUN_ID);
    assert.equal(record.queryStatus, 'unavailable');
    assert.equal(record.phase, null);
    assert.equal(record.mergeSha, null);
    assert.equal(record.githubReadback, null);
  }
  assert.equal(
    slicePrCoreState(buildSliceChildState(repairable.input, 'awaiting-approval', { mergeSha: SHA_M }), repairable.input),
    null,
    '切片子 Run 非 merged 阶段携带 mergeSha 必须拒绝',
  );
  assert.equal(
    slicePrCoreState({ ...buildSliceChildState(repairable.input, 'merged'), mergeSha: undefined }, repairable.input),
    null,
    '切片子 Run merged 阶段缺少 mergeSha 必须拒绝',
  );
  // Non-string coercion attacks on slice child must also return null and degrade safely.
  const baseSliceMerged = buildSliceChildState(repairable.input, 'merged');
  for (const coerced of [
    { ...baseSliceMerged, mergeSha: [SHA_M] },
    { ...baseSliceMerged, sha: [SHA_A] },
    { ...baseSliceMerged, target: { ...baseSliceMerged.target, sha: [SHA_A] } },
    { ...baseSliceMerged, mergeSha: { toString: () => SHA_M } },
    { ...buildSliceChildState(repairable.input, 'checking-ci', { attempt: 2, sha: SHA_C, pr: 27 }), sha: [SHA_C] },
    {
      ...buildSliceChildState(repairable.input, 'checking-ci', { attempt: 2, sha: SHA_C, pr: 27 }),
      target: { ...buildSliceChildState(repairable.input, 'checking-ci', { attempt: 2, sha: SHA_C, pr: 27 }).target, reportId: ['bad'] },
    },
  ]) {
    assert.equal(slicePrCoreState(coerced, repairable.input), null, '切片子 Run 必须拒绝数组或可强转对象字段');
    repairable.setState(coerced);
    const record = await repairable.source.read(repairable.input.workflowId, RUN_ID);
    assert.equal(record.queryStatus, 'unavailable');
    assert.equal(record.phase, null);
    assert.equal(record.mergeSha, null);
    assert.equal(record.githubReadback, null);
  }

  // Conflicting COMPLETED V2 slice child (wrong target.pr or target.sha) must not project merged in events/timeline/detail.
  const baseSliceComplete = buildSliceChildState(repairable.input, 'merged');
  for (const [label, completedResult] of [
    ['slice-wrongPR', { ...baseSliceComplete, target: { ...baseSliceComplete.target, pr: 99 } }],
    ['slice-wrongSHA', { ...baseSliceComplete, target: { ...baseSliceComplete.target, sha: SHA_C } }],
  ]) {
    const h = makeSliceChildLiveSource({ mode: 'split', maxRepairs: 1, status: 'COMPLETED', completedResult });
    t.after(() => h.source.close());
    const rec = await h.source.read(h.input.workflowId, RUN_ID);
    assert.equal(rec.phase, null, `${label}: 切片子 Run 顶层 phase 必须为 null`);
    assert.equal(rec.mergeSha, null);
    assert.equal(rec.events.some(e => e.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED'), false,
      `${label}: 核验失败的切片完成事件不得投影进 events`);
    assert.notEqual(rec.timeline.find(row => row.eventId === 2).presentation.status, '已合并');
    const detail = await h.source.event(h.input.workflowId, 2, RUN_ID);
    assert.equal(detail.fields.phase, undefined);
    assert.equal(detail.fields.mergeSha, undefined);
    assert.notEqual(detail.step?.output?.phase, 'merged');
    const rb = await deliveryReadback(() => h.source, m => { throw new Error(m); }).run(REPO, h.input.workflowId, RUN_ID);
    assert.equal(rb.phase, null);
    assert.equal(phaseLabel(rb), '运行已结束 · 状态待核对');
  }

  // Parent slicePrDelivery: AST-discovered mode-specific phases (split vs combined) & real createLiveDeliverySource readback.
  assert.ok(parentPhases.combined.has('preparing-integration'));
  assert.ok(parentPhases.combined.has('integration-blocked'));
  assert.equal(parentPhases.split.has('preparing-integration'), false);
  assert.equal(parentPhases.split.has('integration-blocked'), false);

  const combinedFixture = JSON.parse(await readFile(path.join(rootDir, 'test/fixtures/slice-pr-delivery-combined.json'), 'utf8'));
  const combinedStart = combinedFixture.events[0].workflowExecutionStartedEventAttributes;
  const combinedInput = JSON.parse(Buffer.from(combinedStart.input.payloads[0].data, 'base64').toString());
  const combinedParentRun = {
    workflowId: combinedInput.workflowId,
    runId: combinedStart.originalExecutionRunId,
    type: 'slicePrDelivery',
    taskQueue: combinedStart.taskQueue.name,
    status: { name: 'RUNNING' },
    startTime: new Date('2026-12-10T10:00:00Z'),
  };
  let parentHistoryEvents = combinedFixture.events.slice(0, 1);
  let parentQueryState = null;
  const parentSource = createLiveDeliverySource({
    address: 'unused-parent-compat',
    connectionFactory: fakeConnection,
    clientFactory: () => ({
      workflow: {
        options: { namespace: 'default' },
        async withDeadline(_d, cb) { return cb(); },
        async *list() { yield combinedParentRun; },
        workflowService: {
          async getWorkflowExecutionHistory() {
            return { history: { events: [proto.temporal.api.history.v1.History.fromObject({ events: parentHistoryEvents }).events[0]] } };
          },
        },
        getHandle() {
          return {
            async describe() { return combinedParentRun; },
            async fetchHistory() { return proto.temporal.api.history.v1.History.fromObject({ events: parentHistoryEvents }); },
            async query() { return parentQueryState; },
          };
        },
      },
    }),
  });
  t.after(() => parentSource.close());

  const makeParentState = phase => ({
    workflowId: combinedInput.workflowId,
    sourceRunId: combinedInput.sourceRunId,
    mode: combinedInput.mode,
    phase,
  });

  // 1) Running combined parent with only STARTED (0 child receipts):
  //    - non-merged reachable combined phases are confirmed;
  //    - merged WITHOUT child receipts degrades to phase=null, queryStatus='unavailable' (never reports merged!);
  //    - unknown/malformed phases degrade to phase=null, queryStatus='unavailable'.
  for (const phase of parentPhases.combined) {
    if (phase === 'merged') continue;
    parentQueryState = makeParentState(phase);
    const record = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
    assert.equal(record.queryStatus, 'confirmed', `合成父 Run 可达阶段 ${phase} 应确认`);
    assert.equal(record.phase, phase);
  }
  parentQueryState = makeParentState('merged');
  const onlyStartMerged = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
  assert.equal(onlyStartMerged.phase, null, '缺少子 Run 合并回执的运行中父 Run 不得凭查询阶段判定 merged');
  assert.equal(onlyStartMerged.queryStatus, 'unavailable');
  assert.equal(onlyStartMerged.deliveries.filter(item => item.mergeSha).length, 0);

  for (const badPhase of [...UNKNOWN_PHASES, ...MALFORMED_PHASES]) {
    parentQueryState = makeParentState(badPhase);
    const bad = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
    assert.equal(bad.phase, null, `父 Run 未知/异常查询阶段 ${String(badPhase)} 必须降级为 null`);
    assert.equal(bad.queryStatus, 'unavailable');
  }

  // 2) Running combined parent WITH verified child completion receipt (before parent WORKFLOW_EXECUTION_COMPLETED) accepts merged.
  parentHistoryEvents = combinedFixture.events.slice(0, -1);
  parentQueryState = makeParentState('merged');
  const runningWithChildReceipt = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
  assert.equal(runningWithChildReceipt.phase, 'merged');
  assert.equal(runningWithChildReceipt.queryStatus, 'confirmed');
  assert.equal(runningWithChildReceipt.deliveries.filter(item => item.mergeSha).length, 1);

  // 3) Valid completed combined fixture remains confirmed merged with child receipt (control group).
  parentHistoryEvents = combinedFixture.events;
  combinedParentRun.status = { name: 'COMPLETED' };
  const validCompleted = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
  assert.equal(validCompleted.phase, 'merged');
  assert.equal(validCompleted.queryStatus, 'terminal');
  assert.equal(validCompleted.deliveries.filter(item => item.mergeSha).length, 1);

  // 3b) Corrupted or contradictory child completion receipts on the real combined fixture must NEVER throw,
  //     must agree with slicePrCoreState, and must downgrade completed parent to needs-attention and running
  //     parent query phase='merged' to phase=null / queryStatus='unavailable' with zero merge presentation.
  const childMutations = [
    ['missing-target-sha', res => { delete res.target; delete res.sha; }],
    ['different-repo', res => { res.target.repository = 'example/not-this-project'; }],
    ['different-branch', res => { res.target.branch = 'bad/branch'; }],
    ['different-base', res => { res.target.baseSha = '2'.repeat(40); }],
    ['different-policy', res => { res.target.policyDigest = '3'.repeat(64); }],
    ['corrupt-sha', res => { res.sha = [res.sha]; }],
    ['unknown-phase', res => { res.phase = 'new-phase'; }],
    ['wrong-pr', res => { res.target.pr = res.pr + 1; }],
    ['target-report-mismatch', res => { res.target.reportId = 'other-report-id'; }],
    ['negative-attempt', res => { res.attempt = -1; }],
    ['string-attempt', res => { res.attempt = '1'; }],
    ['missing-attempt', res => { delete res.attempt; }],
    ['extra-repair-round', res => { res.attempt = 2; }],
    ['array-top-reportId', res => { res.reportId = [res.target.reportId]; }],
    ['mismatched-top-reportId', res => { res.reportId = 'different-top-report-id'; }],
    ['array-target-reportId', res => { res.target.reportId = [res.target.reportId]; }],
    ['stale-run', (_res, completedAttr) => { completedAttr.workflowExecution.runId = 'bcded7d3-1111-4044-a111-012345678901'; }],
  ];
  const combinedChildStartInput = JSON.parse(Buffer.from(
    combinedFixture.events.find(e => e.startChildWorkflowExecutionInitiatedEventAttributes)
      .startChildWorkflowExecutionInitiatedEventAttributes.input.payloads[0].data,
    'base64',
  ).toString('utf8'));
  for (const [label, mutate] of childMutations) {
    const mutatedEvents = structuredClone(combinedFixture.events);
    const completedEvent = mutatedEvents.find(e => e.childWorkflowExecutionCompletedEventAttributes);
    const completedAttr = completedEvent.childWorkflowExecutionCompletedEventAttributes;
    const rawPayload = completedAttr.result.payloads[0];
    const parsed = JSON.parse(Buffer.from(rawPayload.data, 'base64').toString('utf8'));
    mutate(parsed, completedAttr);
    if (label !== 'stale-run') {
      assert.equal(slicePrCoreState(parsed, combinedChildStartInput), null, `子单 slicePrCoreState 应拒绝 ${label}`);
    }
    rawPayload.data = Buffer.from(JSON.stringify(parsed)).toString('base64');

    // Completed parent degrades to needs-attention with 0 receipts and no merged presentation on the child completion event.
    combinedParentRun.status = { name: 'COMPLETED' };
    parentHistoryEvents = mutatedEvents;
    const tampered = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
    assert.equal(tampered.phase, 'needs-attention', `终态父单遇到异常子回执 (${label}) 必须降级为 needs-attention`);
    assert.equal(tampered.queryStatus, 'terminal');
    assert.equal(tampered.deliveries.filter(item => item.mergeSha).length, 0, `终态父单异常子回执 (${label}) 不得计入合并回执`);
    const childRow = tampered.timeline.find(row => row.eventId === Number(completedEvent.eventId));
    assert.notEqual(childRow?.presentation?.status, '已合并', `异常子回执 (${label}) 时间线不得残留“已合并”`);

    // Running parent claiming merged degrades to phase=null & queryStatus='unavailable'.
    combinedParentRun.status = { name: 'RUNNING' };
    parentHistoryEvents = mutatedEvents.slice(0, -1);
    parentQueryState = makeParentState('merged');
    const tamperedRunning = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
    assert.equal(tamperedRunning.phase, null, `运行中父单遇到异常子回执 (${label}) 不得确认 merged`);
    assert.equal(tamperedRunning.queryStatus, 'unavailable');
    assert.equal(tamperedRunning.deliveries.filter(item => item.mergeSha).length, 0);
  }

  // 3c) Self-consistent child start + completion whose start args contradict parent's registration
  //     (wrong repository, baseSha, profileDigest, maxRepairs, or manifestDigest) must NOT be accepted.
  for (const [label, tamperStartAndResult] of [
    ['child-start-wrong-repo', (startArgs, res) => {
      startArgs.repository = 'other/repo';
      startArgs.target.repository = 'other/repo';
      res.target.repository = 'other/repo';
    }],
    ['child-start-wrong-baseSha', (startArgs, res) => {
      startArgs.baseSha = '9'.repeat(40);
      startArgs.target.baseSha = '9'.repeat(40);
      res.target.baseSha = '9'.repeat(40);
    }],
    ['child-start-wrong-policy', (startArgs, res) => {
      startArgs.profileDigest = '8'.repeat(64);
      startArgs.target.policyDigest = '8'.repeat(64);
      res.target.policyDigest = '8'.repeat(64);
    }],
    ['child-start-wrong-manifest', (startArgs) => {
      startArgs.gateManifest.manifestDigest = '7'.repeat(64);
    }],
  ]) {
    const mutatedEvents = structuredClone(combinedFixture.events);
    const initiatedPayload = mutatedEvents.find(e => e.startChildWorkflowExecutionInitiatedEventAttributes)
      .startChildWorkflowExecutionInitiatedEventAttributes.input.payloads[0];
    const completedPayload = mutatedEvents.find(e => e.childWorkflowExecutionCompletedEventAttributes)
      .childWorkflowExecutionCompletedEventAttributes.result.payloads[0];
    const startArgs = JSON.parse(Buffer.from(initiatedPayload.data, 'base64').toString('utf8'));
    const res = JSON.parse(Buffer.from(completedPayload.data, 'base64').toString('utf8'));
    tamperStartAndResult(startArgs, res);
    initiatedPayload.data = Buffer.from(JSON.stringify(startArgs)).toString('base64');
    completedPayload.data = Buffer.from(JSON.stringify(res)).toString('base64');
    combinedParentRun.status = { name: 'COMPLETED' };
    parentHistoryEvents = mutatedEvents;
    const tampered = await parentSource.read(combinedParentRun.workflowId, combinedParentRun.runId);
    assert.equal(tampered.phase, 'needs-attention', `子启动绑定与父单登记冲突 (${label}) 必须降级为 needs-attention`);
    assert.equal(tampered.deliveries.filter(item => item.mergeSha).length, 0);
  }

  // 3d) Split parent cross-consistency: valid round-1, valid repair round-2, and abnormal child rejection (both completed & running).
  {
    const sourceWorkflowId = 'split-cross-source';
    const sourceRunId = ALT_RUN_ID;
    const splitParentId = 'slice-pr-' + createHash('sha256').update(JSON.stringify([sourceWorkflowId, sourceRunId])).digest('hex').slice(0, 32);
    const splitChild1Id = `${splitParentId}-1`;
    const splitChild2Id = `${splitParentId}-2`;
    const childRun1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const childRun2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    const makeSplitChildStart = (wfId, sliceId, branchName, shaValue, maxRepairs) => ({
      engineVersion: 'v2',
      workflowId: wfId,
      repository: REPO,
      baseBranch: 'main',
      branch: branchName,
      baseSha: SHA_B,
      profileDigest: HASH_P,
      workspaceIdentity: `wt2:local:/tmp/${sliceId}`,
      sessionId: '33333333-3333-4333-8333-333333333333',
      maxRepairs,
      gateManifest: sliceDeliveryManifest(maxRepairs),
      sliceDelivery: { mode: 'split', sourceWorkflowId, sourceRunId, slices: [{ id: sliceId, sha: shaValue }] },
      target: {
        repository: REPO,
        pr: null,
        branch: branchName,
        sha: shaValue,
        baseSha: SHA_B,
        policyDigest: HASH_P,
        reportId: `${wfId}:${shaValue}`,
      },
    });
    const buildSplitScenario = ({ maxRepairs1 = 0, child1ResultPatch, running = false } = {}) => {
      const c1 = makeSplitChildStart(splitChild1Id, 'A', 'slice/A', SHA_A, maxRepairs1);
      const c2 = makeSplitChildStart(splitChild2Id, 'B', 'slice/B', SHA_C, 0);
      const pInput = {
        workflowId: splitParentId,
        sourceWorkflowId,
        sourceRunId,
        repository: REPO,
        mode: 'split',
        resourceDigest: HASH_M,
        deliveries: [
          { id: 'A', sha: SHA_A, input: c1 },
          { id: 'B', sha: SHA_C, input: c2 },
        ],
      };
      const baseC1Result = {
        engineVersion: 'v2',
        attempt: 1,
        phase: 'merged',
        pr: 31,
        sha: SHA_A,
        mergeSha: SHA_M,
        reportId: c1.target.reportId,
        target: { ...c1.target, pr: 31 },
      };
      const finalC1Result = child1ResultPatch ? child1ResultPatch(structuredClone(baseC1Result), c1) : baseC1Result;
      const finalC2Result = {
        engineVersion: 'v2',
        attempt: 1,
        phase: 'merged',
        pr: 32,
        sha: SHA_C,
        mergeSha: 'e'.repeat(40),
        reportId: c2.target.reportId,
        target: { ...c2.target, pr: 32 },
      };
      const events = [
        {
          eventId: '1',
          eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
          workflowExecutionStartedEventAttributes: {
            workflowType: { name: 'slicePrDelivery' },
            taskQueue: { name: `xieshu-v2-slice-pr/${splitParentId}` },
            originalExecutionRunId: RUN_ID,
            input: payload(pInput),
          },
        },
        {
          eventId: '2',
          eventType: 'EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED',
          startChildWorkflowExecutionInitiatedEventAttributes: {
            workflowId: splitChild1Id,
            workflowType: { name: 'deliveryCoreV2' },
            input: payload(c1),
          },
        },
        {
          eventId: '3',
          eventType: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_STARTED',
          childWorkflowExecutionStartedEventAttributes: {
            initiatedEventId: '2',
            workflowType: { name: 'deliveryCoreV2' },
            workflowExecution: { workflowId: splitChild1Id, runId: childRun1 },
          },
        },
        {
          eventId: '4',
          eventType: 'EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED',
          startChildWorkflowExecutionInitiatedEventAttributes: {
            workflowId: splitChild2Id,
            workflowType: { name: 'deliveryCoreV2' },
            input: payload(c2),
          },
        },
        {
          eventId: '5',
          eventType: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_STARTED',
          childWorkflowExecutionStartedEventAttributes: {
            initiatedEventId: '4',
            workflowType: { name: 'deliveryCoreV2' },
            workflowExecution: { workflowId: splitChild2Id, runId: childRun2 },
          },
        },
        {
          eventId: '6',
          eventType: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED',
          childWorkflowExecutionCompletedEventAttributes: {
            workflowType: { name: 'deliveryCoreV2' },
            workflowExecution: { workflowId: splitChild1Id, runId: childRun1 },
            result: payload(finalC1Result),
          },
        },
        {
          eventId: '7',
          eventType: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED',
          childWorkflowExecutionCompletedEventAttributes: {
            workflowType: { name: 'deliveryCoreV2' },
            workflowExecution: { workflowId: splitChild2Id, runId: childRun2 },
            result: payload(finalC2Result),
          },
        },
      ];
      if (!running) {
        events.push({
          eventId: '8',
          eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
          workflowExecutionCompletedEventAttributes: {
            result: payload({ workflowId: splitParentId, sourceRunId, mode: 'split', phase: 'merged' }),
          },
        });
      }
      const splitExec = {
        workflowId: splitParentId,
        runId: RUN_ID,
        type: 'slicePrDelivery',
        taskQueue: `xieshu-v2-slice-pr/${splitParentId}`,
        status: { name: running ? 'RUNNING' : 'COMPLETED' },
        startTime: new Date('2026-12-12T10:00:00Z'),
      };
      const hist = proto.temporal.api.history.v1.History.fromObject({ events });
      return createLiveDeliverySource({
        address: 'unused-split-cross',
        connectionFactory: fakeConnection,
        clientFactory: () => ({
          workflow: {
            options: { namespace: 'default' },
            async withDeadline(_d, cb) { return cb(); },
            async *list() { yield splitExec; },
            workflowService: { async getWorkflowExecutionHistory() { return { history: { events: [hist.events[0]] } }; } },
            getHandle() {
              return {
                async describe() { return splitExec; },
                async fetchHistory() { return hist; },
                async query() { return { workflowId: splitParentId, sourceRunId, mode: 'split', phase: 'merged' }; },
              };
            },
          },
        }),
      });
    };

    // Valid split round 1
    const okSplit = buildSplitScenario();
    t.after(() => okSplit.close());
    const okRec = await okSplit.read(splitParentId, RUN_ID);
    assert.equal(okRec.phase, 'merged');
    assert.equal(okRec.deliveries.filter(d => d.mergeSha).length, 2);

    // Valid split repair round 2 (maxRepairs=1, new sha, matching target.reportId)
    const repairSha = 'f'.repeat(40);
    const repairedSplit = buildSplitScenario({
      maxRepairs1: 1,
      child1ResultPatch: (res) => ({
        ...res,
        attempt: 2,
        sha: repairSha,
        reportId: 'repair:' + repairSha,
        target: { ...res.target, sha: repairSha, reportId: 'repair:' + repairSha },
      }),
    });
    t.after(() => repairedSplit.close());
    const repairedRec = await repairedSplit.read(splitParentId, RUN_ID);
    assert.equal(repairedRec.phase, 'merged');
    assert.equal(repairedRec.deliveries[0].repairedSha, repairSha);
    assert.equal(repairedRec.deliveries.filter(d => d.mergeSha).length, 2);

    // Abnormal split child results (both completed and running) must fail consistently.
    const splitBadPatches = [
      ['split-badAttempt', res => ({ ...res, attempt: -1 })],
      ['split-stringAttempt', res => ({ ...res, attempt: '1' })],
      ['split-noAttempt', res => { delete res.attempt; return res; }],
      ['split-extraRepairOnFixed', res => ({ ...res, attempt: 2, sha: repairSha, target: { ...res.target, sha: repairSha } })],
      ['split-badReportId', res => ({ ...res, target: { ...res.target, reportId: 'wrong-report' } })],
      ['split-arrayReportId', res => ({ ...res, reportId: [res.target.reportId] })],
      ['split-targetArrayReport', res => ({ ...res, target: { ...res.target, reportId: [res.target.reportId] } })],
    ];
    for (const [label, patch] of splitBadPatches) {
      const doneSrc = buildSplitScenario({ child1ResultPatch: patch, running: false });
      t.after(() => doneSrc.close());
      const doneRec = await doneSrc.read(splitParentId, RUN_ID);
      assert.equal(doneRec.phase, 'needs-attention', `${label} 终态父单应降级为 needs-attention`);
      assert.equal(doneRec.deliveries[0].mergeSha, undefined, `${label} 异常子单不得计入合并回执`);
      assert.notEqual(doneRec.timeline.find(row => row.eventId === 6)?.presentation?.status, '已合并');

      const runSrc = buildSplitScenario({ child1ResultPatch: patch, running: true });
      t.after(() => runSrc.close());
      const runRec = await runSrc.read(splitParentId, RUN_ID);
      assert.equal(runRec.phase, null, `${label} 运行中父单不得确认 merged`);
      assert.equal(runRec.queryStatus, 'unavailable');
      assert.equal(runRec.deliveries[0].mergeSha, undefined);
    }
  }

  // 4) Split parent mode: accepts split reachable phases, rejects combined-only preparing-integration / integration-blocked,
  //    and rejects unverified merged on both running query and completed history.
  const splitParentInput = {
    workflowId: 'slice-pr-' + 'a'.repeat(32),
    sourceRunId: ALT_RUN_ID,
    mode: 'split',
    deliveries: [
      { workflowId: 'slice-pr-' + 'a'.repeat(32) + '-1', branch: 'slice/A', sha: SHA_A },
      { workflowId: 'slice-pr-' + 'a'.repeat(32) + '-2', branch: 'slice/B', sha: SHA_C },
    ],
  };
  const baseEvents = [{
    eventId: '1',
    eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
    workflowExecutionStartedEventAttributes: {},
  }];
  for (const phase of parentPhases.split) {
    if (phase === 'merged') continue;
    const view = slicePrProjection(
      { events: baseEvents },
      splitParentInput,
      value => value,
      { workflowId: splitParentInput.workflowId, sourceRunId: splitParentInput.sourceRunId, mode: 'split', phase },
    );
    assert.equal(view.phase, phase, `split 父 Run 应接受可达阶段 ${phase}`);
  }
  for (const combinedOnly of ['preparing-integration', 'integration-blocked']) {
    const view = slicePrProjection(
      { events: baseEvents },
      splitParentInput,
      value => value,
      { workflowId: splitParentInput.workflowId, sourceRunId: splitParentInput.sourceRunId, mode: 'split', phase: combinedOnly },
    );
    assert.equal(view.phase, null, `split 父 Run 不得接受 combined 专属阶段 ${combinedOnly}`);
  }
  const splitRunningMergedNoChild = slicePrProjection(
    { events: baseEvents },
    splitParentInput,
    value => value,
    { workflowId: splitParentInput.workflowId, sourceRunId: splitParentInput.sourceRunId, mode: 'split', phase: 'merged' },
  );
  assert.equal(splitRunningMergedNoChild.phase, null, 'split 父 Run 无子合并回执时运行中查询不得判定 merged');

  const unverifiedCompleted = slicePrProjection({
    events: [
      ...baseEvents,
      {
        eventId: '2',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
        workflowExecutionCompletedEventAttributes: {
          result: { workflowId: splitParentInput.workflowId, sourceRunId: splitParentInput.sourceRunId, mode: 'split', phase: 'merged' },
        },
      },
    ],
  }, splitParentInput, value => value);
  assert.equal(unverifiedCompleted.phase, 'needs-attention');

  for (const badPhase of [...UNKNOWN_PHASES, ...MALFORMED_PHASES]) {
    const completed = slicePrProjection({
      events: [
        ...baseEvents,
        {
          eventId: '2',
          eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
          workflowExecutionCompletedEventAttributes: {
            result: { workflowId: splitParentInput.workflowId, sourceRunId: splitParentInput.sourceRunId, mode: 'split', phase: badPhase },
          },
        },
      ],
    }, splitParentInput, value => value);
    assert.equal(completed.phase, null, `slicePrDelivery 父 Run 未知/异常终态 ${String(badPhase)} 不得判定已合入`);
  }
});

test('AC1.3 沟通 schedule 守门与 mainAgentDrive / 跃迁投影：严格区分等待语义，未知阶段不误等、不判终态、不扩大 Hook 豁免', async t => {
  const sourceText = await readFile(deliveryCorePath, 'utf8');
  const reachable = extractReachableDeliveryCorePhases(sourceText);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'phase-compat-schedule-'));
  const session = randomUUID();
  const env = { ORCA_AGENT_SESSION_ID: session, XIESHU_COMMUNICATION_HOME: dir };
  const threadId = issueTaskId(REPO, 41);
  const registration = { intakeRunId: RUN_ID, sessionId: session, workspaceIdentity: 'wt2:local:/tmp/sched' };
  const thread = { threadId, repository: REPO, issue: 41, sessionId: session, readSequence: 0, continuation: registration };

  let currentStop = null;
  let currentContinuation = null;
  const server = createServer((req, res) => {
    const body = req.url === `/v1/threads/${threadId}/continuation` ? currentContinuation : { stop: currentStop };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  await writeFile(credentialPath('agent', session, env), JSON.stringify({
    api: `http://127.0.0.1:${server.address().port}`,
    token: 'phase-compat-token',
  }));

  const schedulePayload = {
    hookEventName: 'PreToolUse',
    cwd: dir,
    workspacePaths: [dir],
    conversationId: randomUUID(),
    toolCall: { name: 'schedule', args: { DurationSeconds: 180, Prompt: '轮询' } },
  };
  const checkSchedule = () => runCommunicationScheduleGuard({ payload: schedulePayload, env, cwd: dir });

  // Semantics of communication-schedule-guard: only phases waiting on Worker/reviewer reply block schedule.
  const expectedWorkerWaitPhases = new Set(['discovering-candidate', 'awaiting-review']);
  const historicalWorkerWaitPhases = ['awaiting-repair-candidate', 'awaiting-base-sync'];
  const expectedHumanWaitPhases = new Set(['awaiting-approval', 'awaiting-review-risk-decision']);
  const expectedTerminalPhases = new Set(['merged', 'closed', 'cancelled', 'failed']);

  for (const phase of reachable.ordinary) {
    const isTerminal = expectedTerminalPhases.has(phase);
    const drive = mainAgentDrive({
      thread,
      now: 2_000,
      snapshot: {
        engineVersion: 'v2',
        observedAt: 2_000,
        tracking: { mode: 'active', items: [] },
        delivery: { state: isTerminal ? 'ended' : 'active', phase, runId: RUN_ID, pr: 19, sha: SHA_A },
      },
    });
    currentStop = { thread, driveState: drive, continuationManaged: true };
    const { output } = await checkSchedule();

    if (expectedWorkerWaitPhases.has(phase)) {
      assert.equal(drive.state, 'WAITING_EXTERNAL', `Worker/审查等待阶段 ${phase} 应投影为 WAITING_EXTERNAL`);
      assert.equal(output.decision, 'deny', `Worker/审查等待阶段 ${phase} 在有效续办下应拦截 schedule`);
    } else if (expectedHumanWaitPhases.has(phase)) {
      assert.equal(drive.state, 'WAITING_HUMAN', `人工裁决阶段 ${phase} 应投影为 WAITING_HUMAN`);
      assert.deepEqual(output, {}, `人工裁决阶段 ${phase} 不应按等 Worker 拦截 schedule`);
    } else if (isTerminal) {
      assert.equal(drive.state, 'TERMINAL', `终态阶段 ${phase} 应投影为 TERMINAL`);
      assert.deepEqual(output, {}, `终态阶段 ${phase} 不应拦截 schedule`);
    } else {
      assert.notEqual(drive.state, 'TERMINAL', `进行中阶段 ${phase} 不得误判为 TERMINAL`);
      assert.deepEqual(output, {}, `非 Worker/审查等待阶段 ${phase} 不得误拦截 schedule`);
    }
  }

  // Historical worker-wait phases (including V1 awaiting-base-sync & slice/V1 awaiting-repair-candidate) keep working,
  // including legacy controller readback without continuationActive.
  for (const phase of historicalWorkerWaitPhases) {
    const drive = mainAgentDrive({
      thread,
      now: 2_000,
      snapshot: {
        observedAt: 2_000,
        tracking: { mode: 'active', items: [] },
        delivery: { state: 'active', phase, runId: RUN_ID, sha: SHA_A },
      },
    });
    assert.equal(drive.state, 'WAITING_EXTERNAL');
    currentStop = { thread, driveState: drive, continuationManaged: true };
    assert.equal((await checkSchedule()).output.decision, 'deny', `历史阶段 ${phase} 仍应正确拦截 schedule`);

    // Legacy controller omits continuationActive and verifies via GET /v1/threads/<id>/continuation.
    const legacyDrive = { ...drive, waiting: { kind: 'delivery', runId: RUN_ID } };
    currentStop = { thread, driveState: legacyDrive, continuationManaged: true };
    currentContinuation = { mode: 'active', registration, delivery: { state: 'active', runId: RUN_ID, phase } };
    assert.equal((await checkSchedule()).output.decision, 'deny', `旧控制端回读历史阶段 ${phase} 仍应正确拦截 schedule`);
  }

  // Unknown and malformed phases must NEVER claim TERMINAL, NEVER claim WAITING_EXTERNAL,
  // NEVER wrongly deny schedule, and NEVER suppress real RUNNABLE work (no Hook exemption expansion).
  for (const badPhase of [...UNKNOWN_PHASES, ...MALFORMED_PHASES]) {
    const idleDrive = mainAgentDrive({
      thread,
      now: 2_000,
      snapshot: {
        engineVersion: 'v2',
        observedAt: 2_000,
        tracking: { mode: 'active', items: [] },
        delivery: { state: 'active', phase: badPhase, runId: RUN_ID, pr: 19, sha: SHA_A },
      },
    });
    assert.equal(idleDrive.state, 'WAITING_HUMAN', `未知/异常阶段 ${String(badPhase)} 不得判定为 TERMINAL 或 WAITING_EXTERNAL`);
    assert.deepEqual(idleDrive.waiting, { kind: 'idle' });

    // Even if an upstream payload claims WAITING_EXTERNAL with an unknown/malformed phase, schedule guard must not wrongly block.
    currentStop = {
      thread,
      continuationManaged: true,
      driveState: { state: 'WAITING_EXTERNAL', phase: badPhase, waiting: { kind: 'delivery', runId: RUN_ID, continuationActive: true } },
    };
    assert.deepEqual((await checkSchedule()).output, {}, `未知/异常阶段 ${String(badPhase)} 不得触发 schedule 误拦截`);

    // When real unread user work exists, an unknown/malformed phase must NOT downgrade RUNNABLE (no Stop exemption).
    const runnableDrive = mainAgentDrive({
      thread,
      now: 2_000,
      events: [{ sequence: 1, type: 'message.recorded', actor: { role: 'user', entry: 'workbench' } }],
      snapshot: {
        engineVersion: 'v2',
        observedAt: 2_000,
        tracking: { mode: 'active', items: [] },
        delivery: { state: 'active', phase: badPhase, runId: RUN_ID, sha: SHA_A },
      },
    });
    assert.equal(runnableDrive.state, 'RUNNABLE', `未知/异常阶段 ${String(badPhase)} 不得豁免真实待办的 RUNNABLE 守门`);
    assert.equal(runnableDrive.pending[0].id, 'user-message:1');

    // Unknown/malformed delivery phase must NOT bypass active delegation wait in schedule guard.
    currentStop = {
      thread,
      continuationManaged: true,
      driveState: { state: 'WAITING_EXTERNAL', phase: badPhase, waiting: { kind: 'delegation', id: 'del-9' } },
    };
    assert.equal((await checkSchedule()).output.decision, 'deny');
  }

  // Transition consumer: unknown/malformed phase must not record mergedDelivery, terminal, milestone, or settle wakes.
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  store.put({ profile: { repository: REPO, baseBranch: 'main' }, state: 'active', onboardPlan: 'plan-1' });
  store.putOperation(REPO, {
    id: threadId + '-intake',
    type: 'issueTaskIntake',
    workflowId: threadId + '-intake',
    engineVersion: 'v2',
    onboardPlan: 'plan-1',
    runId: RUN_ID,
    state: 'reserved',
  });
  store.putCommunicationThread({
    threadId,
    repository: REPO,
    issue: 41,
    sessionId: session,
    readSequence: 0,
    continuation: registration,
  });
  store.putWakeOutbox({
    threadId,
    operationKey: 'wake-keep-open',
    kind: 'continuation',
    runId: RUN_ID,
    itemIds: ['item-1'],
    pendingItemIds: ['item-1'],
    status: 'deferred',
    reason: 'queued',
    createdAt: '2026-12-10T10:00:00Z',
  });
  store.appendTransitionEvent({
    ...transitionEvent(threadId, RUN_ID, 1, 'delivery.unknown', {
      state: {
        engineVersion: 'v2',
        phase: 'future-unknown-phase',
        publishedSequence: 1,
        mergeSha: SHA_M,
        target: { repository: REPO, pr: 19, branch: 'xieshu/work', sha: SHA_A, baseSha: SHA_B, policyDigest: HASH_P },
      },
      continuation: { runId: RUN_ID, sessionId: session, mode: 'active', items: [] },
    }),
    workflowId: threadId + '-intake',
    runId: RUN_ID,
    threadId,
    repository: REPO,
    engineVersion: 'v2',
    recordedAt: '2026-12-10T10:01:00Z',
  });
  assert.equal(consumeDeliveryTransitions(store), 1);
  assert.equal(store.communicationThread(threadId).mergedDelivery, undefined, '未知阶段不得写入 mergedDelivery');
  assert.equal(store.communicationEvents(threadId).length, 0, '未知阶段不得写入伪造的 delivery.changed 里程碑');
  assert.equal(store.threadDriveSnapshot(threadId).terminal, undefined, '未知阶段不得标记 terminal');
  assert.equal(store.pendingWakeOutbox(threadId).length, 1, '未知阶段不得误结清在途唤醒');
});

test('AC1.4 旧历史回读：保留 V1 autoSinglePr、V1 issueTaskIntake、V2 切片归档与旧终态快照的兼容语义', async t => {
  // 1. Legacy V1 autoSinglePr history readback still works cleanly.
  const v1Raw = JSON.parse(await readFile(path.join(rootDir, 'test/fixtures/feedback-closed-before-reconciliation.json'), 'utf8'));
  const startAttrs = v1Raw.events[0].workflowExecutionStartedEventAttributes;
  const v1Input = JSON.parse(Buffer.from(startAttrs.input.payloads[0].data, 'base64').toString());
  v1Input.profileDigest = HASH_P;
  startAttrs.input.payloads[0].data = Buffer.from(JSON.stringify(v1Input)).toString('base64');
  const v1History = proto.temporal.api.history.v1.History.fromObject(v1Raw);
  const v1Exec = {
    workflowId: v1Input.workflowId,
    runId: RUN_ID,
    type: 'autoSinglePr',
    taskQueue: `xieshu-v2-${v1Input.workflowId}`,
    status: { name: 'RUNNING' },
    startTime: new Date('2026-11-20T10:00:00Z'),
  };
  const v1Source = createLiveDeliverySource({
    address: 'unused-v1-compat',
    connectionFactory: fakeConnection,
    clientFactory: () => ({
      workflow: {
        options: { namespace: 'default' },
        async withDeadline(_d, cb) { return cb(); },
        async *list() { yield v1Exec; },
        workflowService: { async getWorkflowExecutionHistory() { return { history: { events: [v1History.events[0]] } }; } },
        getHandle() {
          return {
            async describe() { return v1Exec; },
            async fetchHistory() { return v1History; },
            async query() { return { phase: 'awaiting-base-sync', sha: SHA_A, pr: 12 }; },
          };
        },
      },
    }),
  });
  t.after(() => v1Source.close());
  const v1Record = await v1Source.read(v1Input.workflowId, RUN_ID);
  assert.equal(v1Record.phase, 'awaiting-base-sync');
  assert.equal(v1Record.queryStatus, 'confirmed');
  assert.equal(v1Record.mergeSha, null);

  // 2. Legacy V1 issueTaskIntake with an unknown query phase falls back safely to the verified timeline highlight.
  const intakeId = issueTaskId(REPO, 77);
  const intakeWorkflowId = intakeId + '-intake';
  const intakeHistory = proto.temporal.api.history.v1.History.fromObject({
    events: [
      {
        eventId: '1',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
        workflowExecutionStartedEventAttributes: {
          workflowType: { name: 'issueTaskIntake' },
          taskQueue: { name: 'xieshu-v2-' + intakeWorkflowId },
          input: payload({ workflowId: intakeId, repository: REPO, issue: 77, baseBranch: 'main', profileDigest: HASH_P }),
        },
      },
      {
        eventId: '2',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
        activityTaskScheduledEventAttributes: { activityType: { name: 'recoverIssueWorkspace' } },
      },
      {
        eventId: '3',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
        activityTaskCompletedEventAttributes: { scheduledEventId: '2', result: payload({ status: 'pending' }) },
      },
    ],
  });
  const intakeExec = {
    workflowId: intakeWorkflowId,
    runId: RUN_ID,
    type: 'issueTaskIntake',
    taskQueue: 'xieshu-v2-' + intakeWorkflowId,
    status: { name: 'RUNNING' },
    startTime: new Date('2026-11-25T10:00:00Z'),
  };
  const intakeSource = createLiveDeliverySource({
    address: 'unused-intake-compat',
    connectionFactory: fakeConnection,
    clientFactory: () => ({
      workflow: {
        options: { namespace: 'default' },
        async withDeadline(_d, cb) { return cb(); },
        async *list() { yield intakeExec; },
        workflowService: { async getWorkflowExecutionHistory() { return { history: { events: [intakeHistory.events[0]] } }; } },
        getHandle() {
          return {
            async describe() { return intakeExec; },
            async fetchHistory() { return intakeHistory; },
            async query() { return { phase: 'unknown-intake-phase', mergeSha: SHA_M }; },
          };
        },
      },
    }),
  });
  t.after(() => intakeSource.close());
  const intakeRecord = await intakeSource.read(intakeId, RUN_ID);
  assert.equal(intakeRecord.phase, 'awaiting-worktree-reconciliation', '旧登记 Run 遇到未知查询阶段应回退到已核实的历史事件阶段');
  assert.equal(intakeRecord.pr, null);
  assert.equal(intakeRecord.mergeSha, undefined);

  // 3. Real V2 combined slice fixture remains fully readable through slicePrCoreState & slicePrProjection.
  const combinedFixture = JSON.parse(await readFile(path.join(rootDir, 'test/fixtures/slice-pr-delivery-combined.json'), 'utf8'));
  const childStart = combinedFixture.childHistory.events[0].workflowExecutionStartedEventAttributes;
  const childInput = JSON.parse(Buffer.from(childStart.input.payloads[0].data, 'base64').toString());
  const childEnd = combinedFixture.childHistory.events.at(-1).workflowExecutionCompletedEventAttributes;
  const childResult = JSON.parse(Buffer.from(childEnd.result.payloads[0].data, 'base64').toString());
  assert.ok(slicePrCoreState(childResult, childInput), '既有 V2 合成切片终态历史必须继续通过 slicePrCoreState');

  // 4. Legacy terminal status normalization preserves historical Temporal statuses and rejects unknown strings.
  for (const [input, expected] of [
    [{ state: 'ended', phase: 'CANCELLED' }, 'cancelled'],
    [{ state: 'ended', phase: 'TERMINATED' }, 'cancelled'],
    [{ state: 'ended', phase: 'FAILED' }, 'failed'],
    [{ state: 'ended', phase: 'TIMED_OUT' }, 'timed_out'],
    [{ state: 'ended', phase: 'timed_out' }, 'timed_out'],
    [{ state: 'ended', phase: 'merged' }, 'merged'],
    [{ state: 'ended', phase: 'unknown-ended-phase' }, undefined],
    [{ state: 'active', phase: 'FAILED' }, undefined],
  ]) {
    assert.equal(deliveryTerminalPhase(input), expected);
  }
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const legacyThread = { threadId: 'legacy-thread', repository: REPO, issue: 88, sessionId: randomUUID(), readSequence: 0 };
  store.putOperation(REPO, { id: 'legacy-thread-intake', type: 'issueTaskIntake', workflowId: 'legacy-thread-intake', runId: RUN_ID });
  store.putThreadDriveSnapshot('legacy-thread', { intakeRunId: RUN_ID, terminal: 'TIMED_OUT' });
  assert.equal(threadDeliveryTerminal(store, legacyThread), 'timed_out');
  store.putThreadDriveSnapshot('legacy-thread', { intakeRunId: RUN_ID, terminal: 'future-unknown-terminal' });
  assert.equal(threadDeliveryTerminal(store, legacyThread), undefined, '未知旧终态快照不得判定为终态');
});

test('AC1.5 可验证反例：向源码注入新增可达阶段（普通单、门禁映射、切片子 Run、切片父 Run）时契约测试必然捕获消费者漏接', async t => {
  const coreText = await readFile(deliveryCorePath, 'utf8');
  const parentText = await readFile(slicePrPath, 'utf8');

  // Counterexample 1: adding a new reachable ordinary phase in delivery-core-v2.ts is caught when live-deliveries misses it.
  const mutatedOrdinary = coreText.replace(
    "await transition('delivery.awaiting-approval', {phase: 'awaiting-approval', verdict: 'wait'},",
    "await transition('delivery.canary', {phase: 'awaiting-canary-check', verdict: 'wait'}, null);\n      await transition('delivery.awaiting-approval', {phase: 'awaiting-approval', verdict: 'wait'},",
  );
  assert.notEqual(mutatedOrdinary, coreText);
  const ordinaryReachable = extractReachableDeliveryCorePhases(mutatedOrdinary);
  assert.ok(ordinaryReachable.ordinary.has('awaiting-canary-check'), 'AST 提取器必须自动发现新增的普通单可达阶段');
  const ordinaryHarness = makeOrdinaryV2Harness({ issue: 95 });
  t.after(() => ordinaryHarness.source.close());
  ordinaryHarness.setState(ordinaryHarness.buildState('awaiting-canary-check'));
  const missedOrdinary = await ordinaryHarness.source.read(ordinaryHarness.id, RUN_ID);
  assert.equal(missedOrdinary.queryStatus, 'unavailable', '消费者漏接新阶段时表现为 unavailable/null，被契约测试捕获');
  assert.equal(missedOrdinary.phase, null);

  // Counterexample 2: gateChanged mapping a manifest gate to a new phase (mirroring historical commit 0db7d09d missing awaiting-review).
  const mutatedGate = coreText.replace(
    "context.gate.id === 'publication-readback' ? 'confirming-created-pr'",
    "context.gate.id === 'candidate-base' ? 'awaiting-policy-check' : context.gate.id === 'publication-readback' ? 'confirming-created-pr'",
  );
  assert.notEqual(mutatedGate, coreText);
  const gateReachable = extractReachableDeliveryCorePhases(mutatedGate);
  assert.ok(gateReachable.ordinary.has('awaiting-policy-check'), 'AST 提取器必须结合真实普通清单发现新增的门禁阶段');
  assert.equal(gateReachable.sliceFixed.has('awaiting-policy-check'), false, '切片清单不含 candidate-base，不得误算进切片可达集');
  ordinaryHarness.setState(ordinaryHarness.buildState('awaiting-policy-check'));
  const missedGate = await ordinaryHarness.source.read(ordinaryHarness.id, RUN_ID);
  assert.equal(missedGate.queryStatus, 'unavailable');
  assert.equal(missedGate.phase, null);

  // Counterexample 3: adding a new reachable slice phase is caught when live-slice-pr-delivery misses it.
  const mutatedSlice = coreText.replace(
    "if (slicePublication && checks?.outcome?.verdict === 'block-for-human') return await blocked(checks.outcome);",
    "if (slicePublication) await transition('slice.rebase', {phase: 'awaiting-slice-rebase', verdict: 'wait'}, null);\n      if (slicePublication && checks?.outcome?.verdict === 'block-for-human') return await blocked(checks.outcome);",
  );
  assert.notEqual(mutatedSlice, coreText);
  const sliceReachable = extractReachableDeliveryCorePhases(mutatedSlice);
  assert.ok(sliceReachable.sliceFixed.has('awaiting-slice-rebase'));
  assert.ok(sliceReachable.sliceRepairable.has('awaiting-slice-rebase'));
  assert.equal(sliceReachable.ordinary.has('awaiting-slice-rebase'), false);
  const { input: sliceInput } = makeSliceChildInput({ mode: 'split', maxRepairs: 0 });
  assert.equal(
    slicePrCoreState(buildSliceChildState(sliceInput, 'awaiting-slice-rebase'), sliceInput),
    null,
    '切片消费者漏接新阶段时返回 null，被契约测试捕获',
  );

  // Counterexample 4: adding a new reachable parent slicePrDelivery phase is caught when slicePrProjection misses it.
  const mutatedParent = parentText.replace(
    "state.phase = 'delivering';",
    "state.phase = 'awaiting-slice-signoff';\n  state.phase = 'delivering';",
  );
  assert.notEqual(mutatedParent, parentText);
  const parentReachable = extractReachableSlicePrParentPhases(mutatedParent);
  assert.ok(parentReachable.split.has('awaiting-slice-signoff'));
  assert.ok(parentReachable.combined.has('awaiting-slice-signoff'));
  const missedParent = slicePrProjection(
    { events: [{ eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', workflowExecutionStartedEventAttributes: {} }] },
    { workflowId: 'slice-pr-' + 'b'.repeat(32), sourceRunId: ALT_RUN_ID, mode: 'split', deliveries: [] },
    value => value,
    { workflowId: 'slice-pr-' + 'b'.repeat(32), sourceRunId: ALT_RUN_ID, mode: 'split', phase: 'awaiting-slice-signoff' },
  );
  assert.equal(missedParent.phase, null, '切片父 Run 消费者漏接新阶段时降级为 null，被契约测试捕获');

  // Counterexample 5: unsupported phase write syntaxes (shorthand, quoted key, direct state.phase assignment)
  // fail loudly with source location instead of being silently skipped.
  const anchor = "await transition('workspace.launching',";
  for (const [label, snippet, pattern] of [
    ['shorthand', "{ const phase = 'awaiting-probe'; await transition('workspace.probe', { phase, verdict: 'wait' }); }", /shorthand phase 写点 \(delivery-core-v2\.ts:\d+:\d+\)/],
    ['quoted-key', "await transition('workspace.probe', { 'phase': 'awaiting-probe', verdict: 'wait' });", /带引号\/计算属性 phase 写点 \(delivery-core-v2\.ts:\d+:\d+\)/],
    ['direct-assignment', "state.phase = 'awaiting-probe';", /直接 phase 赋值 \(delivery-core-v2\.ts:\d+:\d+\)/],
  ]) {
    const mutated = coreText.replace(anchor, `${snippet} ${anchor}`);
    assert.notEqual(mutated, coreText, `注入点应存在 (${label})`);
    assert.throws(
      () => extractReachableDeliveryCorePhases(mutated),
      pattern,
      `未支持写法 ${label} 必须带源码行列定位显式失败，不得静默漏检`,
    );
  }
});
