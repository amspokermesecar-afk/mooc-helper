'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT_DIR = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT_DIR, 'background.js'), 'utf8');

const EXT_ID = 'test-ext-id';
const EXT_BASE = `chrome-extension://${EXT_ID}/`;

const COURSE_SENDER = Object.freeze({
  id: EXT_ID,
  tab: Object.freeze({ id: 11, url: 'https://www.icourse163.org/learn/TEST-1001' }),
  url: 'https://www.icourse163.org/learn/TEST-1001',
  frameId: 0
});

function makeCourseSender(tabId = 11, frameId = 0, url = 'https://www.icourse163.org/learn/TEST-1001') {
  return {
    id: EXT_ID,
    tab: { id: tabId, url: 'https://www.icourse163.org/learn/TEST-1001' },
    url,
    frameId
  };
}

const POPUP_SENDER = Object.freeze({
  id: EXT_ID,
  url: `${EXT_BASE}popup/popup.html`
});

const OPTIONS_TAB_SENDER = Object.freeze({
  id: EXT_ID,
  tab: Object.freeze({ id: 99, url: `${EXT_BASE}options/options.html` }),
  url: `${EXT_BASE}options/options.html`,
  frameId: 0
});

const UNTRUSTED_WEB_SUBFRAME_SENDER = Object.freeze({
  id: EXT_ID,
  tab: Object.freeze({ id: 77, url: 'https://evil.example.com/page' }),
  url: `${EXT_BASE}options/options.html`,
  frameId: 2
});

const OTHER_WEB_SENDER = Object.freeze({
  id: EXT_ID,
  tab: Object.freeze({ id: 78, url: 'https://evil.example.com/page' }),
  url: 'https://evil.example.com/page',
  frameId: 0
});

const FOREIGN_EXT_SENDER = Object.freeze({
  id: 'foreign-ext-id',
  url: `${EXT_BASE}options/options.html`
});

function worker(answer, settings = {}, overrides = {}) {
  const sessionState = new Map();
  const localState = new Map([
    ['settings', { apiKey: 'fake', ...settings }]
  ]);
  const broadcasts = [];
  const accessLevels = [];
  const openedOptionsCalls = [];
  const createdTabs = [];
  let listener;
  let onRemoved;
  let onUpdated;
  let onStorageChanged;

  const tabsSendMessageImpl =
    overrides.tabsSendMessage ||
    (async (id, msg, opts) => {
      broadcasts.push([id, msg.type, opts, msg]);
      return { ok: true };
    });

  const tabsQueryImpl =
    overrides.tabsQuery ||
    (async () => [{ id: 11, url: 'https://www.icourse163.org/learn/TEST-1001' }]);

  const tabsGetImpl =
    overrides.tabsGet ||
    (async (id) => ({
      id,
      title: '测试课程',
      url: 'https://www.icourse163.org/learn/TEST-1001'
    }));

  const ctx = vm.createContext({
    AbortController,
    Uint8Array,
    URL,
    btoa,
    Buffer,
    Date: overrides.Date || Date,
    clearTimeout,
    setTimeout,
    clearInterval,
    setInterval,
    console,
    importScripts: (...scripts) => {
      for (const rel of scripts) {
        const full = path.join(ROOT_DIR, rel);
        vm.runInContext(fs.readFileSync(full, 'utf8'), ctx, { filename: full });
      }
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '' },
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(answer) } }]
        })
    }),
    ...overrides.globals,
    chrome: {
      runtime: {
        id: EXT_ID,
        getURL: (p = '') => `${EXT_BASE}${p}`,
        getPlatformInfo: (cb) => { if (cb) cb({ os: 'win' }); },
        openOptionsPage:
          'openOptionsPage' in overrides
            ? overrides.openOptionsPage
            : async () => {
                openedOptionsCalls.push(Date.now());
              },
        onMessage: { addListener: (fn) => { listener = fn; } }
      },
      storage: {
        local: {
          setAccessLevel: async (opts) => { accessLevels.push(opts); },
          get: async (key) => {
            if (typeof key === 'string') return { [key]: localState.get(key) };
            return Object.fromEntries(localState.entries());
          },
          set: async (values) => {
            Object.entries(values).forEach(([k, v]) => localState.set(k, v));
          },
          remove: async (key) => { localState.delete(key); }
        },
        session: {
          get: async (key) => ({ [key]: sessionState.get(key) }),
          set: async (values) => {
            Object.entries(values).forEach(([k, v]) => sessionState.set(k, v));
          },
          remove: async (key) => { sessionState.delete(key); }
        },
        onChanged: { addListener: (fn) => { onStorageChanged = fn; } }
      },
      tabs: {
        query: tabsQueryImpl,
        get: tabsGetImpl,
        create:
          'tabsCreate' in overrides
            ? overrides.tabsCreate
            : async (opts) => {
                createdTabs.push(opts);
                return { id: 100, ...opts };
              },
        sendMessage: tabsSendMessageImpl,
        onRemoved: { addListener: (fn) => { onRemoved = fn; } },
        onUpdated: { addListener: (fn) => { onUpdated = fn; } }
      }
    }
  });
  ctx.globalThis = ctx;

  vm.runInContext(source, ctx, { filename: path.join(ROOT_DIR, 'background.js') });

  return {
    broadcasts,
    accessLevels,
    openedOptionsCalls,
    createdTabs,
    sessionState,
    localState,
    removeTab: async (id) => {
      onRemoved(id);
      await new Promise(setImmediate);
    },
    updateTab: async (id, changeInfo, tab) => {
      onUpdated(id, changeInfo, tab);
      await new Promise(setImmediate);
    },
    emitStorageChange: (changes, area = 'local') => onStorageChanged(changes, area),
    send: (message, sender = COURSE_SENDER) =>
      new Promise((resolve) => {
        const pending = listener(message, sender, resolve);
        if (!pending) resolve(undefined);
      })
  };
}

