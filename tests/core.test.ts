import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { businessToday, businessDayStartIso, businessClock, portOf, BUSINESS_TZ } from '../server/env.ts';
import { parseDatePhrases, applyDatePhrase, shiftCalendarMonth, addCalendarDays } from '@shared/datePhrase';
import { DEFAULT_TASK_CREATE_DEFAULTS, resolveDefaultAssignee, resolveDefaultDueDate } from '@shared/taskDefaults';
import { normalizeTaskCreateDefaults, resolveTaskCreateDefaults, saveTaskCreateDefaults, validateTaskCreateDefaultsPatch } from '../server/taskDefaults.ts';
import { chinaDate, chinaClock, chinaDateOfIso, chinaDateTimeLabel, chinaDayStartMs, chinaDayEndMs,
  chinaHour, chinaMinuteOfDay, formatChinaDateLabel, formatChinaTime } from '@shared/timezone';
import { queryMyCalendar } from '../server/routes/home.ts';
import { validateEventInput, queryCalendarEvents } from '../server/routes/calendarEvents.ts';
import { resolveEventLink, eventLinksFor, validateEventLinks, linkedEvents, replaceEventLinks, pruneDanglingEventLinks, LINK_KINDS } from '../server/eventLinks.ts';
import { queryMyTasks } from '../server/routes/index.ts';
import { foldActivities } from '../server/eventFold.ts';
import { periodWindow, buildReport, saveReport, listReports } from '../server/reports.ts';
import { createNote, updateNote, listNotes, getNote, pinNote, deleteNote, listRevisions, restoreRevision, noteToTask, createNoteFromWeCom, notesByTask } from '../server/notes.ts';
import { validDate, validateTaskFields } from '../server/validation.ts';
import { getConfig, saveConfig, maskSecrets, publicConfigFor, validateConfig, mergeConfig, isValidAesKey, isValidClock,
  isAllowedAiEndpoint, DEFAULT_HOME_LAYOUT, HOME_MODULES, normalizeHomeLayout, validateHomeLayout } from '../server/config.ts';
import { validateSubtasksFormat, normalizeSubtasks, subtaskStats, sameSubtasks, parseRuleTitles, suggestSubtasksFromRules } from '@shared/subtasks';
import { actualDurationMinutes, formatDurationMinutes, isValidIsoTimestamp, plannedDurationMinutes, validateTaskTimeFields } from '@shared/taskTime';
import type { Subtask, Task, TaskStatus } from '@shared/types';
import { encryptWecomMessage, decryptWecomMessage, verifyWecomSignature, wecomSignature } from '../server/wecomCrypto.ts';
import { computeWorkbenchKeydata } from '../server/wecomWorkbench.ts';
import { buildWeComAppMessage, buildWeComWebhookMessage } from '../server/wecomMessages.ts';
import { makeCardEventKey, parseCardEventKey, handleTemplateCardEvent, buildTaskConfirmCard, sendAutoTaskCard } from '../server/wecomCard.ts';
import { sendPasswordResetCode, verifyPasswordResetCode, hashResetCode } from '../server/passwordCode.ts';
import { recommendTags, seedTagSystem } from '../server/tags.ts';
import { normalizeProjectPrefix, validateProjectPrefix, suggestProjectPrefixes, PROJECT_PREFIX_RE } from '../server/projectPrefix.ts';
import { db } from '../server/db.ts';
import { confirmStatusChange, needsStatusConfirm, nextStatusAction, statusConfirmText, statusLabel, DEFAULT_STATUS_OPTIONS } from '../web/src/components/StatusSwitcher.tsx';
import { layoutDayEvents, minuteLabel, dateLabel } from '../web/src/components/CalendarTimeline.tsx';
import { clampLimit, paged, safeJson, parsePaging, limitSql, HARD_LIMIT, MAX_LIMIT } from '../server/pagination.ts';
import { normalizeFeatures, DEFAULT_SYSTEM_FEATURES } from '../server/config.ts';
import { rebuildProjectMembers, visibleProjectIds } from '../server/visibility.ts';
import { addDays, nextRecurrenceDate } from '../server/recurrence.ts';
import { validClock, notificationPreferences, shouldNotify } from '../server/messageCenter.ts';
import { limited, recentAccessLogs } from '../server/hardening.ts';
import { publish, liveStats } from '../server/events.ts';
import { canViewTask, visibleTaskWhere, SENSITIVITIES } from '../server/visibility.ts';
import { encodeTaskCursor, decodeTaskCursor, taskCursorCondition, cursorResult } from '../server/pagination.ts';
import { userNameMap } from '../server/eventFold.ts';
import { invalidateReportCache } from '../server/reports.ts';
import { distributedLimited, distributedStatus } from '../server/distributed.ts';
import type { Request } from 'express';

test('业务时区自然日与去重起点一致', () => {
  const today = businessToday();
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  const start = businessDayStartIso();
  assert.match(start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  // 起点换算回业务时区应为当天 00:00
  assert.equal(businessToday(new Date(start)), today);
  assert.equal(BUSINESS_TZ, 'Asia/Shanghai');
  assert.equal(process.env.TZ, 'Asia/Shanghai');
});

test('全系统固定 UTC+8：跨日边界、时钟与格式化不随宿主时区偏移', () => {
  const edge = new Date('2026-12-31T16:00:00.000Z'); // 中国时区 2027-01-01 00:00
  assert.equal(chinaDate(edge), '2027-01-01');
  assert.equal(chinaClock(edge), '00:00');
  assert.equal(chinaHour(edge), 0);
  assert.equal(chinaMinuteOfDay(edge), 0);
  assert.equal(chinaDateOfIso('2026-12-31T15:59:59.000Z'), '2026-12-31');
  assert.equal(chinaDateOfIso('2026-12-31T16:00:00.000Z'), '2027-01-01');
  assert.equal(chinaDateTimeLabel('2026-12-31T16:00:00.000Z'), '2027-01-01 00:00');
  assert.equal(chinaDayStartMs('2027-01-01'), Date.parse('2026-12-31T16:00:00.000Z'));
  assert.equal(chinaDayEndMs('2026-12-31'), Date.parse('2026-12-31T15:59:59.999Z'));
  assert.match(formatChinaTime('2026-12-31T16:08:00.000Z', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }), /^(1\/1|1月1日) 00:08$/);
  assert.match(formatChinaDateLabel('2027-01-01'), /2027年1月1日.*星期五/);
});

test('端口严格校验十进制整数', () => {
  assert.equal(portOf('3083', 3001, 'PORT'), 3083);
  assert.throws(() => portOf('0x10', 3001, 'PORT'));
  assert.throws(() => portOf('1e3', 3001, 'PORT'));
  assert.throws(() => portOf('70000', 3001, 'PORT'));
});

test('日期与任务字段校验', () => {
  assert.equal(validDate('2026-12-23'), true);
  assert.equal(validDate('2026-02-30'), false);
  assert.equal(validDate('2026/12/23'), false);
  const config = getConfig();
  assert.equal(validateTaskFields({ title: '任务', status: 'TODO', dueDate: '2026-12-30' }, config), null);
  assert.ok(validateTaskFields({ title: '  ' }, config));
  assert.ok(validateTaskFields({ title: 'x'.repeat(201) }, config));
  assert.ok(validateTaskFields({ title: '任务', status: 'BOGUS' }, config));
  assert.ok(validateTaskFields({ title: '任务', priority: 'SUPER' }, config));
  assert.ok(validateTaskFields({ title: '任务', dueDate: '2026-02-30' }, config));
  assert.ok(validateTaskFields({ title: '任务', assigneeId: 'u-not-exist' }, config));
  assert.ok(validateTaskFields({ title: '任务', tags: 'bad' }, config));
  assert.equal(validateTaskFields({ status: 'INVALID' }, config, { partial: true }) !== null, true);
});

test('配置校验、脱敏与深合并防护', () => {
  const config = getConfig();
  assert.equal(validateConfig(config), null);
  const withSecret = structuredClone(config);
  withSecret.notification.wecomSecret = 'real-secret';
  withSecret.notification.groupRobotWebhook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc';
  const masked = maskSecrets(withSecret);
  assert.equal(masked.notification.wecomSecret, '******');
  assert.equal(masked.notification.groupRobotWebhook, '******');
  assert.equal(withSecret.notification.wecomSecret, 'real-secret'); // 不修改原对象
  const forMember = publicConfigFor(withSecret, false);
  assert.equal(forMember.notification.wecomSecret, '');
  assert.equal(forMember.notification.groupRobotWebhook, '');
  assert.equal(forMember.notification.wecomCorpId, '');

  const bad = structuredClone(config);
  bad.notification.groupRobotWebhook = 'https://evil.example.com/hook';
  assert.ok(validateConfig(bad));
  bad.notification.groupRobotWebhook = '';
  bad.task.priority.rules = [{ id: 'r', field: 'priority', keyword: '紧急' as unknown as string[], value: 'HIGH', enabled: true }];
  assert.ok(validateConfig(bad));

  const merged = mergeConfig(config, JSON.parse('{"__proto__":{"polluted":true},"brand":{"name":"测试"}}'));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(merged.brand.name, '测试');

  const withCallback = structuredClone(config);
  withCallback.notification.wecomCallbackToken = 'my-token';
  withCallback.notification.wecomCallbackAesKey = 'A'.repeat(43);
  assert.equal(validateConfig(withCallback), null);
  assert.equal(maskSecrets(withCallback).notification.wecomCallbackToken, '******');
  assert.equal(maskSecrets(withCallback).notification.wecomCallbackAesKey, '******');
  assert.equal(publicConfigFor(withCallback, false).notification.wecomCallbackToken, '');
  withCallback.notification.wecomCallbackAesKey = 'too-short';
  assert.ok(validateConfig(withCallback));
});

test('工作台布局白名单归一化与严格校验', () => {
  assert.ok(HOME_MODULES.includes('schedule'));
  assert.equal(DEFAULT_HOME_LAYOUT.modules.includes('schedule'), false); // 本周排期默认不启用
  assert.equal(validateHomeLayout({ modules: ['metrics', 'attention', 'schedule'], metrics: ['mine'], dueSoonDays: 5 }), null);
  assert.equal(validateHomeLayout({ modules: ['metrics', 'attention'], metrics: ['mine'], dueSoonDays: 5 }), null);
  assert.ok(validateHomeLayout({ modules: ['metrics', 'evil'] }));
  assert.ok(validateHomeLayout({ metrics: [] }));
  assert.ok(validateHomeLayout({ attentionLimit: 99 }));
  assert.ok(validateHomeLayout({ showActions: 'yes' }));

  const normalized = normalizeHomeLayout({
    modules: ['recent', 'metrics', 'recent', '<script>'],
    metrics: ['unread', 'mine', 'bad'],
    attentionLimit: 999,
    dueSoonDays: 6,
    showActions: false,
  });
  assert.deepEqual(normalized.modules, ['recent', 'metrics']);
  assert.deepEqual(normalized.metrics, ['unread', 'mine']);
  assert.equal(normalized.attentionLimit, DEFAULT_HOME_LAYOUT.attentionLimit);
  assert.equal(normalized.dueSoonDays, 6);
  assert.equal(normalized.showActions, false);
  assert.deepEqual(normalizeHomeLayout(null), DEFAULT_HOME_LAYOUT);

  const withHome = structuredClone(getConfig());
  withHome.home = { ...DEFAULT_HOME_LAYOUT, modules: ['attention'] };
  assert.equal(validateConfig(withHome), null);
  withHome.home = { ...DEFAULT_HOME_LAYOUT, modules: ['evil'] as never };
  assert.ok(validateConfig(withHome));
});

test('企微 API 接收消息加解密与签名校验', () => {
  const aesKey = 'A'.repeat(42) + 'B'; // 43 位合法 Base64，解码 32 字节
  assert.equal(isValidAesKey(aesKey), true);
  assert.equal(isValidAesKey('short'), false);
  const corpId = 'ww-test-corp';
  const plain = '<xml><ToUserName><![CDATA[ww-test-corp]]></ToUserName><Content><![CDATA[你好]]></Content></xml>';
  const encrypted = encryptWecomMessage(aesKey, plain, corpId);
  assert.equal(decryptWecomMessage(aesKey, encrypted, corpId), plain);
  assert.throws(() => decryptWecomMessage(aesKey, encrypted, 'ww-other-corp'));
  const sig = wecomSignature('token', '1700000000', 'nonce', encrypted);
  assert.equal(verifyWecomSignature('token', '1700000000', 'nonce', encrypted, sig), true);
  assert.equal(verifyWecomSignature('token', '1700000000', 'nonce', encrypted, '0'.repeat(40)), false);
  assert.equal(verifyWecomSignature('token', '9999999999', 'nonce', encrypted, sig), false);
});

