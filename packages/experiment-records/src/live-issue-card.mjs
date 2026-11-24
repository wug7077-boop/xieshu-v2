export function issueCardEvidence(card) {
  if (typeof card?.revision !== 'string' || !/^[a-f0-9]{64}$/.test(card.revision)) return {};
  const {document} = card;
  const hasDocument = typeof document?.commit === 'string' && /^[a-f0-9]{40}$/.test(document.commit) &&
    typeof document.path === 'string' && /^[^\u0000-\u001f\u007f]{1,1024}$/.test(document.path);
  return {issueRevision: card.revision, ...(hasDocument && {planCommit: document.commit, planPath: document.path})};
}