const choice = { question: '选择一项', type: 'single', options: [{ index: 0 }, { index: 1 }] };
const ask = (answer, payload = choice, settings = {}, overrides = {}) =>
  worker(answer, settings, overrides).send({ type: 'ASK_AI', payload }, COURSE_SENDER);

// ---- 原有回归用例（适配 Wave 2 发送方鉴权与配置注入） ----

test('启动时将 storage.local 访问级别限制为 TRUSTED_CONTEXTS', () => {
  const service = worker({});
  assert.equal(service.accessLevels.length, 1);
  assert.equal(service.accessLevels[0].accessLevel, 'TRUSTED_CONTEXTS');
});

test('选择题拒绝把 null、布尔值或空字符串当下标', async () => {
  for (const value of [null, true, '']) {
    assert.equal((await ask({ answer: [value] })).ok, false);
  }
});

test('单选题拒绝两个不同下标，仍兼容数字字符串和标量值', async () => {
  assert.equal((await ask({ answer: [0, 1] })).ok, false);
  assert.equal((await ask({ answer: ['1'] })).answer[0], 1);
  // 标量单选兼容
  assert.deepEqual([...(await ask({ answer: 1 })).answer], [1]);
  assert.deepEqual([...(await ask({ answer: 'B' })).answer], [1]);
  // 多选题拒绝标量
  const multi = { question: '多选', type: 'multi', options: [{ index: 0 }, { index: 1 }] };
  assert.equal((await ask({ answer: 1 }, multi)).ok, false);
});

test('多空题拒绝缺项和占位对象，保留数字零', async () => {
  const fill = { question: '两个空', type: 'fill', blankCount: 2 };
  assert.equal((await ask({ answers: ['甲'] }, fill)).ok, false);
  assert.equal((await ask({ answers: ['甲', {}] }, fill)).ok, false);
  assert.equal((await ask({ answers: ['', '乙'] }, fill)).ok, false);
  assert.equal((await ask({ answers: ['甲', 0] }, fill)).answers[1], '0');
});

test('简答和讨论拒绝空值及结构化对象', async () => {
  for (const type of ['essay', 'discuss']) {
    assert.equal((await ask({ answer: {} }, { question: '题目', type })).ok, false);
    assert.equal((await ask({ answer: ' ' }, { question: '题目', type })).ok, false);
  }
});

test('读取响应正文时也受请求超时限制', async () => {
  const service = worker({}, { maxRetries: 1 }, {
    globals: {
      setTimeout: (fn) => setTimeout(fn, 0),
      fetch: async (_url, { signal }) => ({
        ok: true,
        status: 200,
        headers: { get: () => '' },
        text: () =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('timeout'), { name: 'AbortError' }))
            );
          })
      })
    }
  });
  const result = await service.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TIMEOUT');
  assert.match(result.error, /请求超时/);
});

test('连接测试使用表单参数，不取旧 Key，且强制 1 次尝试与 <=20s 超时', async () => {
  let authorization;
  let fetchCalls = 0;
  const service = worker({}, { apiKey: 'saved' }, {
    globals: {
      fetch: async (_url, { headers }) => {
        fetchCalls++;
        authorization = headers.Authorization;
        return {
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () => '{"choices":[{"message":{"content":"{\\"answer\\":[1]}"}}]}'
        };
      }
    }
  });

  // 表单未填 apiKey 时绝不回退到已保存的 'saved'
  const noKey = await service.send({ type: 'TEST_API', config: {} }, OPTIONS_TAB_SENDER);
  assert.equal(noKey.ok, false);
  assert.equal(noKey.code, 'MISSING_API_KEY');
  assert.equal(noKey.fatal, true);
  assert.equal(fetchCalls, 0);

  // 使用表单 preview Key
  const result = await service.send(
    { type: 'TEST_API', config: { apiKey: 'preview' } },
    OPTIONS_TAB_SENDER
  );
  assert.equal(result.ok, true);
  assert.equal(authorization, 'Bearer preview');

  // 即使 config.maxRetries = 5、requestTimeout = 120000，TEST_API 也只尝试 1 次且超时不超 20s
  let retryCalls = 0;
  const timeoutSeen = [];
  const retryService = worker({}, {}, {
    globals: {
      setTimeout: (fn, ms) => {
        timeoutSeen.push(ms);
        return setTimeout(fn, ms);
      },
      fetch: async () => {
        retryCalls++;
        return { ok: false, status: 500, headers: { get: () => '' }, text: async () => 'upstream err' };
      }
    }
  });
  const failed = await retryService.send(
    { type: 'TEST_API', config: { apiKey: 'k', maxRetries: 5, requestTimeout: 120000 } },
    POPUP_SENDER
  );
  assert.equal(failed.ok, false);
  assert.equal(retryCalls, 1);
  assert.ok(timeoutSeen.every((ms) => ms <= 20000), `expected <= 20000ms, got ${JSON.stringify(timeoutSeen)}`);
});

