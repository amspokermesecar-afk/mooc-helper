'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const configSource = fs.readFileSync(path.join(__dirname, '../shared/config.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(__dirname, '../popup/popup.js'), 'utf8');

async function createPopup(opts = {}) {
  let fakeNow = 100_000;
  class FakeDate extends Date {
    static now() { return fakeNow; }
  }

  let nextTimerId = 1;
  const timers = new Map();
  const elements = new Map();
  const sentTabMessages = [];
  const sentRuntimeMessages = [];
  const reloadedTabs = [];
  const createdTabs = [];
  let storageChangeListener = null;
  let pagehideListener = null;

  const getEl = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      const attrs = new Map();
      elements.set(id, {
        id,
        textContent: '',
        className: '',
        disabled: id === 'toggle',
        hidden:
          id === 'reload' ||
          id === 'apiKeyBanner' ||
          id === 'aiReadyChip' ||
          id === 'openMooc' ||
          id === 'nonMoocHint' ||
          id === 'rateCustomBadge' ||
          id === 'syncHint',
        checked: false,
        dataset: {},
        attrs,
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        async click() {
          for (const fn of listeners.get('click') || []) {
            await fn();
          }
        },
        async change(nextChecked) {
          if (typeof nextChecked === 'boolean') {
            this.checked = nextChecked;
          }
          for (const fn of listeners.get('change') || []) {
            await fn();
          }
        }
      });
    }
    return elements.get(id);
  };

  // 预创建真实 DOM 里的核心节点
  for (const id of ['dot', 'status', 'apiKeyBanner', 'toggle', 'reload', 'openOptions']) {
    getEl(id);
  }

  const tabsQuery =
    opts.tabsQuery ||
    (async () => [{ id: 10, url: 'https://www.icourse163.org/learn/BIT-1001', status: 'complete' }]);

  const tabsSendMessage =
    opts.tabsSendMessage ||
    (async (tabId, msg, sendOpts) => {
      sentTabMessages.push({ tabId, msg, opts: sendOpts });
      return { ok: true, running: false, action: '待机', top: true, hasApiKey: true };
    });

  const runtimeSendMessage =
    opts.runtimeSendMessage ||
    (async (msg) => {
      sentRuntimeMessages.push(msg);
      return { ok: true };
    });

  const openOptionsPage = opts.openOptionsPage || (async () => {});
  const tabsCreate =
    opts.tabsCreate ||
    (async (createOpts) => {
      createdTabs.push(createOpts);
      return { id: 99 };
    });
  const tabsReload =
    opts.tabsReload ||
    (async (tabId) => {
      reloadedTabs.push(tabId);
    });

  let storedState = opts.storedSettings
    ? structuredClone(opts.storedSettings)
    : { apiKey: opts.storedApiKey ?? 'sk-test' };
  const storageWrites = [];

  const storageGet =
    opts.storageGet ||
    (async () => ({ settings: structuredClone(storedState) }));

  const storageLocal = { get: storageGet };
  if (opts.storageSet) {
    storageLocal.set = opts.storageSet;
  } else if (opts.enableStorageSet) {
    storageLocal.set = async (payload) => {
      storageWrites.push(structuredClone(payload));
      if (payload && payload.settings) {
        storedState = structuredClone(payload.settings);
      }
    };
  }

  const docAttrs = new Map();
  const docObj = { getElementById: getEl };
  if (opts.enableDocumentElement) {
    docObj.documentElement = {
      setAttribute: (k, v) => docAttrs.set(k, String(v)),
      getAttribute: (k) => docAttrs.get(k) ?? null
    };
  }

  const runtimeObj = {
    getURL: (p = '') => `chrome-extension://test-ext/${p}`,
    openOptionsPage,
    sendMessage: runtimeSendMessage
  };
  if (opts.manifestVersion) {
    runtimeObj.getManifest = () => ({ version: opts.manifestVersion });
  }

  const ctx = vm.createContext({
    URL,
    Date: FakeDate,
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delay, at: fakeNow + (Number(delay) || 0) });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    window: {
      addEventListener: (type, fn) => {
        if (type === 'pagehide') pagehideListener = fn;
      }
    },
    document: docObj,
    chrome: {
      runtime: runtimeObj,
      storage: {
        local: storageLocal,
        onChanged: { addListener: (fn) => { storageChangeListener = fn; } }
      },
      tabs: {
        query: tabsQuery,
        sendMessage: tabsSendMessage,
        reload: tabsReload,
        create: tabsCreate
      }
    }
  });
  ctx.globalThis = ctx;

  if (opts.loadConfig !== false) {
    vm.runInContext(configSource, ctx, { filename: 'shared/config.js' });
    ctx.window.__moocConfig = ctx.__moocConfig;
  }

  vm.runInContext(popupSource, ctx, { filename: 'popup/popup.js' });
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  return {
    el: getEl,
    timers,
    sentTabMessages,
    sentRuntimeMessages,
    reloadedTabs,
    createdTabs,
    storageWrites,
    getDocAttr: (k) => docAttrs.get(k) ?? null,
    advanceTime: (ms) => { fakeNow += ms; },
    fireTimers: async () => {
      const pending = [...timers.entries()];
      timers.clear();
      for (const [, entry] of pending) {
        await entry.fn();
      }
      await new Promise(setImmediate);
    },
    emitStorageChange: (changes, area = 'local') => storageChangeListener?.(changes, area),
    triggerPageHide: () => pagehideListener?.(),
    run: (expr) => vm.runInContext(expr, ctx)
  };
}

