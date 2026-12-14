// New requests use handoff so idle sessions wake. In-flight status receipts still reconcile.
const header = /^──── From: [^\r\n]+ \((?:status|handoff)\) ────$/;
const replyHint = /^\[Reply: orca orchestration reply --id (msg_[A-Za-z0-9_-]+) --from orca_session_id:([\da-f-]{36}) --body (["'])\.\.\.\3\]\n─+(?:\n\n\[Agent mail\. [^\r\n]*\])?\n?$/i;
const batchHeader = /^\[Orca: ([1-9]\d*) messages, oldest first; a later message from the same sender may supersede an earlier one\.\]\n\n/;

function envelopes(text) {
  const batch = batchHeader.exec(text);
  if (!batch) return [text];
  const parts = text.slice(batch[0].length).split(/(?<=\n─{60})\n\n(?=──── From: )/);
  return parts.length === Number(batch[1]) ? parts : [];
}

export function findOrcaMessage(history, operation) {
  // Orca chat history can contain only the rendered inbox envelope, without a structured messageId.
  const content = `\nSubject: ${operation.subject}\n${operation.body}\n`;
  const ids = new Set();
  for (const entry of history.entries ?? []) {
    if (entry?.kind !== 'message' || entry.role !== 'user' || typeof entry.text !== 'string') continue;
    if (entry.text === operation.body) {
      const id = entry.messageId ?? entry.id;
      if (typeof id === 'string' && id) ids.add(id);
      continue;
    }
    for (const envelope of envelopes(entry.text)) {
      const start = envelope.indexOf('\n');
      if (start < 0 || !header.test(envelope.slice(0, start)) ||
          !envelope.startsWith(content, start)) continue;
      const reply = replyHint.exec(envelope.slice(start + content.length));
      if (reply && reply[2].toLowerCase() === history.orcaSessionId?.toLowerCase()) ids.add(reply[1]);
    }
  }
  return ids.size === 1 ? ids.values().next().value : null;
}
