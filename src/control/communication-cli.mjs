import { communicationSession } from '../agents/communication-session.mjs';
import { command, orca } from '../agents/native-orca.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, grantAccess, machineCredential } from './communication-access.mjs';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import {
  COMMUNICATION_SCHEMA_VERSION, communicationError, communicationTargetArgs, communicationThreadId, normalizeSessionId, onlyFields, parseDeliveryReceipt, parseReference,
} from '../domain/communication.mjs';
import { normalizeReviewConclusion, REVIEW_REPORT_SUBJECT } from '../domain/issue-review.mjs';
import { DEFAULT_COMMUNICATION_API, DEFAULT_COMMUNICATION_PORT, communicationClient, listenCommunication } from './communication-http.mjs';
import { deliverPending, manageCommunicationHooks } from './communication-hook.mjs';
import { communicationService } from './communication.mjs';
import { issueDelegationClient } from './issue-delegation-client.mjs';
import { consumeDeliveryTransitions } from './delivery-transition-consumer.mjs';
import { recoverDeliveryContinuationCommands } from './delivery-continuation-client.mjs';
import { mergeApprovalClient, recoverMergeApprovalCommands } from './merge-approval-client.mjs';
import { recoverReviewRiskAcceptanceCommands, reviewRiskAcceptanceClient } from './review-risk-acceptance-client.mjs';
import { issueContinuationClient } from './issue-continuation-client.mjs';
import { canVerifyChildMerge } from '../domain/issue-continuation.mjs';
import { verifyChildMerge } from './child-merge-verification.mjs';
import { readIssueMerge } from './issue-merge-readback.mjs';
import { issueObserver } from './issue-observer.mjs';
import { agentCatalog, listAgentProfiles, listRoleAgentModels } from './agent-profiles.mjs';
import { codeGovernanceControl } from './code-governance.mjs';
import { workbenchCommands } from './workbench-commands.mjs';
import { wakeGateway } from './wake-gateway.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

