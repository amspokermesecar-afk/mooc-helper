const $ = (id) => document.getElementById(id);

const Config =
  (typeof globalThis !== 'undefined' && globalThis.__moocConfig) ||
  (typeof window !== 'undefined' && window.__moocConfig) ||
  null;

const isCourseUrl =
  Config?.isCourseUrl ||
  ((url) => /^https:\/\/(?:[a-z0-9-]+\.)*icourse163\.org(?:\/|$)/i.test(String(url || '').trim()));

const MOOC_HOME_URL = 'https://www.icourse163.org/';
const POLL_INTERVAL_MS = 1500;
const ERROR_HOLD_MS = 4000;
const SYNC_HINT_MS = 1500;

const RATE_PRESETS = [
  { id: 'rate-1', value: 1 },
  { id: 'rate-1_5', value: 1.5 },
  { id: 'rate-2', value: 2 },
  { id: 'rate-4', value: 4 }
];

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let activeTabId = null;
let currentRunning = false;
let currentModel = Config?.DEFAULTS?.model || 'deepseek-flash';
let settingsLoaded = false;
let toggling = false;
let refreshing = false;
let pollTimer = null;
let syncHintTimer = null;
let errorHoldUntil = 0;
let disposed = false;
let settingsWriteQueue = Promise.resolve();

function isPlainObjectLike(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return true;
  return Object.getPrototypeOf(proto) === null && proto.constructor?.name === 'Object';
}

function clonePlain(value) {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (isPlainObjectLike(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      out[key] = clonePlain(value[key]);
    }
    return out;
  }
  return value;
}

function normalizePopupSettings(raw) {
  const safeRaw = isPlainObjectLike(raw) ? clonePlain(raw) : {};
  if (typeof Config?.normalizeSettings === 'function') {
    return Config.normalizeSettings(safeRaw);
  }
  const defaults = Config?.DEFAULTS || {
    apiKey: '',
    model: 'deepseek-flash',
    playbackRate: 2,
    muteVideo: true,
    autoNext: true,
    autoSubmit: true
  };
  return { ...defaults, ...safeRaw };
}

function formatRate(rate) {
  if (!Number.isFinite(rate)) return '2x';
  return Number.isInteger(rate) ? `${rate}x` : `${Number(rate.toFixed(2))}x`;
}

function clearPoll() {
  if (pollTimer != null && typeof clearTimeout === 'function') {
    clearTimeout(pollTimer);
  }
  pollTimer = null;
}

function clearSyncHintTimer() {
  if (syncHintTimer != null && typeof clearTimeout === 'function') {
    clearTimeout(syncHintTimer);
  }
  syncHintTimer = null;
}

function scheduleNextPoll(delay = POLL_INTERVAL_MS) {
  clearPoll();
  if (disposed) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    refresh();
  }, delay);
}

function initVersionBadge() {
  const badge = $('versionBadge');
  if (!badge) return;
  try {
    const version = chrome.runtime?.getManifest?.()?.version;
    if (typeof version === 'string' && version.trim()) {
      badge.textContent = `v${version.trim()}`;
    }
  } catch (_) {}
}

function setPageState(state, pillText) {
  if (typeof document !== 'undefined') {
    document.documentElement?.setAttribute?.('data-state', state);
  }
  const pill = $('statusPillText');
  if (pill && pillText != null) {
    pill.textContent = pillText;
  }
  const openMoocBtn = $('openMooc');
  if (openMoocBtn) {
    openMoocBtn.hidden = state !== 'non-mooc';
  }
  const nonMoocHint = $('nonMoocHint');
  if (nonMoocHint) {
    nonMoocHint.hidden = state !== 'non-mooc';
  }
}

function setStatus(text, isError = false) {
  const el = $('status');
  if (!el) return;
  el.textContent = text;
  el.className = isError ? 'status err' : 'status';
}

