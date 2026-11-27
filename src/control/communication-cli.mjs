import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { COMMUNICATION_SCHEMA_VERSION, communicationThreadId, normalizeSessionId, parseReference } from '../domain/communication.mjs';
import { DEFAULT_COMMUNICATION_API, DEFAULT_COMMUNICATION_PORT, communicationClient, listenCommunication } from './communication-http.mjs';
import { deliverPending } from './communication-hook.mjs';
import { communicationService } from './communication.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

const usage = `沟通事件
  npm run project -- communication serve [--port 4330]
  npm run project -- communication bind <owner/repo> (--issue <编号> | --task <任务 ID>) [--session <任务主会话 ID>]
  npm run project -- communication show <owner/repo> (--issue <编号> | --task <任务 ID>) [--after <游标>]
  npm run project -- communication read <owner/repo> (--issue <编号> | --task <任务 ID>)
  npm run project -- communication message <owner/repo> (--issue <编号> | --task <任务 ID>) (--text <文本> | --text -)
                                 [--reply-to <事件序号>] [--reference <种类:ID>]...
  npm run project -- communication ask <owner/repo> (--issue <编号> | --task <任务 ID>) (--question <文本> | --question -)
                                 [--kind clarification|choice] [--option <选项>]... [--target <种类:ID>]
  npm run project -- communication answer <owner/repo> (--issue <编号> | --task <任务 ID>) --request <请求 ID> (--text <文本> | --option <选项>)
  npm run project -- communication close <owner/repo> (--issue <编号> | --task <任务 ID>) --request <请求 ID> --reason withdrawn|replaced|target-invalid
                                 [--replacement <请求 ID>] [--detail <说明>]
  写入可用 --operation-key 指定操作键；--api 指定控制端地址，默认取 XIESHU_COMMUNICATION_API 或 http://127.0.0.1:4330。
  任务主会话 ID 默认取环境变量 ORCA_AGENT_SESSION_ID。--text - 与 --question - 从标准输入读取。`;

const options = {
  help: { type: 'boolean' }, issue: { type: 'string' }, task: { type: 'string' }, session: { type: 'string' },
  request: { type: 'string' }, kind: { type: 'string', default: 'clarification' }, question: { type: 'string' },
  option: { type: 'string', multiple: true }, text: { type: 'string' }, 'reply-to': { type: 'string' },
  reference: { type: 'string', multiple: true }, target: { type: 'string' }, reason: { type: 'string' },
  replacement: { type: 'string' }, detail: { type: 'string' }, 'operation-key': { type: 'string' },
  after: { type: 'string' }, port: { type: 'string' }, api: { type: 'string' },
};

function integer(value, label, { zero = false } = {}) {
  if (value === undefined || !/^\d{1,15}$/.test(value) || (!zero && Number(value) === 0)) {
    throw new Error(`${label}须为${zero ? '非负' : '正'}整数`);
  }
  return Number(value);
}