const usage = `沟通事件
  npm run project -- communication grant global --role operator|workbench
  npm run project -- communication grant <owner/repo> --role operator|workbench|reader|source|agent [--issue N | --task ID] [--session UUID]
  npm run project -- communication grant <owner/repo> --role controller --issue N
  npm run project -- communication install-hooks <工作树>
  npm run project -- communication re-nudge <owner/repo> --issue N --wake-key <原唤醒键> --operation-key <操作键>
  npm run project -- communication ack <owner/repo> (--issue N | --task ID) --sequence N
  npm run project -- communication serve [--port 4330]
  npm run project -- communication bind <owner/repo> (--issue <编号> | --task <任务 ID>) [--session <任务主会话 ID>]
  npm run project -- communication submit-draft <owner/repo> --issue <编号> [--operation-key <操作键>] < draft.json
                                 JSON 包含 expectedVersion（首版为 null）、draft 和可选的 replyTo
  npm run project -- communication show <owner/repo> (--issue <编号> | --task <任务 ID>) [--after <游标>]
  npm run project -- communication read <owner/repo> (--issue <编号> | --task <任务 ID>)
  npm run project -- communication message <owner/repo> (--issue <编号> | --task <任务 ID>) (--text <文本> | --text -)
                                 [--reply-to <事件序号>] [--reference <种类:ID>]...
  npm run project -- communication pause <owner/repo> (--issue <编号> | --task ID) --reason <阻塞原因>
  npm run project -- communication ask <owner/repo> (--issue <编号> | --task <任务 ID>) (--question <文本> | --question -)
                                 [--kind clarification|choice] [--option <选项>]... [--target <种类:ID>] [--decision-key <决定键>]
  npm run project -- communication decision <owner/repo> (--issue <编号> | --task <任务 ID>) --decision-key <决定键> [--role reader]
  npm run project -- communication delegate <owner/repo> --issue <编号> < delegation.json
  npm run project -- communication delegations <owner/repo> --issue <编号>
  npm run project -- communication withdraw-delegation <owner/repo> --issue <编号> --delegation <委托 ID>
  npm run project -- communication submit-review --delegation <委托 ID> --sha <完整 40 位 SHA> --session <Orca 会话 UUID>
                                 --task-id <任务 ID> --dispatch-id <派发 ID> [--to <Run 收件箱>] [--from <发送身份>]
                                 [--type worker_done|status] --body-file <文件路径|->
                                 发件前执行本地 Schema 强校验，不通过则非零退出且绝不发送 worker_done
  npm run project -- communication collect-reports <owner/repo> --issue <编号> [--message-id <原生邮件 ID>]
  npm run project -- communication worker-reports <owner/repo> --issue <编号> [--delegation <委托 ID>] [--role reader]
  npm run project -- communication receive-report <owner/repo> --issue <编号> --sequence <报告序号> --text <核收说明>
  npm run project -- communication notify-report <owner/repo> --issue <编号> --sequence <报告序号> [--observer-receipt <核对 ID>] < notice.json
  npm run project -- communication observations <owner/repo> --issue <编号>
  npm run project -- communication continuation-register <owner/repo> --issue <编号> < plan.json
  npm run project -- communication continuation-mode <owner/repo> --issue <编号> --mode active|paused|closed
  npm run project -- communication continuation <owner/repo> --issue <编号> [--role operator]
  npm run project -- communication continuation-verify <owner/repo> --issue <父单编号> --item child:<步骤键>
                                 仅用于核对 PR 合入。按原 Run 认领、读取 GitHub、生成摘要并回传。
  npm run project -- communication continuation-claim <owner/repo> --issue <编号> --item <待办 ID>
  npm run project -- communication continuation-result <owner/repo> --issue <编号> --item <待办 ID>
                                 --operation-key <原认领键> --sequence <办理结果事件序号> --outcome completed|blocked
  npm run project -- communication deliver <owner/repo> (--issue <编号> | --task <任务 ID>) (--text <结果> | --text -)
                                 [--receipt <种类:原始回执链接>]... [--reply-to <事件序号>] [--observer-receipt <核对 ID>]
                                 回执种类为 merge 或 deployment
  npm run project -- communication answer <owner/repo> (--issue <编号> | --task <任务 ID>) --request <请求 ID> (--text <文本> | --option <选项>)
  npm run project -- communication close <owner/repo> (--issue <编号> | --task <任务 ID>) --request <请求 ID> --reason withdrawn|replaced|target-invalid
                                 [--replacement <请求 ID>] [--detail <说明>]
  选择具体业务实例时，同时提供 --project-id、--container（或 --container-id）与 --instance（或 --instance-id）。
  写入可用 --operation-key 指定操作键；--api 指定控制端地址，默认取 XIESHU_COMMUNICATION_API 或 http://127.0.0.1:4330。
  任务主会话 ID 默认取环境变量 ORCA_AGENT_SESSION_ID。--text - 与 --question - 从标准输入读取。`;

