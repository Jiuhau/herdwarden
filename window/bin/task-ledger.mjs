// 旧子窗派活的台账：每个任务一行，写着窗口名、面板和收尾状态。
// 不再新增台账，只读旧的（关窗检查看它了结没有），旧子窗被关掉时补一笔收尾。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withLedgerWrite } from './dispatch-control-state.mjs';

const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const closed = r => /已关|已退出|已关闭/.test(r?.[4] || '');

/** 一个任务在台账里的那一行，没有返回 null。b 要有 ledger 和 task。 */
export function ledgerRow(b) {
  if (!fs.existsSync(b.ledger)) return null;
  const matches = fs.readFileSync(b.ledger, 'utf8').split(/\r?\n/).filter(l => l.startsWith('|')).map(l =>
    l.replace(/\\\|/g, '\x00').split('|').slice(1,-1).map(v => v.trim().replaceAll('\x00','|'))).filter(r => samePath(r[3],b.task));
  if (matches.length > 1) throw Error('原台账存在重复任务行');
  return matches[0] || null;
}

/** 旧子窗关掉以后改它那一行的状态，改完读回核对。 */
export function markStoppedClose(b,oldRow,state,kind='已停止') {
  withLedgerWrite(b.ledger,() => {
    const row=ledgerRow(b);
    if (closed(row)) return;
    if (!row || row[1] !== oldRow[1] || row[0] !== oldRow[0]) throw Error('台账身份已变化，未登记关窗');
    const status=kind+(state==='replaced' ? '，原会话已退出（在位面板保留）' : '，已关闭');
    const original=fs.readFileSync(b.ledger,'utf8'), lines=original.split(/\r?\n/);
    const escaped=row.map(v=>v.replaceAll('|','\\|'));
    const matching=lines.map((line,i)=>[line,i]).filter(([line])=>{
      const cells=line.replace(/\\\|/g,'\x00').split('|').slice(1,-1).map(v=>v.trim().replaceAll('\x00','|'));
      return cells.length>=5 && samePath(cells[3],b.task) && cells[1] === row[1] && cells[0]===row[0];
    });
    if(matching.length!==1) throw Error('原任务行不唯一');
    escaped[4]=status;
    lines[matching[0][1]]='| '+escaped.join(' | ')+' |';
    const tmp=b.ledger+'.'+randomUUID()+'.tmp';
    try {
      fs.writeFileSync(tmp,lines.join(original.includes('\r\n')?'\r\n':'\n'),{flag:'wx'});
      fs.renameSync(tmp,b.ledger);
    } finally {fs.rmSync(tmp,{force:true});}
    if(ledgerRow(b)?.[4]!==status) throw Error('停止关窗后原台账未能回读');
  });
}
