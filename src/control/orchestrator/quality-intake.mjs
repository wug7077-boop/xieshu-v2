import {taskScope,taskId,taskFlow,taskRef} from '@xieshu-v2/quality-runtime/tasks';
import {communicationError} from '../../domain/communication.mjs';

const running=['queued','running','waiting','cancelling'];
const reject=message=>{throw communicationError(409,'quality-task-conflict',message);};

// The caller holds the same SQLite transaction as createRun. A stale CLI preflight
// cannot win a race against another request for the same issue or finding.
export function checkQualityIntake(store,{runId,repository,flowType,externalRef,parentRunId,configSnapshot,input}) {
  const value=configSnapshot?.qualityTask;
  if (!value && !/^qc-[a-f0-9]{64}$/.test(runId)) {
    if (flowType==='single-pr-delivery' && Number.isSafeInteger(input.issue) &&
        store.listRuns({repository,issueNumber:input.issue,qualityOnly:true,status:running,limit:1}).length) {
      reject('该工单已有在途整改任务');
    }
    return;
  }
  if (!value) reject('整改编排缺少授权范围');
  let scope;
  try { scope=taskScope(value); }
  catch { reject('整改任务范围无效'); }
  const delivery=scope.action==='deliver';
  const fields=delivery ? ['issue','title','baseBranch','requireReview'] : ['topic','title','specSummary','investigationScope'];
  if (runId!==taskId(scope) || repository!==scope.repository || parentRunId ||
      Object.keys(configSnapshot).length!==1 || Object.keys(input).some(key=>!fields.includes(key)) ||
      flowType!==taskFlow(scope) || externalRef!==taskRef(scope) ||
      (delivery ? input.issue!==scope.issue || input.requireReview!==true || input.baseBranch!==scope.branch :
        !input.investigationScope?.brief || input.topic!==scope.groupId)) reject('整改编排和已确认的项目、任务或工单不一致');
  if (store.getRun(runId)) reject('该确认已受理，请按原运行号核对');
  if (delivery && store.listRuns({repository,issueNumber:scope.issue,status:running,limit:1}).length) reject('该工单已有在途任务');
  const others=store.listRuns({repository,status:running,qualityOnly:true,limit:501});
  if (others.length>500) reject('在途任务过多，无法核对范围');
  for (const run of others) {
    const prior=run.configSnapshot.qualityTask;
    if (prior?.findingIds.some(id=>scope.findingIds.includes(id))) reject('已有整改任务在办理同一问题');
  }
}

export function assertQualityRevision(run,card,plan) {
  const scope=run.configSnapshot?.qualityTask;
  if (!scope) return;
  if (scope.revision!==card.revision || scope.issue!==run.context.issue ||
      plan.baseSha!==scope.headSha || plan.baseRef!=='refs/remotes/origin/'+scope.branch) {
    reject('整改工单版本或登记基准已变化，请重新核对整改范围');
  }
  plan.prompt='对应巡检轮次 '+scope.sourceRunId+'，清单摘要 '+scope.catalogDigest+'。\n'+
    '按原工单验收条件逐项复核问题 '+scope.findingIds.join('、')+'。保留原断言与检查范围，禁止自行调整保护基线和豁免。\n\n'+plan.prompt;
}
