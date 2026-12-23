import test from 'node:test';
import assert from 'node:assert/strict';
import { businessToday, businessDayStartIso, portOf, BUSINESS_TZ } from '../server/env.ts';
import { validDate, validateTaskFields } from '../server/validation.ts';
import { getConfig, maskSecrets, publicConfigFor, validateConfig, mergeConfig, isValidAesKey,
  DEFAULT_HOME_LAYOUT, normalizeHomeLayout, validateHomeLayout } from '../server/config.ts';
import { encryptWecomMessage, decryptWecomMessage, verifyWecomSignature, wecomSignature } from '../server/wecomCrypto.ts';

test('业务时区自然日与去重起点一致', () => {
  const today = businessToday();
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  const start = businessDayStartIso();
  assert.match(start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  // 起点换算回业务时区应为当天 00:00
  assert.equal(businessToday(new Date(start)), today);
  assert.equal(BUSINESS_TZ, 'Asia/Shanghai');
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
