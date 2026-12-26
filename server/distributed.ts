/**
 * 可选分布式适配层（零新增依赖）：
 * - 未配置 REDIS_URL 时全部回退进程内实现，行为与单机部署完全一致；
 * - 配置 REDIS_URL 后用最小 RESP 客户端提供跨实例限流与 SSE 事件广播；
 * - 会话本身已落 SQLite 的 sessions 表，多实例共享同一数据库即可共享会话。
 * 任何 Redis 故障都不阻塞业务，自动降级到内存并后台重连。
 */
import net from 'node:net';
import crypto from 'node:crypto';
import { db } from './db.js';

export const INSTANCE_ID = crypto.randomUUID();
export const REDIS_URL = (process.env.REDIS_URL || '').trim();
const EVENT_CHANNEL = 'todo:events';

interface Pending { cmd: string[]; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

/** 最小 RESP2 解析器：支持 + - : $ *，处理 TCP 分片 */
function parseResp(buf: Buffer): { value: unknown; consumed: number } | null {
  if (!buf.length) return null;
  const eol = buf.indexOf('\r\n');
  if (eol < 0) return null;
  const prefix = String.fromCharCode(buf[0]);
  const line = buf.subarray(1, eol).toString('utf8');
  if (prefix === '+' || prefix === '-' || prefix === ':') {
    const value = prefix === ':' ? Number(line) : line;
    return { value, consumed: eol + 2 };
  }
  if (prefix === '$') {
    const len = Number(line);
    if (len < 0) return { value: null, consumed: eol + 2 };
    const start = eol + 2;
    if (buf.length < start + len + 2) return null;
    return { value: buf.subarray(start, start + len).toString('utf8'), consumed: start + len + 2 };
  }
  if (prefix === '*') {
    const count = Number(line);
    if (count < 0) return { value: null, consumed: eol + 2 };
    let pos = eol + 2;
    const out: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const item = parseResp(buf.subarray(pos));
      if (!item) return null;
      out.push(item.value);
      pos += item.consumed;
    }
    return { value: out, consumed: pos };
  }
  return { value: null, consumed: eol + 2 };
}

function encodeCmd(args: string[]): Buffer {
  const parts = [`*${args.length}\r\n`];
  for (const a of args) parts.push(`$${Buffer.byteLength(a)}\r\n${a}\r\n`);
  return Buffer.from(parts.join(''), 'utf8');
}

class MiniRedis {
  private url: URL;
  private sock: net.Socket | null = null;
  private buf = Buffer.alloc(0);
  private queue: Pending[] = [];
  private subSock: net.Socket | null = null;
  private subBuf = Buffer.alloc(0);
  private subHandler: ((channel: string, message: string) => void) | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private subReconnectTimer: NodeJS.Timeout | null = null;
  private backoff = 1000;
  private skipResponses = 0;
  private stopped = false;

  constructor(raw: string) {
    this.url = new URL(raw.startsWith('redis://') ? raw : `redis://${raw}`);
  }

