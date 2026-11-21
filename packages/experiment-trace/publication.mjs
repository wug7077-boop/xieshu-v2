const SHA = /^[a-f0-9]{40}$/i;

export function publicationStatus(result, candidateSha, pr) {
  if (!result || !Number.isSafeInteger(pr) || pr < 1 || result.pr !== pr || !SHA.test(candidateSha)) return undefined;
  if (result.status === 'pending' || result.status === 'conflict') return result.status;
  if (result.status === 'confirmed' && result.head === candidateSha && result.remoteHead === candidateSha) return 'confirmed';
  return undefined;
}
