import { declareCapabilities } from '../../platform/contracts/capability-catalog.mjs';

export const acceptanceDefinition = Object.freeze({
  businessType: 'acceptance',
  version: '1',
  capabilities: declareCapabilities(['read-only-workspace', 'communication-thread', 'acceptance-report']),
});
