'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const configPath = path.join(__dirname, '../shared/config.js');
const configSource = fs.readFileSync(configPath, 'utf8');
const Config = require(configPath);

test('DEFAULTS 保持关键默认开关与常量契约', () => {
  assert.equal(Config.OFFICIAL_DEEPSEEK_ORIGIN, 'https://api.deepseek.com');
  assert.equal(Config.DEFAULTS.autoSubmit, true);
  assert.equal(Config.DEFAULTS.autoPublishDiscussion, true);
  assert.equal(Config.DEFAULTS.imageDetail, 'high');
  assert.equal(Config.DEFAULTS.model, 'deepseek-flash');
  assert.equal(Config.DEFAULTS.baseUrl, 'https://api.deepseek.com');
  assert.equal(Config.DEFAULTS.requestTimeout, 60000);
  assert.equal(Config.DEFAULTS.maxRetries, 3);
  assert.equal(Config.PERSISTED_DISCUSS_LIMIT, 200);
  assert.equal(Config.FRAME_ACTIVITY_TTL_MS, 30000);
  assert.equal(Config.SELECTOR_FIELDS.length, 7);
  assert.ok(Object.isFrozen(Config));
  assert.ok(Object.isFrozen(Config.DEFAULTS));
  assert.ok(Object.isFrozen(Config.DEFAULTS.selectors));
});

test('UMD 导出在浏览器/SW 全局与无 URL 极简 VM 环境下均可用', () => {
  const ctx = vm.createContext({ globalThis: {} });
  ctx.globalThis = ctx;
  vm.runInContext(configSource, ctx);
  assert.ok(ctx.__moocConfig);
  assert.equal(ctx.__moocConfig.DEFAULTS.autoSubmit, true);
  // 未注入 URL 构造器时兜底解析器也能工作
  const ok = ctx.__moocConfig.validateBaseUrl('http://127.0.0.1:11434/v1/');
  assert.equal(ok.ok, true);
  assert.equal(ok.url, 'http://127.0.0.1:11434/v1');
  assert.equal(ok.originPattern, 'http://127.0.0.1/*');
  assert.equal(ok.isLoopback, true);
  assert.equal(ok.warning, '');

  const ipv6 = ctx.__moocConfig.validateBaseUrl('http://[::1]:8080/v1');
  assert.equal(ipv6.ok, true);
  assert.equal(ipv6.originPattern, 'http://[::1]/*');
  assert.equal(ipv6.isLoopback, true);
});

test('isOfficialDeepSeekUrl 严格匹配官方源并忽略大小写与默认端口', () => {
  assert.equal(Config.isOfficialDeepSeekUrl('https://api.deepseek.com'), true);
  assert.equal(Config.isOfficialDeepSeekUrl('https://api.deepseek.com/v1/chat/completions'), true);
  assert.equal(Config.isOfficialDeepSeekUrl('https://API.DEEPSEEK.COM:443/v1'), true);

  assert.equal(Config.isOfficialDeepSeekUrl('http://api.deepseek.com'), false);
  assert.equal(Config.isOfficialDeepSeekUrl('https://api.deepseek.com:8443'), false);
  assert.equal(Config.isOfficialDeepSeekUrl('https://api.deepseek.com.evil.com'), false);
  assert.equal(Config.isOfficialDeepSeekUrl('https://proxy.example.com/v1'), false);
  assert.equal(Config.isOfficialDeepSeekUrl(''), false);
  assert.equal(Config.isOfficialDeepSeekUrl(null), false);
});

test('normalizeModelForBaseUrl 仅在官方端点映射旧模型，自定义端点原样保留', () => {
  assert.deepEqual(
    Config.normalizeModelForBaseUrl('deepseek-chat', 'https://api.deepseek.com'),
    { model: 'deepseek-flash', migrated: true, from: 'deepseek-chat' }
  );
  assert.deepEqual(
    Config.normalizeModelForBaseUrl('deepseek-reasoner', 'https://api.deepseek.com/v1'),
    { model: 'deepseek-v4-pro', migrated: true, from: 'deepseek-reasoner' }
  );
  assert.deepEqual(
    Config.normalizeModelForBaseUrl('deepseek-flash', 'https://api.deepseek.com'),
    { model: 'deepseek-flash', migrated: false, from: null }
  );
  // 自定义兼容接口必须保留 deepseek-chat / deepseek-reasoner
  assert.deepEqual(
    Config.normalizeModelForBaseUrl('deepseek-chat', 'https://relay.example.com/v1'),
    { model: 'deepseek-chat', migrated: false, from: null }
  );
  assert.deepEqual(
    Config.normalizeModelForBaseUrl('deepseek-reasoner', 'http://127.0.0.1:11434/v1'),
    { model: 'deepseek-reasoner', migrated: false, from: null }
  );
  // 防止命中 Object.prototype 继承属性
  assert.deepEqual(
    Config.normalizeModelForBaseUrl('toString', 'https://api.deepseek.com'),
    { model: 'toString', migrated: false, from: null }
  );
  assert.deepEqual(
    Config.normalizeModelForBaseUrl('   ', 'https://api.deepseek.com'),
    { model: 'deepseek-flash', migrated: false, from: null }
  );
});

