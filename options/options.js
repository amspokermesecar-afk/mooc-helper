const $ = (id) => document.getElementById(id);

const Config =
  (typeof globalThis !== 'undefined' && globalThis.__moocConfig) ||
  (typeof window !== 'undefined' && window.__moocConfig);

if (!Config) {
  throw new Error('缺少 shared/config.js（__moocConfig 未加载）');
}

const {
  SELECTOR_FIELDS,
  KNOWN_MODELS,
  IMAGE_DETAILS,
  DEFAULTS,
  BOUNDS,
  isOfficialDeepSeekUrl,
  normalizeModelForBaseUrl,
  validateBaseUrl,
  clampNumber,
  safeDeepMerge,
  normalizeSettings
} = Config;

const SELECTOR_LABELS = Object.freeze({
  video: '视频元素',
  quizContainer: '题目容器',
  questionStem: '题干区域',
  optionItem: '选项条目',
  chapterItem: '章节目录项',
  nextButton: '下一节按钮',
  submitButton: '提交按钮'
});

const TEST_QUESTION_OPTIONS = Object.freeze(['1', '2', '3', '4']);

const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434/v1';
const OLLAMA_DEFAULT_MODEL = 'qwen2.5:7b';

const SPEED_PRESETS = Object.freeze([
  ['speed-1', 1],
  ['speed-1_5', 1.5],
  ['speed-2', 2],
  ['speed-3', 3],
  ['speed-4', 4],
  ['speed-8', 8]
]);

const DETAIL_CARDS = Object.freeze([
  ['detailCard-high', 'high'],
  ['detailCard-auto', 'auto'],
  ['detailCard-low', 'low']
]);

let lastSavedSettings = null;
let lastSavedOriginPattern = '';
let lastCleanSnapshot = '';
let pendingSaveJson = '';
let isDirty = false;
let isApplyingForm = false;
let saveResultTimer = null;
let toastTimer = null;
let migrationNotice = '';
let permissionNotice = '';
let permissionNoticeOrigin = '';
const tempGrantedOrigins = new Set();

const busy = {
  save: false,
  testApi: false,
  probe: false
};

function clearTimer(timerId) {
  if (timerId != null && typeof clearTimeout === 'function') {
    clearTimeout(timerId);
  }
}

function setAttr(el, name, value) {
  if (el && typeof el.setAttribute === 'function') {
    el.setAttribute(name, value);
  }
}

function setHint(el, text, kind = '') {
  if (!el) return;
  el.textContent = text;
  el.className = 'hint' + (kind ? ' ' + kind : '');
}

function showToast(text, kind = 'ok', durationMs = 2600) {
  const el = $('toast');
  if (!el) return;
  clearTimer(toastTimer);
  toastTimer = null;
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'toast';
    return;
  }
  el.textContent = text;
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.hidden = false;
  if (durationMs > 0 && typeof setTimeout === 'function') {
    toastTimer = setTimeout(() => {
      toastTimer = null;
      el.hidden = true;
    }, durationMs);
  }
}

function getCustomOriginPattern(baseUrl) {
  const checked = validateBaseUrl(baseUrl);
  if (!checked.ok || isOfficialDeepSeekUrl(checked.url)) {
    return '';
  }
  return checked.originPattern;
}

function isOllamaUrl(raw) {
  const trimmed = String(raw || '').trim();
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):11434(?:\/|$)/i.test(trimmed);
}

function syncPresetChips() {
  const rawBase = ($('baseUrl')?.value || '').trim();
  let active = 'custom';
  if (!rawBase || isOfficialDeepSeekUrl(rawBase)) {
    active = 'deepseek';
  } else if (isOllamaUrl(rawBase)) {
    active = 'ollama';
  }

  const map = [
    ['presetDeepSeek', 'deepseek'],
    ['presetOllama', 'ollama'],
    ['presetCustom', 'custom']
  ];
  for (const [id, key] of map) {
    const el = $(id);
    if (!el) continue;
    const isActive = key === active;
    el.className = isActive ? 'preset-chip is-active' : 'preset-chip';
    setAttr(el, 'aria-pressed', isActive ? 'true' : 'false');
  }
}

function syncImageDetailCards() {
  const raw = ($('imageDetail')?.value || DEFAULTS.imageDetail).trim().toLowerCase();
  const current = IMAGE_DETAILS.includes(raw) ? raw : DEFAULTS.imageDetail;
  for (const [id, detail] of DETAIL_CARDS) {
    const card = $(id);
    if (!card) continue;
    const isActive = detail === current;
    card.className = isActive ? 'choice-card is-active' : 'choice-card';
    setAttr(card, 'aria-pressed', isActive ? 'true' : 'false');
  }
}

function syncSpeedPills() {
  const raw = ($('playbackRate')?.value ?? '').trim();
  const num = raw === '' ? NaN : Number(raw);
  for (const [id, rate] of SPEED_PRESETS) {
    const btn = $(id);
    if (!btn) continue;
    const isActive = Number.isFinite(num) && Math.abs(num - rate) < 1e-6;
    btn.className = isActive ? 'speed-pill tabular is-active' : 'speed-pill tabular';
    setAttr(btn, 'aria-pressed', isActive ? 'true' : 'false');
  }
}

