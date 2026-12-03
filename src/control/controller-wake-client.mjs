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
    submit: body => client().submitWake(threadId, body),
    get: query => client().getWake(threadId, query),
    sync: body => client().syncDelivery(threadId, body),
  };
}
