'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const configSource = fs.readFileSync(path.join(__dirname, '../shared/config.js'), 'utf8');
const optionsSource = fs.readFileSync(path.join(__dirname, '../options/options.js'), 'utf8');

async function optionsPage(opts = {}) {
  const fields = new Map();
  const writes = [];
  const messages = [];
  const exportedBlobs = [];
  let storageChangeListener = null;

  const field = (id) => {
    if (!fields.has(id)) {
      let value = '';
      const listeners = new Map();
      fields.set(id, {
        id,
        type: id === 'apiKey' ? 'password' : 'text',
        get value() { return value; },
        set value(input) { value = String(input); },
        checked: false,
        disabled: false,
        hidden: false,
        textContent: '',
        className: '',
        style: {},
        attrs: {},
        setAttribute(name, val) { this.attrs[name] = String(val); },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, event = {}) {
          for (const fn of listeners.get(type) || []) fn(event);
        }
      });
    }
    return fields.get(id);
  };

  class MockBlob {
    constructor(parts, blobOpts = {}) {
      this.parts = parts;
      this.type = blobOpts.type || '';
      exportedBlobs.push(parts.join(''));
    }
  }

  class MockURL extends URL {
    static createObjectURL() { return 'blob:mock-export'; }
    static revokeObjectURL() {}
  }

  const runtimeSendMessage =
    opts.runtimeSendMessage ||
    (async (msg) => {
      messages.push(msg);
      if (msg.type === 'TEST_API') return { ok: true, result: { answer: [1] } };
      return { ok: true };
    });

  const tabsQuery =
    opts.tabsQuery ||
    (async () => [
      { id: 1, title: '旧课', url: 'https://www.icourse163.org/learn/A', lastAccessed: 1 },
      { id: 2, title: '当前课', url: 'https://www.icourse163.org/learn/B', lastAccessed: 2 }
    ]);

  const tabsSendMessage =
    opts.tabsSendMessage ||
    (async (id, msg) => {
      messages.push({ id, ...msg });
      return { ok: true, video: false, questions: [] };
    });

  const storageGet =
    opts.storageGet ||
    (async () => ({ settings: { apiKey: 'test', ...(opts.initialSettings || {}) } }));

  const ctx = vm.createContext({
    URL: MockURL,
    Blob: MockBlob,
    setTimeout: () => 1,
    clearTimeout: () => {},
    window: {
      confirm: opts.confirm || (() => true),
      addEventListener: () => {}
    },
    document: {
      getElementById: field,
      createElement: () => ({ click() {}, remove() {} }),
      body: { appendChild() {} },
      querySelector(selector) {
        if (selector === '[') throw new SyntaxError('invalid selector');
        return null;
      }
    },
    chrome: {
      permissions: opts.permissions,
      storage: {
        local: {
          get: storageGet,
          set: async (data) => {
            writes.push(data);
            if (typeof opts.storageSet === 'function') {
              await opts.storageSet(data, (changes, area = 'local') => storageChangeListener?.(changes, area));
            }
          }
        },
        onChanged: {
          addListener: (fn) => { storageChangeListener = fn; }
        }
      },
      runtime: { sendMessage: runtimeSendMessage },
      tabs: { query: tabsQuery, sendMessage: tabsSendMessage }
    }
  });
  ctx.globalThis = ctx;
  ctx.window.__moocConfig = undefined;

  vm.runInContext(configSource, ctx, { filename: 'shared/config.js' });
  ctx.window.__moocConfig = ctx.__moocConfig;
  vm.runInContext(optionsSource, ctx, { filename: 'options/options.js' });
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  return {
    field,
    writes,
    messages,
    exportedBlobs,
    emitStorageChange: (changes, area = 'local') => storageChangeListener?.(changes, area),
    run: (expr) => vm.runInContext(expr, ctx)
  };
}

// ---- 原有 6 条回归测试 ----

