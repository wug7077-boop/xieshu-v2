function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

export async function readCommand(req, origin) {
  if (req.headers.origin !== origin)
    reject(403, '请从当前本机工作台操作');
  if (
    req.headers['content-type']?.split(';')[0].trim() !== 'application/json'
  ) {
    reject(415, '需要 JSON 请求');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16_384)
      reject(413, '项目计划草案超出大小限制');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    reject(400, '项目草案格式错误');
  }
}