function setToggleState({ running, disabled, label }) {
  const btn = $('toggle');
  const dot = $('dot');
  const isRunning = !!running;
  currentRunning = isRunning;
  if (btn) {
    btn.textContent = label != null ? label : (isRunning ? '停止' : '开始');
    if (btn.dataset) btn.dataset.running = isRunning ? '1' : '0';
    btn.disabled = !!disabled;
    btn.className = isRunning ? 'stop' : '';
  }
  if (dot) {
    dot.className = isRunning ? 'dot on' : 'dot';
  }
}

function setReloadVisible(visible) {
  const btn = $('reload');
  if (btn) btn.hidden = !visible;
}

function updateAiReadyLabel() {
  const chip = $('aiReadyChip');
  if (!chip) return;
  chip.textContent = `AI 已就绪 · ${currentModel || 'deepseek-flash'}`;
}

function setApiKeyMissing(missing) {
  const isMissing = !!missing;
  const banner = $('apiKeyBanner');
  if (banner) banner.hidden = !isMissing;
  const chip = $('aiReadyChip');
  if (chip) {
    updateAiReadyLabel();
    chip.hidden = isMissing;
  }
}

function updateAutoSubmitBadge(enabled) {
  const badge = $('autoSubmitBadge');
  if (!badge) return;
  badge.textContent = enabled ? '自动' : '手动';
  badge.className = enabled ? 'mode-badge auto' : 'mode-badge manual';
}

function applySettingsToUI(rawSettings, { updateApiKey = true } = {}) {
  const settings = normalizePopupSettings(rawSettings);
  currentModel = settings.model || Config?.DEFAULTS?.model || 'deepseek-flash';
  updateAiReadyLabel();

  if (updateApiKey) {
    const hasKey = typeof settings.apiKey === 'string' && settings.apiKey.trim().length > 0;
    setApiKeyMissing(!hasKey);
  }

  const rate = Number(settings.playbackRate);
  let matchedPreset = false;
  for (const preset of RATE_PRESETS) {
    const btn = $(preset.id);
    const isActive = Number.isFinite(rate) && Math.abs(rate - preset.value) < 0.001;
    if (isActive) matchedPreset = true;
    if (btn) {
      btn.className = isActive ? 'seg-btn active' : 'seg-btn';
      if (btn.dataset) btn.dataset.active = isActive ? '1' : '0';
      btn.setAttribute?.('aria-pressed', isActive ? 'true' : 'false');
    }
  }

  const customBadge = $('rateCustomBadge');
  if (customBadge) {
    if (!matchedPreset && Number.isFinite(rate)) {
      customBadge.textContent = `当前 ${formatRate(rate)}`;
      customBadge.hidden = false;
    } else {
      customBadge.textContent = '';
      customBadge.hidden = true;
    }
  }

  const muteEl = $('quickMute');
  if (muteEl) muteEl.checked = !!settings.muteVideo;
  const autoNextEl = $('quickAutoNext');
  if (autoNextEl) autoNextEl.checked = !!settings.autoNext;
  const autoSubmitEl = $('quickAutoSubmit');
  if (autoSubmitEl) autoSubmitEl.checked = !!settings.autoSubmit;
  updateAutoSubmitBadge(!!settings.autoSubmit);
}

function showSyncHint(text = '已同步') {
  const hint = $('syncHint');
  if (!hint) return;
  hint.textContent = text;
  hint.hidden = false;
  clearSyncHintTimer();
  if (!disposed && typeof setTimeout === 'function') {
    syncHintTimer = setTimeout(() => {
      syncHintTimer = null;
      hint.hidden = true;
    }, SYNC_HINT_MS);
  }
}

async function syncSettingsFromStorage({ updateApiKey = true } = {}) {
  try {
    if (!chrome.storage?.local?.get) return;
    const data = await chrome.storage.local.get('settings');
    settingsLoaded = true;
    applySettingsToUI(data?.settings, { updateApiKey });
  } catch (_) {
    // 忽略存储读取异常，不阻塞页面主流程
  }
}