function syncSelectorBadge({ autoOpen = false } = {}) {
  let count = 0;
  for (const key of SELECTOR_FIELDS) {
    if (($('sel-' + key)?.value || '').trim()) {
      count++;
    }
  }
  const badge = $('selectorCountBadge');
  if (badge) {
    badge.textContent = count > 0 ? `已自定义 ${count} 项` : '使用默认';
    badge.className = count > 0 ? 'count-pill has-custom' : 'count-pill';
  }
  if (autoOpen && count > 0) {
    const details = $('selectorsDetails');
    if (details) {
      details.open = true;
    }
  }
}

function syncReadinessCard() {
  const card = $('readinessCard');
  if (!card) return;

  const hasKey = ($('apiKey')?.value || '').trim().length > 0;
  const modelSelect = $('model')?.value || DEFAULTS.model;
  const effectiveModel =
    modelSelect === '__custom__'
      ? (($('customModel')?.value || '').trim() || '自定义模型')
      : modelSelect;

  const rawRate = ($('playbackRate')?.value ?? '').trim();
  const rate = clampNumber(rawRate, BOUNDS.playbackRate.min, BOUNDS.playbackRate.max, DEFAULTS.playbackRate);
  const autoSubmit = !!$('autoSubmit')?.checked;

  card.className = hasKey ? 'readiness-card is-ready' : 'readiness-card is-warn';
  setAttr(card, 'data-ready', hasKey ? 'true' : 'false');

  const titleEl = $('readinessTitle');
  if (titleEl) {
    titleEl.textContent = hasKey ? 'AI 已就绪' : '待配置 API Key';
  }

  const descEl = $('readinessDesc');
  if (descEl) {
    descEl.textContent = hasKey
      ? '测验识图与讨论区辅助已激活'
      : '填写 API Key 解锁 AI 测验与讨论（当前仅视频可用）';
  }

  const chipsEl = $('readinessChips');
  if (chipsEl) {
    chipsEl.hidden = !hasKey;
  }

  const modelEl = $('readinessModel');
  if (modelEl) {
    modelEl.textContent = effectiveModel;
  }

  const rateEl = $('readinessRate');
  if (rateEl) {
    rateEl.textContent = `${rate}x 倍速`;
  }

  const submitEl = $('readinessSubmit');
  if (submitEl) {
    submitEl.textContent = autoSubmit ? '自动交卷' : '手动核对';
  }
}

function syncVisualMirrors({ autoOpenSelectors = false } = {}) {
  syncPresetChips();
  syncImageDetailCards();
  syncSpeedPills();
  syncSelectorBadge({ autoOpen: autoOpenSelectors });
  syncReadinessCard();
}

function applyProviderPreset(preset) {
  const baseEl = $('baseUrl');
  const modelEl = $('model');
  const customEl = $('customModel');
  const customWrap = $('customModelWrap');

  if (preset === 'deepseek') {
    if (baseEl) baseEl.value = DEFAULTS.baseUrl;
    if (modelEl && (!KNOWN_MODELS.includes(modelEl.value) || modelEl.value === '__custom__')) {
      modelEl.value = 'deepseek-flash';
    }
    if (customEl && modelEl && KNOWN_MODELS.includes(modelEl.value)) {
      customEl.value = '';
    }
    if (customWrap && modelEl && KNOWN_MODELS.includes(modelEl.value)) {
      customWrap.style.display = 'none';
    }
    showToast('已切换为 DeepSeek 官方预设（API Key 已保留）', 'info');
  } else if (preset === 'ollama') {
    if (baseEl) baseEl.value = OLLAMA_DEFAULT_URL;
    if (modelEl) modelEl.value = '__custom__';
    if (customWrap) customWrap.style.display = '';
    if (customEl) {
      setAttr(customEl, 'placeholder', '例如 qwen2.5:7b / llama3.2-vision');
      if (!customEl.value.trim()) {
        customEl.value = OLLAMA_DEFAULT_MODEL;
      }
    }
    showToast('已切换为本地 Ollama 预设（API Key 已保留）', 'info');
  } else if (preset === 'custom') {
    if (modelEl) modelEl.value = '__custom__';
    if (customWrap) customWrap.style.display = '';
    if (customEl) {
      setAttr(customEl, 'placeholder', '填 API 文档里的 model 值');
    }
    baseEl?.focus?.();
    showToast('已切换自定义 OpenAI 兼容模式，请填写 Base URL', 'info');
  }

  migrationNotice = '';
  updateBaseUrlNotices();
  updateDirtyState();
  syncVisualMirrors();
}

function updateBaseUrlNotices() {
  const warnEl = $('baseUrlWarn');
  if (!warnEl) return;

  const notices = [];
  const rawBase = ($('baseUrl')?.value || '').trim();
  let currentOriginPattern = '';

  if (rawBase) {
    const checked = validateBaseUrl(rawBase);
    if (checked.ok) {
      currentOriginPattern = isOfficialDeepSeekUrl(checked.url) ? '' : checked.originPattern;
      if (checked.isHttp && !checked.isLoopback) {
        notices.push('提示：非本机 HTTP 地址将以明文发送 API Key，建议仅在信任的局域网环境使用或改用 HTTPS');
      }
    }
  }

  if (permissionNotice && (!permissionNoticeOrigin || currentOriginPattern === permissionNoticeOrigin)) {
    notices.push(permissionNotice);
  }

  if (migrationNotice) {
    notices.push(migrationNotice);
  }

  warnEl.textContent = notices.join('\n');
  warnEl.hidden = notices.length === 0;
}