test('isCourseUrl 在共享配置和无共享配置兜底模式下都能正确匹配', async () => {
  for (const loadConfig of [true, false]) {
    const popup = await createPopup({
      loadConfig,
      tabsQuery: async () => [{ id: 1, url: 'https://example.com/' }]
    });
    assert.equal(popup.run('isCourseUrl("https://www.icourse163.org/learn/CS-101")'), true);
    assert.equal(popup.run('isCourseUrl("https://icourse163.org/")'), true);
    assert.equal(popup.run('isCourseUrl("http://www.icourse163.org/learn/CS-101")'), false);
    assert.equal(popup.run('isCourseUrl("https://evil-icourse163.org/learn/CS-101")'), false);
  }
});

test('非 MOOC 标签页禁用开关按钮并暂停轮询，同时读取存储检查 API Key 横幅', async () => {
  const popup = await createPopup({
    storedApiKey: '',
    tabsQuery: async () => [{ id: 3, url: 'https://www.baidu.com/' }]
  });
  assert.equal(popup.el('toggle').disabled, true);
  assert.equal(popup.el('toggle').textContent, '开始');
  assert.equal(popup.el('reload').hidden, true);
  assert.match(popup.el('status').textContent, /不是中国大学 MOOC/);
  assert.equal(popup.el('apiKeyBanner').hidden, false);
  // 非课程页应暂停轮询
  assert.equal(popup.timers.size, 0);
});

test('GET_STATUS 带 { frameId: 0 }，正确渲染停止/运行态、红色 .stop、缺 Key 横幅与 storage.onChanged 同步', async () => {
  let state = { ok: true, running: false, action: '待机中', top: true, hasApiKey: false };
  const popup = await createPopup({
    tabsSendMessage: async (tabId, msg, opts) => {
      assert.equal(tabId, 10);
      assert.equal(msg.type, 'GET_STATUS');
      assert.deepEqual({ ...opts }, { frameId: 0 });
      return state;
    }
  });

  // 停止态 + 缺 Key 横幅（但不禁用开始按钮，保留纯刷视频能力）
  assert.equal(popup.el('toggle').disabled, false);
  assert.equal(popup.el('toggle').textContent, '开始');
  assert.equal(popup.el('toggle').className, '');
  assert.equal(popup.el('dot').className, 'dot');
  assert.equal(popup.el('status').textContent, '待机中');
  assert.equal(popup.el('apiKeyBanner').hidden, false);
  assert.equal(popup.el('reload').hidden, true);
  assert.equal(popup.timers.size, 1);

  // 切换到运行态 + 有 Key -> 红色 .stop 类 & 绿点 & 隐藏横幅
  state = { ok: true, running: true, action: '播放中 0:15 / 3:00', top: true, hasApiKey: true };
  await popup.fireTimers();
  assert.equal(popup.el('toggle').textContent, '停止');
  assert.equal(popup.el('toggle').className, 'stop');
  assert.equal(popup.el('dot').className, 'dot on');
  assert.equal(popup.el('status').textContent, '播放中 0:15 / 3:00');
  assert.equal(popup.el('apiKeyBanner').hidden, true);

  // storage.onChanged 清空 apiKey 时同步展示横幅
  popup.emitStorageChange({ settings: { newValue: { apiKey: '' } } }, 'local');
  assert.equal(popup.el('apiKeyBanner').hidden, false);
  popup.emitStorageChange({ settings: { newValue: { apiKey: 'sk-restored' } } }, 'local');
  assert.equal(popup.el('apiKeyBanner').hidden, true);
});