function updateQuickSetting(key, value) {
  settingsWriteQueue = settingsWriteQueue
    .catch(() => {})
    .then(async () => {
      if (!chrome.storage?.local?.get || typeof chrome.storage?.local?.set !== 'function') {
        return;
      }
      const data = await chrome.storage.local.get('settings');
      const existing = isPlainObjectLike(data?.settings) ? clonePlain(data.settings) : {};
      const nextSettings = normalizePopupSettings({ ...existing, [key]: value });
      await chrome.storage.local.set({ settings: nextSettings });
      settingsLoaded = true;
      applySettingsToUI(nextSettings, { updateApiKey: false });
      showSyncHint('已同步');
    })
    .catch(async (e) => {
      errorHoldUntil = Date.now() + ERROR_HOLD_MS;
      setStatus('保存快捷设置失败：' + (e?.message || '未知错误'), true);
      await syncSettingsFromStorage({ updateApiKey: false });
    });
  return settingsWriteQueue;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function refresh() {
  if (disposed || refreshing) return;
  refreshing = true;
  clearPoll();

  try {
    const tab = await getActiveTab();

    if (!tab || !isCourseUrl(tab.url)) {
      activeTabId = null;
      setToggleState({ running: false, disabled: true, label: '开始' });
      setReloadVisible(false);
      setPageState('non-mooc', '未在课程页');
      if (Date.now() >= errorHoldUntil) {
        setStatus('当前不是中国大学 MOOC 页面', false);
      }
      await syncSettingsFromStorage({ updateApiKey: true });
      // 非 MOOC 标签页暂停轮询，避免空转
      return;
    }

    activeTabId = tab.id;

    try {
      // 只问顶层 frame。不带 frameId 时消息会发给所有 frame，
      // 谁先回就用谁的 —— 经常是 iframe 先回，面板上就显示成「待机」
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'GET_STATUS' }, { frameId: 0 });
      if (!res?.ok) {
        throw new Error(res?.error || '内容脚本返回异常');
      }

      const running = !!res.running;
      setReloadVisible(false);

      if (!toggling) {
        setToggleState({ running, disabled: false });
        setPageState(running ? 'running' : 'ready', running ? '运行中' : '就绪');
      }

      if (typeof res.hasApiKey === 'boolean') {
        if (!settingsLoaded) {
          await syncSettingsFromStorage({ updateApiKey: false });
        }
        setApiKeyMissing(!res.hasApiKey);
      } else {
        await syncSettingsFromStorage({ updateApiKey: true });
      }

      if (Date.now() >= errorHoldUntil) {
        setStatus(res.action || (running ? '运行中' : '已停止'), false);
      }
    } catch (_) {
      if (!toggling) {
        setToggleState({ running: false, disabled: true, label: '开始' });
      }

      const isLoading = tab.status === 'loading';
      setReloadVisible(!isLoading);
      setPageState(isLoading ? 'ready' : 'uninjected', isLoading ? '加载中' : '待刷新');
      if (Date.now() >= errorHoldUntil) {
        setStatus(
          isLoading
            ? '课程页正在加载，请稍候…'
            : '页面脚本未就绪，请点击「刷新课程页」后再试',
          false
        );
      }
      await syncSettingsFromStorage({ updateApiKey: true });
    }

    scheduleNextPoll(POLL_INTERVAL_MS);
  } catch (e) {
    activeTabId = null;
    setToggleState({ running: false, disabled: true, label: '开始' });
    setReloadVisible(false);
    setPageState('ready', '检测失败');
    setStatus('无法获取当前标签页：' + (e?.message || '未知错误'), true);
  } finally {
    refreshing = false;
  }
}

async function openOptions() {
  try {
    if (chrome.runtime?.openOptionsPage) {
      await chrome.runtime.openOptionsPage();
      return;
    }
    throw new Error('openOptionsPage 不可用');
  } catch (e) {
    try {
      if (chrome.tabs?.create && chrome.runtime?.getURL) {
        await chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
        return;
      }
    } catch (_) {
      // 回退失败后展示错误提示
    }
    errorHoldUntil = Date.now() + ERROR_HOLD_MS;
    setStatus('打开设置页失败：' + (e?.message || '未知错误'), true);
  }
}