test('运行状态只在同一个标签页恢复，并广播启动和停止', async () => {
  const service = worker({});
  const first = makeCourseSender(11, 0);
  const second = makeCourseSender(12, 0);
  const status = { type: 'GET_TAB_RUNNING' };

  assert.equal((await service.send({ type: 'SET_TAB_RUNNING', on: true }, first))?.ok, true);
  assert.equal((await service.send(status, first)).on, true);
  assert.equal((await service.send(status, second)).on, false);
  assert.equal((await service.send({ type: 'SET_TAB_RUNNING', on: false }, first)).ok, true);
  assert.equal((await service.send(status, first)).on, false);
  assert.deepEqual(
    service.broadcasts.map(([id, type]) => [id, type]),
    [[11, 'START'], [11, 'STOP']]
  );
  await service.send({ type: 'SET_TAB_RUNNING', on: true }, first);
  await service.removeTab(11);
  assert.equal((await service.send(status, first)).on, false);

  // 导航离开课程页后也自动清理运行态
  await service.send({ type: 'SET_TAB_RUNNING', on: true }, first);
  await service.updateTab(11, { status: 'complete' }, { id: 11, url: 'https://example.com/' });
  assert.equal((await service.send(status, first)).on, false);
});

test('Base URL 兼容 /v1 和已含 /chat/completions 的写法', async () => {
  const seen = [];
  const service = worker({ answer: [1] }, {}, {
    globals: {
      fetch: async (url) => {
        seen.push(url);
        return {
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () => '{"choices":[{"message":{"content":"{\\"answer\\":[1]}"}}]}'
        };
      }
    }
  });
  await service.send(
    { type: 'TEST_API', config: { apiKey: 'k', baseUrl: 'https://proxy.example.com/v1/' } },
    OPTIONS_TAB_SENDER
  );
  await service.send(
    { type: 'TEST_API', config: { apiKey: 'k', baseUrl: 'https://proxy.example.com/v1/chat/completions' } },
    OPTIONS_TAB_SENDER
  );
  assert.deepEqual(seen, [
    'https://proxy.example.com/v1/chat/completions',
    'https://proxy.example.com/v1/chat/completions'
  ]);
});

test('选择题兼容字母下标，多选支持多字母', async () => {
  assert.equal((await ask({ answer: ['B'] })).answer[0], 1);
  const multi = { question: '多选', type: 'multi', options: [{ index: 0 }, { index: 1 }, { index: 2 }] };
  assert.deepEqual([...(await ask({ answer: ['a', 'C'] }, multi)).answer], [0, 2]);
});

// ---- 图片内联代拉：正向回退 + 凭据隔离 + SSRF/明文 HTTP 防护 ----

test('远端图片被模型拒收时安全代拉转 data URI，且仅对 icourse163.org 带 credentials: include', async () => {
  const imageFetches = [];
  const bodies = [];
  const service = worker({}, { maxRetries: 1 }, {
    globals: {
      fetch: async (url, init) => {
        if (!url.endsWith('/chat/completions')) {
          imageFetches.push({ url, credentials: init.credentials });
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
            arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer
          };
        }
        bodies.push(JSON.parse(init.body));
        if (bodies.length === 1) {
          return { ok: false, status: 400, headers: { get: () => '' }, text: async () => 'failed to download image url' };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () => '{"choices":[{"message":{"content":"{\\"answer\\":[0]}"}}]}'
        };
      }
    }
  });

  const payload = {
    question: '',
    type: 'single',
    options: [{ index: 0, text: 'A' }, { index: 1, text: 'B' }],
    images: [
      { url: 'https://img.example.com/q.png', label: '题干图片 1' },
      { url: 'http://edu-image.nosdn.127.net/q.png', label: '题干图片 2' },
      { url: 'https://www.icourse163.org/img/q.png', label: '题干图片 3' }
    ]
  };
  const res = await service.send({ type: 'ASK_AI', payload }, COURSE_SENDER);
  assert.equal(res.ok, true);
  assert.deepEqual([...res.answer], [0]);
  assert.equal(bodies.length, 2);

  const byUrl = new Map(imageFetches.map((f) => [f.url, f.credentials]));
  assert.equal(byUrl.get('https://img.example.com/q.png'), 'omit');
  assert.equal(byUrl.get('https://edu-image.nosdn.127.net/q.png'), 'omit');
  assert.equal(byUrl.get('https://www.icourse163.org/img/q.png'), 'include');

  const retryImgs = bodies[1].messages[1].content.filter((part) => part.type === 'image_url');
  assert.equal(retryImgs.length, 3);
  for (const part of retryImgs) {
    assert.match(part.image_url.url, /^data:image\/png;base64,/);
  }
});

