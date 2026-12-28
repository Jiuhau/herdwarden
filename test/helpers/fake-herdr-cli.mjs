// 假的 herdr 程序：把收到的参数和地址写出来。参数里有 --exit=N 就用 N 退出。
const argv = process.argv.slice(2);
console.log(JSON.stringify({ fake: true, argv, socket: process.env.HERDR_SOCKET_PATH ?? null }));
process.exitCode = Number(argv.find((a) => a.startsWith('--exit='))?.slice(7) ?? 0);
