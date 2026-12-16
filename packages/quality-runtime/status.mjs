import {join} from 'node:path';
import {readSmallJson} from './files.mjs';

export const statusFile=directory=>join(directory,'.quality-service');
export const heartbeatMs=10_000;
const phases=['stopped','pending','waiting','running','stopping','retrying','offline'];
const results=['ready','review','failed','error','config','busy','timeout','interrupted','storage','cancelled'];
const iso=value=>typeof value==='string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const minutes=(value,max=1440)=>Number.isInteger(value) && value>=1 && value<=max;
const check=valid=>{ if (!valid) throw new Error('常驻巡检状态无效'); };

export function validateSchedule({interval,mode,timeout,retestAfter,offline}) {
  check(['refresh','collect'].includes(mode) && minutes(interval) && minutes(timeout) && typeof offline==='boolean');
  check(retestAfter===undefined || (mode==='collect' && minutes(retestAfter,525600)));
}

function attempt({startedAt,finishedAt,result}) {
  check(iso(startedAt) && iso(finishedAt) && results.includes(result));
  return {startedAt,finishedAt,result};
}

// A fresh heartbeat, not a future due time, establishes that a daemon is present.
// Only these explicitly projected fields may reach the workbench and MCP.
export function publicStatus(data,now=Date.now()) {
  const {schemaVersion,phase,enabled,mode,interval,timeout,retestAfter,offline,heartbeatAt,
    startedAt,lastCompletedAt,nextDueAt,failures,attempts}=data;
  validateSchedule(data);
  check(schemaVersion===1 && phases.includes(phase) && typeof enabled==='boolean');
  check([heartbeatAt,startedAt,lastCompletedAt,nextDueAt].every(value=>value===null || iso(value)));
  check(Number.isSafeInteger(failures) && failures>=0 && Array.isArray(attempts) && attempts.length<=10);
  check(enabled===!['stopped','stopping'].includes(phase));
  check(Boolean(startedAt)===['running','stopping'].includes(phase));
  const age=now-Date.parse(heartbeatAt);
  const stale=now!==null && !['stopped','pending','offline'].includes(phase) &&
    (heartbeatAt===null || age>4*heartbeatMs || age< -heartbeatMs);
  return {schemaVersion,phase:stale?'stale':phase,enabled,mode,interval,timeout,retestAfter,offline,
    heartbeatAt,startedAt,lastCompletedAt,nextDueAt,failures,attempts:attempts.map(attempt)};
}

export async function readServiceStatus(directory) {
  try {
    const value=await readSmallJson(statusFile(directory));
    return value===undefined ? undefined : publicStatus(value);
  } catch { return {invalid:true}; }
}
