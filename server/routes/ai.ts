import { Router, type Request } from 'express';
import { db } from '../db.js';
import { actor as currentActor, requireAdmin, asyncRoute } from '../auth.js';
import { getConfig, saveConfig, mergeConfig, validateConfig } from '../config.js';
import { getAiProvider, parseJsonObject } from '../ai/provider.js';
import { guardProjectView, guardTaskView, projectRow } from '../visibility.js';
import { isActiveStatus, isDoneStatus } from '@shared/status';
import type { AiConfig, AiJobKind, AiJobStatus, ApiResponse } from '@shared/types';

export const aiRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const clip = (s: unknown, max = 1500) => String(s ?? '').slice(0, max);

function publicConfig(c: AiConfig) {
  return {
    ...c,
    apiKeyConfigured: !!(c.apiKeyEnv && process.env[c.apiKeyEnv]?.trim()),
  };
}

function recordJob(kind: AiJobKind, status: AiJobStatus, inputRef: string | null, input: unknown, output: unknown, error: string | null, req: Request) {
  const id = uid(); const ts = now();
  db.prepare(`INSERT INTO ai_jobs (id,kind,status,input_ref,input_json,output_json,error,created_by,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    id, kind, status, inputRef, JSON.stringify(input), output === null ? null : JSON.stringify(output), error, currentActor(req), ts, ts,
  );
  return id;
}

// ---------- 管理员配置 ----------
aiRoutes.get('/ai/config', requireAdmin, (_req, res) => {
  res.json(ok(publicConfig(getConfig().ai!)));
});

aiRoutes.patch('/ai/config', requireAdmin, (req, res) => {
  const current = getConfig();
  const body = (req.body ?? {}) as Record<string, unknown>;
  // 不接受 apiKey 明文，只接受环境变量名；密钥永不入库
  const patch = { ai: { ...body } as Partial<AiConfig> };
  delete (patch.ai as Record<string, unknown>).apiKey;
  delete (patch.ai as Record<string, unknown>).apiKeyConfigured;
  const next = mergeConfig(current, patch);
  const invalid = validateConfig(next);
  if (invalid) return res.status(400).json(fail(invalid));
  next.id = 'default'; next.updatedAt = now(); next.updatedBy = currentActor(req);
  saveConfig(next);
  res.json(ok(publicConfig(next.ai!)));
});

/** 按用户限制 AI 调用频率，避免外部模型费用被无限放大 */
function aiRateLimitError(userId: string): string | null {
  const minuteAgo = new Date(Date.now() - 60000).toISOString();
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  const minute = (db.prepare('SELECT COUNT(*) AS n FROM ai_jobs WHERE created_by=? AND created_at>=?')
    .get(userId, minuteAgo) as { n: number }).n;
  const day = (db.prepare('SELECT COUNT(*) AS n FROM ai_jobs WHERE created_by=? AND created_at>=?')
    .get(userId, dayAgo) as { n: number }).n;
  if (minute >= 10) return 'AI 调用过于频繁，请 1 分钟后再试';
  if (day >= 100) return '今日 AI 调用已达上限（100 次）';
  return null;
}

/** 管理员连通性测试：用极简 prompt 验证 endpoint / 模型 / 密钥，并写入 ai_jobs 审计 */
aiRoutes.post('/ai/test', requireAdmin, asyncRoute(async (req, res) => {
  const limited = aiRateLimitError(currentActor(req));
  if (limited) return res.status(429).json(fail(limited, 429));
  const provider = getAiProvider();
  const ai = getConfig().ai!;
  const input = { provider: provider.name, model: ai.model, endpoint: ai.endpoint };
  if (!provider.isReady()) {
    recordJob('test', 'DISABLED', null, input, null, 'AI 未启用或未配置密钥', req);
    return res.status(400).json(fail('AI 未启用或未配置密钥，请先在「系统设置 → AI 能力」中开启并配置环境变量'));
  }
  const started = Date.now();
  try {
    const raw = await provider.complete({
      system: '你是连通性测试助手。只需简短确认模型可用。',
      user: '请回复 ok 以确认模型可用。',
      maxTokens: Math.min(ai.maxTokens || 512, 1024),
      jsonMode: false,
    });
    let reply = raw.trim();
    try {
      const parsed = parseJsonObject<{ reply?: string }>(raw);
      if (parsed.reply) reply = String(parsed.reply);
    } catch { /* 非 JSON 回复也视为连通成功 */ }
    const output = { ok: true, model: ai.model, latencyMs: Date.now() - started, reply: clip(reply, 120) };
    recordJob('test', 'SUCCEEDED', null, input, output, null, req);
    res.json(ok(output));
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'AI 调用失败';
    recordJob('test', 'FAILED', null, input, null, msg, req);
    res.status(502).json(fail(msg, 502));
  }
}));

// ---------- 任务自动拆分（仅返回建议，不写入任务表） ----------
aiRoutes.post('/ai/tasks/split', asyncRoute(async (req, res) => {
  const { title, description, projectId } = req.body as { title?: string; description?: string; projectId?: string };
  if (!title?.trim()) return res.status(400).json(fail('请输入要拆分的任务标题'));
  const limited = aiRateLimitError(currentActor(req));
  if (limited) return res.status(429).json(fail(limited, 429));
  if (projectId && !guardProjectView(req, res, projectId)) return;
  const provider = getAiProvider();
  const input = { title: title.trim(), description: clip(description), projectId: projectId ?? null };
  const kind: AiJobKind = 'split_tasks';
  if (!provider.isReady()) {
    recordJob(kind, 'DISABLED', projectId ?? null, input, null, 'AI 未启用或未配置密钥', req);
    return res.status(400).json(fail('AI 未启用或未配置密钥，请先在「系统设置 → AI 能力」中开启并配置环境变量'));
  }
  try {
    const raw = await provider.complete({
      system: '你是任务拆解助手。根据任务标题与描述，输出 JSON：{"subtasks":[{"title":"子任务标题","hint":"简短说明"}]}。只输出 3–8 条可执行子任务，不要输出其他文字。',
      user: JSON.stringify(input),
    });
    const parsed = parseJsonObject<{ subtasks?: { title?: string; hint?: string }[] }>(raw);
    const subtasks = (Array.isArray(parsed.subtasks) ? parsed.subtasks : [])
      .map((s) => ({ title: String(s.title ?? '').trim(), hint: String(s.hint ?? '').trim() }))
      .filter((s) => s.title).slice(0, 8);
    const output = { subtasks };
    recordJob(kind, 'SUCCEEDED', projectId ?? null, input, output, null, req);
    res.json(ok(output));
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'AI 调用失败';
    recordJob(kind, 'FAILED', projectId ?? null, input, null, msg, req);
    res.status(502).json(fail(msg, 502));
  }
}));

// ---------- 项目 / 任务总结（仅返回草稿，可用于结项记录单） ----------
aiRoutes.post('/ai/summarize', asyncRoute(async (req, res) => {
  const { kind = 'summarize_project', projectId, taskId } = req.body as {
    kind?: 'summarize_project' | 'summarize_task'; projectId?: string; taskId?: string;
  };
  if (kind !== 'summarize_project' && kind !== 'summarize_task') return res.status(400).json(fail('总结类型无效'));
  const limited = aiRateLimitError(currentActor(req));
  if (limited) return res.status(429).json(fail(limited, 429));
  if (kind === 'summarize_task') {
    if (!taskId || !guardTaskView(req, res, taskId)) return;
  } else {
    if (!projectId || !guardProjectView(req, res, projectId)) return;
  }
  const ref = taskId ?? projectId ?? '';
  const provider = getAiProvider();
  const input = collectContext(kind, projectId, taskId);
  if (!provider.isReady()) {
    recordJob(kind, 'DISABLED', ref, input, null, 'AI 未启用或未配置密钥', req);
    return res.status(400).json(fail('AI 未启用或未配置密钥，请先在「系统设置 → AI 能力」中开启并配置环境变量'));
  }
  try {
    const raw = await provider.complete({
      system: '你是内部项目复盘助手。基于给定任务数据，输出 JSON：{"summary":"事件概要","conclusion":"原因与处置结论","lessons":"经验与改进建议"}。语言简洁客观，不要编造未出现的事实。',
      user: JSON.stringify(input).slice(0, 8000),
    });
    const parsed = parseJsonObject<{ summary?: string; conclusion?: string; lessons?: string }>(raw);
    const output = {
      summary: clip(parsed.summary, 800), conclusion: clip(parsed.conclusion, 800), lessons: clip(parsed.lessons, 800),
    };
    recordJob(kind, 'SUCCEEDED', ref, input, output, null, req);
    res.json(ok(output));
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'AI 调用失败';
    recordJob(kind, 'FAILED', ref, input, null, msg, req);
    res.status(502).json(fail(msg, 502));
  }
}));

/** 只采集业务必要字段，不传递密码、Secret、企微凭证等敏感信息 */
function collectContext(kind: 'summarize_project' | 'summarize_task', projectId?: string, taskId?: string) {
  if (kind === 'summarize_task' && taskId) {
    const task = db.prepare('SELECT code,title,description,status,due_date FROM tasks WHERE id=? AND deleted_at IS NULL').get(taskId) as Record<string, unknown>;
    const comments = db.prepare('SELECT content,created_at FROM comments WHERE task_id=? ORDER BY created_at LIMIT 10').all(taskId);
    return { task, comments };
  }
  const p = projectId ? projectRow(projectId) : undefined;
  const tasks = db.prepare('SELECT code,title,status,due_date FROM tasks WHERE project_id=? AND archived=0 AND deleted_at IS NULL ORDER BY created_at LIMIT 100')
    .all(projectId ?? '') as Record<string, unknown>[];
  const comments = db.prepare(`SELECT c.content FROM comments c JOIN tasks t ON t.id=c.task_id
    WHERE t.project_id=? AND t.archived=0 AND t.deleted_at IS NULL ORDER BY c.created_at DESC LIMIT 10`).all(projectId ?? '') as { content: string }[];
  return {
    project: { name: p?.name, description: p?.description, createdAt: p?.created_at },
    stats: {
      total: tasks.length,
      done: tasks.filter((t) => isDoneStatus(String(t.status), getConfig().task.statuses)).length,
      open: tasks.filter((t) => isActiveStatus(String(t.status), getConfig().task.statuses)).length,
    },
    tasks,
    comments: comments.map((c) => clip(c.content, 200)),
  };
}

// ---------- 调用审计 ----------
aiRoutes.get('/ai/jobs', (req, res) => {
  const me = currentActor(req);
  const rows = (req.authUser?.role === 'admin'
    ? db.prepare('SELECT * FROM ai_jobs ORDER BY created_at DESC LIMIT 30').all()
    : db.prepare('SELECT * FROM ai_jobs WHERE created_by=? ORDER BY created_at DESC LIMIT 30').all(me)) as Record<string, unknown>[];
  res.json(ok(rows.map(mapJob)));
});

aiRoutes.get('/ai/jobs/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM ai_jobs WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('任务记录不存在', 404));
  if (row.created_by !== currentActor(req) && req.authUser?.role !== 'admin') {
    return res.status(403).json(fail('无权查看该记录', 403));
  }
  res.json(ok(mapJob(row)));
});

function mapJob(r: Record<string, unknown>) {
  return {
    id: r.id, kind: r.kind, status: r.status, inputRef: (r.input_ref as string) ?? null,
    output: r.output_json ? JSON.parse(r.output_json as string) : null,
    error: (r.error as string) ?? null, createdBy: r.created_by,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
