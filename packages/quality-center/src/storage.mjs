// Readers and all publishers share the same directory budget. Temporary files
// and the write lock never use the .json suffix consumed by readQualityRecords.
import {lstat,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {withLease} from '@xieshu-v2/quality-runtime/files';

export const recordLimits = {count:200, file:2 ** 20, bytes:16 * 2 ** 20};
export const archiveMessage = '快照目录将超过 200 份记录或 16 MiB，请先归档旧轮次';

async function fits(directory, countDelta, byteDelta) {
  const names = (await readdir(directory)).filter(name=>name.endsWith('.json'));
  if (names.length + countDelta > recordLimits.count) return false;
  const stats = await Promise.all(names.map(name=>lstat(join(directory,name))));
  const used = stats.reduce((n,info)=>n + (info.isFile() ? info.size : 0),0);
  return used + byteDelta <= recordLimits.bytes;
}

// Serialize the check and commit across CLI processes and repositories. A
// per-repository lock alone lets two writers consume the same last free slot.
export async function withRecordWriter(directory, operation) {
  const path = join(directory,'.quality-write.lock');
  return withLease(path,()=>operation((count,bytes)=>fits(directory,count,bytes)),{
    retries:250,message:'快照目录写入锁超时，请检查 .quality-write.lock',
  });
}