function getFormSnapshot() {
  const selectors = {};
  for (const key of SELECTOR_FIELDS) {
    selectors[key] = $('sel-' + key)?.value || '';
  }
  return JSON.stringify({
    apiKey: $('apiKey')?.value || '',
    baseUrl: $('baseUrl')?.value || '',
    model: $('model')?.value || '',
    customModel: $('customModel')?.value || '',
    temperature: $('temperature')?.value || '',
    imageDetail: $('imageDetail')?.value || '',
    playbackRate: $('playbackRate')?.value || '',
    pollInterval: $('pollInterval')?.value || '',
    requestTimeout: $('requestTimeout')?.value || '',
    maxRetries: $('maxRetries')?.value || '',
    autoPlay: !!$('autoPlay')?.checked,
    muteVideo: !!$('muteVideo')?.checked,
    keepAlive: !!$('keepAlive')?.checked,
    autoNext: !!$('autoNext')?.checked,
    autoAnswer: !!$('autoAnswer')?.checked,
    autoSubmit: !!$('autoSubmit')?.checked,
    autoPublishDiscussion: !!$('autoPublishDiscussion')?.checked,
    selectors
  });
}

function setDirtyUI(dirty) {
  isDirty = !!dirty;
  const badge = $('dirtyBadge');
  if (badge) badge.hidden = !isDirty;
  const discardBtn = $('discardChanges');
  if (discardBtn) discardBtn.hidden = !isDirty;
  const saveBtn = $('save');
  if (saveBtn) {
    saveBtn.className = isDirty ? 'primary is-dirty' : 'primary';
  }
}

function updateDirtyState() {
  if (isApplyingForm || !lastCleanSnapshot) return;
  setDirtyUI(getFormSnapshot() !== lastCleanSnapshot);
}

function discardChanges() {
  if (!lastSavedSettings) return;
  migrationNotice = '';
  applyToForm(lastSavedSettings, { checkMigration: false, autoOpenSelectors: false });
  lastCleanSnapshot = getFormSnapshot();
  setDirtyUI(false);
  updateBaseUrlNotices();
  checkSavedOriginPermission(lastSavedOriginPattern).then(updateBaseUrlNotices);
  showTransientSaveResult('已放弃未保存的修改', 'ok', 2200);
  showToast('已恢复为最新已保存配置', 'info');
}

function toInRealmObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const v = value[key];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[key] = toInRealmObject(v);
    } else if (Array.isArray(v)) {
      out[key] = v.slice();
    } else {
      out[key] = v;
    }
  }
  return out;
}

function applyToForm(rawSettings, { checkMigration = false, autoOpenSelectors = true } = {}) {
  isApplyingForm = true;
  try {
    const raw = toInRealmObject(rawSettings);
    const cfg = normalizeSettings(raw);

    if (checkMigration) {
      const rawBase = typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim() : DEFAULTS.baseUrl;
      const checkedBase = validateBaseUrl(rawBase);
      const effectiveBase = checkedBase.ok ? checkedBase.url : rawBase;
      const modelInfo = normalizeModelForBaseUrl(raw.model, effectiveBase);
      migrationNotice = modelInfo.migrated
        ? `提示：官方接口已停用旧模型「${modelInfo.from}」，已自动切换为「${modelInfo.model}」（点击「保存设置」确认持久化）。`
        : '';
    }

    $('apiKey').value = cfg.apiKey;
    $('baseUrl').value = cfg.baseUrl;

    if (KNOWN_MODELS.includes(cfg.model)) {
      $('model').value = cfg.model;
      $('customModel').value = '';
      $('customModelWrap').style.display = 'none';
    } else {
      $('model').value = '__custom__';
      $('customModel').value = cfg.model;
      $('customModelWrap').style.display = '';
    }

    $('temperature').value = cfg.temperature;
    if ($('imageDetail')) {
      $('imageDetail').value = cfg.imageDetail;
    }
    $('playbackRate').value = cfg.playbackRate;
    $('pollInterval').value = cfg.pollInterval;
    $('requestTimeout').value = Math.round(cfg.requestTimeout / 1000);
    $('maxRetries').value = cfg.maxRetries;

    $('autoPlay').checked = !!cfg.autoPlay;
    $('muteVideo').checked = !!cfg.muteVideo;
    $('keepAlive').checked = !!cfg.keepAlive;
    $('autoNext').checked = !!cfg.autoNext;
    $('autoAnswer').checked = !!cfg.autoAnswer;
    $('autoSubmit').checked = !!cfg.autoSubmit;
    $('autoPublishDiscussion').checked = !!cfg.autoPublishDiscussion;

    for (const key of SELECTOR_FIELDS) {
      $('sel-' + key).value = cfg.selectors[key] || '';
    }

    syncVisualMirrors({ autoOpenSelectors });
    return cfg;
  } finally {
    isApplyingForm = false;
  }
}