test('企微工作台关键数据配置校验与按用户可见性统计', () => {
  const cfg = getConfig();
  assert.equal(validateConfig(cfg), null);
  assert.equal(computeWorkbenchKeydata({ id: 'u-admin', name: '管理员', role: 'admin' }).items.length, 4);

  const bad = structuredClone(cfg);
  bad.notification.wecomWorkbenchItems = [
    { key: 'A', metric: 'mine' }, { key: 'B', metric: 'mine' },
  ];
  assert.ok(validateConfig(bad));
  bad.notification.wecomWorkbenchItems = Array.from({ length: 5 }, (_, i) => ({ key: `K${i}`, metric: 'mine' as const }));
  assert.ok(validateConfig(bad));

  // 插入一条属于管理员的未完成任务，验证关键数据型计数与可见性隔离
  const ts = new Date().toISOString();
  db.prepare('DELETE FROM tasks WHERE id=?').run('t-wb');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-wb');
  db.prepare('DELETE FROM users WHERE id=?').run('u-wb');
  db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run('u-wb', '工作台成员', 'wb', 'member', null, '[]', ts);
  db.prepare(`INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('p-wb', '私密项目', 'WB', 1, 'u-admin', '["u-admin"]', 'private', 'ACTIVE', ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('t-wb', 'WB-1', 'p-wb', '管理员的任务', 'TODO', 'u-admin', 0, 'u-admin', ts, ts);
  const asAdmin = computeWorkbenchKeydata({ id: 'u-admin', name: '管理员', role: 'admin' });
  const asMember = computeWorkbenchKeydata({ id: 'u-wb', name: '工作台成员', role: 'member' });
  assert.equal(asAdmin.items[0].data, '1');
  assert.equal(asMember.items[0].data, '0');
  db.prepare('DELETE FROM tasks WHERE id=?').run('t-wb');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-wb');
  db.prepare('DELETE FROM users WHERE id=?').run('u-wb');
});

test('企微验证码改密：哈希存储、一次性校验与限流', async () => {
  assert.equal(hashResetCode('u-1', '123456'), hashResetCode('u-1', '123456'));
  assert.notEqual(hashResetCode('u-1', '123456'), hashResetCode('u-2', '123456'));
  const ts = new Date().toISOString();
  db.prepare('DELETE FROM password_reset_codes WHERE user_id=?').run('u-code');
  db.prepare('DELETE FROM users WHERE id=?').run('u-code');
  db.prepare('INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at,wecom_user_id) VALUES (?,?,?,?,?,?,?,?)')
    .run('u-code', '验证码用户', 'code_user', 'member', null, '[]', ts, 'ww-code-user');

  const unbound = await sendPasswordResetCode('u-admin', async () => ({ ok: true }));
  assert.equal(unbound.ok, false);

  let sentCode = '';
  const r1 = await sendPasswordResetCode('u-code', async (_wecomUserId, code) => { sentCode = code; return { ok: true }; });
  assert.equal(r1.ok, true);
  assert.match(sentCode, /^\d{6}$/);
  const stored = db.prepare('SELECT code_hash FROM password_reset_codes WHERE user_id=?').get('u-code') as { code_hash: string };
  assert.equal(stored.code_hash, hashResetCode('u-code', sentCode));
  assert.equal(stored.code_hash.includes(sentCode), false); // 明文不入库

  const r2 = await sendPasswordResetCode('u-code', async () => ({ ok: true }));
  assert.equal(r2.ok, false); // 60 秒冷却
  assert.equal(verifyPasswordResetCode('u-code', '000000').ok, false);
  assert.equal(verifyPasswordResetCode('u-code', sentCode).ok, true);
  assert.equal(verifyPasswordResetCode('u-code', sentCode).ok, false); // 一次性

  db.prepare('DELETE FROM password_reset_codes WHERE user_id=?').run('u-code');
  db.prepare('DELETE FROM users WHERE id=?').run('u-code');
});

test('创建任务按标题自动推荐标签', () => {
  seedTagSystem();
  assert.equal(recommendTags('').length, 0);
  const bug = recommendTags('修复首页弹窗样式 Bug').map((t) => t.name);
  assert.ok(bug.includes('Bug修复'));
  assert.ok(bug.includes('前端'));
  const ops = recommendTags('部署上线并备份数据库', '', 6).map((t) => t.name);
  assert.ok(ops.includes('运维'));
  assert.ok(recommendTags('完成季度复盘总结').map((t) => t.name).includes('复盘'));
  assert.ok(recommendTags('某不相关标题xyz123').length <= 6);
});

test('项目编号前缀格式校验、原子查重与名称建议', () => {
  assert.equal(normalizeProjectPrefix(' q3-a '), 'Q3-A');
  assert.equal(validateProjectPrefix('sy'), null);
  assert.equal(validateProjectPrefix('Q3_A-1'), null);
  assert.ok(validateProjectPrefix(''));
  assert.ok(validateProjectPrefix('1ABC'));
  assert.ok(validateProjectPrefix('A B'));
  assert.ok(validateProjectPrefix('../'));
  assert.ok(validateProjectPrefix('ABCDEFGHIJKLM')); // 13 位超限

  const ts = new Date().toISOString();
  db.prepare('DELETE FROM projects WHERE id=?').run('p-prefix-test');
  db.prepare('INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('p-prefix-test', 'Q3 Audit', 'Q3A', 1, 'u-admin', '["u-admin"]', ts);
  const suggestions = suggestProjectPrefixes('Q3 Audit');
  assert.equal(suggestions.includes('Q3A'), false); // 已占用自动排除
  assert.ok(suggestions.length > 0);
  assert.ok(suggestions.every((s) => PROJECT_PREFIX_RE.test(s)));
  db.prepare('DELETE FROM projects WHERE id=?').run('p-prefix-test');
});

test('今日到期提醒时点：业务时区时刻与配置校验', () => {
  const cfg = getConfig();
  assert.equal(cfg.notification.dueTodayRemindTime, '09:00');
  assert.match(businessClock(), /^([01]\d|2[0-3]):[0-5]\d$/);
  assert.equal(isValidClock('00:00'), true);
  assert.equal(isValidClock('14:30'), true);
  assert.equal(isValidClock('24:00'), false);
  assert.equal(isValidClock('9:00'), false);
  const bad = structuredClone(cfg);
  bad.notification.dueTodayRemindTime = '25:00';
  assert.ok(validateConfig(bad));
  bad.notification.dueTodayRemindTime = '14:00';
  assert.equal(validateConfig(bad), null);
});

test('标题日期短语解析、重叠消解与点击清除文字', () => {
  const today = '2026-12-24'; // 周四
  const expectFirst = (title: string, date: string) => {
    const list = parseDatePhrases(title, today);
    assert.equal(list[0]?.date, date, `${title} 应解析为 ${date}`);
    return list;
  };
  expectFirst('今天交周报', '2026-12-24');
  expectFirst('明天评审', '2026-12-25');
  expectFirst('后天上线', '2026-12-26');
  expectFirst('大后天复盘', '2026-12-27');
  expectFirst('下周六团建', '2027-01-02');
  expectFirst('3天后交稿', '2026-12-27');
  expectFirst('12月26日聚餐', '2026-12-26');
  expectFirst('12/28 提交', '2026-12-28');
  assert.equal(parseDatePhrases('2月30日无效', today).length, 0); // 非法日期不产生短语

  const nextWeek = parseDatePhrases('下周安排评审', today);
  assert.equal(nextWeek.length, 2);
  assert.deepEqual(nextWeek.map((p) => p.date), ['2026-12-28', '2027-01-01']);
  assert.ok(nextWeek.every((p) => p.ambiguous));

  const fewDays = parseDatePhrases('几天后回访', today);
  assert.equal(fewDays.length, 3);
  assert.ok(fewDays.every((p) => p.ambiguous));

  const phrase = parseDatePhrases('明天下午评审首页', today)[0];
  assert.deepEqual(applyDatePhrase('明天下午评审首页', phrase), { title: '下午评审首页', dueDate: '2026-12-25' });
  assert.deepEqual(applyDatePhrase('评审（12月26日）', parseDatePhrases('评审（12月26日）', today)[0]),
    { title: '评审', dueDate: '2026-12-26' });
  assert.equal(applyDatePhrase('明天', parseDatePhrases('明天', today)[0]), null); // 清空标题时拒绝
  assert.equal(addCalendarDays('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftCalendarMonth('2026-01-31', 1), '2026-02-28');
  assert.equal(shiftCalendarMonth('2026-12-15', -1), '2026-11-15');
});

test('我的日历聚合：跨项目可见性与个人空间隔离、日期范围过滤', () => {
  const ts = new Date().toISOString();
  for (const id of ['t-cal-a', 't-cal-b', 'p-cal-a', 'p-cal-b', 'u-cal-a', 'u-cal-b', 'pt-cal-a', 'pt-cal-b']) {
    if (id.startsWith('t-')) {
      db.prepare('DELETE FROM tasks WHERE id=?').run(id);
      db.prepare('DELETE FROM activities WHERE task_id=?').run(id);
      db.prepare('DELETE FROM inbox WHERE task_id=?').run(id);
    } else if (id.startsWith('p-')) db.prepare('DELETE FROM projects WHERE id=?').run(id);
    else if (id.startsWith('u-')) db.prepare('DELETE FROM users WHERE id=?').run(id);
    else db.prepare('DELETE FROM personal_tasks WHERE id=?').run(id);
  }
  db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run('u-cal-a', '日历甲', 'cal_a', 'member', null, '[]', ts);
  db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run('u-cal-b', '日历乙', 'cal_b', 'member', null, '[]', ts);
  db.prepare(`INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('p-cal-a', '甲公开项目', 'CA', 1, 'u-cal-a', '["u-cal-a"]', 'public', 'ACTIVE', ts);
  db.prepare(`INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('p-cal-b', '乙私密项目', 'CB', 1, 'u-cal-b', '["u-cal-b"]', 'private', 'ACTIVE', ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,due_date,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('t-cal-a', 'CA-1', 'p-cal-a', '甲的任务', 'TODO', 'u-cal-a', '2026-12-28', 0, 'u-cal-a', ts, ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,due_date,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('t-cal-b', 'CB-1', 'p-cal-b', '乙私密任务', 'TODO', 'u-cal-a', '2026-12-28', 0, 'u-cal-b', ts, ts);
  db.prepare(`INSERT INTO personal_tasks (id,user_id,title,status,due_date,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run('pt-cal-a', 'u-cal-a', '甲个人任务', 'TODO', '2026-12-29', 0, ts, ts);
  db.prepare(`INSERT INTO personal_tasks (id,user_id,title,status,due_date,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run('pt-cal-b', 'u-cal-b', '乙个人任务', 'TODO', '2026-12-29', 0, ts, ts);

  const userA = { id: 'u-cal-a', name: '日历甲', role: 'member' as const };
  const all = queryMyCalendar(userA, '2026-12-01', '2026-12-31');
  assert.deepEqual(all.map((t) => t.id).sort(), ['pt-cal-a', 't-cal-a']);
  assert.equal(all.find((t) => t.source === 'personal')?.projectName, '个人空间');
  assert.deepEqual(queryMyCalendar(userA, '2026-12-28', '2026-12-28').map((t) => t.id), ['t-cal-a']);
  assert.equal(queryMyCalendar(userA, '2027-01-01', '2027-01-31').length, 0);

  for (const id of ['t-cal-a', 't-cal-b']) {
    db.prepare('DELETE FROM activities WHERE task_id=?').run(id);
    db.prepare('DELETE FROM inbox WHERE task_id=?').run(id);
    db.prepare('DELETE FROM tasks WHERE id=?').run(id);
  }
  db.prepare('DELETE FROM projects WHERE id IN (?,?)').run('p-cal-a', 'p-cal-b');
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run('u-cal-a', 'u-cal-b');
  db.prepare('DELETE FROM personal_tasks WHERE id IN (?,?)').run('pt-cal-a', 'pt-cal-b');
});

test('时间轴：分钟格式、日期文案与重叠日程分列', () => {
  assert.equal(minuteLabel(750), '12:30');
  assert.equal(minuteLabel(1440), '24:00');
  assert.equal(dateLabel('2026-12-16'), '12月16日 星期三');
  const ev = (id: string, startMinute: number, endMinute: number) =>
    ({ id, title: id, startMinute, endMinute } as unknown as import('@shared/types').CalendarEvent);
  const solo = layoutDayEvents([ev('a', 540, 600), ev('b', 660, 720)]);
  assert.deepEqual(solo.map((x) => [x.event.id, x.col, x.cols]), [['a', 0, 1], ['b', 0, 1]]);
  const overlap = layoutDayEvents([ev('a', 540, 600), ev('b', 570, 630), ev('c', 600, 660)]);
  assert.deepEqual(overlap.map((x) => [x.event.id, x.col, x.cols]), [['a', 0, 2], ['b', 1, 2], ['c', 0, 2]]);
  const three = layoutDayEvents([ev('a', 540, 660), ev('b', 540, 600), ev('c', 570, 630)]);
  assert.equal(Math.max(...three.map((x) => x.cols)), 3);
  assert.equal(new Set(three.map((x) => x.col)).size, 3);
  assert.deepEqual(layoutDayEvents([]), []);
});

test('日程事件：字段校验、参与人可见性与回复状态', () => {
  const ts = new Date().toISOString();
  for (const id of ['u-ce-a', 'u-ce-b', 'u-ce-c']) {
    db.prepare('DELETE FROM calendar_event_attendees WHERE user_id=?').run(id);
    db.prepare('DELETE FROM users WHERE id=?').run(id);
  }
  db.prepare('DELETE FROM calendar_events WHERE id IN (?,?)').run('ce-1', 'ce-2');
  for (const id of ['u-ce-a', 'u-ce-b', 'u-ce-c']) {
    db.prepare('INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, `日程用户${id.slice(-1)}`, id, 'member', null, '[]', ts);
  }
  const base = { title: '简单拉齐', date: '2026-12-16', startMinute: 750, endMinute: 780, attendeeIds: ['u-ce-b'] };
  assert.equal(validateEventInput(base), null);
  assert.ok(validateEventInput({ ...base, title: '  ' }));
  assert.ok(validateEventInput({ ...base, date: '2026-02-30' }));
  assert.ok(validateEventInput({ ...base, startMinute: 800 }));
  assert.ok(validateEventInput({ ...base, endMinute: 1441 }));
  assert.ok(validateEventInput({ ...base, color: 'rainbow' }));
  assert.ok(validateEventInput({ ...base, attendeeIds: ['u-not-exist'] }));
  assert.equal(validateEventInput({ title: '临时' }, { partial: true }), null);
  assert.ok(validateEventInput({ startMinute: 'abc' }, { partial: true }));

  const insert = `INSERT INTO calendar_events
    (id,title,description,date,start_minute,end_minute,location,color,organizer_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`;
  db.prepare(insert).run('ce-1', '简单拉齐', '', '2026-12-16', 750, 780, '会议室 3', 'purple', 'u-ce-a', ts, ts);
  db.prepare(insert).run('ce-2', '私密沟通', '', '2026-12-17', 600, 660, '', 'blue', 'u-ce-c', ts, ts);
  db.prepare('INSERT INTO calendar_event_attendees (event_id,user_id,response,responded_at) VALUES (?,?,?,?)')
    .run('ce-1', 'u-ce-a', 'accepted', ts);
  db.prepare('INSERT INTO calendar_event_attendees (event_id,user_id,response,responded_at) VALUES (?,?,?,?)')
    .run('ce-1', 'u-ce-b', 'pending', null);
  db.prepare('INSERT INTO calendar_event_attendees (event_id,user_id,response,responded_at) VALUES (?,?,?,?)')
    .run('ce-2', 'u-ce-c', 'accepted', ts);

  const mine = queryCalendarEvents('u-ce-b', '2026-12-01', '2026-12-31');
  assert.deepEqual(mine.map((e) => e.id), ['ce-1']);
  assert.equal(mine[0].myResponse, 'pending');
  assert.equal(mine[0].canManage, false);
  assert.equal(mine[0].organizerName, '日程用户a');
  assert.deepEqual(mine[0].attendees.map((a) => a.response), ['accepted', 'pending']);
  const organizer = queryCalendarEvents('u-ce-a', '2026-12-16', '2026-12-16');
  assert.equal(organizer[0].myResponse, 'accepted');
  assert.equal(organizer[0].canManage, true);
  assert.deepEqual(queryCalendarEvents('u-ce-b', '2026-12-17', '2026-12-31'), []);
  assert.deepEqual(queryCalendarEvents('u-ce-a', '2027-01-01', '2027-01-31'), []);

  db.prepare('DELETE FROM calendar_events WHERE id IN (?,?)').run('ce-1', 'ce-2');
  for (const id of ['u-ce-a', 'u-ce-b', 'u-ce-c']) db.prepare('DELETE FROM users WHERE id=?').run(id);
});

test('日程关联：按查看者权限解析、越权拦截、反查与失效清理', () => {
  const ts = new Date().toISOString();
  const linkDay = businessToday();
  const E = 'ce-link-1', T = 't-link-a', N = 'n-link-a', C = 'conv-link-a';
  // 先清理上次中断留下的依赖行，避免外键约束让用例不可重复执行
  db.prepare('DELETE FROM calendar_event_links WHERE event_id=?').run(E);
  db.prepare('DELETE FROM calendar_event_attendees WHERE event_id=?').run(E);
  db.prepare('DELETE FROM calendar_events WHERE id=?').run(E);
  db.prepare('DELETE FROM notes WHERE id=?').run(N);
  db.prepare('DELETE FROM tasks WHERE id=?').run(T);
  db.prepare('DELETE FROM projects WHERE id=?').run('p-link-a');
  db.prepare('DELETE FROM conversations WHERE id=?').run(C);
  for (const id of ['u-link-a', 'u-link-b', 'u-link-c']) db.prepare('DELETE FROM users WHERE id=?').run(id);
  for (const id of ['u-link-a', 'u-link-b', 'u-link-c']) {
    db.prepare('INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, `关联用户${id.slice(-1)}`, id, 'member', null, '[]', ts);
  }
  db.prepare('INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('p-link-a', '关联项目', 'LK', 1, 'u-link-a', '["u-link-a","u-link-b"]', 'public', 'ACTIVE', ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,due_date,sort_order,created_by,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(T, 'LK-1', 'p-link-a', '关联任务', 'TODO', 'u-link-b', linkDay, 0, 'u-link-a', ts, ts);
  db.prepare('INSERT INTO notes (id,author_id,project_id,title,content,pinned,created_at,updated_at) VALUES (?,?,?,?,?,0,?,?)')
    .run(N, 'u-link-a', null, '组织者的私密笔记', '仅自己可见', ts, ts);
  db.prepare('INSERT INTO conversations (id,type,name,member_ids,created_by,created_at,last_message_at) VALUES (?,?,?,?,?,?,?)')
    .run(C, 'GROUP', '讨论群', JSON.stringify(['u-link-a', 'u-link-b']), 'u-link-a', ts, ts);
  db.prepare(`INSERT INTO calendar_events (id,title,description,date,start_minute,end_minute,location,color,organizer_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(E, '带关联的日程', '', linkDay, 600, 660, '', 'blue', 'u-link-a', ts, ts);
  for (const id of ['u-link-a', 'u-link-b']) {
    db.prepare('INSERT INTO calendar_event_attendees (event_id,user_id,response,responded_at) VALUES (?,?,?,?)')
      .run(E, id, 'accepted', ts);
  }
  replaceEventLinks('u-link-a', E, [
    { kind: 'task', refId: T }, { kind: 'note', refId: N }, { kind: 'conversation', refId: C },
  ]);

  assert.deepEqual([...LINK_KINDS], ['task', 'note', 'conversation']);
  assert.equal(resolveEventLink('u-link-a', 'note', N).status, 'ok');
  assert.equal(resolveEventLink('u-link-b', 'note', N).status, 'hidden'); // 个人笔记严格按作者隔离
  assert.equal(resolveEventLink('u-link-a', 'task', 't-not-exist').status, 'missing');
  assert.equal(resolveEventLink('u-link-c', 'conversation', C).status, 'hidden'); // 非会话成员
  const statuses = eventLinksFor('u-link-b', E).map((l) => `${l.kind}:${l.status}`).sort();
  assert.deepEqual(statuses, ['conversation:ok', 'note:hidden', 'task:ok']);
  assert.equal(eventLinksFor('u-link-b', E).find((l) => l.kind === 'note')?.title, '无权查看');
  assert.equal(eventLinksFor('u-link-b', E).find((l) => l.kind === 'note')?.url, '');

  assert.ok(validateEventLinks('u-link-a', [{ kind: 'bogus', refId: T }]).error);
  assert.ok(validateEventLinks('u-link-a', [{ kind: 'task', refId: 't-not-exist' }]).error);
  assert.ok(validateEventLinks('u-link-a', [{ kind: 'note', refId: N }]).error === null);
  assert.ok(validateEventLinks('u-link-b', [{ kind: 'note', refId: N }]).error); // 借关联探测他人笔记
  assert.ok(validateEventLinks('u-link-a', Array.from({ length: 21 }, () => ({ kind: 'note', refId: N }))).error);

  assert.deepEqual(linkedEvents('u-link-a', 'task', T).map((e) => e.id), [E]);
  assert.deepEqual(linkedEvents('u-link-b', 'note', N), []); // 目标无权，反查为空
  assert.deepEqual(linkedEvents('u-link-c', 'task', T), []); // 未受邀，反查为空
  assert.deepEqual(queryCalendarEvents('u-link-b', linkDay, linkDay)[0].links.length, 3);

  // 企微确认卡片附带关联日程提示与直达按钮
  const cfg = getConfig();
  const taskRow = db.prepare('SELECT * FROM tasks WHERE id=?').get(T) as Record<string, unknown>;
  const card = buildTaskConfirmCard(cfg, taskRow, 'ww-link-user');
  assert.match(String(card.sub_title_text), /关联日程/);
  assert.equal((card.button_list as unknown[]).length, 3);

  // 目标删除后由清理任务摘掉失效链接
  db.prepare('DELETE FROM conversations WHERE id=?').run(C);
  assert.equal(pruneDanglingEventLinks(), 1);
  assert.equal(eventLinksFor('u-link-a', E).find((l) => l.kind === 'conversation')?.status, undefined);
  assert.equal(eventLinksFor('u-link-a', E).length, 2);

  db.prepare('DELETE FROM calendar_events WHERE id=?').run(E);
  db.prepare('DELETE FROM notes WHERE id=?').run(N);
  db.prepare('DELETE FROM tasks WHERE id=?').run(T);
  db.prepare('DELETE FROM projects WHERE id=?').run('p-link-a');
  for (const id of ['u-link-a', 'u-link-b', 'u-link-c']) db.prepare('DELETE FROM users WHERE id=?').run(id);
});

test('事件折叠：同任务同日连续状态变更合并为一条事件', () => {
  const ts = '2026-12-24T02:00:00.000Z';
  const acts = [
    { task_id: 't-fold', type: 'TASK_CREATED', actor_id: 'u-admin', payload: JSON.stringify({ code: 'F-1', title: '折叠测试' }), created_at: ts, rowid: 1 },
    { task_id: 't-fold', type: 'STATUS_CHANGED', actor_id: 'u-admin', payload: JSON.stringify({ from: 'TODO', to: 'IN_PROGRESS' }), created_at: ts, rowid: 2 },
    { task_id: 't-fold', type: 'STATUS_CHANGED', actor_id: 'u-admin', payload: JSON.stringify({ from: 'IN_PROGRESS', to: 'DONE' }), created_at: ts, rowid: 3 },
    { task_id: 't-fold', type: 'COMMENT_ADDED', actor_id: 'u-admin', payload: JSON.stringify({ content: '已验收' }), created_at: ts, rowid: 4 },
  ];
  const folded = foldActivities(acts as never[]);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].count, 3);
  assert.equal(folded[0].to, '已完成');
  assert.equal(folded[1].action, '留言：已验收');
});

test('日/周/月报窗口、聚合与归档幂等', () => {
  const cfg = getConfig();
  assert.equal(cfg.notification.reportDailyEnabled, true);
  assert.equal(cfg.notification.reportWeeklyEnabled, false);
  assert.equal(cfg.notification.reportMonthlyEnabled, false);
  const bad = structuredClone(cfg);
  bad.notification.reportWeeklyEnabled = 'yes' as never;
  assert.ok(validateConfig(bad));

  const at = new Date('2026-12-24T03:00:00.000Z'); // 业务时区 2026-12-24 11:00 周四
  const d = periodWindow('day', at);
  assert.equal(d.key, '2026-12-24');
  assert.equal(d.from, '2026-12-24');
  assert.equal(d.toExclusive, '2026-12-25');
  const w = periodWindow('week', at);
  assert.equal(w.from, '2026-12-21'); // 周一起始
  assert.equal(w.toExclusive, '2026-12-28');
  assert.equal(w.prevFrom, '2026-12-14');
  const m = periodWindow('month', at);
  assert.equal(m.key, '2026-12');
  assert.equal(m.toExclusive, '2027-01-01');

  const admin = { id: 'u-admin', name: '管理员', role: 'admin' as const };
  const report = buildReport('day', admin, 'all', at);
  assert.equal(report.periodType, 'day');
  assert.equal(report.periodKey, '2026-12-24');
  assert.equal(report.overview.created, report.overview.created);
  assert.ok(Array.isArray(report.byProject) && Array.isArray(report.risks));
  const saved = saveReport(report, 'u-admin');
  const savedAgain = saveReport({ ...report, generatedAt: new Date().toISOString() }, 'u-admin');
  assert.equal(saved.id, savedAgain.id); // 同周期 UPSERT
  assert.ok(listReports(100, 'day').some((r) => r.id === saved.id));
  db.prepare('DELETE FROM reports WHERE id=?').run(saved.id);
});

test('我的任务聚合：与工作台指标同口径且按可见性过滤', () => {
  const ts = new Date().toISOString();
  db.prepare('DELETE FROM personal_tasks WHERE user_id=?').run('u-mytask');
  db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run('t-mytask-open', 't-mytask-overdue');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-mytask');
  db.prepare('DELETE FROM users WHERE id=?').run('u-mytask');
  db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run('u-mytask', '我的任务用户', 'mytask', 'member', null, '[]', ts);
  db.prepare(`INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('p-mytask', '我的任务项目', 'MT', 1, 'u-mytask', '["u-mytask"]', 'private', 'ACTIVE', ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,due_date,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('t-mytask-open', 'MT-1', 'p-mytask', '未完成', 'TODO', 'u-mytask', '2026-12-28', 0, 'u-mytask', ts, ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,due_date,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('t-mytask-overdue', 'MT-2', 'p-mytask', '逾期', 'TODO', 'u-mytask', '2020-01-01', 1, 'u-mytask', ts, ts);
  db.prepare(`INSERT INTO personal_tasks (id,user_id,title,status,due_date,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run('pt-mytask', 'u-mytask', '个人待办', 'TODO', '2026-12-26', 0, ts, ts);

  const user = { id: 'u-mytask', name: '我的任务用户', role: 'member' as const };
  const r = queryMyTasks(user, 'open', 3, new Date('2026-12-25T03:00:00.000Z'));
  assert.equal(r.today, '2026-12-25');
  assert.equal(r.inSoon, '2026-12-28');
  assert.equal(r.counts.open, 3);
  assert.equal(r.counts.overdue, 1);
  assert.equal(r.counts.dueSoon, 2); // 12-26 个人 + 12-28 项目
  assert.equal(r.items.length, 3);
  assert.equal(r.items.filter((x) => x.source === 'personal').length, 1);
  assert.equal(queryMyTasks(user, 'overdue', 3, new Date('2026-12-25T03:00:00.000Z')).items.length, 1);
  assert.equal(queryMyTasks({ id: 'u-admin', name: '管理员', role: 'admin' }, 'open', 3, new Date('2026-12-25T03:00:00.000Z')).items.length, 0);

  db.prepare('DELETE FROM personal_tasks WHERE id=?').run('pt-mytask');
  db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run('t-mytask-open', 't-mytask-overdue');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-mytask');
  db.prepare('DELETE FROM users WHERE id=?').run('u-mytask');
});

test('笔记：个人隔离、项目可见性、版本恢复、任务关联与转任务', () => {
  const ts = new Date().toISOString();
  db.prepare('DELETE FROM notes WHERE author_id IN (?,?)').run('u-note-a', 'u-note-b');
  db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run('t-note-pub', 't-note-priv');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-note');
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run('u-note-a', 'u-note-b');
  db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at,wecom_user_id) VALUES (?,?,?,?,?,?,?,?)`)
    .run('u-note-a', '笔记甲', 'note_a', 'member', null, '[]', ts, 'ww-note-a');
  db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at,wecom_user_id) VALUES (?,?,?,?,?,?,?,?)`)
    .run('u-note-b', '笔记乙', 'note_b', 'member', null, '[]', ts, 'ww-note-b');
  db.prepare(`INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('p-note', '笔记公开项目', 'NT', 1, 'u-note-a', '["u-note-a"]', 'public', 'ACTIVE', ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('t-note-pub', 'NT-1', 'p-note', '公开任务', 'TODO', 0, 'u-note-a', ts, ts);

  const a = { id: 'u-note-a', name: '笔记甲', role: 'member' as const };
  const b = { id: 'u-note-b', name: '笔记乙', role: 'member' as const };
  const personal = createNote(a, { title: '我的私密笔记', content: 'v1' });
  assert.equal(getNote(b, personal.id), null); // 个人笔记严格隔离
  assert.equal(listNotes(b, { scope: 'personal' }).some((n) => n.id === personal.id), false);
  assert.equal(listNotes(a, { scope: 'personal' }).some((n) => n.id === personal.id), true);
  assert.equal(pinNote(b, personal.id, true), null);
  assert.equal(pinNote(a, personal.id, true)?.pinned, true);

  const edited = updateNote(a, personal.id, { content: 'v2' })!;
  assert.equal(edited.content, 'v2');
  const revs = listRevisions(a, personal.id);
  assert.ok(revs.length >= 1);
  assert.equal(restoreRevision(a, personal.id, revs[0].id)?.content, 'v1');

  const shared = createNote(a, { title: '项目笔记', content: '纪要', projectId: 'p-note', taskIds: ['t-note-pub'] });
  assert.equal(getNote(b, shared.id)?.title, '项目笔记'); // 公开项目可见
  assert.equal(notesByTask(b, 't-note-pub').some((n) => n.id === shared.id), true);
  assert.equal(notesByTask(b, 't-note-priv').length, 0); // 不存在的私密任务不可关联
  assert.throws(() => updateNote(b, shared.id, { content: '篡改' }), /无权编辑/);

  const converted = noteToTask(a, personal.id);
  assert.equal(converted.source, 'personal');
  assert.equal(converted.title, '我的私密笔记');
  const quick = createNoteFromWeCom('ww-note-a', '笔记 企微速记内容');
  assert.equal(quick?.content, '笔记 企微速记内容');
  assert.equal(createNoteFromWeCom('ww-note-b', '笔记 乙的内容')?.authorId, 'u-note-b');

  assert.equal(deleteNote(a, personal.id), true);
  assert.equal(deleteNote(b, shared.id), false);
  assert.equal(deleteNote(a, shared.id), true);
  db.prepare('DELETE FROM personal_tasks WHERE title=?').run('我的私密笔记');
  db.prepare('DELETE FROM notes WHERE author_id IN (?,?)').run('u-note-a', 'u-note-b');
  db.prepare('DELETE FROM activities WHERE task_id=?').run('t-note-pub');
  db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run('t-note-pub', 't-note-priv');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-note');
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run('u-note-a', 'u-note-b');
});

test('企微多消息类型构建与配置校验', () => {
  const cfg = getConfig();
  assert.equal(cfg.notification.wecomMessageType, 'text');
  assert.equal(cfg.notification.wecomAutoLogin, true);
  assert.equal(cfg.notification.wecomCardEnabled, true);
  assert.equal(cfg.notification.wecomCardAutoPush, false);
  for (const msgType of ['text', 'markdown', 'textcard', 'news', 'template_card'] as const) {
    const body = buildWeComAppMessage(cfg, '提醒内容', { msgType, title: '日报', url: 'https://example.com/' });
    assert.equal(body.msgtype, msgType);
    const hook = buildWeComWebhookMessage(cfg, '提醒内容', { msgType, title: '日报' });
    assert.equal(hook.msgtype, msgType);
  }
  assert.equal(buildWeComAppMessage(cfg, '内容', { msgType: 'markdown' }).markdown?.content.includes('##'), true);
  assert.equal(buildWeComWebhookMessage(cfg, '内容', { msgType: 'template_card' }).template_card?.card_type, 'text_notice');
  const bad = structuredClone(cfg);
  bad.notification.wecomMessageType = 'video' as never;
  assert.ok(validateConfig(bad));
  bad.notification.wecomMessageType = 'markdown';
  bad.notification.wecomAutoLogin = 'yes' as never;
  assert.ok(validateConfig(bad));
  bad.notification.wecomAutoLogin = true;
  bad.notification.wecomCardAutoPush = 'yes' as never;
  assert.ok(validateConfig(bad));
});

test('企微互动卡片按钮签名与点选完成回调', async () => {
  const cfg = getConfig();
  const key = makeCardEventKey(cfg, 'ww-card-user', 't-card-main');
  assert.match(key, /^done:t-card-main:[0-9a-f]{16}$/);
  assert.deepEqual(parseCardEventKey(cfg, 'ww-card-user', key), { taskId: 't-card-main' });
  assert.equal(parseCardEventKey(cfg, 'ww-other-user', key), null);
  assert.equal(parseCardEventKey(cfg, 'ww-card-user', key.slice(0, -1) + (key.endsWith('0') ? '1' : '0')), null);

  const ts = new Date().toISOString();
  for (const id of ['t-card-main', 't-card-dep', 'p-card', 'u-card']) {
    db.prepare('DELETE FROM activities WHERE task_id=?').run(id);
    db.prepare('DELETE FROM inbox WHERE task_id=?').run(id);
  }
  db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run('t-card-main', 't-card-dep');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-card');
  db.prepare('DELETE FROM users WHERE id=?').run('u-card');
  db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at,wecom_user_id) VALUES (?,?,?,?,?,?,?,?)`)
    .run('u-card', '卡片成员', 'card_user', 'admin', null, '[]', ts, 'ww-card-user');
  db.prepare(`INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('p-card', '卡片项目', 'CARD', 1, 'u-card', '["u-card"]', 'private', 'ACTIVE', ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,depends_on,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('t-card-dep', 'CARD-1', 'p-card', '前置', 'TODO', 'u-card', '[]', 0, 'u-card', ts, ts);
  db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,depends_on,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('t-card-main', 'CARD-2', 'p-card', '主任务', 'TODO', 'u-card', '["t-card-dep"]', 1, 'u-card', ts, ts);

  const taskRow = db.prepare('SELECT * FROM tasks WHERE id=?').get('t-card-main') as Record<string, unknown>;
  const card = buildTaskConfirmCard(cfg, { ...taskRow, due_date: '2020-01-01' }, 'ww-card-user');
  assert.equal(card.card_type, 'button_interaction');
  assert.match(String(card.sub_title_text), /卡片项目/);
  assert.match(String(card.sub_title_text), /截止 2020-01-01/);
  assert.match(String(card.main_title && (card.main_title as Record<string, unknown>).desc), /已逾期/);
  assert.equal((await sendAutoTaskCard(taskRow, 'ww-card-user', cfg)).ok, false); // 自动推送默认关闭
  const autoCfg = structuredClone(cfg);
  autoCfg.notification.wecomEnabled = true;
  autoCfg.notification.wecomCorpId = 'ww-test';
  autoCfg.notification.wecomAgentId = '1';
  autoCfg.notification.wecomSecret = 'test-secret';
  autoCfg.notification.wecomCardAutoPush = true;
  const depBlocked = await sendAutoTaskCard(taskRow, 'ww-card-user', autoCfg);
  assert.equal(depBlocked.ok, false);
  assert.match(depBlocked.message ?? '', /前置任务未完成/);

  const blocked = await handleTemplateCardEvent({ wecomUserId: 'ww-card-user', eventKey: key, config: cfg });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? '', /前置任务未完成/);

  db.prepare(`UPDATE tasks SET status='DONE' WHERE id='t-card-dep'`).run();
  const done = await handleTemplateCardEvent({ wecomUserId: 'ww-card-user', eventKey: key, config: cfg });
  assert.equal(done.ok, true);
  assert.equal(done.alreadyDone, false);
  const row = db.prepare('SELECT status, completed_at FROM tasks WHERE id=?').get('t-card-main') as { status: string; completed_at: string | null };
  assert.equal(row.status, 'DONE');
  assert.ok(row.completed_at);
  const act = db.prepare(`SELECT payload FROM activities WHERE task_id='t-card-main' AND type='STATUS_CHANGED'`).get() as { payload: string };
  assert.equal(JSON.parse(act.payload).via, 'wecom_card');
  // 操作人即负责人，不给自己写收件箱提醒
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE user_id='u-card' AND task_id='t-card-main'`).get() as { n: number }).n, 0);
  const repeated = await handleTemplateCardEvent({ wecomUserId: 'ww-card-user', eventKey: key, config: cfg });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.alreadyDone, true);

  db.prepare('DELETE FROM activities WHERE task_id IN (?,?)').run('t-card-main', 't-card-dep');
  db.prepare('DELETE FROM inbox WHERE task_id IN (?,?)').run('t-card-main', 't-card-dep');
  db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run('t-card-main', 't-card-dep');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-card');
  db.prepare('DELETE FROM users WHERE id=?').run('u-card');
});

test('三态顺向免确认、回退/重开需二次确认', () => {
  assert.deepEqual(DEFAULT_STATUS_OPTIONS.map((s) => [s.key, s.label]), [
    ['TODO', '待开始'], ['IN_PROGRESS', '进行中'], ['DONE', '已完成'], ['ON_HOLD', '暂缓'], ['ABANDONED', '已放弃'],
  ]);
  assert.equal(needsStatusConfirm('TODO', 'ON_HOLD'), true);
  assert.equal(needsStatusConfirm('ON_HOLD', 'TODO'), true);
  assert.equal(needsStatusConfirm('DONE', 'ABANDONED'), true);
  assert.deepEqual(nextStatusAction('ON_HOLD'), { target: 'TODO', label: '恢复', needsConfirm: true });
  assert.deepEqual(nextStatusAction('ABANDONED'), { target: 'TODO', label: '恢复', needsConfirm: true });
  assert.equal(needsStatusConfirm('TODO', 'TODO'), false);
  assert.equal(needsStatusConfirm('TODO', 'IN_PROGRESS'), false);
  assert.equal(needsStatusConfirm('IN_PROGRESS', 'DONE'), false);
  assert.equal(needsStatusConfirm('TODO', 'DONE'), false);
  assert.equal(needsStatusConfirm('DONE', 'TODO'), true);
  assert.equal(needsStatusConfirm('DONE', 'IN_PROGRESS'), true);
  assert.equal(needsStatusConfirm('IN_PROGRESS', 'TODO'), true);
  const custom = DEFAULT_STATUS_OPTIONS.map((s) => s.key === 'DONE' ? { ...s, label: '已验收' } : s);
  assert.equal(statusLabel('DONE', custom), '已验收');
  assert.equal(needsStatusConfirm('IN_PROGRESS', 'DONE', custom), false);
  assert.equal(needsStatusConfirm('DONE', 'TODO', custom), true);
  assert.deepEqual(nextStatusAction('TODO'), { target: 'IN_PROGRESS', label: '开始', needsConfirm: false });
  assert.deepEqual(nextStatusAction('IN_PROGRESS'), { target: 'DONE', label: '完成', needsConfirm: false });
  assert.deepEqual(nextStatusAction('DONE'), { target: 'TODO', label: '重开', needsConfirm: true });
  assert.equal(statusConfirmText('DONE', 'TODO', '需求评审'), '确定将「需求评审」从「已完成」改为「待开始」？');

  const asked: string[] = [];
  let answer = true;
  (globalThis as unknown as { window: { confirm: (msg: string) => boolean } }).window = {
    confirm: (msg: string) => { asked.push(msg); return answer; },
  };
  try {
    assert.equal(confirmStatusChange('TODO', 'TODO', '需求评审'), false);
    assert.equal(confirmStatusChange('TODO', 'IN_PROGRESS', '需求评审'), true);
    assert.equal(confirmStatusChange('IN_PROGRESS', 'DONE', '需求评审'), true);
    assert.equal(confirmStatusChange('TODO', 'DONE', '需求评审'), true);
    assert.equal(asked.length, 0);
    answer = false;
    assert.equal(confirmStatusChange('DONE', 'TODO', '需求评审'), false);
    assert.match(asked[0], /需求评审/);
    assert.match(asked[0], /已完成/);
    assert.match(asked[0], /待开始/);
    assert.equal(confirmStatusChange('IN_PROGRESS', 'DONE', '需求评审', custom), true);
    assert.equal(asked.length, 1);
    assert.equal(confirmStatusChange('DONE', 'TODO', '需求评审', custom), false);
    assert.match(asked[1], /已验收/);
  } finally {
    delete (globalThis as unknown as { window?: unknown }).window;
  }
});

test('子任务校验、归一化、进度统计与规则建议', () => {
  const config = getConfig();
  assert.equal(validateTaskFields({ title: '任务', subtasks: [{ title: '核对资料' }] }, config), null);
  assert.equal(validateTaskFields({ status: 'TODO', subtasks: [] }, config, { partial: true }), null);
  assert.equal(validateTaskFields({ status: 'TODO', subtasks: 'bad' }, config, { partial: true }), '子任务格式无效');
  assert.equal(validateTaskFields({ status: 'TODO', subtasks: [{}] }, config, { partial: true }), '子任务标题不能为空');
  assert.equal(validateTaskFields({ status: 'TODO', subtasks: [{ title: 'x'.repeat(201) }] }, config, { partial: true }), '子任务标题不能超过 200 字');
  assert.equal(validateTaskFields({ status: 'TODO', subtasks: [{ title: '甲', done: 'yes' }] }, config, { partial: true }), '子任务完成状态无效');
  assert.equal(validateTaskFields({ status: 'TODO', subtasks: Array.from({ length: 51 }, (_, i) => ({ title: `子${i}` })) }, config, { partial: true }), '子任务最多 50 条');
  assert.equal(validateSubtasksFormat([{ id: 'bad id!!', title: '甲' }]), '子任务标识无效');

  const list = normalizeSubtasks([
    { title: '  核对资料  ' },
    { id: 's1', title: '确认签字', done: true },
    { id: 's1', title: '补充归档' },
  ]);
  assert.equal(list.length, 3);
  assert.equal(list[0].title, '核对资料');
  assert.equal(list[0].done, false);
  assert.match(list[0].id, /^sub-/);
  assert.equal(list[1].done, true);
  assert.notEqual(list[1].id, list[2].id);
  assert.deepEqual(subtaskStats(list), { total: 3, done: 1, percent: 33 });
  assert.deepEqual(subtaskStats([]), { total: 0, done: 0, percent: 0 });
  assert.equal(sameSubtasks(list, [...list].reverse()), true);
  assert.equal(sameSubtasks(list, list.map((s) => ({ ...s, done: !s.done }))), false);
  assert.deepEqual(parseRuleTitles('核对资料、确认签字，补充归档\n提交'), ['核对资料', '确认签字', '补充归档', '提交']);

  const rules = [
    { id: 'r1', field: 'subtasks' as const, keyword: ['清单', '检查'], value: '核对资料、确认签字', enabled: true },
    { id: 'r2', field: 'subtasks' as const, keyword: ['核对'], value: '重复项', enabled: true },
    { id: 'r3', field: 'priority' as const, keyword: ['清单'], value: 'HIGH', enabled: true },
    { id: 'r4', field: 'subtasks' as const, keyword: ['清单'], value: '禁用项', enabled: false },
  ];
  const drafts = suggestSubtasksFromRules({ title: '上线前检查清单' }, rules, [list[0]]);
  assert.deepEqual(drafts.map((s) => s.title), ['确认签字']);
  assert.equal(drafts[0].done, false);
  assert.deepEqual(suggestSubtasksFromRules({ title: '普通任务' }, rules), []);

  const cfg = structuredClone(config);
  cfg.task.subtasks.rules = rules.filter((r) => r.field === 'subtasks');
  cfg.task.subtasks.autoSuggest = true;
  assert.equal(validateConfig(cfg), null);
  cfg.task.subtasks.rules = [{ id: 'bad', field: 'priority', keyword: ['x'], value: 'y', enabled: true }];
  assert.equal(validateConfig(cfg), '子任务规则字段无效');
});

test('子任务接口：创建、更新、规则建议与 SUBTASK_CHANGED 审计', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const admin = db.prepare(`SELECT id, name, role FROM users WHERE role='admin' LIMIT 1`).get() as { id: string; name: string; role: 'admin' };
  assert.ok(admin);
  const projectId = 'p-subtask-test';
  db.prepare(`INSERT OR REPLACE INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,created_at,visibility)
    VALUES (?,?,?,?,?,?,?, 'public')`).run(projectId, '子任务测试项目', 'SUBTEST', 1, admin.id, JSON.stringify([admin.id]), new Date().toISOString());
  const project = { id: projectId };
  const originalConfig = getConfig();

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authUser = admin; next(); });
  app.use('/api', api);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const post = (url: string, body: unknown) => fetch(`${base}${url}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const patch = (url: string, body: unknown) => fetch(`${base}${url}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  let taskId = '';
  try {
    const createdRes = await post('/tasks', {
      projectId: project.id, title: '子任务接口测试',
      subtasks: [{ title: '核对资料' }, { id: 's-ok', title: '确认签字', done: true }],
    });
    assert.equal(createdRes.status, 200);
    const created = await createdRes.json() as { data: Task };
    taskId = created.data.id;
    assert.deepEqual(created.data.subtasks?.map((s) => [s.title, s.done]), [['核对资料', false], ['确认签字', true]]);

    const invalid = await patch(`/tasks/${taskId}`, { subtasks: [{ title: '' }] });
    assert.equal(invalid.status, 400);

    const next = [...(created.data.subtasks ?? []), { title: '补充归档', done: false }];
    const updatedRes = await patch(`/tasks/${taskId}`, { subtasks: next });
    assert.equal(updatedRes.status, 200);
    const updated = await updatedRes.json() as { data: Task };
    assert.equal(updated.data.subtasks?.length, 3);
    const act = db.prepare(`SELECT payload FROM activities WHERE task_id=? AND type='SUBTASK_CHANGED'`).get(taskId) as { payload: string } | undefined;
    assert.ok(act);
    assert.deepEqual(JSON.parse(act.payload).done, 1);
    assert.equal(JSON.parse(act.payload).total, 3);

    // 未变化时不应重复写审计
    const beforeCount = (db.prepare(`SELECT COUNT(*) AS n FROM activities WHERE task_id=? AND type='SUBTASK_CHANGED'`).get(taskId) as { n: number }).n;
    await patch(`/tasks/${taskId}`, { subtasks: updated.data.subtasks });
    const afterCount = (db.prepare(`SELECT COUNT(*) AS n FROM activities WHERE task_id=? AND type='SUBTASK_CHANGED'`).get(taskId) as { n: number }).n;
    assert.equal(afterCount, beforeCount);

    // 关闭自动建议时不返回草稿；开启并按规则命中时返回草稿且不写库
    const off = await post('/tasks/suggest-subtasks', { title: '上线前检查清单', projectId: project.id });
    assert.equal(off.status, 200);
    assert.deepEqual((await off.json() as { data: { subtasks: unknown[] } }).data.subtasks, []);

    const cfg = structuredClone(originalConfig);
    cfg.task.subtasks.enabled = true;
    cfg.task.subtasks.autoSuggest = true;
    cfg.task.subtasks.rules = [{ id: 'sub-rule', field: 'subtasks', keyword: ['检查清单'], value: '核对资料、确认签字、生成草稿', enabled: true }];
    saveConfig(cfg);
    const on = await post('/tasks/suggest-subtasks', { title: '上线前检查清单', projectId: project.id, existing: updated.data.subtasks });
    assert.equal(on.status, 200);
    assert.deepEqual((await on.json() as { data: { subtasks: Subtask[] } }).data.subtasks.map((s) => s.title), ['生成草稿']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    saveConfig(originalConfig);
    if (taskId) {
      db.prepare('DELETE FROM activities WHERE task_id=?').run(taskId);
      db.prepare('DELETE FROM inbox WHERE task_id=?').run(taskId);
      db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
    }
    db.prepare('DELETE FROM projects WHERE id=?').run(projectId);
  }
});

