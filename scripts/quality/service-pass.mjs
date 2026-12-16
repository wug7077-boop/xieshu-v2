// Short-lived child of xieshu-daemon. The IPC contract is one invocation and
// one bounded result. No command, executable, or credential comes from a page.
import {syncProjects} from './sync.mjs';

export async function servicePass(options) {
  try {
    const {projects,needsReview,attempt}=await syncProjects(options);
    if (projects.some(p=>p.storage)) return 'storage';
    if (attempt) return 'error';
    if (projects.some(p=>p.status==='failed')) return 'failed';
    return needsReview ? 'review' : 'ready';
  } catch (error) {
    if (error.code==='QUALITY_CONFIG') return 'config';
    if (error.code==='QUALITY_BUSY') return 'busy';
    return 'storage';
  }
}

if (import.meta.main && process.send) {
  // Detached process groups include the test runner and its subprocesses.
  // Lose the supervisor before acknowledgement: do not start another pass.
  process.once('disconnect',()=>{
    if (process.platform!=='win32') process.kill(-process.pid,'SIGTERM');
    process.exit(2);
  });
  process.once('message',async options=>{
    const result=await servicePass(options);
    process.send(result,()=>process.exit(0));
  });
}
