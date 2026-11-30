import {ActivityFailure, ApplicationFailure, TimeoutFailure} from '@temporalio/workflow';

export type VerificationIdentity = {
  repository: string; pr: number; runId: number; attempt: number; headSha: string; baseSha: string;
  headBranch: string; baseBranch: string; workflow: string; jobName: string; testedSha: string; workflowId: number;
};
export type Inspection = { verification?: VerificationIdentity; status: 'pending' | 'failed' | 'passed' | 'stale'; head: string; checkUrl?: string | null; summary?: string };

export function uncertainWrite(error: unknown, failureType: string): boolean {
  if (!(error instanceof ActivityFailure)) return false;
  return error.cause instanceof TimeoutFailure ||
    (error.cause instanceof ApplicationFailure && error.cause.type === failureType);
}

export function passedNextAttempt(check: Inspection, baseline: VerificationIdentity): boolean {
  const proof = check.verification;
  return check.status === 'passed' && check.head === baseline.headSha && !!proof &&
    proof.runId === baseline.runId && proof.attempt === baseline.attempt + 1 &&
    proof.headSha === baseline.headSha && proof.repository === baseline.repository && proof.pr === baseline.pr &&
    proof.workflowId === baseline.workflowId && proof.workflow === baseline.workflow && proof.jobName === baseline.jobName &&
    proof.baseBranch === baseline.baseBranch && proof.headBranch === baseline.headBranch &&
    /^[a-f0-9]{40}$/.test(proof.baseSha) && /^[a-f0-9]{40}$/.test(proof.testedSha);
}
