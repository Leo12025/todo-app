import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import { getConfig } from './config.js';
import { INSTANCE_ID, distributedPublish, distributedStatus, distributedSubscribe, initDistributed } from './distributed.js';
import type { LiveEvent } from '@shared/types';

interface Subscriber { userId: string; res: Response }
const subscribers = new Set<Subscriber>();
const recent: LiveEvent[] = [];
const MAX_RECENT = 200;

function eventOf(type: LiveEvent['type'], action: string, payload?: unknown, userIds?: string[]): LiveEvent {
  return { id: crypto.randomUUID(), type, action, userIds, payload, createdAt: new Date().toISOString() };
}

function deliver(evt: LiveEvent) {
  recent.push(evt);
  if (recent.length > MAX_RECENT) recent.splice(0, recent.length - MAX_RECENT);
  const data = `id: ${evt.id}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
  for (const sub of subscribers) {
    if (evt.userIds && !evt.userIds.includes(sub.userId)) continue;
    try { sub.res.write(data); } catch { subscribers.delete(sub); }
  }
}

/** 广播业务变更；userIds 为空表示推给所有在线连接；配置 Redis 时同步跨实例转发 */
export function publish(type: LiveEvent['type'], action: string, payload?: unknown, userIds?: string[]) {
  const evt = eventOf(type, action, payload, userIds);
  deliver(evt);
  void distributedPublish(JSON.stringify({ origin: INSTANCE_ID, event: evt }));
}

// 订阅其它实例的广播（带 origin 防回环），仅在本机投递
initDistributed();
distributedSubscribe((_origin, raw) => {
  try { deliver(JSON.parse(raw) as LiveEvent); } catch { /* 忽略坏消息 */ }
});

/** 由请求上下文自动推断的通用变更广播（覆盖所有成功写接口，无需逐路由埋点） */
export function broadcastChange(req: Request, status: number) {
  if (status < 200 || status >= 300 || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
  if (!(getConfig().features?.realtime ?? true)) return;
  const p = req.originalUrl.split('?')[0];
  if (/^\/api\/(telemetry|events)/.test(p)) return;
  const type: LiveEvent['type'] = /\/inbox|\/notices/.test(p) ? 'inbox'
    : /\/messages|\/conversations/.test(p) ? 'message'
      : /\/config|\/auth/.test(p) ? 'config'
        : /\/projects|\/collections|\/members|\/users/.test(p) && !/\/tasks/.test(p) ? 'project'
          : 'task';
  publish(type, `${req.method} ${p.replace(/\/[0-9a-f-]{8,}/gi, '/:id')}`, { path: p, method: req.method });
}

export const eventsRouter = Router();

eventsRouter.get('/events', (req, res) => {
  if (!(getConfig().features?.realtime ?? true)) {
    return res.status(204).end();
  }
  const userId = req.authUser?.id;
  if (!userId) return res.status(401).json({ code: 401, data: null, message: '请先登录' });
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  const sub: Subscriber = { userId, res };
  subscribers.add(sub);
  res.write(`event: ping\ndata: ${JSON.stringify({ connectedAt: new Date().toISOString() })}\n\n`);
  // 断线重连补发：把 Last-Event-ID 之后的事件按订阅范围回放
  const lastId = req.headers['last-event-id'];
  if (typeof lastId === 'string') {
    const at = recent.findIndex((e) => e.id === lastId);
    if (at >= 0) {
      for (const e of recent.slice(at + 1)) {
        if (e.userIds && !e.userIds.includes(userId)) continue;
        res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      }
    }
  }
  const heartbeat = setInterval(() => {
    try { res.write(`: keep-alive ${Date.now()}\n\n`); } catch { /* close 时清理 */ }
  }, 25_000);
  heartbeat.unref?.();
  req.on('close', () => { clearInterval(heartbeat); subscribers.delete(sub); });
});

export function liveStats() {
  return { subscribers: subscribers.size, buffered: recent.length, distributed: distributedStatus() };
}