async function checkSavedOriginPermission(originPattern) {
  permissionNotice = '';
  permissionNoticeOrigin = '';
  if (!originPattern || typeof chrome === 'undefined' || !chrome.permissions?.contains) return;
  try {
    const granted = await chrome.permissions.contains({ origins: [originPattern] });
    if (!granted) {
      permissionNoticeOrigin = originPattern;
      permissionNotice = `提示：当前自定义 Base URL（${originPattern}）尚未获得访问权限或权限已被撤销，请点击「保存设置」或「测试连接」重新授权。`;
    }
  } catch (_) {
    // 忽略权限检测异常
  }
}

function initVersionBadge() {
  const version = typeof chrome !== 'undefined' ? chrome.runtime?.getManifest?.()?.version : '';
  const badge = $('versionBadge');
  if (badge && version) {
    badge.textContent = 'v' + version;
  }
}

function initSectionNav() {
  if (typeof document.querySelectorAll !== 'function') return;
  const links = Array.from(document.querySelectorAll('.nav-link[data-section]'));
  if (!links.length) return;

  const setActive = (sectionId) => {
    for (const link of links) {
      const active = link.getAttribute?.('data-section') === sectionId;
      link.classList?.toggle?.('is-active', active);
      setAttr(link, 'aria-current', active ? 'location' : 'false');
    }
  };

  for (const link of links) {
    link.addEventListener('click', () => {
      const targetId = link.getAttribute?.('data-section');
      if (targetId) setActive(targetId);
    });
  }

  const sections = links
    .map((l) => $(l.getAttribute?.('data-section')))
    .filter(Boolean);

  if (!sections.length) return;

  if (typeof IntersectionObserver === 'function') {
    const visible = new Map();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          visible.set(entry.target.id, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
        let bestId = '';
        let bestRatio = 0;
        for (const sec of sections) {
          const ratio = visible.get(sec.id) || 0;
          if (ratio > bestRatio) {
            bestRatio = ratio;
            bestId = sec.id;
          }
        }
        if (bestId) setActive(bestId);
      },
      { rootMargin: '-12% 0px -60% 0px', threshold: [0, 0.15, 0.4] }
    );
    for (const sec of sections) {
      observer.observe(sec);
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(
      'scroll',
      () => {
        const docEl = document.documentElement;
        if (!docEl) return;
        const nearBottom = window.innerHeight + window.scrollY >= docEl.scrollHeight - 36;
        if (nearBottom) {
          setActive(sections[sections.length - 1].id);
        }
      },
      { passive: true }
    );
  }
}

async function load() {
  initVersionBadge();
  try {
    if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) {
      const fallback = applyToForm(DEFAULTS, { checkMigration: false, autoOpenSelectors: false });
      lastSavedSettings = fallback;
      lastSavedOriginPattern = '';
      lastCleanSnapshot = getFormSnapshot();
      setDirtyUI(false);
      updateBaseUrlNotices();
      return;
    }
    const stored = await chrome.storage.local.get('settings');
    const raw = stored && typeof stored === 'object' ? (stored.settings || {}) : {};
    const cfg = applyToForm(raw, { checkMigration: true, autoOpenSelectors: true });

    lastSavedSettings = cfg;
    lastSavedOriginPattern = getCustomOriginPattern(cfg.baseUrl);
    lastCleanSnapshot = getFormSnapshot();
    setDirtyUI(false);

    await checkSavedOriginPermission(lastSavedOriginPattern);
    updateBaseUrlNotices();
  } catch (e) {
    const fallback = applyToForm(DEFAULTS, { checkMigration: false, autoOpenSelectors: false });
    lastSavedSettings = fallback;
    lastSavedOriginPattern = '';
    lastCleanSnapshot = getFormSnapshot();
    setDirtyUI(false);
    updateBaseUrlNotices();
    setHint($('saveResult'), '读取已保存设置失败（已显示默认值）：' + (e?.message || '未知错误'), 'err');
  }
}

function collectSelectors() {
  const selectors = {};
  for (const key of SELECTOR_FIELDS) {
    const selector = $('sel-' + key).value.trim();
    if (selector) {
      try {
        document.querySelector(selector);
      } catch (_) {
        throw new Error(`${key} 的 CSS 选择器无效：${selector}`);
      }
    }
    selectors[key] = selector;
  }
  return selectors;
}

function readBoundedNumber(id, bound) {
  const text = ($(id)?.value ?? '').trim();
  return clampNumber(text, bound.min, bound.max, bound.fallback, { round: !!bound.round });
}

function readTimeoutMs() {
  const text = ($('requestTimeout')?.value ?? '').trim();
  const minSec = BOUNDS.requestTimeout.min / 1000;
  const maxSec = BOUNDS.requestTimeout.max / 1000;
  const fallbackSec = BOUNDS.requestTimeout.fallback / 1000;
  const sec = clampNumber(text, minSec, maxSec, fallbackSec, { round: true });
  return sec * 1000;
}