test('图片代拉拒绝第三方明文 HTTP、回环地址与元数据/私网地址（SSRF 防护）', async () => {
  const fetchedImageUrls = [];
  const service = worker({}, { maxRetries: 1 }, {
    globals: {
      fetch: async (url) => {
        if (!url.endsWith('/chat/completions')) {
          fetchedImageUrls.push(url);
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'image/png' },
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
          };
        }
        return {
          ok: false,
          status: 400,
          headers: { get: () => '' },
          text: async () => 'failed to download image url'
        };
      }
    }
  });

  const dangerousUrls = [
    'http://img.example.com/q.png',
    'http://127.0.0.1/secret.png',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1/internal.png',
    'https://[::1]/loopback.png',
    'https://user:pass@img.example.com/q.png'
  ];

  const res = await service.send(
    {
      type: 'ASK_AI',
      payload: {
        question: 'SSRF 测试',
        type: 'single',
        options: [{ index: 0, text: 'A' }, { index: 1, text: 'B' }],
        images: dangerousUrls.map((url, i) => ({ url, label: `图 ${i + 1}` }))
      }
    },
    COURSE_SENDER
  );
  assert.equal(res.ok, false);
  assert.deepEqual(fetchedImageUrls, []);
});

// ---- 鉴权矩阵与废弃消息清理 ----

test('废弃的 SAVE_SETTINGS 消息被拒绝', async () => {
  const service = worker({});
  const res = await service.send({ type: 'SAVE_SETTINGS', settings: { apiKey: 'hack' } }, OPTIONS_TAB_SENDER);
  assert.equal(res.ok, false);
  assert.match(res.error, /未知消息类型/);
});

test('sender 鉴权矩阵：popup、全标签 options_page、课程内容脚本与非可信网页子帧', async () => {
  const service = worker({ answer: [1] });

  // TEST_API 与 PROBE_ALL_FRAMES 允许 popup 和全标签 options_page
  assert.equal((await service.send({ type: 'TEST_API', config: { apiKey: 'k' } }, POPUP_SENDER)).ok, true);
  assert.equal((await service.send({ type: 'TEST_API', config: { apiKey: 'k' } }, OPTIONS_TAB_SENDER)).ok, true);
  assert.equal((await service.send({ type: 'PROBE_ALL_FRAMES', tabId: 11 }, POPUP_SENDER)).ok, true);
  assert.equal((await service.send({ type: 'PROBE_ALL_FRAMES', tabId: 11 }, OPTIONS_TAB_SENDER)).ok, true);

  // 拒绝课程页内容脚本、嵌入网页里的扩展子帧、普通网页、外部扩展
  for (const badSender of [COURSE_SENDER, UNTRUSTED_WEB_SUBFRAME_SENDER, OTHER_WEB_SENDER, FOREIGN_EXT_SENDER]) {
    assert.equal((await service.send({ type: 'TEST_API', config: { apiKey: 'k' } }, badSender)).ok, false);
    assert.equal((await service.send({ type: 'PROBE_ALL_FRAMES', tabId: 11 }, badSender)).ok, false);
  }

  // ASK_AI 仅允许课程内容脚本
  assert.equal((await service.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER)).ok, true);
  for (const badSender of [POPUP_SENDER, OPTIONS_TAB_SENDER, UNTRUSTED_WEB_SUBFRAME_SENDER, OTHER_WEB_SENDER]) {
    assert.equal((await service.send({ type: 'ASK_AI', payload: choice }, badSender)).ok, false);
  }

  // 内容脚本不能控制或查询其他标签页的运行状态
  assert.equal(
    (await service.send({ type: 'SET_TAB_RUNNING', tabId: 99, on: true }, COURSE_SENDER)).ok,
    false
  );
  assert.equal(
    (await service.send({ type: 'GET_TAB_RUNNING', tabId: 99 }, COURSE_SENDER)).ok,
    false
  );
  // 可信页面可以跨 tab 控制
  assert.equal(
    (await service.send({ type: 'SET_TAB_RUNNING', tabId: 11, on: true }, POPUP_SENDER)).ok,
    true
  );
  assert.equal(
    (await service.send({ type: 'GET_TAB_RUNNING', tabId: 11 }, POPUP_SENDER)).on,
    true
  );
});

// ---- 官方 vs 自定义端点作用域（LEGACY_MODELS & deepseek-v4-pro 视觉拦截） ----

