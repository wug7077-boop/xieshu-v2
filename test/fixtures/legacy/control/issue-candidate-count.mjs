import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { communicationError } from '../../../../src/domain/communication.mjs';
import { candidateCountFromMessage, candidateCountOptions, candidateCountRange } from '../domain/issue-delegation.mjs';

function choiceKey(round, previous = 0) {
  const hash = createHash('sha256').update(round).digest('hex');
  return `candidate-count:${hash}:${previous}`;
}

function userEvent(event, thread) {
  return event?.actor.role === 'user' && (event.actor.entry === 'workbench' ||
    (event.actor.entry === 'main-agent' && event.actor.session === thread.sessionId));
}

function confirmedDecision(store, thread, choice, supplied) {
  const event = supplied ? store.communicationEvent(thread.threadId, supplied.sequence) : choice.reply;
  if (!event && !supplied) return null;

  let count;
  if (userEvent(event, thread)) {
    if (event.type === 'input.resolved' && event.eventId === choice.reply?.eventId &&
        choice.request.actor.role === 'agent' && choice.request.actor.session === thread.sessionId &&
        isDeepStrictEqual(choice.request.options, candidateCountOptions)) {
      count = candidateCountOptions.indexOf(event.resolution.answer.option) + 1;
    } else if (event.type === 'message.recorded') {
      count = candidateCountFromMessage(event.message.text, supplied?.quote);
    }
  }
  if (count > 2) throw communicationError(422, 'unsupported-candidate-count', candidateCountRange);
  if (![1, 2].includes(count) || (supplied && count !== supplied.count)) {
    throw communicationError(409, 'candidate-choice-unconfirmed', '数量须匹配本轮原用户答复或明确选择的原用户消息。语义有歧义时沿结构化选项询问');
  }
  if (event.type === 'message.recorded' && choice.request?.state === 'open') {
    throw communicationError(409, 'candidate-choice-open', '数量问题仍待答，请关联原问题记录已给的答复，或撤回问题后引用原用户消息');
  }
  return {count, ref: {threadId: thread.threadId, eventId: event.eventId, sequence: event.sequence,
    ...(event.resolution && {requestId: event.resolution.requestId}), ...(supplied?.quote && {quote: supplied.quote})}};
}

export function readCandidateRound(store, threadId, round) {
  return store.issueCandidateRounds(threadId).find(item => item.round === round);
}

const selectionOf = round => round.decisions.at(-1);

// A round fixes the common objective and authority. Each accepted reply belongs to one round and remains identifiable after an amendment.
export function candidateCount({store, communication, thread, actor, authorize, owner}, request, scope) {
  const {threadId} = thread;
  const {round, key} = request;
  const result = store.transaction(() => {
    authorize();
    const rounds = store.issueCandidateRounds(threadId);
    const saved = rounds.find(item => item.round === round);
    if (store.issueDelegations(threadId).some(item => !item.slot && item.key === key) ||
        rounds.some(item => item.round !== round && item.key === key) ||
        (saved && (saved.key !== key || !isDeepStrictEqual(saved.scope, scope) || !isDeepStrictEqual(saved.owner, owner)))) {
      throw communicationError(409, 'candidate-round-conflict', '原轮次已绑定其他任务、主会话或受托范围，请回读原轮次');
    }
    const record = saved ?? {threadId, round, key, scope, owner, decisions: []};
    const current = selectionOf(record);
    const decisionKey = choiceKey(round, current?.ref.sequence);
    const choice = communication.decision(threadId, decisionKey, actor);
    const supplied = request.decision;
    const prior = supplied && record.decisions.find(item => item.ref.sequence === supplied.sequence);
    if (prior) {
      if (prior.count !== supplied.count) throw communicationError(409, 'candidate-choice-conflict', '原答复已固定其他候选数量');
      return {record, selection: prior, superseded: prior !== current, choice};
    }

    const next = confirmedDecision(store, thread, choice, supplied);
    if (next) {
      if ((current && next.ref.sequence <= current.ref.sequence) ||
          rounds.some(item => item.round !== round && item.decisions.some(decision => decision.ref.eventId === next.ref.eventId))) {
        throw communicationError(409, 'candidate-choice-reused', '候选数量已引用该答复。改变数量或开始新轮次须有新决定');
      }
      if (record.dualPlan) {
        throw communicationError(409, 'candidate-round-started', '本轮双候选计划已开始，请沿原决定和委托接续');
      }
      if (next.count === 1 && store.issueDelegations(threadId).some(item => item.round === round && item.slot === 'B')) {
        throw communicationError(409, 'candidate-b-already-delegated', '本轮 B 已受理，请沿原委托核对');
      }
      record.decisions = [...record.decisions, next];
    }
    if (!saved || next) store.putIssueCandidateRound(record);
    return {record, selection: next ?? current, choice};
  });
  if (!result.selection && !result.choice.request) {
    const {decisionKey} = result.choice;
    const asked = communication.request(threadId, {operationKey: decisionKey, decisionKey,
      kind: 'choice', options: candidateCountOptions,
      question: `工单 #${thread.issue} 的「${round}」轮次准备派 Worker 制作候选。${candidateCountRange}`,
    }, actor, {shouldOpen: () => {
      authorize();
      return !selectionOf(readCandidateRound(store, threadId, round));
    }});
    if (!asked) {
      result.record = readCandidateRound(store, threadId, round);
      result.selection = selectionOf(result.record);
    }
    result.choice = communication.decision(threadId, decisionKey, actor);
  }
  return {...result, nextChoiceKey: choiceKey(round, selectionOf(result.record)?.ref.sequence)};
}
