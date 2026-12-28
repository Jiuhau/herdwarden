// 改文件的两个小工具：认链接，先写旁边再改名。
import fs from 'node:fs';
import path from 'node:path';

/** 链接后面的真实文件，指的文件还不在也照样给出；不是链接原样返回。 */
export function realFile(file) {
  for (let hop = 0; hop < 40; hop++) {
    let link;
    try { link = fs.readlinkSync(file); } catch { return file; }
    file = path.isAbsolute(link) ? link : path.resolve(fs.realpathSync(path.dirname(file)), link);
  }
  throw new Error(`链接绕成圈了：${file}`);
}

/** 换掉文件内容：先写到真实文件旁边再改名，读的人不会读到半个文件，链接还是链接。 */
export function replaceFile(file, text) {
  const real = realFile(file);
  fs.mkdirSync(path.dirname(real), { recursive: true });
  const temp = `${real}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, real);
  } catch (e) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw e;
  }
}
