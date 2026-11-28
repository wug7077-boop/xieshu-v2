export function parseCandidateMarker(line) {
  if (typeof line !== 'string') return null;
  const match = /^XIESHU_CANDIDATE (\S+) ([a-f0-9]{40})$/u.exec(line);
  return match ? {reportFor: match[1], sha: match[2]} : null;
}