test('LEGACY_MODELS 与 deepseek-v4-pro 视觉限制仅作用于官方 DeepSeek 源', async () => {
  const sentModels = [];
  const makeFetch = () => async (_url, { body }) => {
    sentModels.push(JSON.parse(body).model);
    return {
      ok: true,
      status: 200,
      headers: { get: () => '' },
      text: async () => '{"choices":[{"message":{"content":"{\\"answer\\":[0]}"}}]}'
    };
  };

  // 官方源 + deepseek-chat -> 自动映射到 deepseek-flash
  const officialChat = worker({}, { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' }, {
    globals: { fetch: makeFetch() }
  });
  assert.equal((await officialChat.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER)).ok, true);
  assert.equal(sentModels.at(-1), 'deepseek-flash');

  // 自定义端点 + deepseek-chat -> 保留 deepseek-chat
  const customChat = worker({}, { baseUrl: 'https://relay.example.com/v1', model: 'deepseek-chat' }, {
    globals: { fetch: makeFetch() }
  });
  assert.equal((await customChat.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER)).ok, true);
  assert.equal(sentModels.at(-1), 'deepseek-chat');

  const imgPayload = {
    question: '看图选答案',
    type: 'single',
    options: [{ index: 0, text: 'A' }, { index: 1, text: 'B' }],
    images: [{ url: 'https://img.example.com/a.png', label: '题干图片' }]
  };

  // 官方源 + deepseek-v4-pro + 图片 -> UNSUPPORTED_VISION_MODEL, fatal: true
  const officialVision = worker({}, { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' });
  const blocked = await officialVision.send({ type: 'ASK_AI', payload: imgPayload }, COURSE_SENDER);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'UNSUPPORTED_VISION_MODEL');
  assert.equal(blocked.fatal, true);

  // 自定义端点 + deepseek-v4-pro + 图片 -> 放行
  const customVision = worker({}, { baseUrl: 'https://relay.example.com/v1', model: 'deepseek-v4-pro' }, {
    globals: { fetch: makeFetch() }
  });
  assert.equal((await customVision.send({ type: 'ASK_AI', payload: imgPayload }, COURSE_SENDER)).ok, true);
  assert.equal(sentModels.at(-1), 'deepseek-v4-pro');
});

// ---- 结构化致命错误、response_format 400 回退、平衡 JSON 解析 ----

test('ASK_AI 对 401/402/404 返回结构化 fatal 错误且不重试', async () => {
  const cases = [
    [401, 'AUTH_ERROR'],
    [402, 'PAYMENT_REQUIRED'],
    [404, 'NOT_FOUND']
  ];
  for (const [status, expectedCode] of cases) {
    let calls = 0;
    const service = worker({}, { maxRetries: 3 }, {
      globals: {
        fetch: async () => {
          calls++;
          return {
            ok: false,
            status,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ error: { message: `http ${status}` } })
          };
        }
      }
    });
    const res = await service.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER);
    assert.equal(res.ok, false);
    assert.equal(res.status, status);
    assert.equal(res.code, expectedCode);
    assert.equal(res.fatal, true);
    assert.equal(res.retryable, false);
    assert.equal(calls, 1);
  }
});

test('自定义端点对 response_format 返回 400 时自动去掉该字段重试一次', async () => {
  const seenBodies = [];
  const service = worker({}, { baseUrl: 'https://relay.example.com/v1', maxRetries: 1 }, {
    globals: {
      fetch: async (_url, { body }) => {
        const parsed = JSON.parse(body);
        seenBodies.push(parsed);
        if (seenBodies.length === 1) {
          return {
            ok: false,
            status: 400,
            headers: { get: () => '' },
            text: async () => JSON.stringify({ error: { message: 'response_format json_object is not supported' } })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () => '{"choices":[{"message":{"content":"{\\"answer\\":[1]}"}}]}'
        };
      }
    }
  });
  const res = await service.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER);
  assert.equal(res.ok, true);
  assert.deepEqual([...res.answer], [1]);
  assert.equal(seenBodies.length, 2);
  assert.deepEqual(seenBodies[0].response_format, { type: 'json_object' });
  assert.equal(seenBodies[1].response_format, undefined);
});

test('平衡 JSON 解析器能跳过正文里的 {1, 2} 并准确提取答案对象', async () => {
  const prose = '集合 A = {1, 2} 与集合 B = {3, 4} 不相交，因此答案为 {"answer":[1],"reason":"A={1,2}"}';
  const service = worker({}, {}, {
    globals: {
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '' },
        text: async () => JSON.stringify({ choices: [{ message: { content: prose } }] })
      })
    }
  });
  const res = await service.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER);
  assert.equal(res.ok, true);
  assert.deepEqual([...res.answer], [1]);
});

// ---- 停止中止在途请求 & 写队列隔离 ----

test('SET_TAB_RUNNING(on:false) 中止在途 ASK_AI 并忽略缺失接收端错误', async () => {
  let fetchAborted = false;
  const service = worker({}, { maxRetries: 1 }, {
    tabsSendMessage: async (_id, msg) => {
      if (msg.type === 'STOP') {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      return { ok: true };
    },
    globals: {
      fetch: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            fetchAborted = true;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        })
    }
  });

  const inflight = service.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER);
  await new Promise((r) => setTimeout(r, 15));

  const stopRes = await service.send({ type: 'SET_TAB_RUNNING', tabId: 11, on: false }, POPUP_SENDER);
  assert.equal(stopRes.ok, true);

  const askRes = await inflight;
  assert.equal(fetchAborted, true);
  assert.equal(askRes.ok, false);
  assert.equal(askRes.code, 'ABORTED');
});