test('未注入脚本的 MOOC 页面显示「刷新课程页」按钮，加载中页面则隐藏刷新按钮', async () => {
  let tabStatus = 'complete';
  const popup = await createPopup({
    tabsQuery: async () => [{ id: 22, url: 'https://www.icourse163.org/learn/TEST', status: tabStatus }],
    tabsSendMessage: async () => { throw new Error('Receiving end does not exist'); }
  });

  assert.equal(popup.el('toggle').disabled, true);
  assert.equal(popup.el('reload').hidden, false);
  assert.match(popup.el('status').textContent, /刷新课程页/);

  await popup.el('reload').click();
  assert.deepEqual(popup.reloadedTabs, [22]);
  assert.equal(popup.el('reload').hidden, true);
  assert.match(popup.el('status').textContent, /正在刷新/);

  // loading 状态时不展示刷新按钮
  tabStatus = 'loading';
  await popup.fireTimers();
  assert.equal(popup.el('reload').hidden, true);
  assert.match(popup.el('status').textContent, /正在加载/);
});

test('开始/停止点击锁防重入，且 res.ok === false 的错误提示在 ERROR_HOLD_MS 内不被轮询冲掉', async () => {
  let resolveToggle;
  let nextToggleRes = { ok: false, error: '后台拒绝启动' };

  const popup = await createPopup({
    runtimeSendMessage: (msg) => {
      if (msg.type === 'SET_TAB_RUNNING') {
        return new Promise((resolve) => {
          resolveToggle = () => resolve(nextToggleRes);
        });
      }
      return Promise.resolve({ ok: true });
    }
  });

  // 第一次点击进入 toggling 锁，第二次点击被忽略
  const firstClick = popup.el('toggle').click();
  assert.equal(popup.el('toggle').disabled, true);
  assert.equal(popup.el('toggle').textContent, '启动中…');
  await popup.el('toggle').click();

  // 返回 ok: false -> 展示错误、恢复按钮，并进入 4s ERROR_HOLD_MS
  resolveToggle();
  await firstClick;
  assert.equal(popup.el('toggle').disabled, false);
  assert.equal(popup.el('toggle').textContent, '开始');
  assert.equal(popup.el('status').className, 'status err');
  assert.match(popup.el('status').textContent, /后台拒绝启动/);

  // 1.5s 后轮询触发：仍在 ERROR_HOLD_MS 内，错误文本不得被「待机」覆盖
  popup.advanceTime(1500);
  await popup.fireTimers();
  assert.match(popup.el('status').textContent, /后台拒绝启动/);

  // 4.1s 后错误保留期结束，轮询恢复展示正常状态
  popup.advanceTime(3000);
  await popup.fireTimers();
  assert.equal(popup.el('status').className, 'status');
  assert.equal(popup.el('status').textContent, '待机');

  // 成功启动后切换为红色停止按钮
  nextToggleRes = { ok: true };
  const okClick = popup.el('toggle').click();
  resolveToggle();
  await okClick;
  assert.equal(popup.el('toggle').textContent, '停止');
  assert.equal(popup.el('toggle').className, 'stop');
});

