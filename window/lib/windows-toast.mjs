import { spawnSync } from 'node:child_process';

// Windows 原生通知，不依赖 Herdr。返回 null 表示弹出，否则是错误说明。
export function windowsToast(title, body) {
  const appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
  const ps = [
    "$ErrorActionPreference='Stop'",
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$d={ param($v) [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($v)) }',
    '$x=New-Object Windows.Data.Xml.Dom.XmlDocument',
    "$x.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text/><text/></binding></visual></toast>')",
    "$n=$x.GetElementsByTagName('text'); $n.Item(0).InnerText=(& $d $env:GC_T); $n.Item(1).InnerText=(& $d $env:GC_B)",
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${appId}').Show([Windows.UI.Notifications.ToastNotification]::new($x))`,
  ].join('\n');
  const b64 = s => Buffer.from(s, 'utf8').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { env: { ...process.env, GC_T: b64(title), GC_B: b64(body) }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return r.status === 0 ? null : (r.stderr || 'toast failed').slice(-300);
}
