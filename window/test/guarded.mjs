// 每个窗口测试文件的第一条 import。直接 node --test 某个文件时没有副本目录，也没带总闸，默认就会找到正在用的 Herdr：停下，不裸跑。
// 要排第一：后面的模块一载入就会读配置、找位置。
import { INSTALLED } from './isolation.mjs';

if (!globalThis[INSTALLED]) {
  throw new Error('窗口测试没带总闸，没有跑。用 npm run test:window -- <文件名里的几个字>，它会先造副本目录再带上总闸（见 window/README.md「测试」）');
}