test('validateBaseUrl 校验协议、查询/片段、凭据、端口剥离及明文 HTTP 告警', () => {
  const official = Config.validateBaseUrl('https://api.deepseek.com///');
  assert.equal(official.ok, true);
  assert.equal(official.url, 'https://api.deepseek.com');
  assert.equal(official.originPattern, 'https://api.deepseek.com/*');
  assert.equal(official.isHttp, false);
  assert.equal(official.isLoopback, false);
  assert.equal(official.warning, '');

  const customPort = Config.validateBaseUrl('https://relay.example.com:8443/v1/');
  assert.equal(customPort.ok, true);
  assert.equal(customPort.url, 'https://relay.example.com:8443/v1');
  assert.equal(customPort.originPattern, 'https://relay.example.com/*');

  // 本机 http:// 不产生告警，且 originPattern 不带端口
  for (const raw of [
    'http://localhost:11434/v1',
    'http://127.0.0.1:8000/v1/',
    'http://[::1]:8080/v1'
  ]) {
    const res = Config.validateBaseUrl(raw);
    assert.equal(res.ok, true, raw);
    assert.equal(res.isHttp, true, raw);
    assert.equal(res.isLoopback, true, raw);
    assert.equal(res.warning, '', raw);
    assert.ok(!res.originPattern.includes(':11434') && !res.originPattern.includes(':8000') && !res.originPattern.includes(':8080'));
  }

  // 非本机局域网 http:// 允许但给出非阻塞明文传输告警
  const lan = Config.validateBaseUrl('http://192.168.1.20:8000/v1/');
  assert.equal(lan.ok, true);
  assert.equal(lan.url, 'http://192.168.1.20:8000/v1');
  assert.equal(lan.originPattern, 'http://192.168.1.20/*');
  assert.equal(lan.isHttp, true);
  assert.equal(lan.isLoopback, false);
  assert.match(lan.warning, /明文 HTTP/);

  // 拒绝非法输入：空值、非 http(s)、含 ?/#（含尾部空 ?/#）、含凭据
  const invalidCases = [
    '',
    '   ',
    'ftp://example.com/v1',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://proxy.example.com/v1?key=1',
    'https://proxy.example.com/v1?',
    'https://proxy.example.com/v1#frag',
    'https://proxy.example.com/v1#',
    'https://user:pass@proxy.example.com/v1',
    'https://user@proxy.example.com/v1',
    'not-a-url'
  ];
  for (const bad of invalidCases) {
    const res = Config.validateBaseUrl(bad);
    assert.equal(res.ok, false, `expected reject: ${bad}`);
    assert.ok(res.error.length > 0, `expected error message: ${bad}`);
  }
});

test('buildChatCompletionsUrl 规范拼接并避免重复 /chat/completions', () => {
  assert.equal(
    Config.buildChatCompletionsUrl(''),
    'https://api.deepseek.com/chat/completions'
  );
  assert.equal(
    Config.buildChatCompletionsUrl(null),
    'https://api.deepseek.com/chat/completions'
  );
  assert.equal(
    Config.buildChatCompletionsUrl('https://proxy.example.com/v1/'),
    'https://proxy.example.com/v1/chat/completions'
  );
  assert.equal(
    Config.buildChatCompletionsUrl('https://proxy.example.com/v1/chat/completions/'),
    'https://proxy.example.com/v1/chat/completions'
  );
  assert.throws(() => Config.buildChatCompletionsUrl('https://proxy.example.com/v1?x=1'), /查询参数/);
  assert.throws(() => Config.buildChatCompletionsUrl('https://u:p@proxy.example.com/v1'), /用户名或密码/);
});

test('safeDeepMerge 阻止 __proto__/constructor/prototype 污染且不修改入参', () => {
  const base = { a: 1, nested: { keep: true, num: 2 } };
  const malicious = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},"prototype":{"polluted3":true},"nested":{"num":0,"ignored":null,"undef":null},"flag":false,"empty":""}'
  );
  const merged = Config.safeDeepMerge(base, malicious);

  assert.equal(({}).polluted, undefined);
  assert.equal(({}).polluted2, undefined);
  assert.equal(({}).polluted3, undefined);
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal(merged.polluted, undefined);
  assert.equal(Object.hasOwn(merged, 'constructor'), false);
  assert.equal(Object.hasOwn(merged, 'prototype'), false);

  assert.equal(merged.a, 1);
  assert.equal(merged.flag, false);
  assert.equal(merged.empty, '');
  assert.deepEqual(merged.nested, { keep: true, num: 0 });
  // 不修改入参
  assert.equal(base.nested.num, 2);
});

