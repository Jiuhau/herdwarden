// Transaction for the official fake-program checker. Holding this lock never
// changes a running installation's credential or takes the scheduler's locks.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
const hash=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>JSON.stringify(value);
const read=file=>{try{return fs.readFileSync(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const tag=file=>{try{const s=fs.statSync(file,{bigint:true});return [s.dev,s.ino,s.size,s.mtimeNs].join(':');}catch(e){if(e.code==='ENOENT')return null;throw e;}};

export async function contentDigest(root,{exclude=[],skipDirectories=[]}={}) {
  const files=[];
  async function walk(dir){
    for(const item of await fs.promises.readdir(dir,{withFileTypes:true})){
      const file=path.join(dir,item.name),relative=path.relative(root,file).replaceAll('\\','/');
      if(exclude.includes(relative)||item.isDirectory()&&skipDirectories.includes(item.name))continue;
      if(item.isSymbolicLink())throw Error('验收输入包含链接，未沿链接核验：'+relative);
      if(item.isDirectory())await walk(file);else if(item.isFile())files.push([relative,file]);
    }
  }
  await walk(root);files.sort(([a],[b])=>a.localeCompare(b));
  const digests=new Array(files.length);let next=0;
  await Promise.all(Array.from({length:12},async()=>{
    while(next<files.length){const i=next++, [relative,file]=files[i],before=tag(file);
      const body=await fs.promises.readFile(file);
      if(tag(file)!==before)throw Error('验收输入正在修改：'+relative);
      digests[i]=[relative,hash(body)];
    }
  }));
  return hash(canonical(digests));
}

export function proofMatches(proof,version,inputs){
  return proof?.version===version&&proof?.verification?.schema===1&&
    proof.verification.runtime===inputs.runtime&&proof.verification.checks===inputs.checks;
}

export async function verifyAndPublish({directory,version,snapshot,run,now=()=>new Date().toISOString()}){
  const real=fs.realpathSync.native(directory), key=hash(process.platform==='win32'?real.toLowerCase():real);
  const locks=path.join(path.dirname(real),'.verification-locks');fs.mkdirSync(locks,{recursive:true});
  const db=new DatabaseSync(path.join(locks,key+'.sqlite'));
  let locked=false,temp;
  try{
    try{db.exec('BEGIN EXCLUSIVE');locked=true;}catch{throw Error('同一 Paseo 安装已有自检或凭证发布在进行，未改现有凭证');}
    const mark=path.join(real,'verified.json'), previous=read(mark), previousTag=tag(mark);
    const before=await snapshot();
    // Every invocation runs the full official suite. A previous proof never
    // substitutes for the current check, including legacy version-only marks.
    const result=await run();
    if(result!==0)throw Error('官方全套检查失败（退出码 '+result+'），未发布凭证');
    const after=await snapshot();
    if(canonical(before)!==canonical(after))throw Error('自检期间安装、入口、配置或检查代码变化，未发布凭证');
    const current=read(mark);
    if(tag(mark)!==previousTag||!((previous===null&&current===null)||(previous&&current&&previous.equals(current))))
      throw Error('现有凭证被其他进程更新，未覆盖');
    const proof={version,at:now(),verification:{schema:1,runtime:after.runtime,checks:after.checks}};
    if(!proofMatches(proof,version,after))throw Error('验证输入不完整');
    temp=path.join(real,'verified.'+randomUUID()+'.tmp');
    const fd=fs.openSync(temp,'wx');try{fs.writeFileSync(fd,JSON.stringify(proof));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    // No await between the final compare and replacement.
    const final=read(mark);
    if(tag(mark)!==previousTag||!((previous===null&&final===null)||(previous&&final&&previous.equals(final))))throw Error('发布前凭证已更新，未覆盖');
    fs.renameSync(temp,mark);temp=null;
    return proof;
  }finally{
    if(temp)try{fs.unlinkSync(temp);}catch{}
    if(locked)db.exec('ROLLBACK');db.close();
  }
}