test('GET_TAB_RUNNING 脱离写命令队列，不被阻塞的 SET_TAB_RUNNING 拖慢', async () => {
  let releaseStart;
  const service = worker({}, {}, {
    tabsSendMessage: async (_id, msg) => {
      if (msg.type === 'START') {
        await new Promise((r) => { releaseStart = r; });
      }
      return { ok: true };
    }
  });

  const startPromise = service.send({ type: 'SET_TAB_RUNNING', tabId: 11, on: true }, POPUP_SENDER);
  await new Promise((r) => setTimeout(r, 10));

  // START 仍在等待 tabs.sendMessage 返回时，GET_TAB_RUNNING 应立即完成
  const readRes = await service.send({ type: 'GET_TAB_RUNNING' }, COURSE_SENDER);
  assert.equal(readRes.ok, true);
  assert.equal(readRes.on, true);

  releaseStart();
  assert.equal((await startPromise).ok, true);
});

// ---- 心跳续期 (>2min) & 帧活动 TTL 清理 ----

test('FRAME_HEARTBEAT 刷新运行时间戳以支持 >2 分钟续跑，且 GET_FRAME_ACTIVITY 按 30s TTL 剪枝', async () => {
  let fakeNow = 1_000_000;
  class FakeDate extends Date {
    static now() { return fakeNow; }
  }

  const service = worker({}, {}, { Date: FakeDate });
  const topSender = makeCourseSender(11, 0);
  const child1 = makeCourseSender(11, 5);
  const child2 = makeCourseSender(11, 6);

  await service.send({ type: 'SET_TAB_RUNNING', on: true }, topSender);

  // 推进 100 秒并由运行中心跳刷新时间戳
  fakeNow += 100_000;
  await service.send({ type: 'FRAME_HEARTBEAT', busy: true, running: true, hasContent: true }, child1);
  // 再推进 60 秒（距离初次启动已 160 秒 > 2 分钟，但距离上次心跳仅 60 秒 < 120 秒）
  fakeNow += 60_000;
  assert.equal((await service.send({ type: 'GET_TAB_RUNNING' }, topSender)).on, true);

  // 此时 child1 已超过 30s TTL（60s > 30s），child2 刚上报 busy=true
  await service.send({ type: 'FRAME_HEARTBEAT', busy: true, running: true, hasContent: true }, child2);
  const act = await service.send({ type: 'GET_FRAME_ACTIVITY' }, topSender);
  assert.equal(act.ok, true);
  assert.equal(act.busy, true);
  assert.deepEqual([...act.busyFrameIds], [6]);
  assert.deepEqual([...act.knownFrameIds], [6]);

  // child2 自己查询时排除自身
  const actFromChild2 = await service.send({ type: 'GET_FRAME_ACTIVITY' }, child2);
  assert.equal(actFromChild2.busy, false);

  // 推进 31 秒，child2 也过期并被清理
  fakeNow += 31_000;
  const actExpired = await service.send({ type: 'GET_FRAME_ACTIVITY' }, topSender);
  assert.equal(actExpired.busy, false);
  assert.deepEqual([...actExpired.knownFrameIds], []);
});

// ---- 讨论区防重记录去重与 200 条上限 ----

test('GET_PUBLISHED_DISCUSSIONS / MARK_PUBLISHED_DISCUSSION 去重并限制上限 200', async () => {
  const service = worker({});
  const initial = await service.send({ type: 'GET_PUBLISHED_DISCUSSIONS' }, COURSE_SENDER);
  assert.equal(initial.ok, true);
  assert.deepEqual([...initial.keys], []);

  await service.send({ type: 'MARK_PUBLISHED_DISCUSSION', key: 'disc:cid-1' }, COURSE_SENDER);
  await service.send({ type: 'MARK_PUBLISHED_DISCUSSION', key: 'disc:cid-2' }, COURSE_SENDER);
  const dedup = await service.send({ type: 'MARK_PUBLISHED_DISCUSSION', key: 'disc:cid-1' }, COURSE_SENDER);
  assert.deepEqual([...dedup.keys], ['disc:cid-2', 'disc:cid-1']);

  // 预填 205 条并追加新键，截断至最近 200 条
  service.localState.set(
    'publishedDiscussions',
    Array.from({ length: 205 }, (_, i) => `disc:cid-${i}`)
  );
  const capped = await service.send({ type: 'MARK_PUBLISHED_DISCUSSION', key: 'disc:cid-new' }, COURSE_SENDER);
  assert.equal(capped.ok, true);
  assert.equal(capped.keys.length, 200);
  assert.equal(capped.keys[capped.keys.length - 1], 'disc:cid-new');
  assert.equal(capped.keys[0], 'disc:cid-6');
});

// ---- PROBE_ALL_FRAMES 多帧聚合与失活子帧清理 ----