test('保存时允许 temperature 为 0', async () => {
  const page = await optionsPage();
  page.field('temperature').value = '0';
  await page.run('save()');
  assert.equal(page.writes[0].settings.temperature, 0);
});

test('保存时明确指出无效的 CSS 选择器', async () => {
  const page = await optionsPage();
  page.field('sel-questionStem').value = '[';
  await page.run('save()');
  assert.equal(page.writes.length, 0);
  assert.match(page.field('saveResult').textContent, /questionStem/);
});

test('探测使用当前表单的选择器和最近打开的课程页', async () => {
  const page = await optionsPage();
  page.field('sel-questionStem').value = '.stem';
  await page.run('probe()');
  assert.equal(page.writes.length, 0);
  const probe = page.messages.find((msg) => msg.type === 'PROBE');
  assert.equal(probe.id, 2);
  assert.equal(probe.selectors.questionStem, '.stem');
});

test('测试连接使用表单当前连接参数且不写入设置', async () => {
  const page = await optionsPage();
  page.field('apiKey').value = 'preview-key';
  await page.run('testApi()');
  assert.equal(page.writes.length, 0);
  assert.equal(page.messages[0].config.apiKey, 'preview-key');
});

test('保存自定义 Base URL 时直接申请对应域权限（不预调 contains），被拒则不写入', async () => {
  const requested = [];
  let containsCalls = 0;
  let allow = false;

  const page = await optionsPage({
    permissions: {
      contains: async () => { containsCalls++; return false; },
      request: async (req) => { requested.push(req.origins[0]); return allow; },
      remove: async () => true
    }
  });
  const containsAfterLoad = containsCalls;

  page.field('baseUrl').value = 'https://relay.example.com/v1';
  await page.run('save()');
  assert.equal(containsCalls, containsAfterLoad, 'save() 不应在 request() 前额外 await contains()');
  assert.deepEqual(requested, ['https://relay.example.com/*']);
  assert.equal(page.writes.length, 0);
  assert.match(page.field('saveResult').textContent, /权限/);

  allow = true;
  await page.run('save()');
  assert.equal(page.writes.length, 1);
});

test('探测预览正确展示选项真实下标、课件与仅附件题', async () => {
  const page = await optionsPage({
    initialSettings: {},
    tabsQuery: async () => [{ id: 5, lastAccessed: 10 }],
    tabsSendMessage: async () => ({
      ok: true,
      video: false,
      discussion: true,
      slides: { page: 2, total: 10, ready: true },
      questions: [
        {
          type: 'single',
          stem: '挑出正确项',
          stemImages: 0,
          options: [{ index: 0, text: '甲' }, { index: 2, text: '丙' }],
          blanks: 0,
          blankElements: []
        },
        {
          type: 'unknown',
          attachmentOnly: true,
          stem: '请上传实验报告',
          stemImages: 0,
          options: [],
          blanks: 0,
          blankElements: []
        }
      ]
    })
  });

  await page.run('probe()');
  const out = page.field('probeResult').textContent;
  assert.match(out, /课件：2 \/ 10/);
  assert.match(out, /讨论区：已找到/);
  assert.match(out, /C\. 丙/);
  assert.match(out, /\[仅附件\]/);
});

// ---- Wave 2/3 新增回归测试 ----

test('自定义端点保留 deepseek-chat 不映射，官方端点旧模型给出迁移提示', async () => {
  const custom = await optionsPage({
    initialSettings: { baseUrl: 'https://relay.example.com/v1', model: 'deepseek-chat' }
  });
  assert.equal(custom.field('model').value, '__custom__');
  assert.equal(custom.field('customModel').value, 'deepseek-chat');
  assert.equal(custom.field('baseUrlWarn').hidden, true);
  await custom.run('save()');
  assert.equal(custom.writes[0].settings.model, 'deepseek-chat');

  const official = await optionsPage({
    initialSettings: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' }
  });
  assert.equal(official.field('model').value, 'deepseek-flash');
  assert.equal(official.field('baseUrlWarn').hidden, false);
  assert.match(official.field('baseUrlWarn').textContent, /deepseek-chat.*deepseek-flash/);
});

