// 作为 --import 预加载：命令行一解析参数就把选项定义打印出来并退出，命令本身一概不执行。
import { writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import util from 'node:util';

util.parseArgs = ({ options }) => { writeSync(1, JSON.stringify(options)); process.exit(0); };
syncBuiltinESMExports();
