// 常驻进程：核心加本机接口。日志只写发生了什么，不写令牌和对话内容。
import { Rejected } from './accounts.mjs';
import { ensureToken, startApi } from './api.mjs';
import { Scheduler } from './core.mjs';
import { SELF_CHECK_EXIT } from './guard.mjs';
import { NullNotifier, WindowNotifier } from './notify.mjs';
import { announce } from '../../src/running.mjs';

export const stamp = (m) => console.log(`${new Date().toLocaleString('zh-CN', { hour12: false })} ${m}`);

export async function serve(settings) {
  const log = stamp, tell = (m) => { if (process.connected) process.send(m, () => {}); };
  process.stdout.on('error', () => {}); process.stderr.on('error', () => {});
  let scheduler, api, closing = false, ready = false, stopAsked = false, unannounce = () => {};
  // 没接住的错误只记下来并在 health 报警，别的任务照跑。只有记账库坏了才退出：
  // 底座继续管着 AI，守护拉起后再逐个核对。
  const stray = (e) => { if (scheduler) scheduler.fault('有个错误没接住', e); else log('有个错误没接住：' + (e?.stack ?? e)); };
  process.on('uncaughtException', stray);
  process.on('unhandledRejection', stray);

  const down = async (args = {}) => {
    if (closing) throw new Rejected('BUSY', '正在退出'); closing = true;
    try { await Promise.race([scheduler.stop(args), new Promise((_, no) => setTimeout(() => no(new Error('60 秒没停完')), 60_000))]); }
    catch (e) {
      if (e instanceof Rejected) { closing = false; tell({ closing: false }); throw e; }
      log('停的时候出错，调度退出，请核对底座：' + e.message);
      setTimeout(() => process.exit(1), 200);
      throw e;
    }
    tell({ closing: !args.detach });
    log(args.detach ? '交回调度，底座保留' : '已停');
    unannounce();
    setTimeout(() => { api?.close(); process.exit(args.detach ? 75 : 0); }, 100);
  };
  const detach = () => { if (ready) down({ detach: true }).catch((e) => log(e.message)); else stopAsked = true; };
  process.on('message', (m) => { if (m === 'stop') down().catch(e => log(e.message)); });
  process.on('disconnect', () => { if (scheduler) scheduler.guarded = false; log('守护不在了，之后意外退出不会自动拉起'); });

  try {
    scheduler = new Scheduler(settings, { log, notifier: settings.notifyModule ? new WindowNotifier(settings.notifyModule) : new NullNotifier(), onFatal: (why) => { log('核心状态坏了，退出：' + why); process.exit(1); } });
    scheduler.guarded = !!process.connected;
    await scheduler.start();
    api = await startApi(scheduler, { port: settings.apiPort, token: ensureToken(settings.tokenFile), log, onShutdown: down });
  } catch (e) {
    log('没起来：' + e.message);
    scheduler?.engine?.detach();
    process.exit(e.code === 'SELF_CHECK' ? SELF_CHECK_EXIT : 1);
  }
  unannounce = announce(settings.data, { port: settings.apiPort, tokenFile: settings.tokenFile }); // 卸载和体检按这个找它
  ready = true; tell({ ready: true });
  log(`起来了，接口 127.0.0.1:${settings.apiPort}，Paseo ${scheduler.engine?.version ?? '没在跑'}`);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, detach);
  if (stopAsked) detach();
  await new Promise(() => {});
}
