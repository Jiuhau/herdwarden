// 放在第一个 import：Node 太旧时给一句装法，不抛英文堆栈。
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 2)) {
  console.error(`Herdwarden 要 Node.js 24.2 以上，这个是 ${process.versions.node}。装法：winget install OpenJS.NodeJS`);
  process.exit(1);
}