test('选择自定义模型但留空 #customModel 时拒绝保存和测试连接', async () => {
  const page = await optionsPage();
  page.field('model').value = '__custom__';
  page.field('customModel').value = '   ';

  await page.run('save()');
  assert.equal(page.writes.length, 0);
  assert.match(page.field('saveResult').textContent, /自定义模型名/);

  await page.run('testApi()');
  assert.equal(page.messages.length, 0);
  assert.match(page.field('apiResult').textContent, /自定义模型名/);
});

test('非本机 http:// 显示非阻塞明文提示但允许保存，本机 http:// 无告警且权限模式不含端口', async () => {
  const requested = [];
  const page = await optionsPage({
    permissions: {
      contains: async () => true,
      request: async (req) => { requested.push(req.origins[0]); return true; },
      remove: async () => true
    }
  });

  // 局域网 http:// -> 告警但不阻塞保存，originPattern 不含端口
  page.field('baseUrl').value = 'http://192.168.1.50:8000/v1';
  page.field('baseUrl').dispatch('input');
  assert.equal(page.field('baseUrlWarn').hidden, false);
  assert.match(page.field('baseUrlWarn').textContent, /明文/);

  await page.run('save()');
  assert.equal(page.writes.length, 1);
  assert.equal(requested[0], 'http://192.168.1.50/*');

  // 本机 loopback http:// -> 不告警
  page.field('baseUrl').value = 'http://127.0.0.1:11434/v1';
  page.field('baseUrl').dispatch('input');
  assert.equal(page.field('baseUrlWarn').hidden, true);
});

test('切换 Base URL 时撤销旧源权限，load() 检测已被撤销的自定义域权限并告警', async () => {
  const removed = [];
  const requested = [];
  const page = await optionsPage({
    initialSettings: { baseUrl: 'https://old-relay.example.com/v1' },
    permissions: {
      contains: async () => false,
      request: async (req) => { requested.push(req.origins[0]); return true; },
      remove: async (req) => { removed.push(req.origins[0]); return true; }
    }
  });

  // load() 检测到旧源未授权 -> 显示告警
  assert.equal(page.field('baseUrlWarn').hidden, false);
  assert.match(page.field('baseUrlWarn').textContent, /https:\/\/old-relay\.example\.com\/\*/);
  assert.match(page.field('baseUrlWarn').textContent, /权限/);

  // 改为新源并保存 -> 申请新源并撤销旧源
  page.field('baseUrl').value = 'https://new-relay.example.com/v1';
  await page.run('save()');
  assert.deepEqual(requested, ['https://new-relay.example.com/*']);
  assert.deepEqual(removed, ['https://old-relay.example.com/*']);
  assert.equal(page.field('baseUrlWarn').hidden, true);
});

test('storage.onChanged 在表单干净时自动同步，在表单有未保存修改时提示冲突且不覆盖', async () => {
  const page = await optionsPage({ initialSettings: { playbackRate: 2 } });
  assert.equal(page.field('playbackRate').value, '2');

  // 1. 干净表单自动同步
  page.emitStorageChange({ settings: { newValue: { apiKey: 'test', playbackRate: 4 } } }, 'local');
  assert.equal(page.field('playbackRate').value, '4');
  assert.match(page.field('saveResult').textContent, /自动同步/);

  // 2. 脏表单不覆盖用户输入并提示冲突
  page.field('playbackRate').value = '8';
  page.field('settingsForm').dispatch('input');
  assert.equal(page.field('dirtyBadge').hidden, false);

  page.emitStorageChange({ settings: { newValue: { apiKey: 'test', playbackRate: 1.5 } } }, 'local');
  assert.equal(page.field('playbackRate').value, '8');
  assert.match(page.field('saveResult').textContent, /未保存修改/);
});

