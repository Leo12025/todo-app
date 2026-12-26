import { db } from './db.js';
import { getConfig } from './config.js';
import { safeJson } from './pagination.js';
import type { Tag } from '@shared/types';

const now = () => new Date().toISOString();
const uid = () => globalThis.crypto.randomUUID();

export interface TagGroupDef {
  code: string;
  name: string;
  color: string;
  sortOrder: number;
  tags: string[];
}

/** 系统内置标签组与标签，按 code 幂等初始化 */
export const SYSTEM_TAG_GROUPS: TagGroupDef[] = [
  {
    code: 'type', name: '任务类型', color: '#2563EB', sortOrder: 10,
    tags: ['需求', '设计', '前端', '后端', '算法', '测试', '运维', '文档', '代码评审', 'Bug修复', '采购', '报名', '宣传', '沟通', '复盘'],
  },
  {
    code: 'scene', name: '业务场景', color: '#0D9488', sortOrder: 20,
    tags: ['产品开发', '赛事备战', '活动组织', '教学课程', '客户交付', '个人事务'],
  },
  {
    code: 'risk', name: '风险状态', color: '#DC2626', sortOrder: 30,
    tags: ['阻塞', '等待外部', '等待确认', '依赖其他任务', '资源不足', '延期风险', '技术难点'],
  },
  {
    code: 'priority', name: '优先级', color: '#D97706', sortOrder: 40,
    tags: ['紧急', '高', '中', '低'],
  },
  {
    code: 'role', name: '协作角色', color: '#7C3AED', sortOrder: 50,
    tags: ['开发', '测试', '设计', '运营', '宣传', '后勤', '财务', '外部协作方'],
  },
];

export function mapTag(r: Record<string, unknown>): Tag {
  return {
    id: r.id as string,
    groupId: r.group_id as string,
    groupName: (r.group_name as string) ?? '',
    groupCode: (r.group_code as string) ?? '',
    name: r.name as string,
    code: (r.code as string) ?? null,
    color: (r.color as string) ?? null,
    sortOrder: (r.sort_order as number) ?? 0,
    isSystem: !!r.is_system,
    ownerId: (r.owner_id as string) ?? null,
    createdAt: (r.created_at as string) ?? '',
    updatedAt: (r.updated_at as string) ?? '',
  };
}

/** 初始化系统标签组/标签；返回 true 表示本次新建了系统组（用于触发一次旧标签迁移） */
export function seedTagSystem(): boolean {
  const existed = !!db.prepare("SELECT 1 FROM tag_groups WHERE code='type'").get();
  const ts = now();
  const insertGroup = db.prepare(`INSERT OR IGNORE INTO tag_groups
    (id,code,name,color,sort_order,is_system,owner_id,created_at,updated_at) VALUES (?,?,?,?,?,1,NULL,?,?)`);
  const insertTag = db.prepare(`INSERT OR IGNORE INTO tags
    (id,group_id,name,code,color,sort_order,is_system,owner_id,created_at,updated_at) VALUES (?,?,?,?,?,?,1,NULL,?,?)`);

  db.transaction(() => {
    for (const g of SYSTEM_TAG_GROUPS) {
      const groupId = `tg-${g.code}`;
      insertGroup.run(groupId, g.code, g.name, g.color, g.sortOrder, ts, ts);
      g.tags.forEach((name, i) => {
        const slug = `sys-${g.code}-${i + 1}`;
        insertTag.run(`tag-${slug}`, groupId, name, slug, g.color, (i + 1) * 10, ts, ts);
      });
    }
  })();
  return !existed;
}