function collectConnection() {
  const rawBaseUrl = ($('baseUrl')?.value || '').trim() || DEFAULTS.baseUrl;
  const checkedUrl = validateBaseUrl(rawBaseUrl);
  if (!checkedUrl.ok) {
    throw new Error(checkedUrl.error);
  }

  let model;
  if ($('model').value === '__custom__') {
    const custom = ($('customModel')?.value || '').trim();
    if (!custom) {
      throw new Error('已选择「自定义模型名」，请填写模型名后再试。');
    }
    model = normalizeModelForBaseUrl(custom, checkedUrl.url).model;
  } else {
    const selected = ($('model')?.value || '').trim() || DEFAULTS.model;
    model = normalizeModelForBaseUrl(selected, checkedUrl.url).model;
  }

  const rawDetail = ($('imageDetail')?.value || '').trim().toLowerCase();
  const imageDetail = IMAGE_DETAILS.includes(rawDetail) ? rawDetail : DEFAULTS.imageDetail;

  return {
    apiKey: ($('apiKey')?.value || '').trim(),
    baseUrl: checkedUrl.url,
    model,
    imageDetail,
    temperature: readBoundedNumber('temperature', BOUNDS.temperature),
    requestTimeout: readTimeoutMs(),
    maxRetries: readBoundedNumber('maxRetries', BOUNDS.maxRetries)
  };
}

function collect() {
  const connection = collectConnection();
  const selectors = collectSelectors();
  return normalizeSettings({
    ...connection,
    playbackRate: readBoundedNumber('playbackRate', BOUNDS.playbackRate),
    pollInterval: readBoundedNumber('pollInterval', BOUNDS.pollInterval),
    autoPlay: !!$('autoPlay')?.checked,
    muteVideo: !!$('muteVideo')?.checked,
    keepAlive: !!$('keepAlive')?.checked,
    autoNext: !!$('autoNext')?.checked,
    autoAnswer: !!$('autoAnswer')?.checked,
    autoSubmit: !!$('autoSubmit')?.checked,
    autoPublishDiscussion: !!$('autoPublishDiscussion')?.checked,
    selectors
  });
}

async function ensureOriginPermission(baseUrl) {
  const originPattern = getCustomOriginPattern(baseUrl);
  if (!originPattern) return true;
  if (typeof chrome === 'undefined' || !chrome.permissions?.request) return true;
  // 直接调用 request()，避免先 await contains() 造成用户手势上下文丢失；
  // 已授权时 Chrome 会静默返回 true。
  const granted = await chrome.permissions.request({ origins: [originPattern] });
  if (granted) {
    tempGrantedOrigins.add(originPattern);
    if (permissionNoticeOrigin === originPattern) {
      permissionNotice = '';
      permissionNoticeOrigin = '';
    }
  }
  return !!granted;
}

async function revokeObsoleteOrigins(activeOriginPattern) {
  if (typeof chrome === 'undefined' || !chrome.permissions?.remove) {
    tempGrantedOrigins.clear();
    return;
  }
  const obsolete = new Set();
  if (lastSavedOriginPattern && lastSavedOriginPattern !== activeOriginPattern) {
    obsolete.add(lastSavedOriginPattern);
  }
  for (const origin of tempGrantedOrigins) {
    if (origin && origin !== activeOriginPattern) {
      obsolete.add(origin);
    }
  }
  for (const origin of obsolete) {
    try {
      await chrome.permissions.remove({ origins: [origin] });
    } catch (_) {
      // 忽略无法撤销（如已由 manifest 声明或已被移除）的情况
    }
    tempGrantedOrigins.delete(origin);
  }
}

function showTransientSaveResult(text, kind = 'ok', durationMs = 2500) {
  clearTimer(saveResultTimer);
  saveResultTimer = null;
  setHint($('saveResult'), text, kind);
  if (durationMs > 0) {
    saveResultTimer = setTimeout(() => {
      saveResultTimer = null;
      setHint($('saveResult'), '');
    }, durationMs);
  }
}

async function save() {
  if (busy.save) return;
  busy.save = true;
  const saveBtn = $('save');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
  }
  clearTimer(saveResultTimer);
  saveResultTimer = null;

  try {
    const settings = collect();
    const allowed = await ensureOriginPermission(settings.baseUrl);
    if (!allowed) {
      setHint($('saveResult'), '未授予自定义 Base URL 的访问权限，请允许权限后再保存', 'err');
      return;
    }

    pendingSaveJson = JSON.stringify(settings);
    await chrome.storage.local.set({ settings });

    const newOriginPattern = getCustomOriginPattern(settings.baseUrl);
    await revokeObsoleteOrigins(newOriginPattern);

    lastSavedSettings = settings;
    lastSavedOriginPattern = newOriginPattern;
    migrationNotice = '';
    permissionNotice = '';
    permissionNoticeOrigin = '';

    // 将裁剪/规整后的值回写到表单，避免界面显示与实际保存不一致
    applyToForm(settings, { checkMigration: false, autoOpenSelectors: false });
    lastCleanSnapshot = getFormSnapshot();
    setDirtyUI(false);
    updateBaseUrlNotices();

    // background.js 已监听 storage.onChanged 并自动向全部课程页推送脱敏后的最新设置
    showTransientSaveResult('已保存', 'ok', 2500);
    showToast('设置已保存并同步到课程页', 'ok');
  } catch (e) {
    setHint($('saveResult'), e?.message || '保存失败', 'err');
  } finally {
    pendingSaveJson = '';
    busy.save = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存设置';
    }
  }
}