test('PROBE_ALL_FRAMES 渲染 7 项选择器匹配、页面控件与（纯图片题干）', async () => {
  const page = await optionsPage({
    runtimeSendMessage: async (msg) => {
      if (msg.type === 'PROBE_ALL_FRAMES') {
        return {
          ok: true,
          tabId: 2,
          tabTitle: '高等数学',
          tabUrl: 'https://www.icourse163.org/learn/MATH',
          frameCount: 2,
          video: true,
          discussion: false,
          slides: null,
          controls: { chapterItems: 6, nextButton: 1, submitButton: 1 },
          selectorMatches: {
            video: 1,
            quizContainer: 1,
            questionStem: 1,
            optionItem: 4,
            chapterItem: 6,
            nextButton: 1,
            submitButton: 1
          },
          questions: [
            {
              type: 'single',
              stem: '',
              stemImages: 2,
              options: [{ index: 0, text: '[图片 ×1]' }, { index: 1, text: '[图片 ×1]' }],
              blanks: 0,
              blankElements: []
            }
          ]
        };
      }
      return { ok: true };
    }
  });

  await page.run('probe()');
  const out = page.field('probeResult').textContent;
  assert.match(out, /高等数学/);
  assert.match(out, /2 个 frame/);
  assert.match(out, /章节目录 6 项/);
  for (const key of ['video', 'quizContainer', 'questionStem', 'optionItem', 'chapterItem', 'nextButton', 'submitButton']) {
    assert.ok(out.includes(`(${key})`), `probe output should include selector ${key}`);
  }
  assert.match(out, /（纯图片题干）/);
  assert.match(out, /题干里有 2 张图片/);
});

test('testApi 对错答和异常数量给出错误告警，脏表单时追加未保存提醒', async () => {
  let mockAnswer = [0];
  const page = await optionsPage({
    runtimeSendMessage: async (msg) => {
      if (msg.type === 'TEST_API') return { ok: true, result: { answer: mockAnswer } };
      return { ok: true };
    }
  });

  // 修改表单使其进入脏状态
  page.field('apiKey').value = 'sk-dirty';
  page.field('settingsForm').dispatch('input');

  await page.run('testApi()');
  assert.equal(page.field('apiResult').className, 'hint err');
  assert.match(page.field('apiResult').textContent, /A\. 1/);
  assert.match(page.field('apiResult').textContent, /预期 B\. 2/);
  assert.match(page.field('apiResult').textContent, /尚未保存/);

  mockAnswer = [0, 1];
  await page.run('testApi()');
  assert.equal(page.field('apiResult').className, 'hint err');
  assert.match(page.field('apiResult').textContent, /答案数量异常/);

  mockAnswer = [1];
  await page.run('testApi()');
  assert.equal(page.field('apiResult').className, 'hint ok');
  assert.match(page.field('apiResult').textContent, /B\. 2/);
});

test('导出配置自动剔除 apiKey，导入配置缺省 apiKey 时保留当前表单中的 apiKey', async () => {
  const page = await optionsPage({ initialSettings: { apiKey: 'sk-keep-me', playbackRate: 2 } });

  page.run('exportConfig()');
  assert.equal(page.exportedBlobs.length, 1);
  const exported = JSON.parse(page.exportedBlobs[0]);
  assert.equal(Object.hasOwn(exported, 'apiKey'), false);
  assert.equal(exported.playbackRate, 2);
  assert.equal(exported.autoSubmit, true);
  assert.equal(exported.autoPublishDiscussion, true);

  // 导入不含 apiKey 的配置 -> 保留 sk-keep-me
  await page.run(`importConfigFromText(${JSON.stringify(JSON.stringify({
    playbackRate: 3.5,
    imageDetail: 'low',
    autoSubmit: false
  }))})`);
  assert.equal(page.field('apiKey').value, 'sk-keep-me');
  assert.equal(page.field('playbackRate').value, '3.5');
  assert.equal(page.field('imageDetail').value, 'low');
  assert.equal(page.field('autoSubmit').checked, false);

  // 导入非法 JSON 或非法 Base URL 应报错
  await assert.rejects(() => page.run('importConfigFromText("{bad")'), /JSON/);
  await assert.rejects(
    () => page.run(`importConfigFromText(${JSON.stringify(JSON.stringify({ baseUrl: 'ftp://x' }))})`),
    /Base URL/
  );
});

