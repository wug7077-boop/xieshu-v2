import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,mkdir,open,readdir,rename,rm,rmdir,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export async function readSmallJson(path,{privateFile=false,maxBytes=64*1024}={}) {
  let file;
  try {
    file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await file.stat();
    if (!stat.isFile() || stat.size>maxBytes || (privateFile && process.getuid &&
        (stat.uid!==process.getuid() || (stat.mode & 0o077)!==0))) throw new Error('巡检文件权限、大小或类型不符');
    const text=await file.readFile('utf8');
    try { return JSON.parse(text); }
    catch { throw new Error('巡检文件格式无效'); }
  } catch (error) {
    if (error.code!=='ENOENT') throw error;
  } finally { await file?.close(); }
}

export async function atomicFile(path,text,{exclusive=false}={}) {
  const temp=path+'.'+randomUUID();
  try {
    await writeFile(temp,text,{mode:0o600,flag:'wx'});
    if (exclusive) await link(temp,path);
    else await rename(temp,path);
  } finally { await rm(temp,{force:true}); }
}

export function ownerExited(pid) {
  if (!Number.isSafeInteger(pid) || pid<=0 || pid>2147483647) return false;
  try { process.kill(pid,0); }
  catch (error) { return error.code==='ESRCH'; }
  return false;
}

// Publish a non-empty directory in one rename. Remove only the unique marker
// we observed. A new owner's non-empty directory can never be removed by rmdir.
async function release(path,marker) {
  try {
    await unlink(join(path,marker));
    await rmdir(path);
  } catch (error) {
    if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code)) throw error;
  }
}

async function reclaim(path) {
  try {
    const info=await lstat(path);
    if (!info.isDirectory() || (process.getuid && info.uid!==process.getuid())) return false;
    const names=await readdir(path);
    const match=names.length===1 && /^([1-9]\d*)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.exec(names[0]);
    if (!match || !ownerExited(Number(match[1]))) return false;
    const marker=await lstat(join(path,names[0]));
    if (!marker.isFile() || marker.size || marker.uid!==info.uid) return false;
    await release(path,names[0]);
    return true;
  } catch (error) {
    if (error.code==='ENOENT') return true;
    throw error;
  }
}

export async function withLease(path,run,{retries=0,message='已有操作正在执行'}={}) {
  const marker=process.pid+'-'+randomUUID();
  const staging=path+'.'+marker;
  await mkdir(staging,{mode:0o700});
  let acquired=false;
  try {
    await writeFile(join(staging,marker),'',{flag:'wx',mode:0o600});
    for (let attempt=0; ; attempt++) {
      // rename(2) would silently replace even an unrelated empty directory.
      if (await reclaim(path)) {
        try {
          await rename(staging,path);
          acquired=true;
          break;
        } catch (error) {
          if (!['EEXIST','ENOTEMPTY','ENOTDIR'].includes(error.code)) throw error;
        }
      }
      if (attempt>=retries) throw Object.assign(new Error(message),{code:'QUALITY_BUSY'});
      await delay(20);
    }
    return await run();
  } finally {
    if (acquired) await release(path,marker);
    else await rm(staging,{recursive:true,force:true});
  }
}