/** 是否存在尚未迁移的旧标签数据（用于中断后重启补偿） */
export function needsLegacyMigration(): boolean {
  const legacy = (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE tags <> '[]'").get() as { n: number }).n;
  const linked = (db.prepare('SELECT COUNT(*) AS n FROM task_tags').get() as { n: number }).n;
  return legacy > 0 && linked === 0;
}

/** 旧 tasks.tags 字符串数组 → task_tags 关联，幂等补偿执行 */
export function migrateLegacyTags(): number {
  const rows = db.prepare('SELECT id, tags FROM tasks').all() as { id: string; tags: string }[];
  const typeGroup = db.prepare("SELECT id, color FROM tag_groups WHERE code='type'").get() as { id: string; color: string } | undefined;
  if (!typeGroup) return 0;
  const ts = now();
  let migrated = 0;
  db.transaction(() => {
    const findTag = db.prepare('SELECT id FROM tags WHERE group_id=? AND name=?');
    const insertTag = db.prepare(`INSERT INTO tags
      (id,group_id,name,code,color,sort_order,is_system,owner_id,created_at,updated_at) VALUES (?,?,?,?,?,?,0,NULL,?,?)`);
    const link = db.prepare('INSERT OR IGNORE INTO task_tags (task_id,tag_id,created_by,created_at) VALUES (?,?,?,?)');
    for (const r of rows) {
      const names = safeJson<string[]>(r.tags, []);
      if (!Array.isArray(names)) continue;
      for (const raw of names) {
        const name = String(raw).trim();
        if (!name) continue;
        let tag = findTag.get(typeGroup.id, name) as { id: string } | undefined;
        if (!tag) {
          const id = `tag-legacy-${uid().slice(0, 8)}`;
          insertTag.run(id, typeGroup.id, name, null, typeGroup.color, 900, ts, ts);
          tag = { id };
        }
        link.run(r.id, tag.id, 'system', ts);
        migrated++;
      }
    }
  })();
  if (migrated) console.log(`[db] migrated ${migrated} legacy task tags into task_tags`);
  return migrated;
}

/** 查询任务的标签 ID 列表 */
export function getTaskTagIds(taskId: string): string[] {
  return (db.prepare('SELECT tag_id FROM task_tags WHERE task_id=?').all(taskId) as { tag_id: string }[]).map((r) => r.tag_id);
}

/** 查询任务的结构化标签（含组信息） */
export function getTaskTags(taskId: string): Tag[] {
  return (db.prepare(`SELECT tg.id, tg.group_id, g.name AS group_name, g.code AS group_code,
      tg.name, tg.code, tg.color, tg.sort_order, tg.is_system, tg.owner_id, tg.created_at, tg.updated_at
    FROM task_tags tt JOIN tags tg ON tg.id=tt.tag_id
    JOIN tag_groups g ON g.id=tg.group_id
    WHERE tt.task_id=? ORDER BY g.sort_order, tg.sort_order, tg.name`).all(taskId) as Record<string, unknown>[]).map(mapTag);
}

/** 批量预取任务标签，消除列表接口每条任务 2 次查询的 N+1 */
export function getTaskTagsMap(taskIds: string[]): Map<string, Tag[]> {
  const map = new Map<string, Tag[]>();
  const unique = [...new Set(taskIds.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT tt.task_id, tg.id, tg.group_id, g.name AS group_name, g.code AS group_code,
        tg.name, tg.code, tg.color, tg.sort_order, tg.is_system, tg.owner_id, tg.created_at, tg.updated_at
      FROM task_tags tt JOIN tags tg ON tg.id=tt.tag_id
      JOIN tag_groups g ON g.id=tg.group_id
      WHERE tt.task_id IN (${ph}) ORDER BY g.sort_order, tg.sort_order, tg.name`).all(...chunk) as (Record<string, unknown> & { task_id: string })[];
    for (const r of rows) {
      const list = map.get(r.task_id) ?? [];
      list.push(mapTag(r));
      map.set(r.task_id, list);
    }
  }
  return map;
}

/** 全量覆盖任务标签，并同步 tasks.tags 旧字段（兼容旧客户端） */
export function setTaskTags(taskId: string, tagIds: string[], actorId: string): Tag[] {
  const unique = [...new Set(tagIds.filter(Boolean))];
  const ts = now();
  db.transaction(() => {
    if (unique.length) {
      const found = db.prepare(`SELECT id FROM tags WHERE id IN (${unique.map(() => '?').join(',')})`)
        .all(...unique) as { id: string }[];
      if (found.length !== unique.length) throw new Error('包含不存在的标签');
    }
    db.prepare('DELETE FROM task_tags WHERE task_id=?').run(taskId);
    const link = db.prepare('INSERT INTO task_tags (task_id,tag_id,created_by,created_at) VALUES (?,?,?,?)');
    for (const id of unique) link.run(taskId, id, actorId, ts);
    const names = unique.length
      ? (db.prepare(`SELECT name FROM tags WHERE id IN (${unique.map(() => '?').join(',')})`).all(...unique) as { name: string }[]).map((r) => r.name)
      : [];
    db.prepare('UPDATE tasks SET tags=?, updated_at=? WHERE id=?').run(JSON.stringify(names), ts, taskId);
  })();
  return getTaskTags(taskId);
}

/**
 * 生成标签筛选 SQL 片段：同组多选取「或」，不同组之间取「与」。
 * 必须在调用处拼接项目可见性条件，防止私密项目通过标签泄露。
 */
export function tagFilterSql(tagIds: string[], alias = 't'): { sql: string; params: string[] } {
  const unique = [...new Set(tagIds.filter(Boolean))];
  if (!unique.length) return { sql: '', params: [] };
  const rows = db.prepare(`SELECT id, group_id FROM tags WHERE id IN (${unique.map(() => '?').join(',')})`)
    .all(...unique) as { id: string; group_id: string }[];
  const byGroup = new Map<string, string[]>();
  for (const r of rows) {
    byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), r.id]);
  }
  const clauses: string[] = [];
  let idx = 0;
  for (const ids of byGroup.values()) {
    const tt = `tt${idx++}`;
    clauses.push(`EXISTS (SELECT 1 FROM task_tags ${tt} WHERE ${tt}.task_id=${alias}.id AND ${tt}.tag_id IN (${ids.map(() => '?').join(',')}))`);
  }
  return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params: rows.map((r) => r.id) };
}

/** 标题关键词 → 标签名的同义词映射（补充标签名之外的常见表述） */
const TAG_SYNONYMS: Record<string, string[]> = {
  'Bug修复': ['修复', 'bug', '报错', '故障', '缺陷', '异常', '定位问题'],
  '前端': ['页面', '界面', '样式', 'ui', '组件', '弹窗', '按钮', 'css', 'react', '布局'],
  '后端': ['接口', 'api', '服务', '数据库', 'sql', '服务端', '缓存', '逻辑'],
  '测试': ['测试', '验收', '回归', '用例', '冒烟', '联调'],
  '设计': ['设计', '视觉稿', '原型', '交互', '效果图'],
  '需求': ['需求', '方案', '立项', '规格'],
  '文档': ['文档', '说明', '手册', '记录', '纪要'],
  '运维': ['部署', '发布', '上线', '监控', '备份', '服务器', '域名', '迁移'],
  '代码评审': ['评审', 'cr', 'code review', 'review'],
  '采购': ['采购', '购买', '报价', '供应商', '询价'],
  '宣传': ['宣传', '推广', '海报', '推文', '文案'],
  '沟通': ['沟通', '对齐', '会议', '对接', '协调'],
  '复盘': ['复盘', '总结', '回顾'],
  '紧急': ['紧急', '加急', '马上', '立刻', 'asap', '急'],
  '阻塞': ['阻塞', '卡住', '卡点', '无法推进'],
  '等待外部': ['等待', '外部', '甲方', '客户确认'],
  '延期风险': ['延期', '风险', '来不及'],
  '技术难点': ['难点', '攻关', '调研'],
  '产品开发': ['产品', '开发', '功能'],
  '活动组织': ['活动', '组织', '报名', '签到'],
  '赛事备战': ['比赛', '赛事', '备战', '训练'],
  '客户交付': ['客户', '交付', '验收'],
  '个人事务': ['个人', '自己', '私人'],
};

/** 根据标题/描述与系统自动规则推荐合适标签；按相关度排序，最多 limit 个 */
export function recommendTags(title: string, description = '', limit = 6): Tag[] {
  const titleLower = title.toLowerCase();
  const text = `${title} ${description}`.toLowerCase();
  const config = getConfig();
  const rules = config.task.tags.enabled ? config.task.tags.rules.filter((r) => r.enabled) : [];
  // SQL 层限流并按组/排序取候选，避免每次推荐全表读标签再在 JS 里打分
  const rows = db.prepare(`SELECT tg.id, tg.group_id, g.name AS group_name, g.code AS group_code,
      tg.name, tg.code, tg.color, tg.sort_order, tg.is_system, tg.owner_id, tg.created_at, tg.updated_at,
      g.sort_order AS group_sort
    FROM tags tg JOIN tag_groups g ON g.id=tg.group_id
    WHERE tg.name IS NOT NULL AND tg.name <> ''
    ORDER BY g.sort_order, tg.sort_order, tg.name LIMIT 500`).all() as (Record<string, unknown> & { group_sort: number })[];
  const scored = rows.map((r) => {
    const tag = mapTag(r);
    const name = tag.name.toLowerCase();
    let score = 0;
    if (name.length >= 2 && titleLower.includes(name)) score += 12;
    else if (name.length >= 2 && text.includes(name)) score += 4;
    for (const kw of TAG_SYNONYMS[tag.name] ?? []) {
      if (titleLower.includes(kw)) score += 8;
      else if (text.includes(kw)) score += 3;
    }
    if (rules.some((rule) => (rule.value === tag.name || rule.value === tag.id)
      && rule.keyword.some((k) => text.includes(k.toLowerCase())))) score += 10;
    return { tag, score, groupSort: r.group_sort };
  });
  return scored.filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.groupSort - b.groupSort || a.tag.sortOrder - b.tag.sortOrder)
    .slice(0, limit).map((x) => x.tag);
}