test('PROBE_ALL_FRAMES 聚合顶层与子帧结果并剔除失活子帧', async () => {
  const probedFrames = [];
  const service = worker({}, {}, {
    tabsSendMessage: async (_tabId, msg, opts) => {
      if (msg.type === 'PROBE') {
        probedFrames.push(opts.frameId);
        if (opts.frameId === 0) {
          return {
            ok: true,
            top: true,
            url: 'https://www.icourse163.org/learn/TEST',
            video: true,
            discussion: false,
            slides: null,
            controls: { chapterItems: 5, nextButton: true, submitButton: false },
            selectorMatches: {
              video: 1, quizContainer: 0, questionStem: 0, optionItem: 0,
              chapterItem: 5, nextButton: 1, submitButton: 0
            },
            questions: []
          };
        }
        if (opts.frameId === 3) {
          return {
            ok: true,
            top: false,
            url: 'https://www.icourse163.org/learn/quiz-frame',
            video: false,
            discussion: true,
            slides: { page: 1, total: 4, ready: true },
            controls: { chapterItems: 0, nextButton: false, submitButton: true },
            selectorMatches: {
              video: 0, quizContainer: 2, questionStem: 2, optionItem: 4,
              chapterItem: 0, nextButton: 0, submitButton: 1
            },
            questions: [{ type: 'single', stem: '子帧题目', stemImages: 0, options: [], blanks: 0 }]
          };
        }
        throw new Error('Frame 9 was removed');
      }
      return { ok: true };
    }
  });

  await service.send({ type: 'FRAME_HEARTBEAT', busy: false, hasContent: true }, makeCourseSender(11, 3));
  await service.send({ type: 'FRAME_HEARTBEAT', busy: false, hasContent: false }, makeCourseSender(11, 9));

  const res = await service.send({ type: 'PROBE_ALL_FRAMES', tabId: 11, selectors: {} }, OPTIONS_TAB_SENDER);
  assert.equal(res.ok, true);
  assert.deepEqual(probedFrames, [0, 3, 9]);
  assert.equal(res.frameCount, 2);
  assert.equal(res.video, true);
  assert.equal(res.discussion, true);
  assert.deepEqual({ ...res.slides }, { page: 1, total: 4, ready: true });
  assert.deepEqual({ ...res.controls }, { chapterItems: 5, nextButton: 1, submitButton: 1 });
  assert.equal(res.selectorMatches.quizContainer, 2);
  assert.equal(res.selectorMatches.optionItem, 4);
  assert.equal(res.questions.length, 1);
  assert.equal(res.questions[0].frameId, 3);

  // 失活的子帧 9 已被异步清理
  await new Promise((r) => setTimeout(r, 10));
  const act = await service.send({ type: 'GET_FRAME_ACTIVITY' }, COURSE_SENDER);
  assert.ok(!act.knownFrameIds.includes(9));
  assert.ok(act.knownFrameIds.includes(3));
});

// ---- storage.onChanged 广播脱敏 RELOAD_SETTINGS ----

test('storage.onChanged 失效设置缓存并向课程页广播脱敏后的 RELOAD_SETTINGS', async () => {
  const service = worker({}, { apiKey: 'old-key', model: 'deepseek-flash' });

  // 先预热缓存
  const before = await service.send({ type: 'GET_SETTINGS' }, COURSE_SENDER);
  assert.equal(before.ok, true);
  assert.equal(before.settings.hasApiKey, true);
  assert.equal(Object.hasOwn(before.settings, 'apiKey'), false);

  service.emitStorageChange(
    { settings: { newValue: { apiKey: 'sk-new-secret', model: 'deepseek-v4-pro', autoSubmit: true } } },
    'local'
  );
  await new Promise((r) => setTimeout(r, 15));

  const reloadMsg = service.broadcasts.find(([, type]) => type === 'RELOAD_SETTINGS');
  assert.ok(reloadMsg, 'expected RELOAD_SETTINGS broadcast');
  assert.equal(reloadMsg[0], 11);
  assert.equal(reloadMsg[3].settings.hasApiKey, true);
  assert.equal(Object.hasOwn(reloadMsg[3].settings, 'apiKey'), false);
  assert.equal(reloadMsg[3].settings.model, 'deepseek-v4-pro');

  const after = await service.send({ type: 'GET_SETTINGS' }, COURSE_SENDER);
  assert.equal(after.settings.model, 'deepseek-v4-pro');
});

// ---- 不人为限制 max_tokens & length 截断诊断 ----

test('ASK_AI 默认不发送 max_tokens（覆盖全部题型与 deepseek-flash）', async () => {
  const sentBodies = [];
  const cases = [
    {
      payload: {
        question: '概率单选题（带图）',
        type: 'single',
        options: [{ index: 0, text: 'A' }, { index: 1, text: 'B' }],
        images: [{ url: 'https://img.example.com/q1.png', label: '题干图片 1' }]
      },
      answer: { answer: [0] }
    },
    {
      payload: {
        question: '多选题',
        type: 'multi',
        options: [{ index: 0, text: 'A' }, { index: 1, text: 'B' }]
      },
      answer: { answer: [0, 1] }
    },
    {
      payload: { question: '填空题', type: 'fill', blankCount: 2 },
      answer: { answers: ['1', '2'] }
    },
    {
      payload: { question: '简答题', type: 'essay' },
      answer: { answer: '推导结论' }
    },
    {
      payload: { question: '讨论题', type: 'discuss' },
      answer: { answer: '我认为这样可以提升稳定性' }
    }
  ];

  for (const { payload, answer } of cases) {
    const service = worker({}, { model: 'deepseek-flash' }, {
      globals: {
        fetch: async (_url, { body }) => {
          sentBodies.push({ type: payload.type, body: JSON.parse(body) });
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () =>
              JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] })
          };
        }
      }
    });
    const res = await service.send({ type: 'ASK_AI', payload }, COURSE_SENDER);
    assert.equal(res.ok, true, `expected ok for type=${payload.type}`);
  }

  assert.equal(sentBodies.length, cases.length);
  for (const { type, body } of sentBodies) {
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(Object.hasOwn(body, 'max_tokens'), false, `type=${type} should omit max_tokens`);
    assert.equal(body.max_tokens, undefined);
  }
});

