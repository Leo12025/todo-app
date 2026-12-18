import crypto from 'node:crypto';

const KEYLEN = 64;

// 同步版本仅用于启动时的种子/兼容补齐，不在请求路径上使用
export function hashPasswordSync(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

// 请求路径使用异步 scrypt，避免阻塞事件循环
export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, KEYLEN, (err, derived) => {
      if (err) reject(err);
      else resolve(`scrypt$${salt}$${derived.toString('hex')}`);
    });
  });
}

export function verifyPassword(password: string, stored?: string | null): Promise<boolean> {
  return new Promise((resolve) => {
    if (!stored) return resolve(false);
    const [scheme, salt, hex] = stored.split('$');
    if (scheme !== 'scrypt' || !salt || !hex) return resolve(false);
    const expected = Buffer.from(hex, 'hex');
    crypto.scrypt(password, salt, expected.length, (err, derived) => {
      if (err || expected.length !== derived.length) return resolve(false);
      resolve(crypto.timingSafeEqual(expected, derived));
    });
  });
}
