import crypto from 'node:crypto';

/**
 * 企业微信「接收消息」API 加解密（官方规范）：
 * - 签名：SHA1(sort(token, timestamp, nonce, encrypt).join(''))
 * - AESKey = Base64Decode(EncodingAESKey + '=')（32 字节），IV = AESKey 前 16 字节
 * - 明文 = 16 字节随机串 + 4 字节网络序消息长度 + 消息体 + receiveid(corpId)
 * - 填充：PKCS#7，块大小 32
 */

const BLOCK_SIZE = 32;
const PKCS7 = (len: number) => BLOCK_SIZE - (len % BLOCK_SIZE);

function aesKeyOf(encodingAesKey: string): Buffer {
  const key = Buffer.from(encodingAesKey + '=', 'base64');
  if (key.length !== 32) throw new Error('EncodingAESKey 无效');
  return key;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function verifyWecomSignature(token: string, timestamp: string, nonce: string, encrypt: string, msgSignature: string): boolean {
  if (!msgSignature || !timestamp || !nonce || !encrypt) return false;
  const str = [token, timestamp, nonce, encrypt].sort().join('');
  const expected = crypto.createHash('sha1').update(str, 'utf8').digest('hex');
  return timingSafeEqualHex(expected, msgSignature);
}

export function decryptWecomMessage(encodingAesKey: string, encrypt: string, receiveId: string): string {
  const key = aesKeyOf(encodingAesKey);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(Buffer.from(encrypt, 'base64')), decipher.final()]);
  const pad = plain[plain.length - 1];
  if (pad < 1 || pad > BLOCK_SIZE || plain.subarray(plain.length - pad).some((b) => b !== pad)) {
    throw new Error('消息填充校验失败');
  }
  const raw = plain.subarray(0, plain.length - pad);
  if (raw.length < 20) throw new Error('消息长度不合法');
  const msgLen = raw.readUInt32BE(16);
  if (msgLen > raw.length - 20) throw new Error('消息体长度不合法');
  const message = raw.subarray(20, 20 + msgLen).toString('utf8');
  const fromReceiveId = raw.subarray(20 + msgLen).toString('utf8');
  if (fromReceiveId !== receiveId) throw new Error('消息 corpId 不匹配');
  return message;
}

export function encryptWecomMessage(encodingAesKey: string, message: string, receiveId: string): string {
  const key = aesKeyOf(encodingAesKey);
  const msgBuf = Buffer.from(message, 'utf8');
  const random = crypto.randomBytes(16);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const raw = Buffer.concat([random, lenBuf, msgBuf, Buffer.from(receiveId, 'utf8')]);
  const pad = PKCS7(raw.length);
  const padded = Buffer.concat([raw, Buffer.alloc(pad, pad)]);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

export function wecomSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  return crypto.createHash('sha1').update([token, timestamp, nonce, encrypt].sort().join(''), 'utf8').digest('hex');
}