test('自己的操作不给自己生成收件箱提醒', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const { extensions } = await import('../server/routes/extensions.ts');
  const { recordRoutes } = await import('../server/routes/records.ts');
  const a = { id: 'u-self-a', name: '提醒甲', role: 'admin' as const };
  const b = { id: 'u-self-b', name: '提醒乙', role: 'member' as const };
  const projectId = 'p-self-notify';
  const ts = new Date().toISOString();
  const inboxCount = (userId: string, taskId?: string) => (taskId
    ? db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE user_id=? AND task_id=?').get(userId, taskId)
    : db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE user_id=?').get(userId)) as { n: number };
  const createdIds: string[] = [];

  db.prepare(`INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(a.id, a.name, 'self_notify_a', a.role, null, '[]', ts);
  db.prepare(`INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(b.id, b.name, 'self_notify_b', b.role, null, '[]', ts);
  db.prepare(`INSERT OR REPLACE INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(projectId, '自提醒测试项目', 'SELFNT', 1, a.id, JSON.stringify([a.id, b.id]), 'public', 'ACTIVE', ts);
  db.prepare('DELETE FROM inbox WHERE user_id IN (?,?)').run(a.id, b.id);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = req.header('x-test-actor') === b.id ? b : a;
    next();
  });
  app.use('/api', api, extensions, recordRoutes);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const call = (method: string, url: string, body: unknown, actor = a.id) => fetch(`${base}${url}`, {
    method, headers: { 'content-type': 'application/json', 'x-test-actor': actor }, body: JSON.stringify(body),
  });
  try {
    // 默认指派给创建者：建任务不提醒自己
    const selfRes = await call('POST', '/tasks', { projectId, title: '自己的任务' });
    assert.equal(selfRes.status, 200);
    const selfTask = (await selfRes.json() as { data: Task }).data;
    createdIds.push(selfTask.id);
    assert.equal(inboxCount(a.id, selfTask.id).n, 0);

    // 指派给他人：他人收到提醒
    const otherRes = await call('POST', '/tasks', { projectId, title: '指派给乙', assigneeId: b.id });
    assert.equal(otherRes.status, 200);
    const otherTask = (await otherRes.json() as { data: Task }).data;
    createdIds.push(otherTask.id);
    assert.equal(inboxCount(b.id, otherTask.id).n, 1);
    assert.equal(inboxCount(a.id, otherTask.id).n, 0);

    // 甲改乙的任务状态：乙收到提醒，甲不收
    assert.equal((await call('PATCH', `/tasks/${otherTask.id}`, { status: 'IN_PROGRESS' })).status, 200);
    assert.equal(inboxCount(b.id, otherTask.id).n, 2);
    assert.equal(inboxCount(a.id, otherTask.id).n, 0);

    // 乙改自己的任务状态、自指派：不提醒自己
    assert.equal((await call('PATCH', `/tasks/${otherTask.id}`, { status: 'DONE' }, b.id)).status, 200);
    assert.equal(inboxCount(b.id, otherTask.id).n, 2);
    assert.equal((await call('PATCH', `/tasks/${selfTask.id}`, { assigneeId: a.id, status: 'IN_PROGRESS' })).status, 200);
    assert.equal(inboxCount(a.id, selfTask.id).n, 0);

    // 乙把任务转交给甲：甲收到指派提醒（并非本人操作）
    assert.equal((await call('PATCH', `/tasks/${otherTask.id}`, { assigneeId: a.id }, b.id)).status, 200);
    assert.equal(inboxCount(a.id, otherTask.id).n, 1);
    assert.equal(inboxCount(b.id, otherTask.id).n, 2);

    // 批量操作：本人操作不提醒本人，他人操作仍提醒
    assert.equal((await call('POST', '/tasks/batch', { ids: [selfTask.id], patch: { status: 'DONE' } })).status, 200);
    assert.equal(inboxCount(a.id, selfTask.id).n, 0);
    assert.equal((await call('PATCH', `/tasks/${otherTask.id}`, { assigneeId: b.id })).status, 200);
    assert.equal((await call('POST', '/tasks/batch', { ids: [otherTask.id], patch: { status: 'TODO' } })).status, 200);
    assert.equal(inboxCount(b.id, otherTask.id).n, 4); // 1 指派 + 1 批量状态（此前 2 条）
    assert.equal(inboxCount(a.id, otherTask.id).n, 1);

    // 遗留转任务：转为自己负责不提醒自己
    const convertRes = await call('POST', `/projects/${projectId}/leftover/${selfTask.id}/convert`, {});
    assert.equal(convertRes.status, 200);
    const convertedId = (await convertRes.json() as { data: { id: string } }).data.id;
    createdIds.push(convertedId);
    assert.equal(inboxCount(a.id, convertedId).n, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const id of createdIds) {
      db.prepare('DELETE FROM activities WHERE task_id=?').run(id);
      db.prepare('DELETE FROM inbox WHERE task_id=?').run(id);
      db.prepare('DELETE FROM tasks WHERE id=?').run(id);
    }
    db.prepare('DELETE FROM activities WHERE project_id=?').run(projectId);
    db.prepare('DELETE FROM inbox WHERE user_id IN (?,?)').run(a.id, b.id);
    db.prepare('DELETE FROM projects WHERE id=?').run(projectId);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(a.id, b.id);
  }
});

test('消息中心：私信提醒聚合、会话直达与未读双向同步', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const { social } = await import('../server/routes/social.ts');
  const { messageCenter, computeUnread } = await import('../server/messageCenter.ts');
  const a = { id: 'u-mc-a', name: '消息甲', role: 'admin' as const };
  const b = { id: 'u-mc-b', name: '消息乙', role: 'member' as const };
  const ts = new Date().toISOString();
  const insertUser = 'INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)';
  db.prepare(insertUser).run(a.id, a.name, 'mc_a', a.role, null, '[]', ts);
  db.prepare(insertUser).run(b.id, b.name, 'mc_b', b.role, null, '[]', ts);
  db.prepare('DELETE FROM inbox WHERE user_id IN (?,?)').run(a.id, b.id);
  db.prepare('DELETE FROM conversation_reads WHERE user_id IN (?,?)').run(a.id, b.id);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = req.header('x-test-actor') === b.id ? b : a;
    next();
  });
  app.use('/api', api, social, messageCenter);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const call = async (method: string, url: string, body?: unknown, actor = a.id) => {
    const res = await fetch(`${base}${url}`, {
      method, headers: { 'content-type': 'application/json', 'x-test-actor': actor }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json() as { data: unknown }).data };
  };
  const dmNotices = () => db.prepare(`SELECT id, type, payload, is_read, created_at FROM inbox WHERE user_id=? AND conversation_id=?`).all(b.id, convId) as { id: string; type: string; payload: string; is_read: number; created_at: string }[];
  let convId = '';
  try {
    const conv = (await call('POST', '/conversations', { type: 'DIRECT', memberIds: [b.id] })).data as { id: string };
    convId = conv.id;

    // 私信提醒只存会话指针，且同一会话窗口内聚合为一条
    assert.equal((await call('POST', `/conversations/${convId}/messages`, { content: '第一条' })).status, 200);
    assert.equal(dmNotices().length, 1);
    assert.equal(dmNotices()[0].type, 'DIRECT_MESSAGE');
    assert.equal(dmNotices()[0].payload, '{}');
    const first = dmNotices()[0];
    assert.equal((await call('POST', `/conversations/${convId}/messages`, { content: '第二条' })).status, 200);
    assert.equal(dmNotices().length, 1);
    assert.equal(dmNotices()[0].id, first.id);
    assert.ok(dmNotices()[0].created_at >= first.created_at);

    // 收件箱返回会话指针，并从 messages 富化正文与发送人
    const items = (await call('GET', '/inbox', undefined, b.id)).data as { conversationId?: string; payload: Record<string, string>; isRead: boolean }[];
    const dm = items.find((i) => i.conversationId === convId);
    assert.ok(dm);
    assert.equal(dm!.payload.content, '第二条');
    assert.equal(dm!.payload.senderId, a.id);
    assert.equal(dm!.isRead, false);

    // 一键全部已读不制造「假已读」：只清任务通知
    db.prepare('INSERT INTO inbox (id,user_id,type,payload,created_at) VALUES (?,?,?,?,?)')
      .run('inbox-mc-task', b.id, 'ASSIGNED', '{}', ts);
    assert.equal((await call('POST', '/inbox/read-all', {}, b.id)).status, 200);
    assert.equal(dmNotices()[0].is_read, 0);
    assert.equal((db.prepare('SELECT is_read FROM inbox WHERE id=?').get('inbox-mc-task') as { is_read: number }).is_read, 1);
    assert.equal(computeUnread(b.id).chats, 2);

    // 会话已读同步清掉收件箱私信提醒
    assert.equal((await call('PATCH', `/conversations/${convId}/read`, {}, b.id)).status, 200);
    assert.equal(dmNotices()[0].is_read, 1);
    assert.equal(computeUnread(b.id).total, 0);

    // 反向：收件箱点开私信提醒等价于读完整个会话
    assert.equal((await call('POST', `/conversations/${convId}/messages`, { content: '第三条' })).status, 200);
    assert.equal(computeUnread(b.id).chats, 1);
    const fresh = dmNotices().find((n) => n.is_read === 0);
    assert.ok(fresh);
    assert.equal((await call('PATCH', `/inbox/${fresh!.id}/read`, {}, b.id)).status, 200);
    assert.equal(computeUnread(b.id).chats, 0);
    assert.equal(dmNotices().every((n) => n.is_read === 1), true);

    // 成员被移出会话后，历史提醒不再出现在收件箱与工作台
    db.prepare('UPDATE conversations SET member_ids=? WHERE id=?').run(JSON.stringify([a.id]), convId);
    const filtered = (await call('GET', '/inbox', undefined, b.id)).data as { conversationId?: string }[];
    assert.equal(filtered.some((i) => i.conversationId), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.prepare('DELETE FROM messages WHERE conversation_id=?').run(convId);
    db.prepare('DELETE FROM conversations WHERE id=?').run(convId);
    db.prepare('DELETE FROM inbox WHERE user_id IN (?,?)').run(a.id, b.id);
    db.prepare('DELETE FROM conversation_reads WHERE user_id IN (?,?)').run(a.id, b.id);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(a.id, b.id);
  }
});

test('项目权限派生与列表下发：角色、来源合集、能力与非管理员成员投影', async () => {
  const { projectPermission } = await import('../server/visibility.ts');
  const { api } = await import('../server/routes/index.ts');
  const express = (await import('express')).default;
  const ts = new Date().toISOString();
  const U = { admin: 'u-perm-admin', owner: 'u-perm-owner', member: 'u-perm-member', col: 'u-perm-col', viewer: 'u-perm-viewer' };
  const P = { private: 'p-perm-private', public: 'p-perm-public', closed: 'p-perm-closed' };
  const colId = 'col-perm';
  db.transaction(() => {
    const insUser = db.prepare('INSERT INTO users (id,name,username,password_hash,role,project_ids,created_at) VALUES (?,?,?,?,?,?,?)');
    for (const [k, id] of Object.entries(U)) insUser.run(id, `权限${k}`, id, null, k === 'admin' ? 'admin' : 'member', '[]', ts);
    const insProject = db.prepare(`INSERT INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,created_at,visibility,status)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    insProject.run(P.private, '权限私密项目', 'PERMP', 1, U.owner, JSON.stringify([U.owner, U.member]), ts, 'private', 'ACTIVE');
    insProject.run(P.public, '权限公开项目', 'PERMU', 1, U.owner, JSON.stringify([U.owner]), ts, 'public', 'ACTIVE');
    insProject.run(P.closed, '权限结项项目', 'PERMC', 1, U.owner, JSON.stringify([U.owner]), ts, 'private', 'CLOSED');
    db.prepare(`INSERT INTO project_collections
      (id,name,code,description,owner_id,member_ids,visibility,color,sort_order,archived_at,created_by,updated_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'private',NULL,0,NULL,?,?,?,?)`)
      .run(colId, '权限测试合集', null, null, U.col, JSON.stringify([U.col]), U.col, U.col, ts, ts);
    db.prepare('INSERT INTO collection_projects (collection_id,project_id,sort_order,added_by,added_at) VALUES (?,?,?,?,?)')
      .run(colId, P.private, 0, U.col, ts);
  })();

  const rowOf = (id: string) => db.prepare('SELECT * FROM projects WHERE id=?').get(id) as Parameters<typeof projectPermission>[1];
  const u = (id: string, role: 'admin' | 'member' = 'member') => ({ id, name: id, role });
  const pick = (x: ReturnType<typeof projectPermission>) => ({
    role: x.role, canWriteTasks: x.canWriteTasks, canEditProject: x.canEditProject, readOnlyReason: x.readOnlyReason,
  });
  const priv = rowOf(P.private);
  assert.deepEqual(pick(projectPermission(u(U.admin, 'admin'), priv)), { role: 'admin', canWriteTasks: true, canEditProject: true, readOnlyReason: null });
  assert.deepEqual(pick(projectPermission(u(U.owner), priv)), { role: 'owner', canWriteTasks: true, canEditProject: true, readOnlyReason: null });
  assert.deepEqual(pick(projectPermission(u(U.member), priv)), { role: 'member', canWriteTasks: true, canEditProject: false, readOnlyReason: null });
  const colPerm = projectPermission(u(U.col), priv);
  assert.deepEqual(pick(colPerm), { role: 'collectionOwner', canWriteTasks: true, canEditProject: false, readOnlyReason: null });
  assert.deepEqual(colPerm.viaCollections, ['权限测试合集']);
  assert.deepEqual(pick(projectPermission(u(U.viewer), priv)), { role: 'viewer', canWriteTasks: false, canEditProject: false, readOnlyReason: 'public' });
  assert.deepEqual(pick(projectPermission(u(U.viewer), rowOf(P.public))), { role: 'viewer', canWriteTasks: false, canEditProject: false, readOnlyReason: 'public' });
  assert.deepEqual(pick(projectPermission(u(U.owner), rowOf(P.closed))), { role: 'owner', canWriteTasks: false, canEditProject: false, readOnlyReason: 'closed' });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authUser = { id: U.col, name: '合集负责人', role: 'member' }; next(); });
  app.use('/api', api);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
    const base = `http://127.0.0.1:${addr.port}/api`;
    const projects = (await (await fetch(`${base}/projects`)).json() as { data: { id: string; myPermission: ReturnType<typeof projectPermission> }[] }).data;
    assert.equal(projects.find((p) => p.id === P.private)?.myPermission.role, 'collectionOwner');
    assert.deepEqual(projects.find((p) => p.id === P.private)?.myPermission.viaCollections, ['权限测试合集']);
    assert.equal(projects.find((p) => p.id === P.public)?.myPermission.role, 'viewer');
    // 无可见关系的私密结项项目不出现在列表里
    assert.equal(projects.some((p) => p.id === P.closed), false);
    const users = (await (await fetch(`${base}/users`)).json() as { data: Record<string, unknown>[] }).data;
    assert.ok(users.length > 0);
    assert.equal(users.every((x) => !('username' in x) && !('wecomUserId' in x)), true);
    assert.equal(users.every((x) => (x.projectIds as string[]).every((id) => projects.some((p) => p.id === id))), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.transaction(() => {
      db.prepare('DELETE FROM collection_projects WHERE collection_id=?').run(colId);
      db.prepare('DELETE FROM project_collections WHERE id=?').run(colId);
      db.prepare('DELETE FROM projects WHERE id IN (?,?,?)').run(P.private, P.public, P.closed);
      db.prepare('DELETE FROM users WHERE id IN (?,?,?,?,?)').run(...Object.values(U));
    })();
  }
});

