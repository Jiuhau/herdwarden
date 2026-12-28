// 写一个普通的 zip。Node 没有现成的，又不为这个加第三方包。
import { crc32, deflateRawSync } from 'node:zlib';

const UTF8 = 0x800, DEFLATE = 8;

function dosTime(date) {
  return [(date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()];
}

/** files 是 { 名字: 内容 }，名字用正斜杠。时间统一写 date，同样的内容打出来的包一个字节不差。 */
export function zip(files, date) {
  const [time, day] = dosTime(date), body = [], index = [];
  let at = 0;
  for (const [name, data] of Object.entries(files)) {
    const label = Buffer.from(name, 'utf8'), packed = deflateRawSync(data, { level: 9 });
    // 两处共有的一段：版本、标志、压缩办法、时间、校验、大小、名字长度
    const shared = Buffer.alloc(26);
    [20, UTF8, DEFLATE, time, day].forEach((value, i) => shared.writeUInt16LE(value, i * 2));
    shared.writeUInt32LE(crc32(data), 10);
    shared.writeUInt32LE(packed.length, 14);
    shared.writeUInt32LE(data.length, 18);
    shared.writeUInt16LE(label.length, 22);
    body.push(Buffer.from('PK\x03\x04', 'latin1'), shared, label, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    index.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), shared, tail, label);
    at += 30 + label.length + packed.length;
  }
  const size = index.reduce((sum, part) => sum + part.length, 0), count = Object.keys(files).length, end = Buffer.alloc(18);
  end.writeUInt16LE(count, 4);
  end.writeUInt16LE(count, 6);
  end.writeUInt32LE(size, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...body, ...index, Buffer.from('PK\x05\x06', 'latin1'), end]);
}
