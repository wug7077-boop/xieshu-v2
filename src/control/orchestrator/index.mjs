import { checkQualityIntake } from './quality-intake.mjs';
import { createOrchestrator } from './scheduler.mjs';
import { createGitHubDeliveryAdapter } from './adapters/github-delivery.mjs';
import { createOrcaSessionAdapter } from './adapters/orca-session.mjs';
import { singlePrDeliveryFlow } from './flows/single-pr-delivery.mjs';
import { parentMultiAgentFlow } from './flows/parent-multi-agent.mjs';
import { clarificationFlow } from './flows/clarification.mjs';
import { deployVerifyFlow } from './flows/deploy-verify.mjs';
import { handleOrchestratorHttp } from './http.mjs';

export {
  clarificationFlow,
  createGitHubDeliveryAdapter,
  createOrcaSessionAdapter,
  createOrchestrator,
  deployVerifyFlow,
  handleOrchestratorHttp,
  parentMultiAgentFlow,
  singlePrDeliveryFlow,
};

export const CORE_FLOWS = Object.freeze([
  singlePrDeliveryFlow,
  parentMultiAgentFlow,
  clarificationFlow,
  deployVerifyFlow,
]);

/** Create an orchestrator pre-loaded with all core pluggable flows and optional extra flows. */
export function createDefaultOrchestrator({ store, adapters = {}, extraFlows = [], ...options }) {
  return createOrchestrator({
    store,
    adapters,
    flows: [...CORE_FLOWS, ...extraFlows],
    ...options,
    checkAdmission: checkQualityIntake,
  });
}

/** Build the route adapter passed to `listenCommunication(..., { orchestratorRoute })`. */
export function createOrchestratorRoute({ orchestrator, store, verifyQuality }) {
  return params => handleOrchestratorHttp({ ...params, orchestrator, store, verifyQuality });
}
