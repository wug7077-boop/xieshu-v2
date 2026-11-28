export function findOrcaStatusMessage(history, operation) {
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
    const start = entry.text.indexOf('\n');
    if (start < 0 || !/^──── From: [^\r\n]+ \(status\) ────$/.test(entry.text.slice(0, start)) ||
        !entry.text.startsWith(content, start)) continue;
    const footer = entry.text.slice(start + content.length);
    const reply = /^\[Reply: orca orchestration reply --id (msg_[A-Za-z0-9_-]+) --from orca_session_id:([\da-f-]{36}) --body "\.\.\."\]\n─+\n?$/i.exec(footer);
    if (reply && reply[2].toLowerCase() === history.orcaSessionId.toLowerCase()) ids.add(reply[1]);
  }
  return ids.size === 1 ? ids.values().next().value : null;
}
