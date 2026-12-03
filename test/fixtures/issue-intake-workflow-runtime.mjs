// Only the Temporal primitives exercised by the child-completion tests.
export const activities = {};
export const handlers = new Map();
let pendingHandlers = 0;
const waiters = [];
function notify() {
  for (let i = waiters.length - 1; i >= 0; i--) {
    if (waiters[i].predicate()) waiters.splice(i, 1)[0].resolve();
  }
}
export const defineQuery = name => name;
export const defineUpdate = defineQuery;
export const defineSignal = defineQuery;
export const setHandler = (name, handler) => handlers.set(name, (...args) => {
  const result = handler(...args);
  if (!result || typeof result.then !== 'function') return result;
  pendingHandlers++;
  return Promise.resolve(result).finally(() => {
    pendingHandlers--;
    notify();
  });
});
export const proxyActivities = () => activities;
export const startChild = () => activities.child;
export const patched = () => true;
export const allHandlersFinished = () => pendingHandlers === 0;
export const condition = predicate => predicate()
  ? Promise.resolve()
  : new Promise(resolve => waiters.push({ predicate, resolve }));
export const ActivityCancellationType = {};
export class CancellationScope {
  #cancelled = Promise.withResolvers();
  run(action) { return Promise.race([action(), this.#cancelled.promise]); }
  cancel() { this.#cancelled.reject(new Error('cancelled')); }
}
export function sleep() { throw new Error('Unexpected sleep'); }
let sequence = 0;
export function uuid4() { return 'fixture-operation-' + ++sequence; }
