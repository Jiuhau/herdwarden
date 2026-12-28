// 一个连不上的命名管道：只许系统账号连。普通权限去连管理员身份开的网关，得到的就是这种「权限不够」。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pipeName } from '../../src/gateway.mjs';

export async function deniedPipe(t, address) {
  const script = `$s=New-Object IO.Pipes.PipeSecurity;$s.SetAccessRuleProtection($true,$false)
$s.AddAccessRule((New-Object IO.Pipes.PipeAccessRule((New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'),'FullControl','Allow')))
$p=New-Object IO.Pipes.NamedPipeServerStream($env:HM_PIPE,'InOut',1,'Byte','None',0,0,$s);'up';[Console]::In.ReadLine()|Out-Null`;
  const child = spawn(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PSModulePath: undefined, HM_PIPE: pipeName(address).replace('\\\\.\\pipe\\', '') } });
  t.after(() => child.kill());
  await new Promise((done, fail) => { child.stdout.once('data', done); child.once('exit', () => fail(new Error('假管道没起来'))); });
}