test('分页协议、限量与安全 JSON 解析', () => {
  assert.equal(clampLimit('20', MAX_LIMIT, 100), 20);
  assert.equal(clampLimit('99999', MAX_LIMIT, 100), MAX_LIMIT);
  assert.equal(clampLimit('abc', MAX_LIMIT, 100), 100);
  assert.equal(clampLimit(0, MAX_LIMIT, 100), 100);
  assert.deepEqual(paged([1, 2], 5, 2, 0), { items: [1, 2], total: 5, limit: 2, offset: 0, hasMore: true });
  assert.equal(paged([], 5, 2, 5).hasMore, false);
  assert.deepEqual(safeJson('{"a":1}', {}), { a: 1 });
  assert.deepEqual(safeJson('{坏数据', ['fallback']), ['fallback']);
  assert.deepEqual(safeJson(null, 0), 0);
  const paging = parsePaging({ query: { limit: '25', offset: '50' } } as unknown as Request);
  assert.deepEqual(paging, { limit: 25, offset: 50, enabled: true });
  assert.equal(parsePaging({ query: {} } as unknown as Request).enabled, false);
  assert.equal(limitSql(parsePaging({ query: {} } as unknown as Request)).sql, ` LIMIT ${HARD_LIMIT}`);
  assert.deepEqual(limitSql(paging), { sql: ' LIMIT ? OFFSET ?', params: [25, 50] });
});

