// 底座的代码指纹算这些文件（相对 scheduler 目录）。任何一个内容变了，全部账号都要排空、换底座才能接着派。
// 安装脚本也按这份名单拦：底座还在跑时不许换掉它们。
export const LOCKFILE = 'paseo/package-lock.json';
export const CODE = ['runtime.mjs', 'lib/launch.mjs', 'lib/engine.mjs', 'lib/host.mjs', 'lib/manifest.mjs', 'lib/paseo-config.mjs',
  'native/protect.py', 'native/jobhost.py', 'native/agentjob.py', 'native/winjob.py'];
