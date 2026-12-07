/**
 * 录音文件存储。现在落本地磁盘；OSS 开通后加一个实现，接口不变。
 * key 形如 recordings/{regionId}/{uuid}.wav，只允许安全字符，防止路径穿越。
 */
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

export interface BlobStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** 读文件；不存在返回 null */
  get(key: string): Promise<{ stream: Readable; size: number } | null>;
  exists(key: string): Promise<boolean>;
  /** 删文件；不存在不报错 */
  delete(key: string): Promise<void>;
}

const KEY_RE = /^[a-z0-9][a-z0-9/_.-]*$/i;

export function assertKey(key: string) {
  if (!KEY_RE.test(key) || key.includes('..') || key.includes('//')) throw new Error(`非法的存储路径：${key}`);
}

export class LocalStore implements BlobStore {
  constructor(readonly root: string) {}

  private file(key: string) {
    assertKey(key);
    return path.join(this.root, ...key.split('/'));
  }

  async put(key: string, bytes: Uint8Array) {
    const f = this.file(key);
    await mkdir(path.dirname(f), { recursive: true });
    // 先写临时文件再改名，避免写到一半被读到；临时文件名带随机串，同一 key 并发写入时互不干扰
    const tmp = `${f}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, f);
  }

  async get(key: string) {
    const f = this.file(key);
    try {
      const s = await stat(f);
      return { stream: createReadStream(f), size: s.size };
    } catch {
      return null;
    }
  }

  async exists(key: string) {
    try {
      await stat(this.file(key));
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string) {
    await rm(this.file(key), { force: true });
  }
}