test('clampNumber 边界裁剪、取整与非法输入兜底', () => {
  assert.equal(Config.clampNumber(0, 0, 2, 0.2), 0);
  assert.equal(Config.clampNumber('1.5', 0, 2, 0.2), 1.5);
  assert.equal(Config.clampNumber(-5, 0, 2, 0.2), 0);
  assert.equal(Config.clampNumber(99, 0, 2, 0.2), 2);
  assert.equal(Config.clampNumber('2.6', 1, 5, 3, { round: true }), 3);

  for (const bad of [null, undefined, true, false, '', '   ', NaN, Infinity, -Infinity, {}, [], Symbol('x')]) {
    assert.equal(Config.clampNumber(bad, 1, 5, 3), 3);
  }
});

test('normalizeSettings 规范化数值/开关/选择器/模型并保留无效 Base URL 以显式报错', () => {
  const normalized = Config.normalizeSettings({
    apiKey: '  sk-abc  ',
    baseUrl: 'https://api.deepseek.com/',
    model: 'deepseek-chat',
    temperature: 9,
    playbackRate: 0.1,
    pollInterval: 100,
    requestTimeout: 999999,
    maxRetries: 0,
    imageDetail: 'LOW',
    autoSubmit: false,
    autoPublishDiscussion: 'not-a-bool',
    selectors: {
      video: '  video.main  ',
      extraUnknown: '.ignored'
    }
  });

  assert.equal(normalized.apiKey, 'sk-abc');
  assert.equal(normalized.baseUrl, 'https://api.deepseek.com');
  assert.equal(normalized.model, 'deepseek-flash');
  assert.equal(normalized.temperature, 2);
  assert.equal(normalized.playbackRate, 0.5);
  assert.equal(normalized.pollInterval, 800);
  assert.equal(normalized.requestTimeout, 300000);
  assert.equal(normalized.maxRetries, 1);
  assert.equal(normalized.imageDetail, 'low');
  assert.equal(normalized.autoSubmit, false);
  // 非布尔值回退默认值 true
  assert.equal(normalized.autoPublishDiscussion, true);
  assert.equal(normalized.selectors.video, 'video.main');
  assert.equal(Object.hasOwn(normalized.selectors, 'extraUnknown'), false);

  // 无效 imageDetail 回退 'high'；无效 baseUrl 保留原值让调用方显式失败
  const badUrl = Config.normalizeSettings({
    baseUrl: 'ftp://invalid.example.com',
    imageDetail: 'ultra'
  });
  assert.equal(badUrl.baseUrl, 'ftp://invalid.example.com');
  assert.equal(badUrl.imageDetail, 'high');
});

test('redactSettings 脱敏 apiKey、幂等且不修改原对象', () => {
  const raw = { apiKey: 'sk-secret', model: 'deepseek-flash', selectors: { video: 'video' } };
  const once = Config.redactSettings(raw);
  assert.equal(Object.hasOwn(once, 'apiKey'), false);
  assert.equal(once.hasApiKey, true);
  assert.equal(raw.apiKey, 'sk-secret');

  const twice = Config.redactSettings(once);
  assert.equal(Object.hasOwn(twice, 'apiKey'), false);
  assert.equal(twice.hasApiKey, true);

  const empty = Config.redactSettings({ apiKey: '   ' });
  assert.equal(empty.hasApiKey, false);
  assert.equal(Object.hasOwn(empty, 'apiKey'), false);
});

test('isCourseUrl 仅匹配 https 协议的 icourse163.org 域名', () => {
  assert.equal(Config.isCourseUrl('https://www.icourse163.org/learn/BIT-1001'), true);
  assert.equal(Config.isCourseUrl('https://icourse163.org/'), true);
  assert.equal(Config.isCourseUrl('https://spoc.sub.icourse163.org/course'), true);

  assert.equal(Config.isCourseUrl('http://www.icourse163.org/learn/BIT-1001'), false);
  assert.equal(Config.isCourseUrl('https://evil-icourse163.org/learn/1'), false);
  assert.equal(Config.isCourseUrl('https://icourse163.org.evil.com/learn/1'), false);
  assert.equal(Config.isCourseUrl('chrome://extensions/'), false);
  assert.equal(Config.isCourseUrl(''), false);
  assert.equal(Config.isCourseUrl(null), false);
});
