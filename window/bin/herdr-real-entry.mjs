// 独立脚本放在第一个 import：本进程和它开的子进程都用真正的 Herdr。没接管家时什么都不改。
// 会改 process.env，只给直接运行的脚本用，不要放进 AI 钩子会引用的公共模块。
import { realHerdr } from './herdr-real.mjs';

const { bin, env, managed } = realHerdr();
if (managed) Object.assign(process.env, { HERDR_BIN_PATH: bin, HERDR_SOCKET_PATH: env.HERDR_SOCKET_PATH });
