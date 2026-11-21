const SHA = /^[a-f0-9]{40}$/i;

// Only a listing that rediscovered the unique original PR confirms a lost
// creation receipt; conflicts and incomplete evidence stay observable.
export function createReceiptStatus(result, candidateSha) {
  if (!result || !SHA.test(candidateSha ?? '')) return undefined;
  if (result.status === 'pending' || result.status === 'conflict') return result.status;
  if (result.status === 'confirmed' && result.head === candidateSha && result.remoteHead === candidateSha &&
      Number.isSafeInteger(result.pr) && result.pr >= 1) return 'confirmed';
  return undefined;
}
