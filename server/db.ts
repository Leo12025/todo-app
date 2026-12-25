// 先加载 .env，确保 DEFAULT_PASSWORD / SEED_DEMO 等从文件生效
import './env.js';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AiConfig, AppConfig } from '@shared/types';
import { hashPasswordSync } from './password.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.TODO_DATA_DIR ? path.resolve(process.env.TODO_DATA_DIR) : path.join(ROOT, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'attachments');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// 单实例锁：原子 O_EXCL 建锁，避免多个进程并发执行迁移与种子写入
const LOCK_FILE = path.join(DATA_DIR, '.instance.lock');
const LOCK_TOKEN = `${process.pid}:${crypto.randomUUID()}`;
function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
function acquireInstanceLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeFileSync(fd, LOCK_TOKEN);
      fs.closeSync(fd);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let pid = 0;
      try { pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim().split(':')[0]); } catch { /* ignore */ }
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        console.error(`[db] 已有实例在运行 (pid ${pid})，本次启动退出`);
        process.exit(1);
      }
      try { fs.unlinkSync(LOCK_FILE); } catch { /* 已被对方清理 */ }
    }
  }
  throw new Error('[db] 无法获取单实例锁，请检查 data/.instance.lock');
}
acquireInstanceLock();
export function releaseInstanceLock() {
  try { if (fs.readFileSync(LOCK_FILE, 'utf8').trim() === LOCK_TOKEN) fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ }
}
process.on('exit', releaseInstanceLock);

export const db = new Database(path.join(DATA_DIR, 'todo.db'));
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');
db.pragma('journal_size_limit = 10485760');
db.pragma('wal_autocheckpoint = 1000');

