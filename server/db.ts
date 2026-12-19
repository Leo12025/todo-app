// 先加载 .env，确保 DEFAULT_PASSWORD / SEED_DEMO 等从文件生效
import './env.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '@shared/types';
import { hashPasswordSync } from './password.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'attachments');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// 单实例锁：避免多个进程并发执行迁移与种子写入
const LOCK_FILE = path.join(DATA_DIR, '.instance.lock');
function acquireInstanceLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          console.error(`[db] 已有实例在运行 (pid ${pid})，本次启动退出`);
          process.exit(1);
        } catch { /* 进程已不存在，接管锁 */ }
      }
    }
    fs.writeFileSync(LOCK_FILE, String(process.pid));
  } catch (e) { console.warn('[db] 实例锁不可用：', e); }
}
acquireInstanceLock();
process.on('exit', () => {
  try { if (fs.readFileSync(LOCK_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ }
});

export const db = new Database(path.join(DATA_DIR, 'todo.db'));
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

// 迁移
db.exec(`CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
const migrationDir = path.join(__dirname, 'migrations');
const applied = new Set(
  (db.prepare('SELECT version FROM migrations').all() as { version: number }[]).map((r) => r.version),
);
for (const file of fs.readdirSync(migrationDir).filter((f) => f.endsWith('.sql')).sort()) {
  const version = Number(file.split('_')[0]);
  if (applied.has(version)) continue;
  const sql = fs.readFileSync(path.join(migrationDir, file), 'utf8');
  // 迁移与版本号写入同一事务，中途失败不会留下半套表
  db.transaction(() => {
    db.exec(sql);
    db.prepare('INSERT INTO migrations (version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());
  })();
  console.log(`[db] applied migration ${file}`);
}

export const DEFAULT_CONFIG: AppConfig = {
  id: 'default',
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
    events: { ASSIGNED: true, STATUS_CHANGED: true, COMMENT_ADDED: true, DUE_SOON: true, OVERDUE: true },
    remindBeforeDays: 1,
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
    { id: 'u-lin', name: '林晓', username: 'linxiao' },
    { id: 'u-chen', name: '小陈', username: 'xiaochen' },
  ]) insertDemoUser.run(u.id, u.name, 'member', u.username, hashPasswordSync(DEFAULT_PASSWORD), JSON.stringify(['p-shanyu']), now);
  db.prepare("UPDATE users SET project_ids=? WHERE id='u-admin'").run(JSON.stringify(['p-shanyu']));

  db.prepare('INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('p-shanyu', '山屿小住', 'SY', 25, 'u-admin', JSON.stringify(['u-admin', 'u-lin', 'u-chen']), now);
  db.prepare('INSERT INTO task_sets (id,project_id,name,created_at) VALUES (?,?,?,?)')
    .run('ts-web', 'p-shanyu', '官网改版', now);

  const tasks = [
    ['SY-15', '房型页补上早餐时间', 'TODO', 'u-chen', '2026-12-21', 1],
    ['SY-16', '房间照片按楼层排序', 'TODO', 'u-admin', '2026-12-18', 2],
    ['SY-17', '停车场地定位改到南门', 'IN_PROGRESS', 'u-lin', '2026-12-19', 3],
    ['SY-18', '节假日退订规则', 'IN_PROGRESS', 'u-chen', '2026-12-21', 4],
    ['SY-19', '英文站房型名称核对', 'TODO', 'u-admin', '2026-12-22', 5],
    ['SY-20', '补拍院子夜景', 'TODO', 'u-lin', '2026-12-23', 6],
    ['SY-21', '首营批次预订入口', 'DONE', 'u-chen', '2026-12-16', 7],
    ['SY-22', '上传新房型平面图', 'DONE', 'u-lin', '2026-12-15', 8],
    ['SY-23', '整理客房设施清单', 'DONE', 'u-admin', '2026-12-14', 9],
    ['SY-24', '手机端首页换图', 'IN_PROGRESS', 'u-lin', '2026-12-18', 10],
  ] as const;
  const insertTask = db.prepare(`
    INSERT INTO tasks (id,code,project_id,task_set_id,title,status,assignee_id,due_date,sort_order,
      created_by,created_at,updated_at,completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const [code, title, status, assignee, due, order] of tasks) {
    insertTask.run(
      `t-${code}`, code, 'p-shanyu', 'ts-web', title, status, assignee, due, order,
      'u-admin', now, now, status === 'DONE' ? now : null,
    );
  }

  const insertComment = db.prepare('INSERT INTO comments (id,task_id,author_id,content,created_at) VALUES (?,?,?,?,?)');
  const t1620 = new Date('2026-12-18T16:08:00').toISOString();
  const t1621 = new Date('2026-12-18T16:09:00').toISOString();
  insertComment.run('c-1', 't-SY-24', 'u-lin', '电脑上那张已经换好了，手机上还得裁一下。', t1620);
  insertComment.run('c-2', 't-SY-24', 'u-lin', '用窗边这张。老板说了，别把猫裁掉。', t1621);

  db.prepare(`INSERT INTO attachments (id,task_id,file_name,url,mime_type,size,uploaded_by,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    'a-1', 't-SY-24', '窗边.jpg', '/uploads/sample-window.svg', 'image/svg+xml', 0, 'u-lin', t1620,
  );

  db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('act-1', 't-SY-24', 'p-shanyu', 'u-lin', 'STATUS_CHANGED', JSON.stringify({ from: 'TODO', to: 'IN_PROGRESS' }), now);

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
