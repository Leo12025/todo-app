import { getConfig } from '../config.js';
import type { AiConfig } from '@shared/types';

export interface AiCompletionOptions {
  system: string;
  user: string;
  maxTokens?: number;
}

export interface AiProvider {
  readonly name: string;
  isReady(): boolean;
  complete(opts: AiCompletionOptions): Promise<string>;
}

/** 密钥只从环境变量读取，不入库、不回显 */
function readApiKey(envName: string): string {
  const name = envName.trim();
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return '';
  return (process.env[name] ?? '').trim();
}

function assertEndpoint(endpoint: string): void {
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error('AI 接口地址无效'); }
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('AI 接口地址必须使用 HTTPS（本地调试允许 http://localhost）');
  }
}

export class OpenAiCompatibleProvider implements AiProvider {
  readonly name = 'openai-compatible';
  constructor(private readonly config: AiConfig) {}

  isReady(): boolean {
    return this.config.enabled && this.config.provider === 'openai-compatible'
      && !!this.config.endpoint && !!readApiKey(this.config.apiKeyEnv);
  }

  async complete(opts: AiCompletionOptions): Promise<string> {
    if (!this.config.enabled) throw new Error('AI 能力未启用，请先在「系统设置 → AI 能力」中开启');
    const apiKey = readApiKey(this.config.apiKeyEnv);
    if (!apiKey) throw new Error(`未配置 AI 密钥：请在环境变量中设置 ${this.config.apiKeyEnv || 'AI_API_KEY'}`);
    assertEndpoint(this.config.endpoint);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const res = await fetch(this.config.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          temperature: this.config.temperature,
          max_tokens: opts.maxTokens ?? this.config.maxTokens,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: opts.system },
            { role: 'user', content: opts.user },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        throw new Error(`AI 服务返回 ${res.status}${detail ? `：${detail}` : ''}`);
      }
      const json = await res.json() as { choices?: { message?: { content?: string } }[] };
      const content = json.choices?.[0]?.message?.content;
      if (!content) throw new Error('AI 服务未返回有效内容');
      return content;
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw new Error('AI 请求超时');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function getAiProvider(): AiProvider {
  const ai = getConfig().ai;
  if (!ai || ai.provider === 'none') return {
    name: 'none',
    isReady: () => false,
    complete: async () => { throw new Error('AI 提供方未启用'); },
  };
  return new OpenAiCompatibleProvider(ai);
}

/** 从模型输出中稳健提取 JSON 对象 */
export function parseJsonObject<T>(text: string): T {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(cleaned) as T; } catch { /* 尝试截取首个对象 */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1)) as T;
  throw new Error('AI 返回内容不是有效的 JSON');
}
