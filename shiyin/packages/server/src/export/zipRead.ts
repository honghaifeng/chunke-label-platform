/**
 * 读交付包 zip：列出条目、按条目流式读出内容（不解压到磁盘）。
 * 只支持本系统 archiver 生成的 zip：stored（wav）和 deflate（文本），支持 zip64（大于 4GB 的包）。
 */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline, type Readable } from 'node:stream';
import zlib from 'node:zlib';

export interface ZipEntry {
  name: string;
  /** 解压后大小 */
  size: number;
  compressedSize: number;
  method: number;
  localHeaderOffset: number;
  /** zip 目录里记的 CRC32（上传时核对内容） */
  crc32: number;
}

const MAX32 = 0xffffffff;

export async function listZip(file: string): Promise<ZipEntry[]> {
  const fh = await open(file, 'r');
  try {
    const { size: fileSize } = await fh.stat();
    // 末尾找 EOCD（最多 64KB 注释）
    const tailLen = Math.min(fileSize, 22 + 65535 + 20);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, fileSize - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到目录）');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    // zip64：EOCD 前面 20 字节是 zip64 定位器
    if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
      const z64Off = Number(tail.readBigUInt64LE(eocd - 20 + 8));
      const z = Buffer.alloc(56);
      await fh.read(z, 0, 56, z64Off);
      if (z.readUInt32LE(0) !== 0x06064b50) throw new Error('zip64 目录损坏');
      count = Number(z.readBigUInt64LE(32));
      cdSize = Number(z.readBigUInt64LE(40));
      cdOffset = Number(z.readBigUInt64LE(48));
    }
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const out: ZipEntry[] = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 目录损坏');
      const method = cd.readUInt16LE(p + 10);
      const crc32 = cd.readUInt32LE(p + 16);
      let compressedSize = cd.readUInt32LE(p + 20);
      let size = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let localHeaderOffset = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      // zip64 扩展字段：按 解压大小、压缩大小、偏移 的顺序，只出现值为 0xFFFFFFFF 的那几项
      let e = p + 46 + nameLen;
      const eEnd = e + extraLen;
      while (e + 4 <= eEnd) {
        const id = cd.readUInt16LE(e);
        const len = cd.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (size === MAX32) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (compressedSize === MAX32) { compressedSize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (localHeaderOffset === MAX32) { localHeaderOffset = Number(cd.readBigUInt64LE(q)); q += 8; }
        }
        e += 4 + len;
      }
      p = eEnd + commentLen;
      if (name.endsWith('/')) continue; // 目录
      out.push({ name, size, compressedSize, method, localHeaderOffset, crc32 });
    }
    return out;
  } finally {
    await fh.close();
  }
}

/** 某个条目的内容流（已解压） */
export async function openZipEntry(file: string, entry: ZipEntry): Promise<Readable> {
  const fh = await open(file, 'r');
  let dataStart: number;
  try {
    const h = Buffer.alloc(30);
    await fh.read(h, 0, 30, entry.localHeaderOffset);
    if (h.readUInt32LE(0) !== 0x04034b50) throw new Error(`zip 条目损坏：${entry.name}`);
    dataStart = entry.localHeaderOffset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
  } finally {
    await fh.close();
  }
  if (entry.method !== 0 && entry.method !== 8) throw new Error(`不支持的压缩方式 ${entry.method}：${entry.name}`);
  if (entry.compressedSize === 0) {
    const { Readable: R } = await import('node:stream');
    return R.from([]);
  }
  const raw = createReadStream(file, { start: dataStart, end: dataStart + entry.compressedSize - 1 });
  if (entry.method === 0) return raw;
  const inflate = zlib.createInflateRaw();
  // pipeline：任何一头出错或被关掉，另一头也关掉（不泄漏文件句柄）
  pipeline(raw, inflate, () => {});
  return inflate;
}