// ---- UI 升级回归与交互测试 ----

test('服务商预设切换不会清空现有 apiKey，且正确同步端点、模型与高亮状态', async () => {
  const page = await optionsPage({
    initialSettings: { apiKey: 'sk-do-not-wipe', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' }
  });

  assert.equal(page.field('presetDeepSeek').attrs['aria-pressed'], 'true');
  assert.equal(page.field('presetOllama').attrs['aria-pressed'], 'false');

  // 点击本地 Ollama 预设 -> 更新 baseUrl 与自定义模型，保留 apiKey
  page.field('presetOllama').dispatch('click');
  assert.equal(page.field('apiKey').value, 'sk-do-not-wipe');
  assert.equal(page.field('baseUrl').value, 'http://127.0.0.1:11434/v1');
  assert.equal(page.field('model').value, '__custom__');
  assert.equal(page.field('customModelWrap').style.display, '');
  assert.equal(page.field('customModel').value, 'qwen2.5:7b');
  assert.equal(page.field('presetOllama').attrs['aria-pressed'], 'true');
  assert.equal(page.field('presetDeepSeek').attrs['aria-pressed'], 'false');
  assert.equal(page.field('dirtyBadge').hidden, false);

  // 点击自定义 OpenAI 兼容预设 -> 仍保留 apiKey，切到自定义模型
  page.field('baseUrl').value = 'https://relay.example.com/v1';
  page.field('presetCustom').dispatch('click');
  assert.equal(page.field('apiKey').value, 'sk-do-not-wipe');
  assert.equal(page.field('model').value, '__custom__');
  assert.equal(page.field('presetCustom').attrs['aria-pressed'], 'true');

  // 切回 DeepSeek 官方预设 -> 恢复官方地址与已知模型，仍保留 apiKey
  page.field('presetDeepSeek').dispatch('click');
  assert.equal(page.field('apiKey').value, 'sk-do-not-wipe');
  assert.equal(page.field('baseUrl').value, 'https://api.deepseek.com');
  assert.equal(page.field('model').value, 'deepseek-flash');
  assert.equal(page.field('customModelWrap').style.display, 'none');
  assert.equal(page.field('presetDeepSeek').attrs['aria-pressed'], 'true');
});

test('倍速快捷胶囊与 #playbackRate 双向同步，清晰度三卡片与 #imageDetail 双向同步', async () => {
  const page = await optionsPage({ initialSettings: { playbackRate: 2, imageDetail: 'high' } });

  assert.equal(page.field('speed-2').attrs['aria-pressed'], 'true');
  assert.equal(page.field('speed-4').attrs['aria-pressed'], 'false');
  assert.equal(page.field('detailCard-high').attrs['aria-pressed'], 'true');

  // 点击 4x 胶囊 -> 更新 playbackRate 并高亮 4x
  page.field('speed-4').dispatch('click');
  assert.equal(page.field('playbackRate').value, '4');
  assert.equal(page.field('speed-4').attrs['aria-pressed'], 'true');
  assert.equal(page.field('speed-2').attrs['aria-pressed'], 'false');
  assert.equal(page.field('dirtyBadge').hidden, false);

  // 手动输入自定义倍速 3.5 -> 全部胶囊取消高亮
  page.field('playbackRate').value = '3.5';
  page.field('playbackRate').dispatch('input');
  assert.equal(page.field('speed-4').attrs['aria-pressed'], 'false');
  assert.equal(page.field('speed-3').attrs['aria-pressed'], 'false');

  // 手动输入 1.5 -> 1.5x 胶囊自动高亮
  page.field('playbackRate').value = '1.5';
  page.field('playbackRate').dispatch('input');
  assert.equal(page.field('speed-1_5').attrs['aria-pressed'], 'true');

  // 点击省流清晰度卡片 -> 同步底层 select#imageDetail
  page.field('detailCard-low').dispatch('click');
  assert.equal(page.field('imageDetail').value, 'low');
  assert.equal(page.field('detailCard-low').attrs['aria-pressed'], 'true');
  assert.equal(page.field('detailCard-high').attrs['aria-pressed'], 'false');
});

test('#discardChanges 可将脏表单完整还原为上次保存的设置并重置脏状态', async () => {
  const page = await optionsPage({
    initialSettings: {
      apiKey: 'sk-saved',
      playbackRate: 2,
      autoSubmit: true,
      imageDetail: 'high'
    }
  });

  assert.equal(page.field('dirtyBadge').hidden, true);
  assert.equal(page.field('discardChanges').hidden, true);
  assert.equal(page.field('save').className, 'primary');

  // 修改多项字段触发脏状态
  page.field('speed-8').dispatch('click');
  page.field('autoSubmit').checked = false;
  page.field('detailCard-auto').dispatch('click');
  page.field('settingsForm').dispatch('change');

  assert.equal(page.field('dirtyBadge').hidden, false);
  assert.equal(page.field('discardChanges').hidden, false);
  assert.equal(page.field('save').className, 'primary is-dirty');
  assert.equal(page.field('playbackRate').value, '8');

  // 点击放弃修改 -> 还原为上次保存值与干净状态
  page.field('discardChanges').dispatch('click');
  assert.equal(page.field('playbackRate').value, '2');
  assert.equal(page.field('autoSubmit').checked, true);
  assert.equal(page.field('imageDetail').value, 'high');
  assert.equal(page.field('speed-2').attrs['aria-pressed'], 'true');
  assert.equal(page.field('detailCard-high').attrs['aria-pressed'], 'true');
  assert.equal(page.field('dirtyBadge').hidden, true);
  assert.equal(page.field('discardChanges').hidden, true);
  assert.equal(page.field('save').className, 'primary');
});

test('#readinessCard 与自定义选择器计数随配置加载及编辑实时更新', async () => {
  // 1. 无 API Key 时显示待配置 Amber 状态，有自定义选择器时自动展开详情并计数
  const unready = await optionsPage({
    storageGet: async () => ({
      settings: {
        apiKey: '',
        playbackRate: 2,
        selectors: { video: 'video.main', nextButton: '.next' }
      }
    })
  });

  assert.equal(unready.field('readinessCard').attrs['data-ready'], 'false');
  assert.match(unready.field('readinessTitle').textContent, /待配置 API Key/);
  assert.equal(unready.field('readinessChips').hidden, true);
  assert.equal(unready.field('selectorCountBadge').textContent, '已自定义 2 项');
  assert.equal(unready.field('selectorsDetails').open, true);

  // 2. 填入 API Key 并修改倍速与自动交卷 -> 实时切换为 Emerald 就绪态
  unready.field('apiKey').value = 'sk-live-key';
  unready.field('apiKey').dispatch('input');
  unready.field('speed-3').dispatch('click');
  unready.field('autoSubmit').checked = false;
  unready.field('autoSubmit').dispatch('change');

  assert.equal(unready.field('readinessCard').attrs['data-ready'], 'true');
  assert.match(unready.field('readinessTitle').textContent, /AI 已就绪/);
  assert.equal(unready.field('readinessChips').hidden, false);
  assert.equal(unready.field('readinessModel').textContent, 'deepseek-flash');
  assert.equal(unready.field('readinessRate').textContent, '3x 倍速');
  assert.equal(unready.field('readinessSubmit').textContent, '手动核对');
});

test('脏表单期间收到外部 storage.onChanged 时更新基线，点击 #discardChanges 载入最新外部配置并校验域权限', async () => {
  const checkedOrigins = [];
  const page = await optionsPage({
    initialSettings: {
      apiKey: 'sk-1',
      playbackRate: 2,
      muteVideo: true,
      baseUrl: 'https://api.deepseek.com'
    },
    permissions: {
      contains: async (req) => {
        checkedOrigins.push(req.origins[0]);
        return false;
      },
      request: async () => true,
      remove: async () => true
    }
  });

  // 1. 用户修改表单进入脏状态
  page.field('speed-8').dispatch('click');
  assert.equal(page.field('dirtyBadge').hidden, false);
  assert.equal(page.field('discardChanges').hidden, false);
  assert.equal(page.field('playbackRate').value, '8');

  // 2. 外部（如 Popup 快捷控制或其他页面）更新 storage -> 保留当前未保存输入并提示冲突，但基线更新为最新配置
  page.emitStorageChange(
    {
      settings: {
        newValue: {
          apiKey: 'sk-1',
          playbackRate: 1.5,
          muteVideo: false,
          baseUrl: 'https://ext-relay.example.com/v1'
        }
      }
    },
    'local'
  );
  assert.equal(page.field('playbackRate').value, '8');
  assert.equal(page.field('dirtyBadge').hidden, false);
  assert.match(page.field('saveResult').textContent, /未保存修改/);
  assert.match(page.field('saveResult').textContent, /放弃修改/);

  // 3. 点击 #discardChanges -> 恢复为最新外部配置（而非旧的 2x），并检测外部自定义源权限
  page.field('discardChanges').dispatch('click');
  await new Promise(setImmediate);

  assert.equal(page.field('playbackRate').value, '1.5');
  assert.equal(page.field('speed-1_5').attrs['aria-pressed'], 'true');
  assert.equal(page.field('muteVideo').checked, false);
  assert.equal(page.field('baseUrl').value, 'https://ext-relay.example.com/v1');
  assert.equal(page.field('dirtyBadge').hidden, true);
  assert.equal(page.field('discardChanges').hidden, true);
  assert.deepEqual(checkedOrigins, ['https://ext-relay.example.com/*']);
  assert.equal(page.field('baseUrlWarn').hidden, false);
  assert.match(page.field('baseUrlWarn').textContent, /https:\/\/ext-relay\.example\.com\/\*/);
});

test('save() 期间自身触发的 storage.onChanged 不误报冲突，写入失败后重置 pendingSaveJson', async () => {
  let failWrite = false;
  let conflictSeenDuringSave = false;

  const page = await optionsPage({
    initialSettings: { apiKey: 'sk-self', playbackRate: 2 },
    storageSet: async (data, emit) => {
      if (failWrite) throw new Error('quota exceeded');
      // 模拟 Chrome 在 storage.local.set 完成前同步/提前派发 storage.onChanged
      emit({ settings: { newValue: data.settings } }, 'local');
      if (/未保存修改/.test(page.field('saveResult').textContent)) {
        conflictSeenDuringSave = true;
      }
    }
  });

  // 1. 正常保存期间自身触发 storage.onChanged -> 不应误报冲突
  page.field('speed-4').dispatch('click');
  assert.equal(page.field('dirtyBadge').hidden, false);
  await page.run('save()');
  assert.equal(conflictSeenDuringSave, false);
  assert.equal(page.field('saveResult').className, 'hint ok');
  assert.equal(page.field('saveResult').textContent, '已保存');
  assert.equal(page.field('dirtyBadge').hidden, true);
  assert.equal(page.field('playbackRate').value, '4');

  // 2. 写入失败时 finally 清理 pendingSaveJson，后续同载荷的真实外部更新仍能被正常处理
  failWrite = true;
  page.field('speed-3').dispatch('click');
  await page.run('save()');
  assert.equal(page.field('saveResult').className, 'hint err');
  assert.equal(page.field('dirtyBadge').hidden, false);

  page.emitStorageChange(
    { settings: { newValue: { apiKey: 'sk-self', playbackRate: 3 } } },
    'local'
  );
  assert.match(page.field('saveResult').textContent, /未保存修改/);
});
