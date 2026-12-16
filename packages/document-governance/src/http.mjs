import { createLegacyRedirectHandler, entries } from '@xieshu-v2/workbench-shell';

export const mount = '/xieshu/governance';
export const target = entries['repo-governance'].href;

export function createHandler(origin) {
  return createLegacyRedirectHandler(origin, mount, target);
}