async function openMoocHome() {
  try {
    if (typeof chrome.tabs?.create === 'function') {
      await chrome.tabs.create({ url: MOOC_HOME_URL });
      return;
    }
    throw new Error('tabs.create 不可用');
  } catch (e) {
    errorHoldUntil = Date.now() + ERROR_HOLD_MS;
    setStatus('打开课程网站失败：' + (e?.message || '未知错误'), true);
  }
}

$('toggle')?.addEventListener?.('click', async () => {
  if (toggling || activeTabId == null) return;
  const btn = $('toggle');
  const prevRunning = btn?.dataset?.running != null ? btn.dataset.running === '1' : currentRunning;
  const targetOn = !prevRunning;

  toggling = true;
  clearPoll();
  setToggleState({
    running: prevRunning,
    disabled: true,
    label: targetOn ? '启动中…' : '停止中…'
  });

  try {
    const result = await chrome.runtime.sendMessage({
      type: 'SET_TAB_RUNNING',
      tabId: activeTabId,
      on: targetOn
    });
    if (!result?.ok) {
      throw new Error(result?.error || '页面未响应');
    }
    errorHoldUntil = 0;
    setToggleState({ running: targetOn, disabled: false });
    setPageState(targetOn ? 'running' : 'ready', targetOn ? '运行中' : '就绪');
    setStatus(targetOn ? '已发送启动指令…' : '已停止', false);
    scheduleNextPoll(300);
  } catch (e) {
    errorHoldUntil = Date.now() + ERROR_HOLD_MS;
    setToggleState({ running: prevRunning, disabled: false });
    setPageState(prevRunning ? 'running' : 'ready', prevRunning ? '运行中' : '就绪');
    setStatus('操作失败：' + (e?.message || '未知错误'), true);
    scheduleNextPoll(POLL_INTERVAL_MS);
  } finally {
    toggling = false;
  }
});

$('reload')?.addEventListener?.('click', async () => {
  if (activeTabId == null) return;
  const btn = $('reload');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '刷新中…';
  }
  clearPoll();

  try {
    await chrome.tabs.reload(activeTabId);
    errorHoldUntil = 0;
    setReloadVisible(false);
    setPageState('ready', '加载中');
    setStatus('正在刷新课程页…', false);
    scheduleNextPoll(800);
  } catch (e) {
    errorHoldUntil = Date.now() + ERROR_HOLD_MS;
    setStatus('刷新失败：' + (e?.message || '未知错误'), true);
    scheduleNextPoll(POLL_INTERVAL_MS);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '刷新课程页以启用';
    }
  }
});

$('openOptions')?.addEventListener?.('click', openOptions);
$('apiKeyBanner')?.addEventListener?.('click', openOptions);
$('aiReadyChip')?.addEventListener?.('click', openOptions);
$('openMooc')?.addEventListener?.('click', openMoocHome);

for (const preset of RATE_PRESETS) {
  $(preset.id)?.addEventListener?.('click', () => updateQuickSetting('playbackRate', preset.value));
}

$('quickMute')?.addEventListener?.('change', () => {
  const el = $('quickMute');
  return updateQuickSetting('muteVideo', Boolean(el?.checked));
});

$('quickAutoNext')?.addEventListener?.('change', () => {
  const el = $('quickAutoNext');
  return updateQuickSetting('autoNext', Boolean(el?.checked));
});

$('quickAutoSubmit')?.addEventListener?.('change', () => {
  const el = $('quickAutoSubmit');
  const checked = Boolean(el?.checked);
  updateAutoSubmitBadge(checked);
  return updateQuickSetting('autoSubmit', checked);
});

if (chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes?.settings) return;
    settingsLoaded = true;
    applySettingsToUI(changes.settings.newValue, { updateApiKey: true });
  });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => {
    disposed = true;
    clearPoll();
    clearSyncHintTimer();
  });
}

initVersionBadge();
refresh();
