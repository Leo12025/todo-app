import { PUBLIC_BASE_URL } from './env.js';
import type { AppConfig, WecomMessageType } from '@shared/types';

export interface WeComMessageBody {
  msgtype: WecomMessageType;
  text?: { content: string };
  markdown?: { content: string };
  textcard?: { title: string; description: string; url: string; btntxt: string };
  news?: { articles: { title: string; description: string; url: string }[] };
  template_card?: Record<string, unknown>;
}

export interface WeComMessageContext {
  msgType?: WecomMessageType;
  title?: string;
  description?: string;
  url?: string;
  btntxt?: string;
  /** 自定义模板卡片（如带「标记完成」按钮的按钮交互型卡片） */
  card?: Record<string, unknown>;
}

export const WECOM_WEBHOOK_TYPES: readonly WecomMessageType[] = ['text', 'markdown', 'textcard', 'news', 'template_card'];

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;'));
}

function defaultCard(config: AppConfig, content: string, ctx: Required<Pick<WeComMessageContext, 'title' | 'url'>>) {
  return {
    card_type: 'text_notice',
    source: { desc: config.brand.name, desc_color: 0 },
    main_title: { title: clip(ctx.title, 36), desc: clip(config.brand.name, 44) },
    sub_title_text: clip(content, 112),
    card_action: { type: 1, url: ctx.url },
  };
}

/** 构造企微应用消息体，支持 text / markdown / textcard / news / template_card */
export function buildWeComAppMessage(config: AppConfig, content: string, ctx: WeComMessageContext = {}): WeComMessageBody {
  const type = ctx.msgType ?? config.notification.wecomMessageType ?? 'text';
  const title = ctx.title ?? `${config.brand.name} 提醒`;
  const description = ctx.description ?? content;
  const url = ctx.url ?? `${PUBLIC_BASE_URL}/`;
  switch (type) {
    case 'markdown':
      return { msgtype: 'markdown', markdown: { content: clip(`## ${title}\n\n${escapeMarkdown(content)}`, 4096) } };
    case 'textcard':
      return { msgtype: 'textcard', textcard: {
        title: clip(title, 128), description: clip(description, 512), url, btntxt: clip(ctx.btntxt ?? '查看详情', 20),
      } };
    case 'news':
      return { msgtype: 'news', news: { articles: [{
        title: clip(title, 128), description: clip(description, 512), url,
      }] } };
    case 'template_card':
      return { msgtype: 'template_card', template_card: ctx.card ?? defaultCard(config, content, { title, url }) };
    case 'text':
    default:
      return { msgtype: 'text', text: { content: clip(content, 2048) } };
  }
}

/** 群机器人 Webhook 消息体；互动卡片仅应用消息支持，故 template_card 降级为 text_notice 展示卡 */
export function buildWeComWebhookMessage(config: AppConfig, content: string, ctx: WeComMessageContext = {}): WeComMessageBody {
  const requested = ctx.msgType ?? config.notification.wecomMessageType ?? 'text';
  const type = WECOM_WEBHOOK_TYPES.includes(requested) ? requested : 'text';
  const title = ctx.title ?? `${config.brand.name} 提醒`;
  const description = ctx.description ?? content;
  const url = ctx.url ?? `${PUBLIC_BASE_URL}/`;
  switch (type) {
    case 'markdown':
      return { msgtype: 'markdown', markdown: { content: clip(`## ${title}\n\n${escapeMarkdown(content)}`, 4096) } };
    case 'textcard':
      return { msgtype: 'textcard', textcard: {
        title: clip(title, 128), description: clip(description, 512), url, btntxt: clip(ctx.btntxt ?? '查看详情', 20),
      } };
    case 'news':
      return { msgtype: 'news', news: { articles: [{
        title: clip(title, 128), description: clip(description, 512), url,
      }] } };
    case 'template_card':
      return { msgtype: 'template_card', template_card: defaultCard(config, content, { title, url }) };
    case 'text':
    default:
      return { msgtype: 'text', text: { content: clip(content, 2048) } };
  }
}