test('系统能力配置归一化与默认值', () => {
  assert.deepEqual(normalizeFeatures(undefined), DEFAULT_SYSTEM_FEATURES);
  const f = normalizeFeatures({ realtime: false, pageSize: 9999, trashRetentionDays: 7, writeRateLimit: 30 });
  assert.equal(f.realtime, false);
  assert.equal(f.pageSize, DEFAULT_SYSTEM_FEATURES.pageSize);
  assert.equal(f.trashRetentionDays, 7);
  assert.equal(f.writeRateLimit, 30);
  assert.equal(validateConfig(getConfig()), null);
  assert.ok(getConfig().features);
});

test('project_members 物化关系由触发器自动对账', () => {
  const pid = 'p-test-materialized';
  const owner = 'u-test-mv-owner';
  const member = 'u-test-mv-member';
  const ts = new Date().toISOString();
  db.prepare('DELETE FROM project_members WHERE project_id=?').run(pid);
  db.prepare('DELETE FROM projects WHERE id=?').run(pid);
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run(owner, member);
  try {
    db.prepare("INSERT INTO users (id,name,role,created_at) VALUES (?,?,'member',?)").run(owner, '物化负责人', ts);
    db.prepare("INSERT INTO users (id,name,role,created_at) VALUES (?,?,'member',?)").run(member, '物化成员', ts);
    db.prepare('INSERT INTO projects (id,name,code_prefix,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?)')
      .run(pid, '物化测试项目', 'MV', owner, '[]', ts);
    let rows = db.prepare('SELECT user_id,source FROM project_members WHERE project_id=? ORDER BY source').all(pid) as { user_id: string; source: string }[];
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], { user_id: owner, source: 'owner' });

    db.prepare('UPDATE projects SET member_ids=? WHERE id=?').run(JSON.stringify([member]), pid);
    rows = db.prepare('SELECT user_id,source FROM project_members WHERE project_id=? ORDER BY source').all(pid) as { user_id: string; source: string }[];
    assert.equal(rows.length, 2);
    assert.ok(rows.some((r) => r.user_id === member && r.source === 'member'));
    assert.ok(visibleProjectIds({ id: member, name: '物化成员', role: 'member' } as Parameters<typeof visibleProjectIds>[0]).includes(pid));

    rebuildProjectMembers();
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM project_members WHERE project_id=?').get(pid) as { n: number }).n, 2);
  } finally {
    db.prepare('DELETE FROM projects WHERE id=?').run(pid);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(owner, member);
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM project_members WHERE project_id=?').get(pid) as { n: number }).n, 0);
});

