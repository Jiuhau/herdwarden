// 升级 Paseo 前后都跑这个：node scheduler/check-paseo.mjs。全部用假程序，不发 AI 请求。
// 通过才写 verified.json，正式启动认它；换版本或重装后要重跑。
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { loadSettings } from './lib/settings.mjs';
import { checkInstall } from './lib/paseo-config.mjs';
import { verifyAndPublish } from './lib/paseo-verification.mjs';
import { createVerificationSnapshot } from './lib/paseo-verification-inputs.mjs';

const s = loadSettings(), here = import.meta.dirname;
const bad = checkInstall({ ...s, requireVerified: false });
if (bad.length) { console.error('安装就不对：\n- ' + bad.join('\n- ')); process.exit(1); }
// 线路检查不能悄悄跳过：没登记入口就不发凭证，确实没有要查的写成空数组
if (!loadConfig().scheduler.check.entries) { console.error('管家配置里没登记要检查的启动入口（scheduler.check.entries），线路检查跑不了。没有要查的就写成 []'); process.exit(1); }
const files = ['test/judge', 'test/quota-hint', 'test/reattach', 'test/runtime', 'test/reconnect', 'test/native', 'test/select', 'test/selfcheck', 'test/terminal', 'test/core', 'test/device', 'test/serve', 'test/stable', 'test/guard', 'test/relay', 'test/mcp', 'test/autostart', 'test/paseo-verification', 'check/registry', 'check/route'].map((f) => path.join(here, f + '.test.mjs'));
// The suite creates its own isolated callers and task identities. An enclosing
// background task or Herdr pane must not become the caller of those fake tasks.
// HERDWARDEN_HOME stays: the suite must read the same machine config as this check.
const testEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:AGENT_TASK_|HERDR_|HERDWARDEN_(?!HOME$|WRITE_GUARD$)|DISPATCH_)/i.test(key)));
testEnv.HERDWARDEN_WRITE_GUARD = '1'; // 装好的那份只认这个开关，不凭在 node --test 里就开总闸
const snapshot=createVerificationSnapshot(s);
try{
  await verifyAndPublish({directory:s.paseoDir,version:s.paseoVersion,snapshot,run:()=>{
    const r=spawnSync(process.execPath,['--no-warnings','--import',pathToFileURL(path.join(here,'..','src','write-guard.mjs')).href,'--test','--test-concurrency='+(process.env.SCHED_CHECK_JOBS??1),'--test-reporter=spec',...files],{stdio:'inherit',env:testEnv});
    return r.status??1;
  }});
  console.log(`\nPaseo ${s.paseoVersion} 通过检查，可以正式启动`);
}catch(e){console.error('\n'+e.message+'。原凭证保持原样；新装或输入不匹配不能据此视为验证通过。');process.exitCode=1;}
