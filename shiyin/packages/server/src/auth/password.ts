import { pbkdf2 as pbkdf2Cb, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2 = promisify(pbkdf2Cb);
const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;

/**
 * 账号和标注平台共用，密码格式跟平台（app/db.py hash_password）一致：16 位十六进制盐 + "$" + pbkdf2-sha256(12 万次) 十六进制。
 * 旧的 scrypt$N$r$p$salt$hash 格式（拾音单独部署时建的号）仍能验证。
 */
const PBKDF2_ITER = 120_000;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(8).toString('hex');
  const digest = await pbkdf2(password, salt, PBKDF2_ITER, 32, 'sha256');
  return `${salt}$${digest.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length === 2) {
    const [salt, hex] = parts;
    const expected = Buffer.from(hex, 'hex');
    if (!expected.length) return false;
    const got = await pbkdf2(password, salt, PBKDF2_ITER, expected.length, 'sha256');
    return timingSafeEqual(got, expected);
  }
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const got = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
  });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** 临时密码：给管理员发给录音员，首次登录必须修改 */
export function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(10);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function passwordProblem(pw: string): string | null {
  if (typeof pw !== 'string' || pw.length < 8) return '密码至少 8 位';
  if (pw.length > 100) return '密码太长';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return '密码需同时包含字母和数字';
  return null;
}