test('tabs.query / sendMessage / openOptionsPage 异常均被安全兜底，无未捕获拒绝', async () => {
  // 1. tabs.query 失败
  const badQuery = await createPopup({
    tabsQuery: async () => { throw new Error('query boom'); }
  });
  assert.equal(badQuery.el('toggle').disabled, true);
  assert.equal(badQuery.el('status').className, 'status err');
  assert.match(badQuery.el('status').textContent, /query boom/);

  // 2. openOptionsPage 失败时回退 tabs.create
  const fallbackOptions = await createPopup({
    openOptionsPage: async () => { throw new Error('openOptionsPage failed'); }
  });
  await fallbackOptions.el('openOptions').click();
  assert.equal(fallbackOptions.createdTabs.length, 1);
  assert.match(fallbackOptions.createdTabs[0].url, /options\/options\.html$/);

  // 3. openOptionsPage 与 tabs.create 均失败时展示状态提示
  const bothFail = await createPopup({
    openOptionsPage: async () => { throw new Error('no options api'); },
    tabsCreate: async () => { throw new Error('tabs create failed'); }
  });
  await bothFail.el('openOptions').click();
  assert.equal(bothFail.el('status').className, 'status err');
  assert.match(bothFail.el('status').textContent, /打开设置页失败/);

  // 4. pagehide 后停止所有后续轮询
  bothFail.triggerPageHide();
  assert.equal(bothFail.timers.size, 0);
});

test('快捷控制写入倍速与开关时安全保留既有 apiKey/baseUrl/selectors，并展示已同步提示', async () => {
  const popup = await createPopup({
    enableStorageSet: true,
    storedSettings: {
      apiKey: 'sk-preserve-secret',
      baseUrl: 'https://custom-proxy.example.com/v1',
      model: 'custom-vision-model',
      playbackRate: 2,
      muteVideo: true,
      autoNext: true,
      autoSubmit: true,
      selectors: {
        video: 'video.course-player',
        submitButton: 'button.submit-btn'
      }
    }
  });

  // 初始状态反映存储值
  assert.equal(popup.el('rate-2').className, 'seg-btn active');
  assert.equal(popup.el('rate-4').className, 'seg-btn');
  assert.equal(popup.el('rateCustomBadge').hidden, true);
  assert.equal(popup.el('quickMute').checked, true);
  assert.equal(popup.el('quickAutoNext').checked, true);
  assert.equal(popup.el('quickAutoSubmit').checked, true);
  assert.equal(popup.el('autoSubmitBadge').textContent, '自动');

  // 1. 切换倍速至 4x
  await popup.el('rate-4').click();
  assert.equal(popup.storageWrites.length, 1);
  assert.equal(popup.storageWrites[0].settings.playbackRate, 4);
  assert.equal(popup.storageWrites[0].settings.apiKey, 'sk-preserve-secret');
  assert.equal(popup.storageWrites[0].settings.baseUrl, 'https://custom-proxy.example.com/v1');
  assert.equal(popup.storageWrites[0].settings.model, 'custom-vision-model');
  assert.equal(popup.storageWrites[0].settings.selectors.video, 'video.course-player');
  assert.equal(popup.storageWrites[0].settings.selectors.submitButton, 'button.submit-btn');
  assert.equal(popup.el('rate-4').className, 'seg-btn active');
  assert.equal(popup.el('rate-2').className, 'seg-btn');
  assert.equal(popup.el('syncHint').hidden, false);
  assert.equal(popup.el('syncHint').textContent, '已同步');

  // 2. 依次切换静音、自动下一节、自动交卷
  await popup.el('quickMute').change(false);
  await popup.el('quickAutoNext').change(false);
  await popup.el('quickAutoSubmit').change(false);

  assert.equal(popup.storageWrites.length, 4);
  const latest = popup.storageWrites[3].settings;
  assert.equal(latest.playbackRate, 4);
  assert.equal(latest.muteVideo, false);
  assert.equal(latest.autoNext, false);
  assert.equal(latest.autoSubmit, false);
  assert.equal(latest.apiKey, 'sk-preserve-secret');
  assert.equal(latest.baseUrl, 'https://custom-proxy.example.com/v1');
  assert.equal(latest.selectors.video, 'video.course-player');
  assert.equal(popup.el('autoSubmitBadge').textContent, '手动');
  assert.equal(popup.el('autoSubmitBadge').className, 'mode-badge manual');

  // pagehide 清理轮询与 syncHint 定时器
  popup.triggerPageHide();
  assert.equal(popup.timers.size, 0);
});

