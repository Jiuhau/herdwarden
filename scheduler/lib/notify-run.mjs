// 单独的小进程：调一次公共通知脚本，结果写到标准输出最后一行。
import { pathToFileURL } from 'node:url';

const [file, fn] = process.argv.slice(2);
let body = ''; for await (const c of process.stdin) body += c;
const value = await (await import(pathToFileURL(file).href))[fn](JSON.parse(body));
process.stdout.write('\n' + JSON.stringify({ value: value ?? null }) + '\n', () => process.exit(0));
