import { isValidRepository } from '../domain/project.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';
import { currentTopic, registeredProject, resolveTopic, saveClarification, sessionView, transaction } from './clarification-session.mjs';
import { decisionFor, previewInvestigation, releaseInvestigation } from './investigation-release.mjs';
import { dispatchInvestigation, investigationStatus } from './investigation-dispatch.mjs';
import { agree, closeClarification, closureResult, inventory, legacyPublication, publicationHistory, verify } from './clarification-publication.mjs';
import { recordFinding } from './clarification-evidence.mjs';

async function recordInvestigation(ctx, input) {
  const decision = decisionFor(ctx, input?.baseline?.decisionId ?? '');
  if (!decision.delivery) throw new Error('请先按原决定 status 核实调查派工');
  await resolveTopic(ctx, currentTopic(ctx));
  return transaction(ctx, () => {
    const topic = currentTopic(ctx);
    if (topic.closure) throw new Error('主题已经结项，请先在 A 重新打开并保存新一版');
    const result = recordFinding(topic.tree.path, ctx.topic, decision, decision.delivery, input);
    if (!topic.findings.some(entry => entry.path === result.path)) {
      const entry = {path: result.path, decisionId: decision.decisionId, codeBase: decision.binding.codeBase,
        evidenceLocation: input.evidence.location, returnToA: result.returnToA, userDecisions: decision.binding.userDecisions};
      ctx.store.putClarificationTopic({...topic, findings: [...topic.findings, entry],
        ...(result.returnToA && {epoch: topic.epoch + 1, activeDecisionId: null, needsClarification: true})});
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
    const archiveRef = topic.lastClose?.retention?.archiveRef;
    const publication = closureResult(ctx, topic, archiveRef);
    if (publication.conclusion !== 'resumable' && !topic.closure) publication.conclusion = 'ready-to-close';
    return {...view, publication};
  });
}

const actions = {open, save: saveClarification, preview: previewInvestigation,
  inventory, agree, verify, history: publicationHistory,
  release: releaseInvestigation, dispatch: dispatchInvestigation, status: investigationStatus,
  record: recordInvestigation, close: closeClarification};

export async function clarification(action, repository, topic, input, {filename, run, request} = {}) {
  if (!Object.hasOwn(actions, action) || !isValidRepository(repository) ||
      typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(topic)) {
    throw new Error('需要有效的澄清操作、owner/repo 和小写主题 slug');
  }
  filename ??= await projectStorePath();
  const store = openProjectStore(filename);
  try {
    const ctx = {store, repository: repository.toLowerCase(), topic, filename, run, request};
    if (action !== 'status') registeredProject(ctx);
    return await actions[action](ctx, input);
  } finally { store.close(); }
}