  private connect(onMessage?: (channel: string, message: string) => void): net.Socket | null {
    if (this.stopped) return null;
    const port = Number(this.url.port || 6379);
    const host = this.url.hostname || '127.0.0.1';
    const password = this.url.password || '';
    const dbIndex = Number(this.url.pathname.replace(/^\//, '')) || 0;
    const sock = net.createConnection({ host, port });
    sock.setTimeout(3000);
    sock.on('connect', () => {
      this.backoff = 1000;
      const initCmds: string[][] = [];
      if (password) initCmds.push(['AUTH', password]);
      if (dbIndex) initCmds.push(['SELECT', String(dbIndex)]);
      if (initCmds.length) {
        this.skipResponses = initCmds.length;
        for (const c of initCmds) sock.write(encodeCmd(c));
      }
      if (onMessage) sock.write(encodeCmd(['SUBSCRIBE', EVENT_CHANNEL]));
    });
    sock.on('data', (chunk) => {
      if (onMessage) this.onSubData(chunk, onMessage);
      else this.onData(chunk);
    });
    sock.on('error', () => { /* 由 close 统一降级/重连 */ });
    sock.on('timeout', () => sock.destroy());
    sock.on('close', () => {
      if (sock === this.sock) {
        this.sock = null;
        for (const p of this.queue.splice(0)) { clearTimeout(p.timer); p.reject(new Error('redis disconnected')); }
        this.scheduleReconnect(false);
      } else if (sock === this.subSock) {
        this.subSock = null;
        this.scheduleReconnect(true);
      }
    });
    return sock;
  }

  private scheduleReconnect(isSub: boolean) {
    if (this.stopped) return;
    const key = isSub ? 'subReconnectTimer' : 'reconnectTimer';
    if (this[key]) return;
    const delay = Math.min(this.backoff, 30000);
    this.backoff = Math.min(this.backoff * 2, 30000);
    this[key] = setTimeout(() => {
      this[key] = null;
      if (isSub) this.subSock = this.connect(this.subHandler ?? undefined);
      else this.sock = this.connect();
    }, delay);
    this[key]!.unref?.();
  }

  private onData(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const parsed = parseResp(this.buf);
      if (!parsed) break;
      this.buf = this.buf.subarray(parsed.consumed);
      if (this.skipResponses > 0) { this.skipResponses--; continue; }
      const p = this.queue.shift();
      if (p) { clearTimeout(p.timer); p.resolve(parsed.value); }
    }
  }

  private onSubData(chunk: Buffer, handler: (channel: string, message: string) => void) {
    this.subBuf = Buffer.concat([this.subBuf, chunk]);
    for (;;) {
      const parsed = parseResp(this.subBuf);
      if (!parsed) break;
      this.subBuf = this.subBuf.subarray(parsed.consumed);
      const arr = parsed.value;
      if (Array.isArray(arr) && arr[0] === 'message' && typeof arr[2] === 'string') {
        try { handler(String(arr[1]), arr[2]); } catch { /* 忽略单条坏消息 */ }
      }
    }
  }

  async call(...cmd: string[]): Promise<unknown> {
    if (!this.sock || this.sock.destroyed) this.sock = this.connect();
    const sock = this.sock;
    if (!sock) throw new Error('redis unavailable');
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex((p) => p.cmd === cmd);
        if (idx >= 0) this.queue.splice(idx, 1);
        sock.destroy();
        reject(new Error('redis timeout'));
      }, 3000);
      timer.unref?.();
      this.queue.push({ cmd, resolve, reject, timer });
      sock.write(encodeCmd(cmd));
    });
  }

  subscribe(handler: (channel: string, message: string) => void) {
    this.subHandler = handler;
    this.subSock = this.connect(handler);
  }

  close() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.subReconnectTimer) clearTimeout(this.subReconnectTimer);
    this.sock?.destroy();
    this.subSock?.destroy();
  }
}

let client: MiniRedis | null = null;
let redisAvailable = false;

export function initDistributed() {
  if (!REDIS_URL) return;
  try {
    client = new MiniRedis(REDIS_URL);
    redisAvailable = true;
    void client.call('PING').then((v) => {
      if (v !== 'PONG') throw new Error('unexpected pong');
      console.log('[distributed] Redis 已连接，限流与实时事件将在实例间共享');
    }).catch((e) => console.warn('[distributed] Redis 暂不可用，已回退内存模式：', e.message));
  } catch (e) {
    console.warn('[distributed] REDIS_URL 无效，已回退内存模式：', e instanceof Error ? e.message : e);
    client = null; redisAvailable = false;
  }
}

export function distributedStatus() {
  return { enabled: !!client, instanceId: INSTANCE_ID, channel: EVENT_CHANNEL };
}

