// Only a confirmed result with a message receipt lets the Workflow resume.
export function feedbackReceiptStatus(result) {
  if (result?.status === 'pending') return 'pending';
  if (result?.status === 'confirmed' && typeof result.messageId === 'string' && result.messageId.trim())
    return 'confirmed';
  return undefined;
}