test('双向 storage.onChanged 同步快捷控件、自定义倍速徽章与 #aiReadyChip 模型展示', async () => {
  let optionsOpened = 0;
  const popup = await createPopup({
    openOptionsPage: async () => { optionsOpened++; },
    storedSettings: {
      apiKey: 'sk-ready-1',
      model: 'deepseek-v4-pro',
      playbackRate: 3,
      muteVideo: false,
      autoNext: true,
      autoSubmit: false
    }
  });

  // 初始展示 AI 已就绪与当前自定义倍速
  assert.equal(popup.el('apiKeyBanner').hidden, true);
  assert.equal(popup.el('aiReadyChip').hidden, false);
  assert.equal(popup.el('aiReadyChip').textContent, 'AI 已就绪 · deepseek-v4-pro');
  assert.equal(popup.el('rateCustomBadge').hidden, false);
  assert.equal(popup.el('rateCustomBadge').textContent, '当前 3x');
  assert.equal(popup.el('rate-2').className, 'seg-btn');
  assert.equal(popup.el('quickMute').checked, false);
  assert.equal(popup.el('quickAutoSubmit').checked, false);
  assert.equal(popup.el('autoSubmitBadge').textContent, '手动');

  // 点击 AI 已就绪芯片也可进入设置页
  await popup.el('aiReadyChip').click();
  assert.equal(optionsOpened, 1);

  // 设置页保存后通过 storage.onChanged 双向刷新
  popup.emitStorageChange(
    {
      settings: {
        newValue: {
          apiKey: 'sk-ready-2',
          model: 'deepseek-flash',
          playbackRate: 1.5,
          muteVideo: true,
          autoNext: false,
          autoSubmit: true
        }
      }
    },
    'local'
  );

  assert.equal(popup.el('apiKeyBanner').hidden, true);
  assert.equal(popup.el('aiReadyChip').hidden, false);
  assert.equal(popup.el('aiReadyChip').textContent, 'AI 已就绪 · deepseek-flash');
  assert.equal(popup.el('rate-1_5').className, 'seg-btn active');
  assert.equal(popup.el('rateCustomBadge').hidden, true);
  assert.equal(popup.el('quickMute').checked, true);
  assert.equal(popup.el('quickAutoNext').checked, false);
  assert.equal(popup.el('quickAutoSubmit').checked, true);
  assert.equal(popup.el('autoSubmitBadge').textContent, '自动');
});

test('非 MOOC 页面展示 #openMooc 并打开 icourse163.org，同时正确同步 data-state、状态胶囊与版本号', async () => {
  const nonMooc = await createPopup({
    enableDocumentElement: true,
    manifestVersion: '0.2.0',
    tabsQuery: async () => [{ id: 5, url: 'https://example.com/' }]
  });

  assert.equal(nonMooc.el('versionBadge').textContent, 'v0.2.0');
  assert.equal(nonMooc.getDocAttr('data-state'), 'non-mooc');
  assert.equal(nonMooc.el('statusPillText').textContent, '未在课程页');
  assert.equal(nonMooc.el('openMooc').hidden, false);
  assert.equal(nonMooc.el('nonMoocHint').hidden, false);

  await nonMooc.el('openMooc').click();
  assert.equal(nonMooc.createdTabs.length, 1);
  assert.equal(nonMooc.createdTabs[0].url, 'https://www.icourse163.org/');

  // MOOC 页就绪 / 运行中状态同步
  let moocState = { ok: true, running: false, action: '待机', top: true, hasApiKey: true };
  const mooc = await createPopup({
    enableDocumentElement: true,
    tabsSendMessage: async () => moocState
  });
  assert.equal(mooc.getDocAttr('data-state'), 'ready');
  assert.equal(mooc.el('statusPillText').textContent, '就绪');
  assert.equal(mooc.el('openMooc').hidden, true);

  moocState = { ok: true, running: true, action: '播放中 1:20 / 5:00', top: true, hasApiKey: true };
  await mooc.fireTimers();
  assert.equal(mooc.getDocAttr('data-state'), 'running');
  assert.equal(mooc.el('statusPillText').textContent, '运行中');
});

test('快捷控制写入失败时展示错误提示且不抛出未捕获拒绝', async () => {
  const popup = await createPopup({
    storageSet: async () => { throw new Error('quota exceeded'); }
  });

  await popup.el('rate-4').click();
  assert.equal(popup.el('status').className, 'status err');
  assert.match(popup.el('status').textContent, /保存快捷设置失败.*quota exceeded/);
});
