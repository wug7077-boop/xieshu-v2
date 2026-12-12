import { randomUUID } from 'node:crypto';
import { isValidRepository } from '../domain/project.mjs';
import { CLARIFICATION_ROLE } from '../domain/clarification-hook.mjs';
import { normalizeSessionId } from '../domain/communication.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';
import { currentTopic, registeredProject, requireFields, resolveTopic, saveClarification, sessionView, transaction } from './clarification-session.mjs';
import {
  approveInvestigation,
  decisionFor,
  listInvestigationApprovals,
  previewInvestigation,
  reviewInvestigation,
} from './investigation-release.mjs';
import { dispatchInvestigation, investigationStatus } from './investigation-dispatch.mjs';
import { agree, closeClarification, closureResult, inventory, legacyPublication, publicationHistory, verify } from './clarification-publication.mjs';
import { recordFinding } from './clarification-evidence.mjs';
import { commitTopicFile } from './clarification-files.mjs';
import { communicationSession } from '../agents/communication-session.mjs';
import { recordInvestigationFinding } from './investigation-events.mjs';

async function recordInvestigation(ctx, input) {
  const decision = decisionFor(ctx, input?.baseline?.decisionId ?? '');
  if (!decision.delivery) throw new Error('请先按原决定 status 核实调查派工');
  await resolveTopic(ctx, currentTopic(ctx));
  return transaction(ctx, () => {
    const topic = currentTopic(ctx);
    if (topic.closure) throw new Error('主题已经结项，请先在 A 重新打开并保存新一版');
    const result = recordFinding(topic.tree.path, ctx.topic, decision, decision.delivery, input);
    // 写盘后单独提交这一份调查记录；磁盘内容与 HEAD 相同（含幂等重入）时不再提交。
    commitTopicFile(topic.tree.path, ctx.topic, result.path, '记录调查事实 ' + result.path);
    if (!topic.findings.some(entry => entry.path === result.path)) {
      const entry = {path: result.path, decisionId: decision.decisionId, codeBase: decision.binding.codeBase,
        evidenceLocation: input.evidence.location, returnToA: result.returnToA, userDecisions: decision.binding.userDecisions,
        ...(result.answeredQuestions && {answeredQuestions: result.answeredQuestions, answeredDraftVersion: result.answeredDraftVersion})};
      ctx.store.putClarificationTopic({...topic, findings: [...topic.findings, entry],
        ...(result.returnToA && {epoch: topic.epoch + 1, activeDecisionId: null, needsClarification: true})});
      // 调查结果沿原决定记进所属任务对话，用户在同一条对话里回看。
      recordInvestigationFinding(ctx.store, decision, input, result);
    }
    return {...result, decisionId: decision.decisionId, next: result.returnToA ? 'return-to-A' : 'same-scope',
      userDecisions: decision.binding.userDecisions};
  });
}

async function open(ctx) {
  const record = currentTopic(ctx);
  if (record?.tree || record?.creationAttempted) await resolveTopic(ctx, record);
  return transaction(ctx, () => {
    const topic = currentTopic(ctx);
    const view = sessionView(ctx, topic);
    if (!topic) return view;
    if (!topic.agreementId) return {...view, lastClose: topic.lastClose ?? null,
      publication: legacyPublication(ctx, topic)};
    const publication = closureResult(ctx, topic);
    if (publication.conclusion !== 'resumable' && !topic.closure) publication.conclusion = 'ready-to-close';
    return {...view, publication};
  });
}

// 显式启动：把当前主 Agent 会话与主题关联起来（一会话一开放主题），返回角色提示与该主题的会话视图。
// 会话 Hook 只为有当前主题的会话注入引导；已由其他会话启动的主题不接管，恢复沿原主题。
function startClarification(ctx) {
  if (!ctx.session) throw new Error('识别不出当前主 Agent 会话，请在本会话内用 xieshu-flow 显式启动需求澄清');
  return transaction(ctx, () => {
    const session = normalizeSessionId(ctx.session);
    const all = ctx.store.clarificationTopics(ctx.repository);
    const same = all.find(record => record?.topic === ctx.topic);
    if (same?.closure) throw new Error('主题已经结项，请先 open 回读结项状态，或换一个新的主题 slug');
    const openRecords = all.filter(record => record && !record.closure);
    if (same?.sessionId && same.sessionId !== session) {
      throw new Error(`主题 \`${ctx.topic}\` 已由另一任务主会话启动，请在原会话继续，或先在原会话结项`);
    }
    const others = openRecords.filter(record => record.sessionId === session && record.topic !== ctx.topic);
    if (others.length) {
      throw new Error(`当前会话已有在途主题 \`${others[0].topic}\`，一会话只引导一个主题；恢复沿原主题继续，确需另开请先结项`);
    }
    if (!same?.sessionId) {
      ctx.store.putClarificationTopic(same
        ? {...same, sessionId: session}
        : {repository: ctx.repository, topic: ctx.topic, operationKey: randomUUID(), tree: null,
          epoch: 0, version: null, activeDecisionId: null, findings: [], sessionId: session});
    }
    return {...sessionView(ctx, currentTopic(ctx)), role: CLARIFICATION_ROLE, sessionId: session, resumed: Boolean(same)};
  });
}

const actions = {open, start: startClarification, save: saveClarification, preview: previewInvestigation,
  approve: (ctx, input) => approveInvestigation(ctx, input, 'main-agent'),
  inventory, agree, verify, history: publicationHistory,
  dispatch: dispatchInvestigation, status: investigationStatus,
  record: recordInvestigation, close: closeClarification};

export async function clarification(action, repository, topic, input, {
  filename, run, request, session, env = process.env, cwd = env.INIT_CWD || process.cwd(),
} = {}) {
  if (!Object.hasOwn(actions, action) || !isValidRepository(repository) ||
      typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(topic)) {
    throw new Error('需要有效的澄清操作、owner/repo 和小写主题 slug');
  }
  filename ??= await projectStorePath();
  const store = openProjectStore(filename);
  try {
    // 审批卡及其派工均校验原生会话，可信控制端的 HTTP 请求不声明会话身份。
    const ctx = {store, repository: repository.toLowerCase(), topic, filename, run, request,
      ...(['preview', 'dispatch', 'start'].includes(action) && {session: session ?? await communicationSession(env, undefined, {cwd})})};
    if (action !== 'status') registeredProject(ctx);
    return await actions[action](ctx, input);
  } finally { store.close(); }
}

// 「调查详情」只读：批准只在任务对话的审批卡上办理，这里不再受理 approve。
export async function clarificationReview(action, repository, input, {filename, run} = {}) {
  if (!['list', 'review'].includes(action) || !isValidRepository(repository)) {
    throw new Error('需要有效的调查详情操作（list 或 review）与仓库 owner/repo');
  }
  requireFields(input, action === 'list' ? [] : ['decisionId']);
  filename ??= await projectStorePath();
  const ctx = {repository: repository.toLowerCase(), filename, run};
  const store = openProjectStore(filename, {readOnly: true});
  try {
    ctx.store = store;
    registeredProject(ctx);
    if (action === 'list') return listInvestigationApprovals(ctx);
    const decision = store.investigationDecision(input.decisionId);
    if (!decision || decision.binding.repository !== ctx.repository) throw new Error('找不到本仓的整版调查预览');
    ctx.topic = decision.binding.topic;
    return await reviewInvestigation(ctx, input.decisionId);
  } finally { store.close(); }
}