const options = {
  help: { type: 'boolean' }, issue: { type: 'string' }, task: { type: 'string' }, session: { type: 'string' },
  'project-id': {type: 'string'}, 'container-id': {type: 'string'}, 'instance-id': {type: 'string'},
  container: {type: 'string'}, instance: {type: 'string'},
  'wake-key': {type: 'string'}, 'message-id': {type: 'string'}, delegation: {type: 'string'},
  request: { type: 'string' }, kind: { type: 'string', default: 'clarification' }, question: { type: 'string' },
  option: { type: 'string', multiple: true }, text: { type: 'string' }, 'reply-to': { type: 'string' },
  reference: { type: 'string', multiple: true }, target: { type: 'string' }, reason: { type: 'string' },
  replacement: { type: 'string' }, detail: { type: 'string' }, 'operation-key': { type: 'string' }, 'command-key': { type: 'string' },
  receipt: { type: 'string', multiple: true }, 'decision-key': { type: 'string' },
  role: { type:'string' }, sequence: { type:'string' }, 'observer-receipt': { type:'string' },
  after: { type: 'string' }, port: { type: 'string' }, api: { type: 'string' },
  mode: { type: 'string' }, item: { type: 'string' }, outcome: { type: 'string' },
  sha: { type: 'string' }, to: { type: 'string' }, from: { type: 'string' },
  'task-id': { type: 'string' }, 'dispatch-id': { type: 'string' },
  type: { type: 'string' }, 'body-file': { type: 'string' },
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

function formatReviewValidationError(error) {
  const details = [];
  if (error.field !== undefined) details.push(`field=${error.field}`);
  if (error.actual !== undefined) {
    const rendered = typeof error.actual === 'string' ? JSON.stringify(error.actual) : String(error.actual);
    details.push(`actual=${rendered}`);
  }
  if (error.limit !== undefined) details.push(`limit=${error.limit}`);
  if (error.min !== undefined) details.push(`min=${error.min}`);
  const code = error.code ?? 'invalid-review-conclusion';
  const suffix = details.length ? ` (${details.join(', ')})` : '';
  return Object.assign(
    new Error(`审查结论本地校验失败 [${code}]${suffix}: ${error.message}`),
    {
      status: error.status ?? 400,
      code,
      ...(error.field !== undefined && {field: error.field}),
      ...(error.actual !== undefined && {actual: error.actual}),
      ...(error.limit !== undefined && {limit: error.limit}),
      ...(error.min !== undefined && {min: error.min}),
    },
  );
}

async function submitReview(values, { env, cwd, run, readStdinText }) {
  const delegationId = required(values.delegation, '委托 ID（--delegation）').trim();
  if (!delegationId) throw communicationError(400, 'invalid-delegation-id', '委托 ID 不能为空');
  const sha = required(values.sha, '完整候选 SHA（--sha）').trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    throw communicationError(400, 'invalid-review-sha', '--sha 须为 40 位小写十六进制完整提交 SHA', {field: 'sha', actual: sha});
  }
  const rawSession = values.session ?? env.ORCA_AGENT_SESSION_ID;
  if (!rawSession) throw new Error(`请用 --session 提供 Reviewer 会话 UUID，或在 Orca 会话环境中运行。\n${usage}`);
  const sessionId = normalizeSessionId(rawSession);
  const taskId = required(values['task-id'], '原生任务 ID（--task-id）').trim();
  const dispatchId = required(values['dispatch-id'], '原生派发 ID（--dispatch-id）').trim();
  if (!taskId || !dispatchId) throw communicationError(400, 'invalid-review-dispatch', '--task-id 与 --dispatch-id 不能为空');
  const mailType = values.type ?? 'worker_done';
  if (!['worker_done', 'status'].includes(mailType)) {
    throw communicationError(400, 'invalid-review-mail-type', '--type 仅支持 worker_done 或 status',
      {field: 'type', actual: mailType});
  }
  const bodyFile = required(values['body-file'], '审查结论正文文件（--body-file <path|->）');
  const rawBody = bodyFile === '-'
    ? await (readStdinText ? readStdinText() : readStdin())
    : readFileSync(bodyFile, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch (error) {
    throw formatReviewValidationError(
      communicationError(400, 'invalid-review-json', `审查结论正文不是合法 JSON：${error.message}`, {field: 'body'}),
    );
  }
  let normalized;
  try {
    normalized = normalizeReviewConclusion(parsed, {
      operationId: delegationId,
      scope: {baseSha: sha, review: {mode: 'full'}},
      assignee: {sessionId},
    });
  } catch (error) {
    throw formatReviewValidationError(error);
  }

  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-review-submit-'));
  const payloadFile = path.join(directory, 'review.json');
  try {
    await writeFile(payloadFile, JSON.stringify(normalized), {encoding: 'utf8', mode: 0o600, flag: 'wx'});
    const args = [
      'orchestration', 'send',
      ...(values.to ? ['--to', values.to] : []),
      ...(values.from ? ['--from', values.from] : []),
      '--type', mailType,
      ...(mailType === 'worker_done' ? ['--outcome', 'succeeded'] : []),
      '--task-id', taskId,
      '--dispatch-id', dispatchId,
      '--subject', REVIEW_REPORT_SUBJECT,
      '--body-file', payloadFile,
    ];
    return await orca(run, args, cwd);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
}

async function serve(values) {
  const storePath = await projectStorePath();
  const port = values.port === undefined ? DEFAULT_COMMUNICATION_PORT : integer(values.port, '端口', { zero: true });
  const claimTimeoutMs = process.env.XIESHU_WAKE_CLAIM_TIMEOUT_MS === undefined ? undefined :
    integer(process.env.XIESHU_WAKE_CLAIM_TIMEOUT_MS, '唤醒认领时限（毫秒）');
  const store = openProjectStore(storePath);
  const observer = issueObserver(store);
  const service = communicationService(store, {storePath, observer, readMerge: readIssueMerge,
    mergeApprovals: mergeApprovalClient(store),
    reviewRiskAcceptances: reviewRiskAcceptanceClient(store)});
  let listening;
  const gateway = wakeGateway(store, storePath, {api: () => listening.url, claimTimeoutMs,
    senderProbeIntervalMs: 15_000, senderHealthTtlMs: 25_000, blockedLookupTtlMs: 8_000,
    refreshMergedDelivery: service.refreshMergedDelivery, collectWakeReports: service.collectWakeReports,
    recordWakeOverdue: service.recordWakeOverdue});
  let waking, recovering, recoveringApprovals, recoveringRiskAcceptances;
  let wakeQueued = false;
  let closed = false;
  const triggerWakePoll = () => {
    if (closed) return;
    if (waking) { wakeQueued = true; return; }
    wakeQueued = false;
    waking = gateway.poll()
      .catch(error => console.error('任务唤醒核对失败', error.message))
      .finally(() => {
        waking = undefined;
        if (wakeQueued && !closed) triggerWakePoll();
      });
  };
  try {
    await gateway.initializeSender();
    listening = await listenCommunication(service,
      {
        port, workbenchCommands: workbenchCommands(store), wakeGateway: gateway, onWakeQueued: triggerWakePoll,
        delegations: issueDelegationClient(store), continuation: issueContinuationClient(store),
        codeGovernance: codeGovernanceControl(store, { storePath }),
        agentProfiles: {
          catalog: query => agentCatalog({...query, store}),
          models: query => listRoleAgentModels({...query, store}),
          profiles: query => listAgentProfiles({...query, store}),
        },
      });
  } catch (error) {
    await observer.close();
    store.close();
    // 端口已占用：同一登记库已有控制端在运行时直接沿用，否则交由操作员处理。
    if (error.code !== 'EADDRINUSE') throw error;
    const url = `http://127.0.0.1:${port}`;
    try {
      const credential = process.env.XIESHU_OPERATOR_CREDENTIAL && JSON.parse(readFileSync(process.env.XIESHU_OPERATOR_CREDENTIAL,'utf8'));
      if (credential?.api !== url) throw Error('操作端未授权');
      const running = await communicationClient(url, { timeout: 1000, token:credential.token }).service();
      if (running.service === 'xieshu-communication' && running.storeId === digest(storePath)) return { alreadyRunning: true, url };
    } catch { /* 下方按占用报告 */ }
    throw new Error(`端口 ${port} 已被其他进程占用，请用 --port 指定其他本机回环端口`);
  }
  process.stdout.write(JSON.stringify({ service: 'xieshu-communication', version: COMMUNICATION_SCHEMA_VERSION,
    url: listening.url, store: storePath, pid: process.pid }) + '\n');
  let startupApprovalRecovery = true;
  const pollWakes = () => {
    try { consumeDeliveryTransitions(store); }
    catch (error) { console.error('交付跃迁投影失败', error.message); }
    recovering ??= recoverDeliveryContinuationCommands(store)
      .catch(error => console.error('续办命令恢复失败', error.message)).finally(() => { recovering = undefined; });
    if (!recoveringApprovals) {
      const startup = startupApprovalRecovery;
      startupApprovalRecovery = false;
      recoveringApprovals = recoverMergeApprovalCommands(store, {startup})
        .catch(error => console.error('合并批准恢复失败', error.message)).finally(() => { recoveringApprovals = undefined; });
    }
    recoveringRiskAcceptances ??= recoverReviewRiskAcceptanceCommands(store)
      .catch(error => console.error('审查停损风险放行恢复失败', error.message)).finally(() => { recoveringRiskAcceptances = undefined; });
    triggerWakePoll();
  };
  pollWakes();
  const timer = setInterval(pollWakes, 3500);
  const stop = () => { closed = true; wakeQueued = false; void listening.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await once(listening.server, 'close');
  clearInterval(timer);
  await Promise.all([waking, recovering, recoveringApprovals, recoveringRiskAcceptances]);
  await observer.close();
  store.close();
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  return undefined;
}

// 沟通命令行是控制端 HTTP 接口的客户端；serve 启动该接口，其余子命令经同一版本接口收发。
export async function communicationCommand(argv, { env = process.env, issue, cwd = env.INIT_CWD || process.cwd(), run = command, readStdinText } = {}) {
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
  if (action === 'submit-review') {
    if (positionals.length !== 1) throw new Error(usage);
    return submitReview(values, { env, cwd, run, readStdinText });
  }
  if (!repository || positionals.length !== 2) throw new Error(usage);
  for (const name of ['container', 'instance']) {
    if (values[name] === undefined) continue;
    if (values[name + '-id'] !== undefined) throw Error(`--${name} 与 --${name}-id 只能指定一个`);
    values[name + '-id'] = values[name];
  }
  if (issue !== undefined) {
    if (['issue', 'task', 'session', 'project-id', 'container-id', 'instance-id'].some(key => values[key] !== undefined)) {
      throw new Error('工单与会话由 xieshu 入口和当前 Orca 会话确定');
    }
    values.issue = issue;
  }

  if (['install-hooks','uninstall-hooks'].includes(action)) {
    const results = manageCommunicationHooks(action === 'install-hooks' ? 'install' : 'uninstall', repository, {env});
    if (results.some(r => Object.values(r.agents).some(a => ['unknown','conflict','disabled'].includes(a.status)))) {
      throw Error('Hook 装配失败：' + JSON.stringify(results));
    }
    return results;
  }
  const api = values.api ?? env.XIESHU_COMMUNICATION_API;
  const target = {repository, issue: values.issue === undefined ? undefined : integer(values.issue, '工单编号'),
    task: values.task, projectId: values['project-id'], containerId: values['container-id'], instanceId: values['instance-id']};
  if (action === 'grant') {
    const store = openProjectStore(await projectStorePath());
    try {
      const hasTarget = Object.entries(target).some(([key, value]) => key !== 'repository' && value !== undefined);
      if (repository.toLowerCase() === 'global' && hasTarget) throw new Error('全局配置授权不接受任务参数');
      const subject = hasTarget
        ? communicationService(store).resolveSubject({...target, sessionId: values.role === 'agent' ? values.session : undefined}) : {};
      return grantAccess(store,{role:values.role,repository:repository.toLowerCase(),threadId:subject.threadId,
        issue:subject.issue ?? undefined,session:values.session,api:api ?? DEFAULT_COMMUNICATION_API,env});
    } finally { store.close(); }
  }
  const subject = communicationThreadId(repository, target);
  const binding = action === 'bind';
  const reader = ['decision', 'worker-reports'].includes(action) && values.role === 'reader';
  const operator = ['re-nudge', 'continuation-register', 'continuation-mode'].includes(action) ||
    (action === 'continuation' && values.role === 'operator');
  const session = binding ? values.session : reader || operator ? undefined : await communicationSession(env, undefined, {cwd});
  if (!binding && values.session !== undefined) throw Error('当前办理会话由原生运行时识别');
  const role = reader ? 'reader' : !binding && session ? 'agent' : 'operator';
  const credential = role === 'operator'
    ? env.XIESHU_OPERATOR_CREDENTIAL && JSON.parse(readFileSync(env.XIESHU_OPERATOR_CREDENTIAL,'utf8'))
    : machineCredential(role,session,env);
  if (!credential) throw Error(session
    ? '当前机器身份尚未获得沟通授权。若本会话不是该事项绑定的任务主会话，请勿反复重试：把进展、阻塞和结果写进收尾报告，由协调者（原主会话）或控制端转述。'
    : '当前机器身份尚未获得沟通授权：请由操作员用 communication grant 办理接入。');
  if (api && api !== credential.api) throw Error('凭据绑定其他控制端');
  const client = communicationClient(credential.api,{token:credential.token, session:!binding && session && normalizeSessionId(session)});
  const operationKey = () => values['operation-key'] ?? randomUUID();
  const agent = () => {
    if (!session) throw new Error(`需要任务主会话 ID：传入 --session，或在绑定的主会话中运行（环境变量 ORCA_AGENT_SESSION_ID）。\n${usage}`);
    return { role: 'agent', session: normalizeSessionId(session) };
  };
  const { threadId } = (subject.task || subject.instanceId) && !binding
    ? await client.resolveSubject(target) : subject;

  switch (action) {
    case 're-nudge':
      return client.renudge(threadId, {wakeKey: required(values['wake-key'], '原唤醒键'),
        operationKey: required(values['operation-key'], '重发操作键')});
    case 'continuation': {
      const status = await client.continuation(threadId);
      if (role !== 'agent') return status;
      const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
      const projectCli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
      const statePrefix = env.XIESHU_PROJECT_STATE ? `XIESHU_PROJECT_STATE=${quote(env.XIESHU_PROJECT_STATE)} ` : '';
      const prefix = `${statePrefix}${[process.execPath, projectCli].map(quote).join(' ')} communication`;
      const target = `${quote(subject.repository)} ${communicationTargetArgs(subject)}${credential.api ? ` --api ${quote(credential.api)}` : ''}`;
      const items = status.items ?? [];
      const checks = status.mode === 'active' ? items.filter(canVerifyChildMerge) : [];
      const hasOtherOpen = status.mode !== 'active' ||
        items.some(item => (item.ready || item.claim) && !item.result && !item.invalid && !canVerifyChildMerge(item));
      const verifyInstructions = checks.map(item =>
        `本项只需核对 PR 合入，运行以下命令即可认领、核对并回传，无需另发消息。\n${prefix} continuation-verify ${target} --item ${quote(item.id)}`);
      return { ...status, instructions: [
        ...verifyInstructions,
        ...(!checks.length || hasOtherOpen ? [
          '其他任务按计划逐项办理。手动回传使用认领响应中的 claim.operationKey，唤醒键仅用于投递。',
          `${prefix} continuation-claim ${target} --item <待办 ID>`,
          '已认领项沿原操作键和业务回执核对，勿重复办理。用户答复先 read、ack，回传时以 --reply-to 关联答复事件。',
          `${prefix} message ${target} --operation-key <原认领键> --text <实际结果或具体阻塞>`,
          `${prefix} continuation-result ${target} --item <待办 ID> --operation-key <原认领键> --sequence <结果事件序号> --outcome completed|blocked`,
        ] : []),
      ] };
    }
    case 'continuation-verify':
      if (!subject.issue || role !== 'agent') throw new Error('须由父单原主会话核对子单合入。');
      return verifyChildMerge({client, actor: agent(), threadId, repository: subject.repository,
        id: required(values.item, '待办 ID')});
    case 'continuation-register':
      return client.changeContinuation(threadId, 'register', JSON.parse(await readStdin()));
    case 'continuation-mode':
      return client.changeContinuation(threadId, 'mode', { mode: required(values.mode, '续办状态') });
    case 'continuation-claim':
      return client.changeContinuation(threadId, 'claim', { id: required(values.item, '待办 ID'), ...(values['command-key'] && {commandKey: values['command-key']}) });
    case 'continuation-result':
      return client.changeContinuation(threadId, 'result', { id: required(values.item, '待办 ID'),
        operationKey: required(values['operation-key'], '原认领键'), sequence: integer(values.sequence, '结果事件序号'),
        outcome: required(values.outcome, '办理结果'), ...(values['command-key'] && {commandKey: values['command-key']}) });
    case 'delegate':
    case 'delegations':
      if (!subject.issue || role !== 'agent') throw new Error('委托须由获授该工单的原主会话用 --issue 办理');
      return action === 'delegate' ? client.delegate(threadId, JSON.parse(await readStdin())) : client.delegations(threadId);
    case 'withdraw-delegation':
      if (!subject.issue || role !== 'agent') throw new Error('撤回委托须由获授该工单的原主会话用 --issue 办理');
      return client.delegate(threadId, {action: 'withdraw', delegationId: required(values.delegation, '委托 ID')});
    case 'worker-reports':
      if (!subject.issue) throw new Error('Worker 报告须按 --issue 回读');
      return client.workerReports(threadId, values.delegation);
    case 'collect-reports':
    case 'receive-report':
    case 'notify-report': {
      if (!subject.issue || role !== 'agent') throw new Error('Worker 收件、核收和通知须由本单原主会话用 --issue 办理');
      if (action === 'collect-reports') return client.collectWorkerReports(threadId, {messageId: values['message-id']});
      const sequence = integer(values.sequence, '报告序号（--sequence）');
      return action === 'receive-report'
        ? client.receiveWorkerReport(threadId, sequence, {note: await textOf(values.text, '--text', '核收说明')})
        : client.notifyWorkerReport(threadId, sequence, JSON.parse(await readStdin()), values['observer-receipt']);
    }
    case 'observations':
      if (!subject.issue || role !== 'agent') throw new Error('观察提示须由绑定的主会话用 --issue 回读');
      return client.observerInbox(threadId);
    case 'bind':
      return client.bind({ ...target, session: agent().session });
    case 'submit-draft': {
      if (!subject.issue || role !== 'agent') throw new Error('草稿须由已授权的工单主会话用 --issue 提交');
      const input = onlyFields(JSON.parse(await readStdin()), ['expectedVersion', 'draft', 'replyTo'], '草稿提交');
      return client.submitDraft({ ...input, ...target, issue: subject.issue, task: undefined, operationKey: operationKey() });
    }
    case 'show':
      // 在任务主会话里运行时带上会话身份，控制端据此拒绝读取别的会话承接的对话。
      return values.after === undefined ? client.view(threadId) : client.events(threadId, integer(values.after, '游标', { zero: true }));
    case 'decision':
      return client.decision(threadId, required(values['decision-key'], '决定键（--decision-key）'));
    case 'read': {
      const delivery = await deliverPending(client, agent().session, {
        threadId, statePath: env.XIESHU_PROJECT_STATE, api: credential.api,
      });
      if (!delivery) throw new Error('该事项未绑定到当前任务主会话');
      return delivery;
    }
    case 'ack': return client.confirmRead(threadId,integer(values.sequence,'已读序号'),agent());
    case 'pause':
      agent();
      return client.pause(threadId, {operationKey: operationKey(), reason: await textOf(values.reason, '--reason', '阻塞原因')});
    case 'message':
    case 'deliver':
      return client.message(threadId, {
        operationKey: operationKey(),
        text: await textOf(values.text, '--text', '消息'),
        replyTo: values['reply-to'] === undefined ? undefined : integer(values['reply-to'], '回复的事件序号'),
        references: (values.reference ?? []).map(parseReference),
        ...(action === 'deliver' ? { delivery: { receipts: (values.receipt ?? []).map(parseDeliveryReceipt) } } : {}),
      }, agent(), action === 'deliver' ? values['observer-receipt'] : undefined);
    case 'ask':
      return client.request(threadId, {
        operationKey: operationKey(),
        kind: values.kind,
        question: await textOf(values.question, '--question', '问题'),
        options: values.option,
        target: values.target === undefined ? undefined : parseReference(values.target),
        decisionKey: values['decision-key'],
      }, agent());
    case 'answer': {
      const answer = values.option === undefined ? { text: await textOf(values.text, '--text', '答复') } : { option: values.option.length === 1 ? values.option[0] : values.option };
      const receipt = await client.answer(threadId, required(values.request, '请求 ID（--request）'),
        { operationKey: operationKey(), answer }, { role: 'user', entry: 'main-agent' });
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