test('周期任务日期计算始终前进', () => {
  type Row = Parameters<typeof nextRecurrenceDate>[0];
  const base = (patch: Partial<Row> = {}) => ({
    rule: 'daily', interval: 1, weekdays: '[]', month_day: null, start_date: '2026-01-01',
    ...patch,
  } as unknown as Row);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(nextRecurrenceDate({ ...base(), rule: 'daily' }, '2026-03-01'), '2026-03-02');
  assert.equal(nextRecurrenceDate({ ...base(), rule: 'daily', interval: 3 }, '2026-03-01'), '2026-03-04');
  assert.equal(nextRecurrenceDate({ ...base(), rule: 'weekdays' }, '2026-12-25'), '2026-12-28');
  assert.equal(nextRecurrenceDate({ ...base(), rule: 'weekly' }, '2026-03-01'), '2026-03-08');
  for (const rule of ['weekly', 'monthly', 'weekdays', 'custom'] as const) {
    const next = nextRecurrenceDate({ ...base(), rule, weekdays: '[1,3,5]' }, '2026-03-01');
    assert.match(next, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(next > '2026-03-01', `${rule} 必须前进`);
  }
});

test('通知偏好：时钟校验、静音类型与渠道开关', () => {
  assert.equal(validClock('23:59'), true);
  assert.equal(validClock('24:00'), false);
  const uid = 'u-test-notify-prefs';
  db.prepare('DELETE FROM user_notification_preferences WHERE user_id=?').run(uid);
  try {
    assert.deepEqual(notificationPreferences(uid), { channels: { inbox: true, wecom: true }, mutedTypes: [], quietHours: null });
    assert.equal(shouldNotify(uid, 'STATUS_CHANGED'), true);
    db.prepare('INSERT INTO user_notification_preferences (user_id,channels,muted_types,quiet_hours,updated_at) VALUES (?,?,?,?,?)')
      .run(uid, '{"inbox":false,"wecom":true}', '["STATUS_CHANGED"]', null, new Date().toISOString());
    assert.equal(notificationPreferences(uid).channels.inbox, false);
    assert.deepEqual(notificationPreferences(uid).mutedTypes, ['STATUS_CHANGED']);
    assert.equal(shouldNotify(uid, 'STATUS_CHANGED'), false);
    assert.equal(shouldNotify(uid, 'STATUS_CHANGED', 'wecom'), false);
  } finally {
    db.prepare('DELETE FROM user_notification_preferences WHERE user_id=?').run(uid);
  }
});

test('限流、访问日志与 SSE 事件总线', () => {
  const key = `test:${Date.now()}:limit`;
  assert.equal(limited(key, 2), false);
  assert.equal(limited(key, 2), false);
  assert.equal(limited(key, 2), true);
  assert.ok(Array.isArray(recentAccessLogs(5)));
  assert.ok(Array.isArray(recentAccessLogs(5, true)));
  const before = liveStats().buffered;
  publish('task', 'POST /api/tasks', { path: '/api/tasks' }, ['u-nobody']);
  assert.ok(liveStats().buffered >= before);
});

test('通知偏好全链路：静音类型阻止单条与批量提醒，筛选下推与分页 total 一致', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const { extensions } = await import('../server/routes/extensions.ts');
  const a = { id: 'u-pref-a', name: '偏好甲', role: 'admin' as const };
  const b = { id: 'u-pref-b', name: '偏好乙', role: 'member' as const };
  const pid = 'p-pref-test';
  const ts = new Date().toISOString();
  const insertUser = 'INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)';
  db.prepare('DELETE FROM project_members WHERE project_id=?').run(pid);
  db.prepare('DELETE FROM projects WHERE id=?').run(pid);
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run(a.id, b.id);
  db.prepare('DELETE FROM user_notification_preferences WHERE user_id=?').run(b.id);
  db.prepare(insertUser).run(a.id, a.name, 'pref_a', a.role, null, '[]', ts);
  db.prepare(insertUser).run(b.id, b.name, 'pref_b', b.role, null, '[]', ts);
  db.prepare('INSERT INTO projects (id,name,code_prefix,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?)')
    .run(pid, '偏好测试项目', 'PREF', a.id, JSON.stringify([a.id, b.id]), ts);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authUser = a; next(); });
  app.use('/api', api, extensions);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method, headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return await res.json() as { code: number; data: Record<string, unknown> & { id?: string } };
  };
  const inboxCount = (type: string) => (db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE user_id=? AND type=?')
    .get(b.id, type) as { n: number }).n;
  const setPref = (muted: string[]) => db.prepare(`INSERT INTO user_notification_preferences
    (user_id,channels,muted_types,quiet_hours,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET muted_types=excluded.muted_types, updated_at=excluded.updated_at`)
    .run(b.id, '{"inbox":true,"wecom":false}', JSON.stringify(muted), null, ts);

  try {
    // 静音 ASSIGNED：单条建任务与批量指派都不应写收件箱
    setPref(['ASSIGNED', 'STATUS_CHANGED']);
    const t1 = await call('POST', '/tasks', { projectId: pid, title: '静音指派任务', assigneeId: b.id });
    assert.equal(t1.code, 0);
    assert.equal(inboxCount('ASSIGNED'), 0);
    const batch = await call('POST', '/tasks/batch', { ids: [t1.data.id], patch: { status: 'IN_PROGRESS' } });
    assert.equal(batch.code, 0);
    assert.equal(inboxCount('STATUS_CHANGED'), 0);

    // 取消静音后恢复写入
    setPref([]);
    const t2 = await call('POST', '/tasks', { projectId: pid, title: '可提醒指派任务', assigneeId: b.id, dueDate: '2020-01-01' });
    assert.equal(t2.code, 0);
    assert.equal(inboxCount('ASSIGNED'), 1);
    await call('POST', '/tasks/batch', { ids: [t1.data.id], patch: { status: 'DONE' } });
    assert.equal(inboxCount('STATUS_CHANGED'), 1);

    // 筛选下推与分页 total 同口径
    const overdue = await call('GET', '/projects/' + pid + '/tasks?quick=overdue&limit=1&offset=0');
    assert.equal(overdue.data.total, 1);
    assert.equal((overdue.data.items as unknown[]).length, 1);
    assert.equal((overdue.data.items as { id: string }[])[0].id, t2.data.id);
    const searched = await call('GET', '/projects/' + pid + '/tasks?q=' + encodeURIComponent('指派任务') + '&limit=10');
    assert.equal(searched.data.total, 2);
    assert.equal(searched.data.hasMore, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.prepare('DELETE FROM inbox WHERE user_id=?').run(b.id);
    db.prepare('DELETE FROM user_notification_preferences WHERE user_id=?').run(b.id);
    db.prepare('DELETE FROM activities WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM tasks WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM projects WHERE id=?').run(pid);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(a.id, b.id);
  }
});

test('游标分页编解码、keyset 条件与分布式回退', async () => {
  const c = encodeTaskCursor({ id: 't-1', due: '2026-12-30' });
  assert.deepEqual(decodeTaskCursor(c), { id: 't-1', due: '2026-12-30' });
  assert.equal(decodeTaskCursor('not-a-cursor'), null);
  assert.deepEqual(taskCursorCondition({ id: 't-1', due: null }),
    { sql: ' AND t.due_date IS NULL AND t.id > ?', params: ['t-1'] });
  assert.equal(taskCursorCondition({ id: 't-1', due: '2026-12-30' }).params.length, 3);
  const rows = [{ id: 'a', dueDate: '2026-01-01' }, { id: 'b', dueDate: null }, { id: 'c', dueDate: '2026-01-02' }];
  const page = cursorResult(rows, 1);
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, true);
  assert.deepEqual(decodeTaskCursor(page.nextCursor!), { id: 'a', due: '2026-01-01' });
  assert.equal(distributedStatus().enabled, false);
  assert.equal(await distributedLimited('test:fallback', 10), null);
  assert.equal(invalidateReportCache(), undefined);
});

test('事件折叠预取用户名映射', () => {
  const map = userNameMap(['u-admin', null, 'u-not-exist']);
  assert.equal(map.get('u-admin'), 'admin');
  assert.equal(map.has('u-not-exist'), false);
  const folded = foldActivities([
    { id: 'a1', type: 'STATUS_CHANGED', actor_id: 'u-admin', created_at: new Date().toISOString(), payload: JSON.stringify({ from: 'TODO', to: 'DONE' }) },
  ], map);
  assert.ok(folded.length > 0);
  assert.ok(JSON.stringify(folded).includes('admin') || JSON.stringify(folded).includes('TODO'));
});

test('字段级权限：敏感任务隔离、显式授权与游标翻页', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const owner = { id: 'u-sec-owner', name: '权限负责人', role: 'admin' as const };
  const member = { id: 'u-sec-member', name: '权限成员', role: 'member' as const };
  const pid = 'p-sec-test';
  const ts = new Date().toISOString();
  const insertUser = 'INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)';
  db.prepare('DELETE FROM project_members WHERE project_id=?').run(pid);
  db.prepare('DELETE FROM projects WHERE id=?').run(pid);
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run(owner.id, member.id);
  db.prepare('DELETE FROM task_viewers WHERE task_id IN (SELECT id FROM tasks WHERE project_id=?)').run(pid);
  db.prepare(insertUser).run(owner.id, owner.name, 'sec_owner', owner.role, null, '[]', ts);
  db.prepare(insertUser).run(member.id, member.name, 'sec_member', member.role, null, '[]', ts);
  db.prepare('INSERT INTO projects (id,name,code_prefix,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?)')
    .run(pid, '权限测试项目', 'SEC', owner.id, JSON.stringify([owner.id, member.id]), ts);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authUser = req.header('x-test-actor') === member.id ? member : owner; next(); });
  app.use('/api', api);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const call = async (method: string, url: string, body?: unknown, actor = owner.id) => {
    const res = await fetch(`${base}${url}`, {
      method, headers: { 'content-type': 'application/json', 'x-test-actor': actor },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as { code: number; data: Record<string, unknown> & { id?: string } } };
  };
  try {
    assert.equal(SENSITIVITIES.has('confidential'), true);
    const normal = await call('POST', '/tasks', { projectId: pid, title: '普通任务', dueDate: '2026-12-30' });
    const secret = await call('POST', '/tasks', { projectId: pid, title: '机密任务', dueDate: '2026-12-31', sensitivity: 'confidential' });
    assert.equal(normal.json.code, 0);
    assert.equal(secret.json.code, 0);
    const sid = secret.json.data.id!;

    // 普通成员看不到机密任务（列表、详情、字段级 SQL 条件）
    const memberList = await call('GET', `/projects/${pid}/tasks?limit=100`, undefined, member.id);
    assert.equal((memberList.json.data.items as unknown[]).length, 1);
    assert.equal((await call('GET', `/tasks/${sid}`, undefined, member.id)).status, 403);
    const cond = visibleTaskWhere(member, 't');
    const visibleIds = (db.prepare(`SELECT t.id FROM tasks t WHERE t.project_id=? AND t.deleted_at IS NULL ${cond.sql}`)
      .all(pid, ...cond.params) as { id: string }[]).map((r) => r.id);
    assert.equal(visibleIds.includes(sid), false);
    assert.equal(canViewTask(member, { id: sid, sensitivity: 'confidential' }, db.prepare('SELECT * FROM projects WHERE id=?').get(pid) as never), false);

    // 显式授权后可见；降级 normal 后清空授权
    const grant = await call('PUT', `/tasks/${sid}/visibility`, { sensitivity: 'confidential', viewerIds: [member.id] });
    assert.equal(grant.json.code, 0);
    assert.equal((await call('GET', `/tasks/${sid}`, undefined, member.id)).status, 200);
    const downgrade = await call('PUT', `/tasks/${sid}/visibility`, { sensitivity: 'normal', viewerIds: [member.id] });
    assert.equal(downgrade.json.code, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM task_viewers WHERE task_id=?').get(sid) as { n: number }).n, 0);

    // 游标分页：两条任务按 (due_date, id) 顺序无重复翻完
    const first = await call('GET', `/projects/${pid}/tasks?limit=1&cursor=${encodeURIComponent(encodeTaskCursor({ id: '', due: '' }))}`);
    assert.equal(first.json.code, 0);
    assert.equal((first.json.data as { items: unknown[] }).items.length, 1);
    assert.equal((first.json.data as { hasMore: boolean }).hasMore, true);
    const next = (first.json.data as { nextCursor: string }).nextCursor;
    const second = await call('GET', `/projects/${pid}/tasks?limit=1&cursor=${encodeURIComponent(next)}`);
    assert.equal((second.json.data as { items: unknown[] }).items.length, 1);
    assert.notEqual((second.json.data as { items: { id: string }[] }).items[0].id,
      (first.json.data as { items: { id: string }[] }).items[0].id);
    assert.equal((second.json.data as { hasMore: boolean }).hasMore, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.prepare('DELETE FROM task_viewers WHERE task_id IN (SELECT id FROM tasks WHERE project_id=?)').run(pid);
    db.prepare('DELETE FROM activities WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM tasks WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM projects WHERE id=?').run(pid);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(owner.id, member.id);
  }
});

test('附件类型识别、办公文档白名单与下载响应头', async () => {
  const { detectAttachmentKind, decodeUploadFilename } = await awaitImportAttachmentKind();
  const { ALLOWED_ATTACHMENT_EXTS, ATTACHMENT_ACCEPT, MAX_ATTACHMENT_BYTES, formatFileSize } = await awaitImportShared();
  const { contentDispositionOf } = await awaitImportAttachments();
  const zip = (marker: string) => Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from(`[Content_Types].xml ${marker}`)]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);

  for (const ext of ['.png', '.jpg', '.gif', '.webp', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.xlsb',
    '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf', '.txt', '.md', '.csv', '.json']) {
    assert.equal(ALLOWED_ATTACHMENT_EXTS.has(ext), true, ext);
    assert.ok(ATTACHMENT_ACCEPT.includes(ext), ext);
  }
  assert.equal(MAX_ATTACHMENT_BYTES, 20 * 1024 * 1024);
  assert.equal(formatFileSize(1536), '1.5 KB');

  assert.equal(detectAttachmentKind(png, '.png')?.ext, '.png');
  assert.equal(detectAttachmentKind(png, '.jpeg')?.ext, '.png'); // 魔数优先，上传时会判定为扩展名不符
  assert.equal(detectAttachmentKind(Buffer.from('%PDF-1.7 hello'), '.pdf')?.ext, '.pdf');
  assert.equal(detectAttachmentKind(Buffer.from('{\\rtf1\\ansi hello'), '.rtf')?.ext, '.rtf');
  assert.equal(detectAttachmentKind(zip('word/document.xml'), '.docx')?.mime,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(detectAttachmentKind(zip('xl/workbook.xml'), '.xlsx')?.ext, '.xlsx');
  assert.equal(detectAttachmentKind(zip('ppt/presentation.xml'), '.pptx')?.ext, '.pptx');
  assert.equal(detectAttachmentKind(zip('mimetype application/vnd.oasis.opendocument.text'), '.odt')?.ext, '.odt');
  assert.equal(detectAttachmentKind(ole2, '.doc')?.ext, '.doc');
  assert.equal(detectAttachmentKind(ole2, '.xls')?.ext, '.xls');
  assert.equal(detectAttachmentKind(ole2, '.ppt')?.ext, '.ppt');
  assert.equal(detectAttachmentKind(Buffer.from('季度预算,100\n'), '.csv')?.ext, '.csv');

  // 伪装与可执行内容拦截
  assert.equal(detectAttachmentKind(png, '.docx')?.ext, '.png'); // 魔数识别为 PNG，上传层按扩展名不符拒绝
  assert.equal(detectAttachmentKind(zip('word/document.xml'), '.xlsx'), null);
  assert.equal(detectAttachmentKind(Buffer.from('<!doctype html><html><script>alert(1)</script></html>'), '.txt'), null);
  assert.equal(detectAttachmentKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), '.md'), null);
  assert.equal(detectAttachmentKind(Buffer.from([0, 1, 2, 3]), '.json'), null);
  assert.equal(detectAttachmentKind(ole2, '.docx'), null);

  assert.equal(decodeUploadFilename(Buffer.from('季度预算报告.docx', 'utf8').toString('latin1')), '季度预算报告.docx');
  assert.equal(decodeUploadFilename('design.png'), 'design.png');
  assert.equal(decodeUploadFilename('季度预算报告.docx'), '季度预算报告.docx');

  assert.equal(contentDispositionOf('首页视觉稿.docx', false),
    `attachment; filename="_____.docx"; filename*=UTF-8''${encodeURIComponent('首页视觉稿.docx')}`);
  assert.ok(contentDispositionOf('design.png', true).startsWith('inline; filename="design.png"'));
});

function awaitImportAttachmentKind() { return import('../server/attachmentKind.ts'); }
function awaitImportShared() { return import('@shared/attachments'); }
function awaitImportAttachments() { return import('../server/attachments.ts'); }

