// 从客户端自己的记录读最后一轮：结束没有、结果怎样、额度是不是用完了。只读。
import fs from 'node:fs';
import {captureCursor} from './dispatch-native-evidence.mjs';
import {agentOf} from '../../src/agents/index.mjs';
import {turnState} from '../window-state.mjs';

// 哪些行不说明这一轮结束没有、本地命令和压缩之后看哪一轮，写在各家适配器里（window 的 trim、skip、closesOnly）。
export function nativeSample(child,env=process.env) {
  const cur=captureCursor(child,env);
  if (!cur?.offset) return null;
  let fd;
  try {
    fd=fs.openSync(cur.file,'r');
    const st=fs.fstatSync(fd,{bigint:true});
    // 压缩后重新挂上的附件可能很大，要看到边界之前得多读一些。
    const len=Math.min(8*1024*1024,cur.offset),buf=Buffer.alloc(len);
    if(st.dev+'/'+st.ino!==cur.identity||Number(st.size)!==cur.offset||
      fs.readSync(fd,buf,0,len,cur.offset-len)!==len || buf[len-1]!==10) return null;
    let rows=buf.toString('utf8').split('\n');
    if(len<cur.offset) rows.shift();
    const own=agentOf(child.client).window;
    if(own?.trim) rows=own.trim(child,rows);
    let state={ended:false,outcome:'unknown',failure:null};
    for(let i=rows.length-1;i>=0;i--){
      const line=rows[i];
      if(!line.trim()) continue;
      const row=JSON.parse(line);
      const jump=own?.skip?.(child,row,rows,i) ?? -1;
      if(jump>=0) {i-=jump;continue;}
      const next=turnState(child,row);
      // A duration or stop-hook closes the turn but carries no outcome.
      if(next.ended && own?.closesOnly?.(row)) {state=next;continue;}
      if(!state.ended || next.ended) state=next;
      break;
    }
    const end=fs.fstatSync(fd,{bigint:true});
    if(end.size!==st.size || end.mtimeNs!==st.mtimeNs) return null;
    const id=[child.sessionId,cur.identity,cur.offset,String(st.mtimeNs)].join(':');
    const at=Number(st.mtimeMs);
    return {id,at,...state,failure:state.failure && {...state.failure,id},quotaExhausted:state.outcome==='quota'};
  } catch {return null;}
  finally {if(fd!==undefined)fs.closeSync(fd);}
}