test('finish_reason 为 length 时区分思考截断、内容截断与空响应诊断', async () => {
  const runCase = async (message) => {
    const service = worker({}, { model: 'deepseek-flash', maxRetries: 1 }, {
      globals: {
        fetch: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () =>
            JSON.stringify({
              choices: [{ finish_reason: 'length', message }]
            })
        })
      }
    });
    return service.send({ type: 'ASK_AI', payload: choice }, COURSE_SENDER);
  };

  // 1) content 为空但 reasoning_content 非空：明确指出思考过程达到上限被截断，不留空冒号
  const thinkingTruncated = await runCase({
    content: '',
    reasoning_content: '第一步，计算事件 A 与 B 的联合概率分布...'
  });
  assert.equal(thinkingTruncated.ok, false);
  assert.equal(thinkingTruncated.status, 200);
  assert.equal(thinkingTruncated.code, 'PARSE_ERROR');
  assert.equal(
    thinkingTruncated.error,
    'AI 思考过程达到上游输出长度上限被截断，尚未输出最终 JSON 答案。'
  );
  assert.doesNotMatch(thinkingTruncated.error, /：$/);

  // 2) content 非空但被截断：保留去除首尾空白后的截断片段
  const contentTruncated = await runCase({
    content: '  {"answer":[0'
  });
  assert.equal(contentTruncated.ok, false);
  assert.equal(contentTruncated.code, 'PARSE_ERROR');
  assert.equal(
    contentTruncated.error,
    'AI 输出因达到长度上限被截断，无法解析 JSON：{"answer":[0'
  );

  // 3) content 与 reasoning_content 均为空：给出清晰提示，不留空冒号
  const emptyTruncated = await runCase({ content: '   ' });
  assert.equal(emptyTruncated.ok, false);
  assert.equal(emptyTruncated.code, 'PARSE_ERROR');
  assert.equal(emptyTruncated.error, 'AI 输出因达到上游长度上限被截断，未返回有效内容。');
  assert.doesNotMatch(emptyTruncated.error, /：$/);
});

// ---- OPEN_OPTIONS 鉴权与打开设置页回退 ----

test('OPEN_OPTIONS 仅允许课程内容脚本与可信扩展页面调用，并拒绝未授权发送方', async () => {
  const service = worker({});

  // 课程内容脚本与可信扩展页放行
  assert.equal((await service.send({ type: 'OPEN_OPTIONS' }, COURSE_SENDER)).ok, true);
  assert.equal((await service.send({ type: 'OPEN_OPTIONS' }, POPUP_SENDER)).ok, true);
  assert.equal((await service.send({ type: 'OPEN_OPTIONS' }, OPTIONS_TAB_SENDER)).ok, true);
  assert.equal(service.openedOptionsCalls.length, 3);
  assert.equal(service.createdTabs.length, 0);

  // 未授权发送方全部拒绝，且不触发 openOptionsPage 或 tabs.create
  for (const badSender of [UNTRUSTED_WEB_SUBFRAME_SENDER, OTHER_WEB_SENDER, FOREIGN_EXT_SENDER]) {
    const res = await service.send({ type: 'OPEN_OPTIONS' }, badSender);
    assert.equal(res.ok, false);
  }
  assert.equal(service.openedOptionsCalls.length, 3);
  assert.equal(service.createdTabs.length, 0);

  // openOptionsPage 失败时回退到 chrome.tabs.create 打开 options/options.html
  const fallbackService = worker({}, {}, {
    openOptionsPage: async () => {
      throw new Error('openOptionsPage unavailable');
    }
  });
  const fallbackRes = await fallbackService.send({ type: 'OPEN_OPTIONS' }, COURSE_SENDER);
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackService.createdTabs.length, 1);
  assert.equal(fallbackService.createdTabs[0].url, `${EXT_BASE}options/options.html`);

  // openOptionsPage 与 tabs.create 均不可用时返回结构化失败
  const brokenService = worker({}, {}, {
    openOptionsPage: undefined,
    tabsCreate: undefined
  });
  const brokenRes = await brokenService.send({ type: 'OPEN_OPTIONS' }, COURSE_SENDER);
  assert.equal(brokenRes.ok, false);
  assert.match(brokenRes.error, /不支持打开设置页/);
});