test('附件上传/标注/版本/删除/全局搜索与孤立文件回收', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const { social } = await import('../server/routes/social.ts');
  const { extensions } = await import('../server/routes/extensions.ts');
  const { UPLOAD_DIR } = await import('../server/db.ts');
  const { cleanupOrphanUploads } = await awaitImportAttachments();
  const fs = await import('node:fs');
  const path = await import('node:path');

  const owner = { id: 'u-att-owner', name: '附件负责人', role: 'admin' as const };
  const outsider = { id: 'u-att-outsider', name: '附件外人', role: 'member' as const };
  const pid = 'p-att-test';
  const tid = 't-att-test';
  const ts = new Date().toISOString();
  const insertUser = 'INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)';
  db.prepare('DELETE FROM attachments WHERE task_id=?').run(tid);
  db.prepare('DELETE FROM activities WHERE project_id=?').run(pid);
  db.prepare('DELETE FROM tasks WHERE id=?').run(tid);
  db.prepare('DELETE FROM project_members WHERE project_id=?').run(pid);
  db.prepare('DELETE FROM projects WHERE id=?').run(pid);
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run(owner.id, outsider.id);
  db.prepare(insertUser).run(owner.id, owner.name, 'att_owner', owner.role, null, '[]', ts);
  db.prepare(insertUser).run(outsider.id, outsider.name, 'att_out', outsider.role, null, '[]', ts);
  db.prepare('INSERT INTO projects (id,name,code_prefix,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?)')
    .run(pid, '附件测试项目', 'ATT', owner.id, JSON.stringify([owner.id]), ts);
  // project_members 由 018 触发器随 projects 自动物化
  db.prepare('INSERT INTO tasks (id,code,project_id,title,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(tid, 'ATT-1', pid, '附件测试任务', 'TODO', owner.id, ts, ts);

  const app = express();
  app.use('/api/attachments/:id/annotate', express.json({ limit: '12mb' }));
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    const actor = req.header('x-test-actor') === outsider.id ? outsider : owner;
    req.authUser = actor;
    next();
  });
  app.use('/api', api);
  app.use('/api', social);
  app.use('/api', extensions);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const call = async (method: string, url: string, body?: unknown, actor = owner.id) => {
    const res = await fetch(`${base}${url}`, {
      method, headers: { 'content-type': 'application/json', 'x-test-actor': actor },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as { code: number; data: unknown } };
  };
  const upload = async (name: string, data: Buffer, actor = owner.id) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(data)]), name);
    const res = await fetch(`${base}/tasks/${tid}/attachments`, { method: 'POST', headers: { 'x-test-actor': actor }, body: form });
    return { status: res.status, json: await res.json() as { code: number; data: { id: string; url: string; mimeType: string; size: number; fileName: string } } };
  };

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const docx = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('[Content_Types].xml word/document.xml 季度预算')]);
  const xls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  const createdFiles: string[] = [];
  try {
    // 办公文档、文本、历史 .md 分支均可上传；伪装与非成员被拒
    const doc = await upload('季度预算报告.docx', docx);
    assert.equal(doc.status, 200);
    assert.equal(doc.json.data.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(doc.json.data.fileName, '季度预算报告.docx');
    createdFiles.push(path.basename(doc.json.data.url));
    assert.equal((await upload('预算表.xlsx', docx)).status, 400); // 扩展名与内部目录不符
    assert.equal((await upload('旧版台账.xls', xls)).status, 200);
    createdFiles.push(path.basename((await upload('需求.md', Buffer.from('# 需求说明\n'))).json.data.url));
    assert.equal((await upload('假文档.docx', png)).status, 400);
    assert.equal((await upload('假照片.jpeg', png)).status, 400);
    assert.equal((await upload('伪装.txt', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).status, 400);
    assert.ok([403, 404].includes((await upload('越权.docx', docx, outsider.id)).status));

    // 全局搜索覆盖附件文件名，且遵守项目可见性
    const found = await call('GET', `/search?q=${encodeURIComponent('季度预算')}`, undefined, owner.id);
    assert.equal(found.status, 200);
    assert.ok(((found.json.data as { attachments: { fileName: string }[] }).attachments)
      .some((a) => a.fileName === '季度预算报告.docx'));
    const hidden = await call('GET', `/search?q=${encodeURIComponent('季度预算')}`, undefined, outsider.id);
    assert.deepEqual((hidden.json.data as { attachments: unknown[] }).attachments, []);

    // 大图标注（>2MB base64，验证标注路由独立 body 上限）+ 原图版本保留 + 元数据同步
    const img = await upload('首页视觉稿.png', png);
    assert.equal(img.status, 200);
    const attId = img.json.data.id;
    createdFiles.push(path.basename(img.json.data.url));
    const bigPng = Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]);
    const annotated = await call('POST', `/attachments/${attId}/annotate`, { dataUrl: `data:image/png;base64,${bigPng.toString('base64')}` });
    assert.equal(annotated.status, 200, JSON.stringify(annotated.json));
    const versions = await call('GET', `/attachments/${attId}/versions`);
    const vs = versions.json.data as { version: number; size: number; mimeType: string }[];
    assert.deepEqual(vs.map((v) => v.version), [1, 2]);
    assert.equal(vs[0].size, png.length);
    assert.equal(vs[0].mimeType, 'image/png');
    assert.equal(vs[1].size, bigPng.length);
    const list = await call('GET', `/tasks/${tid}/attachments`);
    assert.equal((list.json.data as { size: number; mimeType: string }[]).find((a) => a.size === bigPng.length)?.mimeType, 'image/png');

    const restored = await call('POST', `/attachments/${attId}/versions/1/restore`, {});
    assert.equal(restored.status, 200);
    assert.equal((restored.json.data as { size: number }).size, png.length);
    const attachmentsAfter = db.prepare('SELECT url, size FROM attachments WHERE id=?').get(attId) as { url: string; size: number };
    assert.equal(attachmentsAfter.size, png.length);
    assert.equal(fs.existsSync(path.join(UPLOAD_DIR, path.basename(attachmentsAfter.url))), true);
    createdFiles.push(path.basename(attachmentsAfter.url));

    // 删除清理附件与所有版本记录及文件
    const del = await call('DELETE', `/attachments/${attId}`);
    assert.equal(del.status, 200);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM attachment_versions WHERE attachment_id=?').get(attId) as { n: number }).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE id=?').get(attId) as { n: number }).n, 0);

    // 孤立文件回收：只清理超过宽限期且无引用的普通文件
    const stale = `orphan-${Date.now()}.txt`;
    const staleFile = path.join(UPLOAD_DIR, stale);
    fs.writeFileSync(staleFile, 'stale');
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(staleFile, old, old);
    const kept = path.join(UPLOAD_DIR, createdFiles[0]);
    assert.ok(fs.existsSync(kept));
    assert.ok(cleanupOrphanUploads() >= 1);
    assert.equal(fs.existsSync(staleFile), false);
    assert.equal(fs.existsSync(kept), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const name of createdFiles) {
      try { fs.unlinkSync(path.join(UPLOAD_DIR, name)); } catch { /* ignore */ }
    }
    db.prepare('DELETE FROM attachment_versions WHERE attachment_id IN (SELECT id FROM attachments WHERE task_id=?)').run(tid);
    db.prepare('DELETE FROM attachments WHERE task_id=?').run(tid);
    db.prepare('DELETE FROM activities WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM tasks WHERE id=?').run(tid);
    db.prepare('DELETE FROM project_members WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM projects WHERE id=?').run(pid);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(owner.id, outsider.id);
  }
});

test('AI 模型配置保存与连通性测试', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const { aiRoutes } = await import('../server/routes/ai.ts');
  const admin = { id: 'u-ai-test', name: 'AI 管理员', role: 'admin' as const };
  const originalConfig = getConfig();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authUser = admin; next(); });
  app.use('/api', api);
  app.use('/api', aiRoutes);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const mock = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"reply":"ok"}' } }] }));
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const mockAddr = mock.address();
  if (!mockAddr || typeof mockAddr === 'string') throw new Error('无法确定模拟模型端口');
  const envName = 'AI_TEST_API_KEY';
  process.env[envName] = 'test-key';
  try {
    const disabled = await fetch(`${base}/ai/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(disabled.status, 400);
    const saved = await fetch(`${base}/config`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ai: { ...originalConfig.ai, enabled: true, provider: 'openai-compatible',
        endpoint: `http://127.0.0.1:${mockAddr.port}/v1/chat/completions`, model: 'test-model',
        apiKeyEnv: envName, timeoutMs: 5000, maxTokens: 1200, temperature: 0.2 } }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json() as { data: { ai: { model: string } } }).data.ai.model, 'test-model');
    assert.equal(getConfig().ai?.model, 'test-model');
    const tested = await fetch(`${base}/ai/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(tested.status, 200);
    const body = await tested.json() as { data: { ok: boolean; model: string; latencyMs: number; reply: string } };
    assert.equal(body.data.ok, true);
    assert.equal(body.data.model, 'test-model');
    assert.ok(body.data.latencyMs >= 0);
    assert.equal(body.data.reply, 'ok');
    const job = db.prepare("SELECT status FROM ai_jobs WHERE kind='test' ORDER BY created_at DESC LIMIT 1").get() as { status: string } | undefined;
    assert.equal(job?.status, 'SUCCEEDED');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    delete process.env[envName];
    saveConfig(originalConfig);
    db.prepare('DELETE FROM ai_jobs WHERE created_by=?').run(admin.id);
  }
});

test('AI 接口地址白名单与密钥环境变量名校验', () => {
  const prev = process.env.AI_ALLOWED_HTTP_HOSTS;
  try {
    delete process.env.AI_ALLOWED_HTTP_HOSTS;
    assert.equal(isAllowedAiEndpoint('https://api.openai.com/v1/chat/completions'), true);
    for (const u of [
      'http://localhost:11434/v1/chat/completions', 'http://127.0.0.1:8000/v1', 'http://[::1]:8000/v1',
      'http://192.168.1.20:11434/v1', 'http://10.0.0.8:8000/v1', 'http://172.16.5.9:8000/v1',
      'http://100.78.243.64:3430/v1/chat/completions', 'http://ollama.local:11434/v1',
    ]) assert.equal(isAllowedAiEndpoint(u), true, u);
    for (const u of ['http://api.example.com/v1', 'http://169.254.169.254/latest/meta-data', 'http://0.0.0.0:8000', 'ftp://x']) {
      assert.equal(isAllowedAiEndpoint(u), false, u);
    }
    process.env.AI_ALLOWED_HTTP_HOSTS = 'ai.internal, .ollama.local';
    assert.equal(isAllowedAiEndpoint('http://ai.internal:8000/v1'), true);
    assert.equal(isAllowedAiEndpoint('http://node.ollama.local:11434/v1'), true);
    assert.equal(isAllowedAiEndpoint('http://api.example.com/v1'), false);

    const cfg = structuredClone(getConfig());
    cfg.ai = { ...cfg.ai!, apiKeyEnv: 'sk-abc-123' };
    assert.match(validateConfig(cfg) ?? '', /环境变量名无效/);
    cfg.ai.apiKeyEnv = 'AI_API_KEY';
    assert.equal(validateConfig(cfg), null);
  } finally {
    if (prev === undefined) delete process.env.AI_ALLOWED_HTTP_HOSTS;
    else process.env.AI_ALLOWED_HTTP_HOSTS = prev;
  }
});

test('AI 兼容响应解析与空正文诊断', async () => {
  const { OpenAiCompatibleProvider } = await import('../server/ai/provider.ts');
  let replyMode: 'array' | 'text' | 'truncated' = 'array';
  const mock = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const payload = replyMode === 'array'
        ? { choices: [{ message: { content: [{ type: 'text', text: '{"reply":"ok"}' }] }, finish_reason: 'stop' }] }
        : replyMode === 'text'
          ? { choices: [{ text: '{"reply":"ok"}' }] }
          : { choices: [{ message: { content: '', reasoning_content: 'thinking...' }, finish_reason: 'length' }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const addr = mock.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定模拟模型端口');
  const provider = new OpenAiCompatibleProvider({
    enabled: true, provider: 'openai-compatible', endpoint: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
    model: 'test', apiKeyEnv: 'AI_PARSE_TEST_KEY', timeoutMs: 5000, maxTokens: 1200, temperature: 0.2,
  });
  process.env.AI_PARSE_TEST_KEY = 'dummy';
  try {
    assert.equal(await provider.complete({ system: 's', user: 'u' }), '{"reply":"ok"}');
    replyMode = 'text';
    assert.equal(await provider.complete({ system: 's', user: 'u' }), '{"reply":"ok"}');
    replyMode = 'truncated';
    await assert.rejects(() => provider.complete({ system: 's', user: 'u' }), /输出被最大 token 截断/);
  } finally {
    delete process.env.AI_PARSE_TEST_KEY;
    await new Promise<void>((resolve) => mock.close(() => resolve()));
  }
});

test('多行批量新建任务：编号、审计与权限校验', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const admin = db.prepare(`SELECT id, name, role FROM users WHERE role='admin' LIMIT 1`).get() as { id: string; name: string; role: 'admin' };
  assert.ok(admin);
  const outsiderId = 'u-batch-outsider';
  const ts = new Date().toISOString();
  db.prepare('INSERT OR REPLACE INTO users (id,name,role,created_at) VALUES (?,?,?,?)').run(outsiderId, '批量局外人', 'member', ts);
  const projectId = 'p-batch-test';
  db.prepare(`INSERT OR REPLACE INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,created_at,visibility)
    VALUES (?,?,?,?,?,?,?, 'public')`).run(projectId, '批量测试项目', 'BATCH', 1, admin.id, JSON.stringify([admin.id]), ts);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const actorId = req.header('x-test-actor');
    req.authUser = actorId
      ? db.prepare('SELECT id, name, role FROM users WHERE id=?').get(actorId) as { id: string; name: string; role: 'admin' | 'member' }
      : admin;
    next();
  });
  app.use('/api', api);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const post = (url: string, body: unknown, actor?: string) => fetch(`${base}${url}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(actor ? { 'x-test-actor': actor } : {}) },
    body: JSON.stringify(body),
  });
  try {
    const res = await post('/tasks/batch-create', {
      projectId, titles: [' 整理需求 ', '评审首页', '验收移动端'], assigneeId: admin.id, dueDate: '2026-12-31',
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { data: { count: number; codes: string[] } };
    assert.equal(body.data.count, 3);
    assert.deepEqual(body.data.codes, ['BATCH-2', 'BATCH-3', 'BATCH-4']);
    const rows = db.prepare('SELECT title, due_date FROM tasks WHERE project_id=? ORDER BY sort_order').all(projectId) as { title: string; due_date: string | null }[];
    assert.deepEqual(rows.map((r) => r.title), ['整理需求', '评审首页', '验收移动端']);
    assert.equal(rows[0].due_date, '2026-12-31');
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM activities WHERE project_id=? AND type='TASK_CREATED'").get(projectId) as { n: number }).n, 3);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM activities WHERE project_id=? AND type='TASK_BATCH_CREATED'").get(projectId) as { n: number }).n, 1);

    assert.equal((await post('/tasks/batch-create', { projectId, titles: ['越权'] }, outsiderId)).status, 403);
    assert.equal((await post('/tasks/batch-create', { projectId, titles: Array.from({ length: 101 }, (_, i) => `t${i}`) })).status, 400);
    assert.equal((await post('/tasks/batch-create', { projectId, titles: ['', '   '] })).status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.prepare('DELETE FROM activities WHERE project_id=?').run(projectId);
    db.prepare('DELETE FROM inbox WHERE task_id IN (SELECT id FROM tasks WHERE project_id=?)').run(projectId);
    db.prepare('DELETE FROM tasks WHERE project_id=?').run(projectId);
    db.prepare('DELETE FROM projects WHERE id=?').run(projectId);
    db.prepare('DELETE FROM users WHERE id=?').run(outsiderId);
  }
});

test('新建任务默认值：日期/负责人解析与个人偏好持久化', () => {
  assert.equal(resolveDefaultDueDate('today', '2026-12-31'), '2026-12-31');
  assert.equal(resolveDefaultDueDate('tomorrow', '2026-12-31'), '2027-01-01');
  assert.equal(resolveDefaultDueDate('none', '2026-12-31'), '');
  assert.equal(resolveDefaultDueDate('today', ''), '');
  assert.equal(resolveDefaultAssignee('me', { meId: 'u-me', projectOwnerId: 'u-owner' }), 'u-me');
  assert.equal(resolveDefaultAssignee('projectOwner', { meId: 'u-me', projectOwnerId: 'u-owner' }), 'u-owner');
  assert.equal(resolveDefaultAssignee('projectOwner', { meId: 'u-me' }), '');
  assert.equal(resolveDefaultAssignee('none', { meId: 'u-me', projectOwnerId: 'u-owner' }), '');

  assert.deepEqual(normalizeTaskCreateDefaults({ dueDate: 'bogus', assignee: 'projectOwner' }), { dueDate: 'today', assignee: 'projectOwner' });
  assert.equal(validateTaskCreateDefaultsPatch({ dueDate: 'tomorrow' }), null);
  assert.ok(validateTaskCreateDefaultsPatch({ assignee: 'bogus' }));
  assert.ok(validateTaskCreateDefaultsPatch(null));

  const uid = 'u-task-defaults-test';
  const ts = new Date().toISOString();
  db.prepare('INSERT OR REPLACE INTO users (id,name,role,created_at) VALUES (?,?,?,?)').run(uid, '默认值测试', 'member', ts);
  try {
    assert.deepEqual(resolveTaskCreateDefaults(uid), DEFAULT_TASK_CREATE_DEFAULTS);
    saveTaskCreateDefaults(uid, { dueDate: 'tomorrow' });
    assert.deepEqual(resolveTaskCreateDefaults(uid), { dueDate: 'tomorrow', assignee: 'me' });
    saveTaskCreateDefaults(uid, { assignee: 'projectOwner' });
    assert.deepEqual(resolveTaskCreateDefaults(uid), { dueDate: 'tomorrow', assignee: 'projectOwner' });
    saveTaskCreateDefaults(uid, { dueDate: 'none', assignee: 'none' });
    assert.deepEqual(resolveTaskCreateDefaults(uid), { dueDate: 'none', assignee: 'none' });
  } finally {
    db.prepare('DELETE FROM user_task_create_defaults WHERE user_id=?').run(uid);
    db.prepare('DELETE FROM users WHERE id=?').run(uid);
  }
});

