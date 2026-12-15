const SHA_PATTERN = /^[a-f0-9]{40}$/u;

/**
 * Read back merged PR metadata directly from the unified SQLite RunStore (zero Temporal).
 */
export async function readIssueMerge(store, thread) {
  if (!thread?.issue || !store?.orchestrator) return null;
  const runs = store.orchestrator.listRuns({
    repository: thread.repository,
    status: ['completed'],
    limit: 50,
  });
  const matched = runs.find(run =>
    run.flowType === 'single-pr-delivery' &&
    (run.threadId === thread.threadId || run.externalRef === `issue:${thread.issue}`),
  );
  if (!matched) return null;
  const { pr, sha, mergeSha } = matched.context ?? {};
  if (!Number.isSafeInteger(pr) || pr <= 0 || !SHA_PATTERN.test(sha ?? '') || !SHA_PATTERN.test(mergeSha ?? '')) {
    return null;
  }
  return { pr, sha, mergeSha };
}