function required(value, label) {
  if (value === undefined) throw new Error(`请用参数提供${label}。\n${usage}`);
  return value;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function textOf(value, flag, label) {
  const text = value === '-' ? (await readStdin()).trim() : value;
  if (!text?.trim()) throw new Error(`请用 ${flag} 提供${label}，或以 ${flag} - 从标准输入读取。\n${usage}`);
  return text;
}

async function serve(values) {
  const storePath = await projectStorePath();
  const port = values.port === undefined ? DEFAULT_COMMUNICATION_PORT : integer(values.port, '端口', { zero: true });
  const store = openProjectStore(storePath);
  let listening;
  try {
    listening = await listenCommunication(communicationService(store, { storePath }), { port });
  } catch (error) {
    store.close();
    // 端口已占用：同一登记库已有控制端在运行时直接沿用，否则交由操作员处理。
    if (error.code !== 'EADDRINUSE') throw error;
    const url = `http://127.0.0.1:${port}`;
    try {
      const running = await communicationClient(url, { timeout: 1000 }).service();
      if (running.service === 'xieshu-communication' && running.store === storePath) return { alreadyRunning: true, url };
    } catch { /* 下方按占用报告 */ }
    throw new Error(`端口 ${port} 已被其他进程占用，请用 --port 指定其他本机回环端口`);
  }
  process.stdout.write(JSON.stringify({ service: 'xieshu-communication', version: COMMUNICATION_SCHEMA_VERSION,
    url: listening.url, store: storePath, pid: process.pid }) + '\n');
  const stop = () => { listening.close().finally(() => store.close()); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await once(listening.server, 'close');
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  return undefined;
}

// 沟通命令行是控制端 HTTP 接口的客户端；serve 启动该接口，其余子命令经同一版本接口收发。
export async function communicationCommand(argv, { env = process.env } = {}) {
  let positionals;
  let values;
  try {
    ({ positionals, values } = parseArgs({ args: argv, allowPositionals: true, options }));
  } catch {
    throw new Error(usage);
  }
  const [action, repository] = positionals;
  if (values.help) {
    console.log(usage);
    return undefined;
  }
  if (!action) throw new Error(usage);
  if (action === 'serve') {
    if (positionals.length !== 1) throw new Error(usage);
    return serve(values);
  }
  if (!repository || positionals.length !== 2) throw new Error(usage);

  const subject = communicationThreadId(repository, {
    issue: values.issue === undefined ? undefined : integer(values.issue, '工单编号'),
    task: values.task,
  });
  const client = communicationClient(values.api ?? env.XIESHU_COMMUNICATION_API ?? DEFAULT_COMMUNICATION_API);
  const operationKey = () => values['operation-key'] ?? randomUUID();
  const session = values.session ?? env.ORCA_AGENT_SESSION_ID;
  const agent = () => {
    if (!session) throw new Error(`需要任务主会话 ID：传入 --session，或在绑定的主会话中运行（环境变量 ORCA_AGENT_SESSION_ID）。\n${usage}`);
    return { role: 'agent', session: normalizeSessionId(session) };
  };
  const { threadId } = subject;
  const reader = () => (session === undefined ? undefined : agent());

  switch (action) {
    case 'bind':
      return client.bind({ repository: subject.repository, issue: subject.issue ?? undefined, task: subject.task ?? undefined,
        session: agent().session });
    case 'show':
      // 在任务主会话里运行时带上会话身份，控制端据此拒绝读取别的会话承接的对话。
      return values.after === undefined ? client.view(threadId, reader()) : client.events(threadId, integer(values.after, '游标', { zero: true }), reader());
    case 'read': {
      const delivery = await deliverPending(client, agent().session, { threadId });
      if (!delivery) throw new Error('该事项未绑定到当前任务主会话');
      return delivery;
    }
    case 'message':
      return client.message(threadId, {
        operationKey: operationKey(),
        text: await textOf(values.text, '--text', '消息'),
        replyTo: values['reply-to'] === undefined ? undefined : integer(values['reply-to'], '回复的事件序号'),
        references: (values.reference ?? []).map(parseReference),
      }, agent());
    case 'ask':
      return client.request(threadId, {
        operationKey: operationKey(),
        kind: values.kind,
        question: await textOf(values.question, '--question', '问题'),
        options: values.option,
        target: values.target === undefined ? undefined : parseReference(values.target),
      }, agent());
    case 'answer': {
      const answer = values.option === undefined ? { text: await textOf(values.text, '--text', '答复') } : { option: values.option };
      const receipt = await client.answer(threadId, required(values.request, '请求 ID（--request）'),
        { operationKey: operationKey(), answer }, { role: 'user', entry: 'main-agent' });
      // 在主会话记录用户的当面答复即已读到它；当前会话是该事项的任务主 Agent 时一并确认已读。
      if (session) {
        await client.confirmRead(threadId, receipt.sequence, { role: 'agent', session: normalizeSessionId(session) })
          .then(result => { receipt.readSequence = result.readSequence; }, () => {});
      }
      return receipt;
    }
    case 'close':
      return client.close(threadId, required(values.request, '请求 ID（--request）'), {
        operationKey: operationKey(),
        reason: required(values.reason, '关闭原因（--reason）'),
        replacement: values.replacement,
        detail: values.detail,
      }, agent());
  }
  throw new Error(usage);
}