test('暂缓与放弃：不列入提醒、活跃统计与前置依赖，可确认恢复', async () => {
  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const { unfinishedDeps } = await import('../server/taskRules.ts');
  const { personalRoutes } = await import('../server/routes/personal.ts');
  const { invalidateReportCache } = await import('../server/reports.ts');
  const { isActiveStatus, isDoneStatus, isInactiveStatus, statusKind } = await import('@shared/status');
  const config = getConfig();
  assert.equal(statusKind('ON_HOLD', config.task.statuses), 'inactive');
  assert.equal(statusKind('ABANDONED', config.task.statuses), 'inactive');
  assert.equal(isActiveStatus('TODO', config.task.statuses), true);
  assert.equal(isDoneStatus('DONE', config.task.statuses), true);
  assert.equal(isInactiveStatus('ON_HOLD', config.task.statuses), true);

  const a = { id: 'u-hold-a', name: '暂缓甲', role: 'admin' as const };
  const b = { id: 'u-hold-b', name: '暂缓乙', role: 'member' as const };
  const projectId = 'p-hold-test';
  const mainId = 't-hold-main';
  const depId = 't-hold-dep';
  const ptId = 'pt-hold-test';
  const ts = new Date().toISOString();
  const yesterday = new Date(Date.now() - 86400000);
  const due = businessToday(yesterday);
  const reminderSql = `SELECT t.id FROM tasks t WHERE t.archived=0 AND t.deleted_at IS NULL
    AND status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.assignee_id IS NOT NULL`;

  db.prepare(`INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(a.id, a.name, 'hold_a', a.role, null, '[]', ts);
  db.prepare(`INSERT OR REPLACE INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(b.id, b.name, 'hold_b', b.role, null, '[]', ts);
  db.prepare(`INSERT OR REPLACE INTO projects (id,name,code_prefix,next_seq,owner_id,member_ids,visibility,status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(projectId, '暂缓测试项目', 'HOLD', 1, a.id, JSON.stringify([a.id, b.id]), 'public', 'ACTIVE', ts);
  for (const [id, code, title, dependsOn] of [
    [depId, 'HOLD-1', '前置任务', '[]'], [mainId, 'HOLD-2', '后续任务', JSON.stringify([depId])],
  ] as const) {
    db.prepare(`INSERT INTO tasks (id,code,project_id,title,status,assignee_id,due_date,sort_order,created_by,depends_on,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, code, projectId, title, 'TODO', b.id, due, 0, a.id, dependsOn, ts, ts);
  }
  db.prepare(`INSERT INTO personal_tasks (id,user_id,title,description,status,due_date,sort_order,created_at,updated_at,completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,NULL)`).run(ptId, b.id, '个人暂缓任务', null, 'TODO', due, 0, ts, ts);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authUser = req.header('x-test-actor') === b.id ? b : a; next(); });
  app.use('/api', api, personalRoutes);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const call = (method: string, url: string, body: unknown, actor = a.id) => fetch(`${base}${url}`, {
    method, headers: { 'content-type': 'application/json', 'x-test-actor': actor }, body: JSON.stringify(body),
  });

  try {
    assert.equal(unfinishedDeps([depId, mainId], b), 2);
    assert.equal((db.prepare(reminderSql).all() as { id: string }[]).length, 2);
    assert.equal(queryMyTasks(b, 'overdue').counts.overdue, 3); // 2 项目 + 1 个人

    // 暂缓 / 放弃：写入原因、清空完成时间、退出提醒与活跃统计
    const holdRes = await call('PATCH', `/tasks/${mainId}`, { status: 'ON_HOLD', statusReason: '等外部接口' });
    assert.equal(holdRes.status, 200);
    assert.equal((await holdRes.json() as { data: Task }).data.status, 'ON_HOLD');
    const abandonRes = await call('PATCH', `/tasks/${depId}`, { status: 'ABANDONED', statusReason: '需求取消' });
    assert.equal(abandonRes.status, 200);
    assert.equal((await abandonRes.json() as { data: Task }).data.status, 'ABANDONED');
    assert.equal((await call('PATCH', `/personal/tasks/${ptId}`, { status: 'ON_HOLD' }, b.id)).status, 200);

    const act = db.prepare(`SELECT payload FROM activities WHERE task_id=? AND type='STATUS_CHANGED' ORDER BY rowid DESC LIMIT 1`)
      .get(mainId) as { payload: string };
    assert.equal(JSON.parse(act.payload).reason, '等外部接口');
    assert.equal((db.prepare('SELECT completed_at FROM tasks WHERE id=?').get(mainId) as { completed_at: string | null }).completed_at, null);

    assert.equal(unfinishedDeps([depId, mainId], b), 0); // 非活跃状态不再阻塞下游
    assert.equal((db.prepare(reminderSql).all() as { id: string }[]).length, 0);
    invalidateReportCache();
    const mine = queryMyTasks(b, 'open');
    assert.equal(mine.counts.open, 0);
    assert.equal(mine.counts.overdue, 0);
    assert.equal(mine.items.length, 0);
    assert.equal(queryMyTasks(b, 'overdue').items.length, 0);
    assert.equal(buildReport('day', b).overview.total, 0);
    assert.equal(buildReport('day', b).overview.overdue, 0);
    assert.equal(computeWorkbenchKeydata(b).items.find((x) => x.key === '我的待办')?.data, '0');

    // 恢复为活跃状态后重新进入提醒与统计
    assert.equal((await call('PATCH', `/tasks/${mainId}`, { status: 'TODO' })).status, 200);
    assert.equal((db.prepare(reminderSql).all() as { id: string }[]).length, 1);
    assert.equal(queryMyTasks(b, 'open').counts.open, 1);
    assert.equal(queryMyTasks(b, 'overdue').counts.overdue, 1);
  } finally {
    server.close();
    db.prepare('DELETE FROM activities WHERE task_id IN (?,?)').run(mainId, depId);
    db.prepare('DELETE FROM inbox WHERE task_id IN (?,?)').run(mainId, depId);
    db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run(mainId, depId);
    db.prepare('DELETE FROM personal_tasks WHERE id=?').run(ptId);
    db.prepare('DELETE FROM projects WHERE id=?').run(projectId);
    db.prepare('DELETE FROM users WHERE id IN (?,?)').run(a.id, b.id);
    invalidateReportCache();
  }
});

test('任务时间档案：ISO 校验、派生耗时、计划/实际时间随状态流转与批量/个人空间一致', async () => {
  assert.equal(isValidIsoTimestamp('2026-12-31T02:00:00.000Z'), true);
  assert.equal(isValidIsoTimestamp('2026-02-30T02:00:00.000Z'), false);
  assert.equal(isValidIsoTimestamp('2026-12-31 10:00'), false);
  assert.match(validateTaskTimeFields({ plannedStartAt: '2026-12-31T03:00:00.000Z', plannedEndAt: '2026-12-31T02:00:00.000Z' }) ?? '', /预计完成时间必须晚于/);
  assert.match(validateTaskTimeFields({ actualStartAt: '2026-12-31T03:00:00.000Z', completedAt: '2026-12-31T02:00:00.000Z' }) ?? '', /实际完成时间不能早于/);
  assert.equal(validateTaskTimeFields({ plannedStartAt: '2026-12-31T02:00:00.000Z', plannedEndAt: '2026-12-31T03:30:00.000Z' }), null);
  assert.equal(plannedDurationMinutes('2026-12-31T02:00:00.000Z', '2026-12-31T03:30:00.000Z'), 90);
  assert.equal(actualDurationMinutes('2026-12-31T02:00:00.000Z', '2026-12-31T02:08:00.000Z'), 8);
  assert.equal(formatDurationMinutes(90), '1 小时 30 分钟');
  assert.equal(formatDurationMinutes(8), '8 分钟');

  const express = (await import('express')).default;
  const { api } = await import('../server/routes/index.ts');
  const { extensions } = await import('../server/routes/extensions.ts');
  const { personalRoutes } = await import('../server/routes/personal.ts');
  const a = { id: 'u-time-a', name: '时间甲', role: 'admin' as const };
  const pid = 'p-time-test';
  const ts = new Date().toISOString();
  const start = '2026-12-31T02:00:00.000Z';
  const end = '2026-12-31T03:30:00.000Z';
  db.prepare('DELETE FROM project_members WHERE project_id=?').run(pid);
  db.prepare('DELETE FROM projects WHERE id=?').run(pid);
  db.prepare('DELETE FROM users WHERE id=?').run(a.id);
  db.prepare('INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(a.id, a.name, 'time_a', a.role, null, '[]', ts);
  db.prepare('INSERT INTO projects (id,name,code_prefix,owner_id,member_ids,created_at) VALUES (?,?,?,?,?,?)')
    .run(pid, '时间测试项目', 'TIME', a.id, JSON.stringify([a.id]), ts);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authUser = a; next(); });
  app.use('/api', api, extensions, personalRoutes);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法确定测试服务端口');
  const base = `http://127.0.0.1:${addr.port}/api`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method, headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as { code: number; message: string; data: Record<string, unknown> } };
  };
  try {
    const created = await call('POST', '/tasks', {
      projectId: pid, title: '计划时段任务', dueDate: '2026-12-31',
      plannedStartAt: start, plannedEndAt: end,
    });
    assert.equal(created.status, 200);
    const taskId = String(created.json.data.id);
    assert.equal(created.json.data.plannedStartAt, start);
    assert.equal(created.json.data.plannedDurationMinutes, 90);
    assert.equal(created.json.data.actualStartAt, null);

    const bad = await call('PATCH', `/tasks/${taskId}`, { plannedEndAt: '2026-12-31T01:00:00.000Z' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.message, /预计完成时间必须晚于/);

    assert.equal((await call('PATCH', `/tasks/${taskId}`, { status: 'IN_PROGRESS' })).status, 200);
    const working = db.prepare('SELECT actual_start_at, completed_at FROM tasks WHERE id=?').get(taskId) as
      { actual_start_at: string | null; completed_at: string | null };
    assert.ok(working.actual_start_at);
    assert.equal(working.completed_at, null);

    assert.equal((await call('PATCH', `/tasks/${taskId}`, { status: 'DONE' })).status, 200);
    const done = await call('GET', `/tasks/${taskId}`);
    assert.equal(done.json.data.actualStartAt, working.actual_start_at);
    assert.ok(done.json.data.completedAt);
    assert.equal(done.json.data.actualDurationMinutes,
      actualDurationMinutes(String(done.json.data.actualStartAt), String(done.json.data.completedAt)));

    // 重开视为新的执行区间，清空实际起止；计划时段可单独清空
    assert.equal((await call('PATCH', `/tasks/${taskId}`, { status: 'TODO' })).status, 200);
    const reopened = db.prepare('SELECT actual_start_at, completed_at FROM tasks WHERE id=?').get(taskId) as
      { actual_start_at: string | null; completed_at: string | null };
    assert.equal(reopened.actual_start_at, null);
    assert.equal(reopened.completed_at, null);
    const cleared = await call('PATCH', `/tasks/${taskId}`, { plannedStartAt: null, plannedEndAt: null });
    assert.equal(cleared.json.data.plannedStartAt, null);
    assert.equal(cleared.json.data.plannedDurationMinutes, null);

    // 批量状态流转与单条同口径
    const batchTask = await call('POST', '/tasks', { projectId: pid, title: '批量时间任务' });
    const batchId = String(batchTask.json.data.id);
    assert.equal((await call('POST', '/tasks/batch', { ids: [batchId], patch: { status: 'IN_PROGRESS' } })).status, 200);
    const batchWorking = db.prepare('SELECT actual_start_at FROM tasks WHERE id=?').get(batchId) as { actual_start_at: string | null };
    assert.ok(batchWorking.actual_start_at);
    assert.equal((await call('POST', '/tasks/batch', { ids: [batchId], patch: { status: 'DONE' } })).status, 200);
    const batchDone = db.prepare('SELECT actual_start_at, completed_at FROM tasks WHERE id=?').get(batchId) as
      { actual_start_at: string | null; completed_at: string | null };
    assert.equal(batchDone.actual_start_at, batchWorking.actual_start_at);
    assert.ok(batchDone.completed_at);

    // 个人空间同样支持计划时段与自动实际时间
    const personal = await call('POST', '/personal/tasks', { title: '个人排期', plannedStartAt: start, plannedEndAt: end });
    assert.equal(personal.status, 200);
    const ptId = String(personal.json.data.id);
    assert.equal(personal.json.data.plannedDurationMinutes, 90);
    assert.equal((await call('PATCH', `/personal/tasks/${ptId}`, { status: 'IN_PROGRESS' })).status, 200);
    assert.equal((await call('PATCH', `/personal/tasks/${ptId}`, { status: 'DONE' })).status, 200);
    const ptDone = await call('GET', '/personal/tasks');
    const pt = (ptDone.json.data as unknown as Record<string, unknown>[]).find((x) => x.id === ptId)!;
    assert.ok(pt.actualStartAt);
    assert.ok(pt.completedAt);
    assert.equal(pt.actualDurationMinutes, actualDurationMinutes(String(pt.actualStartAt), String(pt.completedAt)));
  } finally {
    server.close();
    const ids = (db.prepare('SELECT id FROM tasks WHERE project_id=?').all(pid) as { id: string }[]).map((r) => r.id);
    for (const id of ids) {
      db.prepare('DELETE FROM activities WHERE task_id=?').run(id);
      db.prepare('DELETE FROM inbox WHERE task_id=?').run(id);
    }
    db.prepare('DELETE FROM tasks WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM personal_tasks WHERE user_id=?').run(a.id);
    db.prepare('DELETE FROM projects WHERE id=?').run(pid);
    db.prepare('DELETE FROM users WHERE id=?').run(a.id);
  }
});

test('企微卡片展示计划时段与耗时，回调按配置完成态并兜底实际开始', async () => {
  const cfg = getConfig();
  const ts = new Date().toISOString();
  const plannedStart = '2026-12-31T02:00:00.000Z';
  const plannedEnd = '2026-12-31T03:30:00.000Z';
  const actualStart = '2026-12-31T02:00:00.000Z';
  const completed = '2026-12-31T02:08:00.000Z';
  const plannedCard = buildTaskConfirmCard(cfg, {
    id: 't-card-time', title: '卡片时间', project_id: 'p-card-time', due_date: '2026-12-31',
    planned_start_at: plannedStart, planned_end_at: plannedEnd,
  }, 'ww-time-user');
  assert.match(String(plannedCard.sub_title_text), /计划 12-31 10:00–11:30（预计 1 小时 30 分钟）/);
  const doneCard = buildTaskConfirmCard(cfg, {
    id: 't-card-time', title: '卡片时间', project_id: 'p-card-time', due_date: '2026-12-31',
    actual_start_at: actualStart, completed_at: completed,
  }, 'ww-time-user');
  assert.match(String(doneCard.sub_title_text), /实际 12-31 10:00–10:08 · 耗时 8 分钟/);
  assert.match(chinaDateTimeLabel(actualStart), /2026-12-31 10:00/);

  db.prepare('DELETE FROM activities WHERE task_id=?').run('t-card-time');
  db.prepare('DELETE FROM inbox WHERE task_id=?').run('t-card-time');
  db.prepare('DELETE FROM tasks WHERE id=?').run('t-card-time');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-card-time');
  db.prepare('DELETE FROM users WHERE id=?').run('u-card-time');
  db.prepare('INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at,wecom_user_id) VALUES (?,?,?,?,?,?,?,?)')
    .run('u-card-time', '卡片时间成员', 'card_time', 'admin', null, '[]', ts, 'ww-time-user');
  db.prepare('INSERT INTO projects (id,name,code_prefix,owner_id,member_ids,visibility,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('p-card-time', '卡片时间项目', 'CTIME', 'u-card-time', '["u-card-time"]', 'private', 'ACTIVE', ts);
  db.prepare('INSERT INTO tasks (id,code,project_id,title,status,assignee_id,sort_order,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('t-card-time', 'CTIME-1', 'p-card-time', '卡片点完成', 'IN_PROGRESS', 'u-card-time', 0, 'u-card-time', ts, ts);
  const customCfg = structuredClone(cfg);
  customCfg.task.statuses = customCfg.task.statuses.map((s) => s.key === 'DONE' ? { ...s, key: 'FINISHED' as TaskStatus } : s);
  const key = makeCardEventKey(customCfg, 'ww-time-user', 't-card-time');
  const res = await handleTemplateCardEvent({ wecomUserId: 'ww-time-user', eventKey: key, config: customCfg });
  assert.equal(res.ok, true);
  const row = db.prepare('SELECT status, actual_start_at, completed_at, created_at FROM tasks WHERE id=?').get('t-card-time') as
    { status: string; actual_start_at: string | null; completed_at: string | null; created_at: string };
  assert.equal(row.status, 'FINISHED');
  assert.equal(row.actual_start_at, row.created_at);
  assert.ok(row.completed_at);

  db.prepare('DELETE FROM activities WHERE task_id=?').run('t-card-time');
  db.prepare('DELETE FROM inbox WHERE task_id=?').run('t-card-time');
  db.prepare('DELETE FROM tasks WHERE id=?').run('t-card-time');
  db.prepare('DELETE FROM projects WHERE id=?').run('p-card-time');
  db.prepare('DELETE FROM users WHERE id=?').run('u-card-time');
});
