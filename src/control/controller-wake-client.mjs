import { command, liveOrcaTerminalHandle, terminalHandleFormat } from '../agents/native-orca.mjs';
import { communicationError } from '../domain/communication.mjs';
import { machineCredential } from './communication-access.mjs';
import { communicationClient, normalizeCommunicationApi } from './communication-http.mjs';

export function controllerWakeClient(threadId, env = process.env) {
  function client() {
    const credential = machineCredential('controller', threadId, env);
    if (!credential) throw communicationError(503, 'controller-credential-required', '原工单控制进程缺少专属唤醒凭据');
    if (env.XIESHU_COMMUNICATION_API && normalizeCommunicationApi(env.XIESHU_COMMUNICATION_API) !== credential.api) {
      throw communicationError(403, 'wrong-controller-api', '原工单控制凭据绑定其他沟通接口');
    }
    return communicationClient(credential.api, {token: credential.token});
  }
  return {
    service: () => client().service(),
    submit: body => client().submitWake(threadId, body),
    get: query => client().getWake(threadId, query),
    sync: body => client().syncDelivery(threadId, body),
  };
}

export function issueCoordinatorSettings(threadId, env = process.env) {
  return {
    // A managed controller unit can carry the original launcher's saved chat ID.
    orcaCallerSessionId: env.XIESHU_ISSUE_CONTROLLER_STARTER === undefined ? env.ORCA_AGENT_SESSION_ID : undefined,
    orcaCoordinatorHandle: env.XIESHU_ORCA_COORDINATOR_HANDLE || env.ORCA_TERMINAL_HANDLE,
    async resolveCoordinatorHandle() {
      try {
        const {senderHealth} = await controllerWakeClient(threadId, env).service();
        return senderHealth?.state === 'sender-unavailable' ? null : senderHealth?.coordinatorHandle ?? null;
      } catch { return null; }
    },
  };
}

export async function resolveLiveCoordinatorHandle(threadId, cwd, { env = process.env, run = command } = {}) {
  const { orcaCoordinatorHandle, resolveCoordinatorHandle } = issueCoordinatorSettings(threadId, env);
  if (terminalHandleFormat.test(orcaCoordinatorHandle ?? '') && await liveOrcaTerminalHandle(orcaCoordinatorHandle, run, cwd)) {
    return orcaCoordinatorHandle;
  }
  const handle = await resolveCoordinatorHandle();
  if (terminalHandleFormat.test(handle ?? '') && handle !== orcaCoordinatorHandle &&
      await liveOrcaTerminalHandle(handle, run, cwd)) {
    return handle;
  }
  return null;
}
