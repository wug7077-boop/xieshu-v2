// Only the Temporal primitives exercised by the child-completion tests.
export const activities = {};
export const handlers = new Map();
export const defineQuery = name => name;
export const defineUpdate = defineQuery;
export const defineSignal = defineQuery;
export const setHandler = (name, handler) => handlers.set(name, handler);
export const proxyActivities = () => activities;
export const startChild = () => activities.child;
export const patched = () => true;
export const allHandlersFinished = () => true;
export const condition = predicate => { if (!predicate()) throw new Error('Unexpected pending condition'); };
export const ActivityCancellationType = {};
export class CancellationScope {
  #cancelled = Promise.withResolvers();
  run(action) { return Promise.race([action(), this.#cancelled.promise]); }
  cancel() { this.#cancelled.reject(new Error('cancelled')); }
}
export function sleep() { throw new Error('Unexpected sleep'); }
export function uuid4() { throw new Error('Unexpected wake'); }
