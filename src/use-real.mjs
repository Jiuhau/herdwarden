// 放行通道的一行接法：管家脚本把它放在第一个 import，本进程和它开的子进程就都用真正的 Herdr。
//   import '<安装目录>/src/use-real.mjs';
// 适合自己读 HERDR_BIN_PATH、启动时又没传 env 的脚本。只放在程序入口，不放在 AI 钩子会引用的公共模块里。
import { realHerdr } from './channel.mjs';

const { bin, socket } = realHerdr();
process.env.HERDR_SOCKET_PATH = socket;
if (bin) process.env.HERDR_BIN_PATH = bin;