function formatTestOption(idx) {
  if (!Number.isInteger(idx) || idx < 0 || idx >= TEST_QUESTION_OPTIONS.length) {
    return `下标 ${String(idx)}`;
  }
  return `${String.fromCharCode(65 + idx)}. ${TEST_QUESTION_OPTIONS[idx]}`;
}

async function testApi() {
  if (busy.testApi) return;
  busy.testApi = true;
  const btn = $('testApi');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '测试中…';
  }

  try {
    const config = collectConnection();
    if (!config.apiKey) throw new Error('先填 API Key');
    const allowed = await ensureOriginPermission(config.baseUrl);
    if (!allowed) throw new Error('未授予该 Base URL 的网络访问权限');
    updateBaseUrlNotices();

    setHint($('apiResult'), '测试中…');
    const res = await chrome.runtime.sendMessage({ type: 'TEST_API', config });
    if (res?.ok) {
      const answers = Array.isArray(res.result?.answer) ? res.result.answer : [];
      const picked = answers[0];
      const unsavedTip = isDirty ? '（当前表单尚未保存，请记得点击底部「保存设置」）' : '';

      if (answers.length !== 1) {
        const list = answers.length ? answers.map(formatTestOption).join('、') : '空';
        setHint(
          $('apiResult'),
          `连接已通，但模型返回的答案数量异常（期望 1 个，实际 ${answers.length} 个：${list}）${unsavedTip}`,
          'err'
        );
      } else if (picked !== 1) {
        setHint(
          $('apiResult'),
          `连接已通，但测试题「1 + 1 = ?」模型选了 ${formatTestOption(picked)}（预期 B. 2），请检查模型配置${unsavedTip}`,
          'err'
        );
      } else {
        setHint(
          $('apiResult'),
          `连接正常，测试题回答正确（${formatTestOption(picked)}）${unsavedTip}`,
          'ok'
        );
      }
    } else {
      setHint($('apiResult'), res?.error || '调用失败', 'err');
    }
  } catch (e) {
    setHint($('apiResult'), e?.message || '测试失败', 'err');
  } finally {
    busy.testApi = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  }
}

async function findCourseTab() {
  let tabs = await chrome.tabs.query({ url: 'https://*.icourse163.org/*', currentWindow: true });
  if (!Array.isArray(tabs) || tabs.length === 0) {
    tabs = await chrome.tabs.query({ url: 'https://*.icourse163.org/*' });
  }
  if (!Array.isArray(tabs) || tabs.length === 0) return null;
  const sorted = [...tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return sorted[0] || null;
}

function formatSelectorMatch(val) {
  if (typeof val === 'number') return `${val} 个匹配`;
  if (val && typeof val === 'object' && typeof val.count === 'number') return `${val.count} 个匹配`;
  if (typeof val === 'boolean') return val ? '已匹配' : '未匹配';
  return '留空（启发式）';
}

function formatControlCount(val) {
  if (typeof val === 'number') return val > 0 ? `已找到（${val}）` : '未找到';
  return val ? '已找到' : '未找到';
}

async function probe() {
  if (busy.probe) return;
  busy.probe = true;
  const btn = $('probe');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '探测中…';
  }

  try {
    const selectors = collectSelectors();
    const tab = await findCourseTab();
    if (!tab) {
      $('probeResult').textContent = '未找到已打开的中国大学 MOOC 课程页。请先打开课程，再回来探测。';
      return;
    }

    $('probeResult').textContent = '探测中…';

    let res = null;
    let bgError = '';
    if (chrome.runtime?.sendMessage) {
      try {
        const bgRes = await chrome.runtime.sendMessage({
          type: 'PROBE_ALL_FRAMES',
          tabId: tab.id,
          selectors
        });
        if (bgRes?.ok && Array.isArray(bgRes.questions)) {
          res = bgRes;
        } else if (bgRes && bgRes.ok === false && bgRes.error) {
          bgError = bgRes.error;
        }
      } catch (err) {
        bgError = err?.message || '';
      }
    }

    if (!res && chrome.tabs?.sendMessage) {
      try {
        res = await chrome.tabs.sendMessage(tab.id, { type: 'PROBE', selectors });
      } catch (err) {
        if (bgError) {
          throw new Error(bgError);
        }
        throw err;
      }
    }

    if (!res?.ok) {
      $('probeResult').textContent = '探测失败：' + (res?.error || bgError || '页面没有响应');
      return;
    }

    const TYPE_LABEL = {
      single: '单选',
      multi: '多选',
      fill: '填空',
      essay: '简答',
      unknown: '未识别'
    };

    const lines = [];
    const tabTitle = res.tabTitle || tab.title || '';
    const tabUrl = res.tabUrl || tab.url || '';
    if (tabTitle || tabUrl) {
      lines.push(`目标页面：${tabTitle || '（无标题）'}${tabUrl ? ' | ' + tabUrl : ''}`);
    }
    if (Number.isInteger(res.frameCount)) {
      lines.push(`探测帧数：${res.frameCount} 个 frame`);
    }

    lines.push(`视频：${res.video ? '已找到' : '未找到'}`);
    if (res.slides) {
      lines.push(`课件：${res.slides.page} / ${res.slides.total}${res.slides.ready ? '（已就绪）' : '（加载中）'}`);
    }
    if (res.discussion) lines.push('讨论区：已找到');

    if (res.controls && typeof res.controls === 'object') {
      const chapterCount =
        typeof res.controls.chapterItems === 'number'
          ? `${res.controls.chapterItems} 项`
          : formatControlCount(res.controls.chapterItems);
      lines.push(
        `页面控件：章节目录 ${chapterCount} · 下一节按钮 ${formatControlCount(res.controls.nextButton)} · 提交按钮 ${formatControlCount(res.controls.submitButton)}`
      );
    }

    if (res.selectorMatches && typeof res.selectorMatches === 'object') {
      lines.push('选择器匹配：');
      for (const key of SELECTOR_FIELDS) {
        if (Object.hasOwn(res.selectorMatches, key)) {
          lines.push(`  - ${SELECTOR_LABELS[key]} (${key})：${formatSelectorMatch(res.selectorMatches[key])}`);
        }
      }
    }

    const questions = Array.isArray(res.questions) ? res.questions : [];
    lines.push(`题目：${questions.length} 道`);
    questions.forEach((q, i) => {
      const label = q.attachmentOnly ? '仅附件' : (TYPE_LABEL[q.type] || q.type);
      const stemText = q.stem || (q.stemImages > 0 ? '（纯图片题干）' : '（题干为空）');
      lines.push('');
      lines.push(`#${i + 1} [${label}] ${stemText}`);
      if (q.stemImages) lines.push(`   题干里有 ${q.stemImages} 张图片（走视觉识别）`);
      (q.options || []).forEach((opt, j) => {
        const idx = typeof opt === 'object' && Number.isInteger(opt.index) ? opt.index : j;
        const text = typeof opt === 'object' ? opt.text : opt;
        const letter = idx < 26 ? String.fromCharCode(65 + idx) : String(idx);
        lines.push(`   ${letter}. ${text}`);
      });
      if (q.blanks) {
        lines.push(`   共 ${q.blanks} 个作答位`);
        (q.blankElements || []).forEach((el, k) => {
          const flags = [el.type ? 'type=' + el.type : '', el.readOnly ? 'readonly' : '']
            .filter(Boolean)
            .join(' ');
          lines.push(
            `     [${k + 1}] <${el.tag}> ${el.cls}${flags ? ' ' + flags : ''} value="${el.value}"`
          );
        });
      }
    });
    $('probeResult').textContent = lines.join('\n');
  } catch (e) {
    $('probeResult').textContent = '探测失败：' + (e?.message || '未知错误') + '\n（课程页可能需要刷新一次）';
  } finally {
    busy.probe = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '探测当前课程页';
    }
  }
}