// 迁移
db.exec(`CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
const migrationDir = path.join(__dirname, 'migrations');
const files = fs.readdirSync(migrationDir).filter((f) => /^\d+_[\w-]+\.sql$/.test(f)).sort();
const applied = new Set(
  (db.prepare('SELECT version FROM migrations').all() as { version: number }[]).map((r) => r.version),
);
const hasChecksum = !!db.prepare("SELECT 1 FROM pragma_table_info('migrations') WHERE name='checksum'").get();
const checksumOf = (file: string) => crypto.createHash('sha256')
  .update(fs.readFileSync(path.join(migrationDir, file), 'utf8')).digest('hex');

// 校验已应用迁移未被修改，并为历史版本补齐 checksum，防止环境间 schema 漂移
if (hasChecksum) {
  for (const file of files) {
    const version = Number(file.split('_')[0]);
    if (!applied.has(version)) continue;
    const row = db.prepare('SELECT checksum FROM migrations WHERE version=?').get(version) as { checksum: string | null } | undefined;
    const sum = checksumOf(file);
    if (!row?.checksum) db.prepare('UPDATE migrations SET checksum=? WHERE version=?').run(sum, version);
    else if (row.checksum !== sum) throw new Error(`[db] 迁移 ${file} 已被修改，与已应用版本不一致`);
  }
}

for (const file of files) {
  const version = Number(file.split('_')[0]);
  if (applied.has(version)) continue;
  const sql = fs.readFileSync(path.join(migrationDir, file), 'utf8');
  // 迁移与版本号写入同一事务，中途失败不会留下半套表
  const sum = checksumOf(file);
  db.transaction(() => {
    db.exec(sql);
    if (hasChecksum) db.prepare('INSERT INTO migrations (version, applied_at, checksum) VALUES (?, ?, ?)').run(version, new Date().toISOString(), sum);
    else db.prepare('INSERT INTO migrations (version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());
  })();
  console.log(`[db] applied migration ${file}`);
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  enabled: false,
  provider: 'openai-compatible',
  endpoint: 'https://api.openai.com/v1/chat/completions',
  model: 'gpt-4o-mini',
  apiKeyEnv: 'AI_API_KEY',
  timeoutMs: 20000,
  maxTokens: 1200,
  temperature: 0.2,
};

export const DEFAULT_CONFIG: AppConfig = {
  id: 'default',
  ai: { ...DEFAULT_AI_CONFIG },
  brand: { name: '序点', primaryColor: '#2563EB', fontFamily: 'MiSans' },
  task: {
    statuses: [
      { key: 'TODO', label: '待开始', color: '#94A3B8', icon: 'circle' },
      { key: 'IN_PROGRESS', label: '进行中', color: '#EAB308', icon: 'half' },
      { key: 'DONE', label: '已完成', color: '#22C55E', icon: 'check' },
    ],
    priority: {
      enabled: false,
      mode: 'both',
      rules: [
        { id: 'p1', field: 'priority', keyword: ['紧急', '上线', 'ASAP', '老板说'], value: 'HIGH', enabled: true },
        { id: 'p2', field: 'priority', keyword: ['不急', '有空'], value: 'LOW', enabled: true },
      ],
    },
    tags: { enabled: true, options: ['前端', '内容', '拍摄', '核对'], mode: 'both', rules: [] },
    subtasks: { enabled: true, autoSuggest: false, rules: [] },
  },
  notification: {
    wecomEnabled: false,
    wecomCorpId: '',
    wecomAgentId: '',
    wecomSecret: '',
    wecomCallbackToken: '',
    wecomCallbackAesKey: '',
    wecomWorkbenchEnabled: false,
    wecomMessageType: 'text',
    wecomAutoLogin: true,
    wecomCardEnabled: true,
    wecomCardAutoPush: false,
    wecomWorkbenchItems: [
      { key: '我的待办', metric: 'mine' },
      { key: '已逾期', metric: 'overdue' },
      { key: '3 天内到期', metric: 'dueSoon' },
      { key: '今日完成', metric: 'doneToday' },
    ],
    events: { ASSIGNED: true, STATUS_CHANGED: true, COMMENT_ADDED: true, DUE_SOON: true, OVERDUE: true },
    remindBeforeDays: 1,
    dueTodayRemindTime: '09:00',
    reportDailyEnabled: true,
    reportWeeklyEnabled: false,
    reportMonthlyEnabled: false,
  },
  updatedAt: new Date().toISOString(),
  updatedBy: 'system',
};

// 初始密码：仅在「系统默认值」层面存在，可用 DEFAULT_PASSWORD 覆盖
export const DEFAULT_PASSWORD = process.env.DEFAULT_PASSWORD || '123456';

// 系统默认值：保证有配置、有可登录的管理员，但不产生任何业务数据
const BUILTIN_USERS = [
  { id: 'u-admin', name: 'admin', role: 'admin', username: 'admin' },
];

function seedDefaults() {
  const now = new Date().toISOString();
  if (!db.prepare("SELECT 1 FROM app_config WHERE id='default'").get()) {
    db.prepare('INSERT INTO app_config (id,data,updated_at,updated_by) VALUES (?,?,?,?)')
      .run('default', JSON.stringify({ ...DEFAULT_CONFIG, updatedAt: now }), now, 'system');
  }
  const count = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  if (count > 0) return;

  const insertUser = db.prepare('INSERT INTO users (id,name,role,username,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)');
  const defaultHash = hashPasswordSync(DEFAULT_PASSWORD);
  for (const u of BUILTIN_USERS) insertUser.run(u.id, u.name, u.role, u.username, defaultHash, JSON.stringify([]), now);
  console.log(`[db] seeded ${BUILTIN_USERS.length} builtin accounts (default password from DEFAULT_PASSWORD)`);
}

// 截图演示数据：默认不导入。仅 SEED_DEMO=1 且库中无项目时写入，用于还原示例界面
function seedDemo() {
  if (process.env.SEED_DEMO !== '1') return;
  if ((db.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n > 0) return;
  const now = new Date().toISOString();

  // 演示分支自带演示成员并让管理员加入项目，避免 assignee/留言/动态出现悬空引用
  const insertDemoUser = db.prepare(`INSERT OR IGNORE INTO users
    (id,name,role,username,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`);
  for (const u of [
    { id: 'u-zhao', name: '赵一鸣', username: 'zhaoyiming' },
    { id: 'u-qian', name: '钱悦', username: 'qianyue' },
    { id: 'u-sun', name: '孙航', username: 'sunhang' },
  ]) insertDemoUser.run(u.id, u.name, 'member', u.username, hashPasswordSync(DEFAULT_PASSWORD), JSON.stringify(['p-xinghe']), now);
  db.prepare("UPDATE users SET project_ids=? WHERE id='u-admin'").run(JSON.stringify(['p-xinghe']));

  db.prepare('INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('p-xinghe', '星河科技', 'XH', 25, 'u-admin', JSON.stringify(['u-admin', 'u-zhao', 'u-qian', 'u-sun']), now);
  db.prepare('INSERT INTO task_sets (id,project_id,name,created_at) VALUES (?,?,?,?)')
    .run('ts-home', 'p-xinghe', '首页与导航', now);

  const tasks = [
    ['XH-15', '梳理首页信息架构', 'TODO', 'u-qian', '2026-12-21', 1],
    ['XH-16', '补充产品对比模块', 'TODO', 'u-admin', '2026-12-18', 2],
    ['XH-17', '调整导航层级', 'IN_PROGRESS', 'u-zhao', '2026-12-19', 3],
    ['XH-18', '统一按钮与表单样式', 'IN_PROGRESS', 'u-qian', '2026-12-21', 4],
    ['XH-19', '核对页脚备案信息', 'TODO', 'u-admin', '2026-12-22', 5],
    ['XH-20', '导出切图资源', 'TODO', 'u-zhao', '2026-12-23', 6],
    ['XH-21', '完成无障碍检查', 'DONE', 'u-qian', '2026-12-16', 7],
    ['XH-22', '配置 SEO 元信息', 'DONE', 'u-zhao', '2026-12-15', 8],
    ['XH-23', '迁移旧版公告', 'DONE', 'u-admin', '2026-12-14', 9],
    ['XH-24', '评审首页视觉稿', 'IN_PROGRESS', 'u-zhao', '2026-12-18', 10],
  ] as const;
  const insertTask = db.prepare(`
    INSERT INTO tasks (id,code,project_id,task_set_id,title,status,assignee_id,due_date,sort_order,
      created_by,created_at,updated_at,completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const [code, title, status, assignee, due, order] of tasks) {
    insertTask.run(
      `t-${code}`, code, 'p-xinghe', 'ts-home', title, status, assignee, due, order,
      'u-admin', now, now, status === 'DONE' ? now : null,
    );
  }

  const insertComment = db.prepare('INSERT INTO comments (id,task_id,author_id,content,created_at) VALUES (?,?,?,?,?)');
  const t1620 = new Date('2026-12-20T16:08:00').toISOString();
  const t1621 = new Date('2026-12-20T16:09:00').toISOString();
  insertComment.run('c-1', 't-XH-24', 'u-zhao', '第一版视觉稿已放到附件，重点看主视觉和留白。', t1620);
  insertComment.run('c-2', 't-XH-24', 'u-zhao', '导航区域建议再压缩 20px，首屏能多露出一块内容。', t1621);

  db.prepare(`INSERT INTO attachments (id,task_id,file_name,url,mime_type,size,uploaded_by,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    'a-1', 't-XH-24', '首页视觉稿.png', '/uploads/sample-design.svg', 'image/svg+xml', 0, 'u-zhao', t1620,
  );

  db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('act-1', 't-XH-24', 'p-xinghe', 'u-zhao', 'STATUS_CHANGED', JSON.stringify({ from: 'TODO', to: 'IN_PROGRESS' }), now);

  console.log('[db] seeded demo data from screenshots (SEED_DEMO=1)');
}

seedDefaults();
seedDemo();

// 兼容已有库：为没有账号的用户补齐登录名与初始密码
function ensureAccounts() {
  const defaults: Record<string, string> = { 'u-admin': 'admin' };
  const rows = db.prepare('SELECT id, name, username, password_hash FROM users').all() as {
    id: string; name: string; username: string | null; password_hash: string | null;
  }[];
  const hash = hashPasswordSync(DEFAULT_PASSWORD);
  const update = db.prepare('UPDATE users SET username=?, password_hash=? WHERE id=?');
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.username && r.password_hash) continue;
    const username = r.username || defaults[r.id] || `user${i + 1}`;
    update.run(username, r.password_hash || hash, r.id);
  }
}
ensureAccounts();