/** 跨实例滑动窗口限流；Redis 异常时由调用方回退内存限流 */
export async function distributedLimited(key: string, max: number, windowMs = 60_000): Promise<boolean | null> {
  if (!client || !redisAvailable) return null;
  const redisKey = `todo:rl:${key}`;
  try {
    const n = Number(await client.call('INCR', redisKey));
    if (n === 1) await client.call('EXPIRE', redisKey, String(Math.ceil(windowMs / 1000)));
    return n > max;
  } catch { return null; }
}

/** 跨实例广播事件；本实例订阅到的消息带 origin，避免本地重复转发 */
export async function distributedPublish(payload: string): Promise<void> {
  if (!client || !redisAvailable) return;
  try { await client.call('PUBLISH', EVENT_CHANNEL, payload); } catch { /* 内存模式仍已广播 */ }
}

export function distributedSubscribe(handler: (origin: string, payload: string) => void) {
  if (!client) return;
  client.subscribe((_channel, raw) => {
    try {
      const evt = JSON.parse(raw) as { origin?: string; event?: string };
      if (!evt || evt.origin === INSTANCE_ID || !evt.event) return;
      handler(String(evt.origin), evt.event);
    } catch { /* 忽略坏消息 */ }
  });
}

export function closeDistributed() { client?.close(); client = null; redisAvailable = false; }

// ---------- 异地备份复制 ----------
export function logBackupRemote(message: string, status: 'SUCCESS' | 'FAILED', error?: string) {
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(crypto.randomUUID(), 'BACKUP_REMOTE', message.slice(0, 100), 'OUTBOUND', status, error ?? null, new Date().toISOString());
  } catch (e) { console.error('[backup-remote] 日志写入失败', e); }
}

/**
 * 把本地备份复制到异地目录或执行自定义同步命令（由部署环境配置）。
 * BACKUP_REMOTE_DIR：本地挂载的异地卷/NFS 路径，复制 .db 与 .attachments 目录；
 * BACKUP_REMOTE_CMD：自定义命令模板，支持 {file} 与 {attachments} 占位符（不经 shell，防注入）。
 * 失败只告警、不影响本地备份成功。
 */
export async function replicateBackup(dbFile: string, attachmentsDir: string): Promise<boolean> {
  const remoteDir = (process.env.BACKUP_REMOTE_DIR || '').trim();
  const remoteCmd = (process.env.BACKUP_REMOTE_CMD || '').trim();
  if (!remoteDir && !remoteCmd) return false;
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  try {
    if (remoteDir) {
      const target = path.resolve(remoteDir);
      if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
      const base = path.basename(dbFile);
      fs.copyFileSync(dbFile, path.join(target, base));
      const attachTarget = path.join(target, `${base.replace(/\.db$/, '')}.attachments`);
      fs.rmSync(attachTarget, { recursive: true, force: true });
      fs.cpSync(attachmentsDir, attachTarget, { recursive: true });
      fs.writeFileSync(path.join(attachTarget, 'manifest.json'), JSON.stringify({
        source: dbFile, replicatedAt: new Date().toISOString(), includesAttachments: true,
      }, null, 2));
      logBackupRemote(`dir:${target}`, 'SUCCESS');
      console.log(`[backup-remote] 已复制到 ${target}`);
    }
    if (remoteCmd) {
      const parts = remoteCmd.split(/\s+/).map((p) => p
        .replace(/\{file\}/g, dbFile)
        .replace(/\{attachments\}/g, attachmentsDir));
      await new Promise<void>((resolve, reject) => {
        const child = spawn(parts[0], parts.slice(1), { stdio: 'ignore' });
        const timer = setTimeout(() => { child.kill(); reject(new Error('remote command timeout')); }, 120_000);
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
          clearTimeout(timer);
          code === 0 ? resolve() : reject(new Error(`exit ${code}`));
        });
      });
      logBackupRemote(`cmd:${parts[0]}`, 'SUCCESS');
    }
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logBackupRemote(remoteDir || remoteCmd, 'FAILED', msg);
    console.warn('[backup-remote] 异地复制失败：', msg);
    return false;
  }
}