function toggleApiKeyVisibility() {
  const input = $('apiKey');
  const btn = $('toggleApiKey');
  if (!input || !btn) return;
  const showing = input.type !== 'password';
  input.type = showing ? 'password' : 'text';
  btn.textContent = showing ? '显示' : '隐藏';
  setAttr(btn, 'aria-label', showing ? '显示 API Key' : '隐藏 API Key');
  setAttr(btn, 'aria-pressed', showing ? 'false' : 'true');
}

function resetDefaults() {
  const confirmed =
    typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm('确定将所有选项恢复为默认值吗？（将保留当前 API Key，点击「保存设置」后生效。）')
      : true;
  if (!confirmed) return;

  const currentKey = ($('apiKey')?.value || '').trim();
  migrationNotice = '';
  permissionNotice = '';
  permissionNoticeOrigin = '';
  applyToForm(safeDeepMerge(DEFAULTS, { apiKey: currentKey }), { checkMigration: false, autoOpenSelectors: false });
  updateDirtyState();
  updateBaseUrlNotices();
  showTransientSaveResult('已恢复默认配置，请点击「保存设置」生效', 'ok', 4000);
  showToast('已恢复默认配置，请点击保存生效', 'info');
}

function exportConfig() {
  try {
    const settings = collect();
    const sanitized = safeDeepMerge({}, settings);
    delete sanitized.apiKey;
    const payload = JSON.stringify(sanitized, null, 2);

    if (typeof Blob === 'function' && typeof URL?.createObjectURL === 'function' && typeof document.createElement === 'function') {
      const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mooc-helper-settings.json';
      document.body?.appendChild?.(a);
      a.click();
      a.remove?.();
      URL.revokeObjectURL(url);
    }

    showTransientSaveResult('已导出配置（已自动剔除 API Key 以防泄露）', 'ok', 4000);
    showToast('配置已导出（已自动剔除 API Key）', 'ok');
  } catch (e) {
    clearTimer(saveResultTimer);
    saveResultTimer = null;
    setHint($('saveResult'), '导出失败：' + (e?.message || '未知错误'), 'err');
  }
}

async function importConfigFromText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw new Error('配置文件不是有效的 JSON 格式');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置文件格式无效，应为 JSON 对象');
  }
  const source =
    parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
      ? parsed.settings
      : parsed;

  const currentKey = ($('apiKey')?.value || '').trim();
  const hasImportedKey = typeof source.apiKey === 'string' && source.apiKey.trim().length > 0;
  const merged = safeDeepMerge(DEFAULTS, source);
  if (!hasImportedKey) {
    merged.apiKey = currentKey;
  }

  const normalized = normalizeSettings(merged);
  const checkedUrl = validateBaseUrl(normalized.baseUrl);
  if (!checkedUrl.ok) {
    throw new Error('导入的 Base URL 无效：' + checkedUrl.error);
  }

  migrationNotice = '';
  applyToForm(normalized, { checkMigration: false, autoOpenSelectors: true });
  updateDirtyState();
  updateBaseUrlNotices();
  showTransientSaveResult('已导入配置到表单，请确认后点击「保存设置」应用', 'ok', 4000);
  showToast('已导入配置，请点击保存应用', 'ok');
}

function bindEvents() {
  const form = $('settingsForm');
  if (form) {
    form.addEventListener('submit', (e) => {
      e?.preventDefault?.();
      save();
    });
    form.addEventListener('input', () => {
      updateDirtyState();
      updateBaseUrlNotices();
      syncVisualMirrors();
    });
    form.addEventListener('change', () => {
      updateDirtyState();
      updateBaseUrlNotices();
      syncVisualMirrors();
    });
  }

  $('testApi')?.addEventListener('click', testApi);
  $('probe')?.addEventListener('click', probe);
  $('toggleApiKey')?.addEventListener('click', toggleApiKeyVisibility);
  $('resetDefaults')?.addEventListener('click', resetDefaults);
  $('exportConfig')?.addEventListener('click', exportConfig);
  $('discardChanges')?.addEventListener('click', discardChanges);

  // Provider presets
  $('presetDeepSeek')?.addEventListener('click', () => applyProviderPreset('deepseek'));
  $('presetOllama')?.addEventListener('click', () => applyProviderPreset('ollama'));
  $('presetCustom')?.addEventListener('click', () => applyProviderPreset('custom'));

  // Visual Image Detail 3-card mirror <-> <select id="imageDetail">
  for (const [id, detail] of DETAIL_CARDS) {
    $(id)?.addEventListener('click', () => {
      const sel = $('imageDetail');
      if (sel) sel.value = detail;
      updateDirtyState();
      syncImageDetailCards();
    });
  }

  // Segmented Speed Pills <-> <input id="playbackRate">
  for (const [id, rate] of SPEED_PRESETS) {
    $(id)?.addEventListener('click', () => {
      const input = $('playbackRate');
      if (input) input.value = String(rate);
      updateDirtyState();
      syncSpeedPills();
      syncReadinessCard();
    });
  }

  $('playbackRate')?.addEventListener('input', () => {
    syncSpeedPills();
    syncReadinessCard();
  });

  $('imageDetail')?.addEventListener('change', () => {
    syncImageDetailCards();
  });

  $('apiKey')?.addEventListener('input', () => {
    syncReadinessCard();
  });

  $('customModel')?.addEventListener('input', () => {
    syncReadinessCard();
  });

  $('autoSubmit')?.addEventListener('change', () => {
    syncReadinessCard();
  });

  $('importConfig')?.addEventListener('click', () => {
    const fileInput = $('importConfigFile');
    if (!fileInput) return;
    fileInput.value = '';
    fileInput.click?.();
  });

  $('importConfigFile')?.addEventListener('change', async (e) => {
    const file = e?.target?.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await importConfigFromText(text);
    } catch (err) {
      clearTimer(saveResultTimer);
      saveResultTimer = null;
      setHint($('saveResult'), '导入失败：' + (err?.message || '未知错误'), 'err');
    }
  });

  $('model')?.addEventListener('change', () => {
    const isCustom = $('model').value === '__custom__';
    $('customModelWrap').style.display = isCustom ? '' : 'none';
    migrationNotice = '';
    updateBaseUrlNotices();
    updateDirtyState();
    syncReadinessCard();
  });

  $('baseUrl')?.addEventListener('input', () => {
    updateBaseUrlNotices();
    syncPresetChips();
  });

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.settings) return;
      const incoming = normalizeSettings(toInRealmObject(changes.settings.newValue));
      const incomingJson = JSON.stringify(incoming);
      if (pendingSaveJson && incomingJson === pendingSaveJson) return;
      const savedJson = lastSavedSettings ? JSON.stringify(lastSavedSettings) : '';
      if (incomingJson === savedJson) return;

      if (isDirty) {
        lastSavedSettings = incoming;
        lastSavedOriginPattern = getCustomOriginPattern(incoming.baseUrl);
        clearTimer(saveResultTimer);
        saveResultTimer = null;
        setHint(
          $('saveResult'),
          '检测到其他页面已保存更改；当前页面有未保存修改，继续保存将覆盖对方，或点击「放弃修改」载入最新配置。',
          'err'
        );
        return;
      }

      applyToForm(incoming, { checkMigration: false, autoOpenSelectors: false });
      lastSavedSettings = incoming;
      lastSavedOriginPattern = getCustomOriginPattern(incoming.baseUrl);
      lastCleanSnapshot = getFormSnapshot();
      setDirtyUI(false);
      checkSavedOriginPermission(lastSavedOriginPattern).then(updateBaseUrlNotices);
      showTransientSaveResult('已自动同步其他标签页保存的最新设置', 'ok', 2500);
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', (e) => {
      if (!isDirty) return;
      e.preventDefault();
      e.returnValue = '';
    });
  }

  initSectionNav();
}

bindEvents();
load();
