/**
 * 后台 service worker
 * 职责：
 *   1. 管理并脱敏分发扩展设置（storage.local 限制为 TRUSTED_CONTEXTS）
 *   2. 代理调用 DeepSeek / OpenAI 兼容 API（含保活、取消、去重、限流与图片安全代拉）
 *   3. 维护标签页运行状态、子帧活动注册表、讨论区防重记录与全帧探测聚合
 *
 * 注意：MV3 的 service worker 会被浏览器随时挂起，持久化状态存于 chrome.storage，
 * 内存仅保存可重建的缓存、队列与在途请求控制器。
 */
'use strict';

if (!globalThis.__moocConfig) {
  if (typeof importScripts === 'function') {
    importScripts('shared/config.js');
  } else if (typeof require === 'function') {
    globalThis.__moocConfig = require('./shared/config.js');
  }
}

const Config = globalThis.__moocConfig;
if (!Config) {
  throw new Error('Failed to load shared/config.js');
}

const {
  DEFAULTS,
  BOUNDS,
  SELECTOR_FIELDS,
  PERSISTED_DISCUSS_LIMIT,
  FRAME_ACTIVITY_TTL_MS,
  normalizeSettings,
  redactSettings,
  buildChatCompletionsUrl,
  isOfficialDeepSeekUrl,
  isCourseUrl,
  clampNumber
} = Config;

// 限制 storage.local 仅可信扩展上下文访问，避免内容脚本直接读取明文 apiKey。
// setAccessLevel 在浏览器重启后会重置，且需较新版本 Chrome，因此每次 SW 启动都安全调用。
try {
  const levelPromise = chrome.storage?.local?.setAccessLevel?.({
    accessLevel: 'TRUSTED_CONTEXTS'
  });
  if (levelPromise && typeof levelPromise.catch === 'function') {
    levelPromise.catch(() => {});
  }
} catch (_) {}

// ============================================================================
// 常量与错误工具
// ============================================================================

// 这些状态码是临时的，退避重试通常能恢复
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
// MV3 service worker 消息通道约有 5 分钟硬上限，单次任务总预算控制在 4 分钟内
const MAX_TOTAL_TIMEOUT_MS = 240000;
const TEST_API_MAX_TIMEOUT_MS = 20000;
const MAX_RETRY_AFTER_MS = 15000;
const MIN_RETRY_REMAINING_MS = 5000;
const SW_KEEPALIVE_INTERVAL_MS = 20000;

const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_TOTAL_BYTES = 10 * 1024 * 1024;
const INLINE_IMAGE_TIMEOUT_MS = 15000;
const INLINE_IMAGE_CONCURRENCY = 3;

const MAX_CONCURRENT_ASK_PER_TAB = 2;
const TAB_RUNNING_TTL_MS = 120000;
const GET_STATUS_TIMEOUT_MS = 2500;
const PROBE_FRAME_TIMEOUT_MS = 5000;
const MAX_TRACKED_FRAMES_PER_TAB = 64;

const MAX_STEM_CHARS = 20000;
const MAX_OPTION_CHARS = 4000;
const MAX_USER_PROMPT_CHARS = 24000;

function createApiError(
  message,
  { status = null, code = 'UNKNOWN_ERROR', fatal = false, retryable = false } = {}
) {
  const err = new Error(message);
  err.status = typeof status === 'number' ? status : null;
  err.code = code;
  err.fatal = Boolean(fatal);
  err.retryable = Boolean(retryable);
  return err;
}

function toErrorResponse(err) {
  return {
    ok: false,
    error: err?.message || String(err || '未知错误'),
    status: typeof err?.status === 'number' ? err.status : null,
    code: typeof err?.code === 'string' ? err.code : 'UNKNOWN_ERROR',
    fatal: Boolean(err?.fatal),
    retryable: Boolean(err?.retryable)
  };
}

function isMissingReceiverError(err) {
  const msg = String(err?.message || err || '');
  return /Receiving end does not exist|Could not establish connection|No tab with id|message port closed|Frame .* was removed/i.test(
    msg
  );
}

// ============================================================================
// 设置缓存与变更广播
// ============================================================================

let cachedSettings = null;
let settingsLoadPromise = null;
let settingsCacheVersion = 0;

function invalidateSettingsCache() {
  settingsCacheVersion++;
  cachedSettings = null;
  settingsLoadPromise = null;
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isAnyRealmPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return true;
  // 兼容 Node vm 跨 realm 测试传入的普通对象（外层 realm 的 Object.prototype）
  return Object.getPrototypeOf(proto) === null && proto.constructor?.name === 'Object';
}

/** 转为无原型对象传入 shared/config.js，跨 JS realm（如 Node vm 单测）与真实 SW 均 100% 兼容 */
function toConfigInput(value) {
  if (Array.isArray(value)) return value.map(toConfigInput);
  if (isAnyRealmPlainObject(value)) {
    const out = Object.create(null);
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      out[key] = toConfigInput(value[key]);
    }
    return out;
  }
  return value;
}

async function loadSettings() {
  if (cachedSettings) return cachedSettings;
  if (!settingsLoadPromise) {
    const version = settingsCacheVersion;
    settingsLoadPromise = (async () => {
      const res = await chrome.storage.local.get('settings');
      const normalized = normalizeSettings(toConfigInput(res?.settings));
      if (settingsCacheVersion === version) {
        cachedSettings = normalized;
      }
      return normalized;
    })().finally(() => {
      if (settingsCacheVersion === version) {
        settingsLoadPromise = null;
      }
    });
  }
  return settingsLoadPromise;
}

async function broadcastSettingsToCourseTabs(redacted) {
  if (!chrome.tabs?.query || !chrome.tabs?.sendMessage) return;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://*.icourse163.org/*' });
    await Promise.allSettled(
      (tabs || []).map((tab) => {
        if (!Number.isInteger(tab?.id) || tab.id < 0) return Promise.resolve();
        return chrome.tabs.sendMessage(tab.id, {
          type: 'RELOAD_SETTINGS',
          settings: redacted
        });
      })
    );
  } catch (_) {}
}

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes || !Object.prototype.hasOwnProperty.call(changes, 'settings')) {
    return;
  }
  invalidateSettingsCache();
  const fresh = normalizeSettings(toConfigInput(changes.settings?.newValue));
  cachedSettings = fresh;
  broadcastSettingsToCourseTabs(redactSettings(fresh)).catch(() => {});
});

// ============================================================================
// 发送方鉴权
// ============================================================================

function isSameExtensionSender(sender) {
  if (!sender || typeof sender !== 'object') return false;
  const runtimeId = chrome.runtime?.id;
  if (sender.id && runtimeId && sender.id !== runtimeId) return false;
  return true;
}

function getExtensionBaseUrl() {
  if (typeof chrome.runtime?.getURL === 'function') {
    return chrome.runtime.getURL('');
  }
  return '';
}

function isTrustedExtensionSender(sender) {
  if (!isSameExtensionSender(sender)) return false;
  const extBase = getExtensionBaseUrl();
  if (!extBase || typeof sender.url !== 'string' || !sender.url.startsWith(extBase)) {
    return false;
  }
  if (!sender.tab) return true;
  // options_page 在独立标签页中打开时，Chrome 会填充 sender.tab，
  // 此时必须是扩展自身的顶层标签页（frameId === 0 且 tab.url 属于当前扩展）。
  return (
    (sender.frameId === undefined || sender.frameId === 0) &&
    typeof sender.tab.url === 'string' &&
    sender.tab.url.startsWith(extBase)
  );
}

function isCourseContentSender(sender) {
  if (!isSameExtensionSender(sender)) return false;
  const tabId = sender.tab?.id;
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  const tabUrl = typeof sender.tab?.url === 'string' ? sender.tab.url : '';
  const frameUrl = typeof sender.url === 'string' ? sender.url : '';
  const primaryUrl = tabUrl || frameUrl;
  if (!isCourseUrl(primaryUrl)) return false;
  if (
    frameUrl &&
    frameUrl !== 'about:blank' &&
    frameUrl !== 'about:srcdoc' &&
    !isCourseUrl(frameUrl)
  ) {
    return false;
  }
  return true;
}

// ============================================================================
// MV3 Service Worker 保活与中止辅助
// ============================================================================

let keepAliveRefs = 0;
let keepAliveTimer = null;

function pingServiceWorker() {
  try {
    chrome.runtime?.getPlatformInfo?.(() => {
      void chrome.runtime?.lastError;
    });
  } catch (_) {}
}

function acquireKeepAlive() {
  keepAliveRefs++;
  if (keepAliveRefs === 1 && keepAliveTimer === null && typeof setInterval === 'function') {
    keepAliveTimer = setInterval(pingServiceWorker, SW_KEEPALIVE_INTERVAL_MS);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    keepAliveRefs = Math.max(0, keepAliveRefs - 1);
    if (keepAliveRefs === 0 && keepAliveTimer !== null) {
      if (typeof clearInterval === 'function') clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  };
}

/** 兼容 Chrome 102+ 的联动 AbortController（不依赖 Chrome 116+ 的 AbortSignal.any） */
function createLinkedAbortController(parentSignal, timeoutMs) {
  const ctrl = new AbortController();
  let timedOut = false;
  let timer = null;

  const onParentAbort = () => {
    if (!ctrl.signal.aborted) {
      ctrl.abort();
    }
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !ctrl.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      if (!ctrl.signal.aborted) {
        ctrl.abort();
      }
    }, timeoutMs);
  }

  return {
    signal: ctrl.signal,
    isTimedOut: () => timedOut,
    isParentAborted: () => Boolean(parentSignal?.aborted),
    cleanup: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  };
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createApiError('请求已取消', { code: 'ABORTED', retryable: false }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(createApiError('请求已取消', { code: 'ABORTED', retryable: false }));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function sendTabMessageWithTimeout(tabId, message, options, timeoutMs) {
  let timer = null;
  const sendPromise =
    options !== undefined
      ? chrome.tabs.sendMessage(tabId, message, options)
      : chrome.tabs.sendMessage(tabId, message);
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('页面响应超时')), timeoutMs);
  });
  return Promise.race([sendPromise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

// ============================================================================
// HTTP 请求、重试与结构化错误解析
// ============================================================================

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return 0;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(MAX_RETRY_AFTER_MS, delta) : 0;
  }
  return 0;
}

function computeRetryDelay(attempt, retryAfterHeader, remainingMs) {
  const maxWait = Math.max(0, remainingMs - MIN_RETRY_REMAINING_MS);
  if (maxWait <= 0) return 0;
  const retryAfter = parseRetryAfterMs(retryAfterHeader);
  if (retryAfter > 0) {
    return Math.min(retryAfter, maxWait);
  }
  const baseExp = Math.min(MAX_RETRY_AFTER_MS, 600 * 2 ** (attempt - 1));
  const jittered = Math.round(baseExp * (0.75 + Math.random() * 0.5));
  return Math.min(jittered, maxWait);
}

function extractErrorDetail(body) {
  const raw = String(body || '').trim();
  if (!raw) return '空响应';
  try {
    const parsed = JSON.parse(raw);
    const msg =
      parsed?.error?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      parsed?.message ||
      parsed?.detail;
    if (typeof msg === 'string' && msg.trim()) {
      return msg.trim().slice(0, 300);
    }
  } catch (_) {}
  return raw.slice(0, 300);
}

function classifyHttpError(status, body) {
  const detail = extractErrorDetail(body);
  if (status === 401 || status === 403) {
    return createApiError(`DeepSeek 返回 ${status}（认证失败，请检查 API Key）：${detail}`, {
      status,
      code: 'AUTH_ERROR',
      fatal: true,
      retryable: false
    });
  }
  if (status === 402) {
    return createApiError(`DeepSeek 返回 402（余额不足或需充值）：${detail}`, {
      status,
      code: 'PAYMENT_REQUIRED',
      fatal: true,
      retryable: false
    });
  }
  if (status === 404) {
    return createApiError(`DeepSeek 返回 404（接口地址或模型不存在）：${detail}`, {
      status,
      code: 'NOT_FOUND',
      fatal: true,
      retryable: false
    });
  }
  if (status === 429) {
    return createApiError(`DeepSeek 返回 429（请求过于频繁）：${detail}`, {
      status,
      code: 'RATE_LIMITED',
      fatal: false,
      retryable: true
    });
  }
  if (status === 408) {
    return createApiError(`DeepSeek 返回 408（上游超时）：${detail}`, {
      status,
      code: 'TIMEOUT',
      fatal: false,
      retryable: true
    });
  }
  if (status >= 400 && status < 500) {
    const retryable = RETRYABLE_STATUS.has(status);
    return createApiError(`DeepSeek 返回 ${status}：${detail}`, {
      status,
      code: retryable ? 'SERVER_ERROR' : 'BAD_REQUEST',
      fatal: false,
      retryable
    });
  }
  const retryable = RETRYABLE_STATUS.has(status);
  return createApiError(`DeepSeek 返回 ${status}：${detail}`, {
    status,
    code: 'SERVER_ERROR',
    fatal: false,
    retryable
  });
}

/** fetch 默认没有超时，网络卡住或读取响应体挂起都会拖垮整个流程 */
async function fetchWithTimeout(url, options, timeoutMs, parentSignal) {
  const linked = createLinkedAbortController(parentSignal, timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: linked.signal });
    const body = await response.text();
    const retryAfter = response.headers?.get?.('retry-after') || '';
    return { ok: response.ok, status: response.status, body, retryAfter };
  } catch (e) {
    if (linked.isParentAborted()) {
      throw createApiError('请求已取消', { code: 'ABORTED', retryable: false });
    }
    if (linked.isTimedOut() || e?.name === 'AbortError') {
      throw createApiError(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`, {
        code: 'TIMEOUT',
        retryable: true
      });
    }
    throw createApiError(`网络错误：${e?.message || e}`, {
      code: 'NETWORK_ERROR',
      retryable: true
    });
  } finally {
    linked.cleanup();
  }
}

/**
 * 带超时、总预算保护、取消联动与抖动指数退避的 API 调用。
 * maxRetries 表示最大尝试次数（与 shared/config.js BOUNDS.maxRetries 1..5 保持一致）。
 */
async function callDeepSeek(url, options, cfg, { deadline, signal } = {}) {
  const singleTimeout = clampNumber(
    cfg.requestTimeout,
    BOUNDS.requestTimeout.min,
    BOUNDS.requestTimeout.max,
    BOUNDS.requestTimeout.fallback,
    { round: true }
  );
  const maxAttempts = clampNumber(
    cfg.maxRetries,
    BOUNDS.maxRetries.min,
    BOUNDS.maxRetries.max,
    BOUNDS.maxRetries.fallback,
    { round: true }
  );
  const effectiveDeadline = Number.isFinite(deadline) ? deadline : Date.now() + MAX_TOTAL_TIMEOUT_MS;

  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw createApiError('请求已取消', { code: 'ABORTED', retryable: false });
    }
    const isLast = attempt === maxAttempts;
    const remaining = effectiveDeadline - Date.now();
    if (remaining <= 0) break;
    const timeoutMs = Math.min(singleTimeout, remaining);

    let res;
    try {
      res = await fetchWithTimeout(url, options, timeoutMs, signal);
    } catch (e) {
      lastError = e;
      if (e?.code === 'ABORTED' || !e?.retryable || isLast) throw lastError;
      const afterFailRemaining = effectiveDeadline - Date.now();
      if (afterFailRemaining < MIN_RETRY_REMAINING_MS) throw lastError;
      const delay = computeRetryDelay(attempt, '', afterFailRemaining);
      if (delay > 0) await sleep(delay, signal);
      continue;
    }

    if (!res.ok) {
      lastError = classifyHttpError(res.status, res.body);
      if (!lastError.retryable || isLast) throw lastError;
      const afterFailRemaining = effectiveDeadline - Date.now();
      if (afterFailRemaining < MIN_RETRY_REMAINING_MS) throw lastError;
      const delay = computeRetryDelay(attempt, res.retryAfter, afterFailRemaining);
      if (delay > 0) await sleep(delay, signal);
      continue;
    }

    try {
      return JSON.parse(res.body);
    } catch (e) {
      // 响应体被截断也会走到这里，可重试
      lastError = createApiError(`响应解析失败：${e?.message || e}`, {
        status: res.status,
        code: 'PARSE_ERROR',
        fatal: false,
        retryable: true
      });
      if (isLast) throw lastError;
      const afterFailRemaining = effectiveDeadline - Date.now();
      if (afterFailRemaining < MIN_RETRY_REMAINING_MS) throw lastError;
      const delay = computeRetryDelay(attempt, '', afterFailRemaining);
      if (delay > 0) await sleep(delay, signal);
    }
  }

  throw lastError || createApiError('DeepSeek 调用失败', { code: 'UNKNOWN_ERROR' });
}

// ============================================================================
// 图片安全校验与内联代拉
// ============================================================================

function isIcourseHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  return host === 'icourse163.org' || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.icourse163\.org$/.test(host);
}

function isNeteaseMoocHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (isIcourseHost(host)) return true;
  return (
    host === 'nosdn.127.net' ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.nosdn\.127\.net$/.test(host) ||
    host === '127.net' ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.127\.net$/.test(host) ||
    host === '126.net' ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.126\.net$/.test(host)
  );
}

function isPrivateIpv4Octets(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedImageHost(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // IPv6 字面量检查（含 ::1、链路本地、ULA 与 IPv4-mapped IPv6）
  if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      /^0(?::0){6}:0?[01]$/.test(host) ||
      /^f[cd][0-9a-f]{2}:/i.test(host) ||
      /^fe[89ab][0-9a-f]:/i.test(host)
    ) {
      return true;
    }
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      const v4 = mapped.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (v4) {
        return isPrivateIpv4Octets(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
      }
      const hexPair = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexPair) {
        const hi = parseInt(hexPair[1], 16);
        const lo = parseInt(hexPair[2], 16);
        return isPrivateIpv4Octets((hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255);
      }
      return true;
    }
    return false;
  }

  // IPv4 检查
  const v4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4Match) {
    return isPrivateIpv4Octets(
      Number(v4Match[1]),
      Number(v4Match[2]),
      Number(v4Match[3]),
      Number(v4Match[4])
    );
  }

  // 纯整数/单标签内网主机名（无点号）一律拒绝
  if (!host.includes('.')) return true;
  return false;
}

function parseImageUrlForFetch(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return null;
  if (/^data:image\//i.test(value)) {
    return { kind: 'data', url: value };
  }
  if (typeof URL !== 'function') return null;

  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (isBlockedImageHost(parsed.hostname)) return null;

  if (parsed.protocol === 'http:') {
    if (!isNeteaseMoocHost(parsed.hostname)) return null;
    parsed.protocol = 'https:';
  }

  return {
    kind: 'remote',
    url: parsed.href,
    hostname: parsed.hostname,
    credentials: isIcourseHost(parsed.hostname) ? 'include' : 'omit'
  };
}

/** 规范化发往模型的图片地址：保留 data:image/，仅对网易/MOOC 域名把 http 升级为 https */
function normalizeImageUrl(url) {
  const value = String(url || '').trim();
  if (!value) return '';
  if (/^data:image\//i.test(value)) return value;
  if (typeof URL === 'function') {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
      if (parsed.username || parsed.password) return '';
      if (parsed.protocol === 'http:' && isNeteaseMoocHost(parsed.hostname)) {
        parsed.protocol = 'https:';
      }
      return parsed.href;
    } catch (_) {
      return '';
    }
  }
  if (/^https?:\/\//i.test(value)) return value;
  return '';
}

function bytesToBase64(bytes) {
  if (typeof btoa === 'function') {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }
  if (typeof Buffer === 'function') {
    return Buffer.from(bytes).toString('base64');
  }
  return '';
}

/**
 * 远端图床无法被模型直接拉取时，由扩展侧在严格 SSRF/凭据隔离和大小/时间预算内代拉转 data URI。
 */
async function inlineRemoteImages(images, { deadline, signal } = {}) {
  if (typeof btoa !== 'function' && typeof Buffer !== 'function') return null;
  const entries = (Array.isArray(images) ? images : []).map((img) => ({
    rawUrl: typeof img === 'string' ? img : img?.url,
    label: (typeof img === 'object' && img?.label) || '题目图片'
  }));
  if (!entries.length) return null;

  const out = new Array(entries.length);
  let converted = 0;
  let totalBytes = 0;
  let nextIndex = 0;

  async function processOne(entry) {
    const fallbackUrl = normalizeImageUrl(entry.rawUrl);
    const fallback = fallbackUrl ? { url: fallbackUrl, label: entry.label } : null;
    const parsed = parseImageUrlForFetch(entry.rawUrl);
    if (!parsed) return fallback;
    if (parsed.kind === 'data') return { url: parsed.url, label: entry.label };

    if (signal?.aborted) {
      throw createApiError('请求已取消', { code: 'ABORTED', retryable: false });
    }
    if (totalBytes >= MAX_INLINE_TOTAL_BYTES) return fallback;

    const remaining = Number.isFinite(deadline) ? deadline - Date.now() : MAX_TOTAL_TIMEOUT_MS;
    if (remaining <= MIN_RETRY_REMAINING_MS) return fallback;
    const perImageTimeout = Math.min(
      INLINE_IMAGE_TIMEOUT_MS,
      Math.max(1000, remaining - MIN_RETRY_REMAINING_MS)
    );

    const linked = createLinkedAbortController(signal, perImageTimeout);
    try {
      const resp = await fetch(parsed.url, {
        credentials: parsed.credentials,
        signal: linked.signal
      });
      if (!resp.ok || typeof resp.arrayBuffer !== 'function') {
        return fallback;
      }

      const contentType = (resp.headers?.get?.('content-type') || 'image/png').split(';')[0].trim();
      if (!/^image\//i.test(contentType)) {
        return fallback;
      }

      const lengthHeader = resp.headers?.get?.('content-length');
      const declaredLen = lengthHeader ? Number(lengthHeader) : NaN;
      if (
        Number.isFinite(declaredLen) &&
        (declaredLen <= 0 ||
          declaredLen > MAX_INLINE_IMAGE_BYTES ||
          totalBytes + declaredLen > MAX_INLINE_TOTAL_BYTES)
      ) {
        resp.body?.cancel?.().catch?.(() => {});
        return fallback;
      }

      // resp.arrayBuffer() 必须留在同一次超时控制内，防止响应体读取永久挂起
      const buffer = await resp.arrayBuffer();
      if (
        !buffer.byteLength ||
        buffer.byteLength > MAX_INLINE_IMAGE_BYTES ||
        totalBytes + buffer.byteLength > MAX_INLINE_TOTAL_BYTES
      ) {
        return fallback;
      }

      const encoded = bytesToBase64(new Uint8Array(buffer));
      if (!encoded) return fallback;
      totalBytes += buffer.byteLength;
      converted++;
      return { url: `data:${contentType};base64,${encoded}`, label: entry.label };
    } catch (e) {
      if (linked.isParentAborted() || e?.code === 'ABORTED') {
        throw createApiError('请求已取消', { code: 'ABORTED', retryable: false });
      }
      return fallback;
    } finally {
      linked.cleanup();
    }
  }

  async function runWorker() {
    while (nextIndex < entries.length) {
      if (signal?.aborted) {
        throw createApiError('请求已取消', { code: 'ABORTED', retryable: false });
      }
      const idx = nextIndex++;
      out[idx] = await processOne(entries[idx]);
    }
  }

  const workerCount = Math.min(INLINE_IMAGE_CONCURRENCY, entries.length);
  await Promise.all(Array.from({ length: workerCount }, runWorker));

  return converted > 0 ? out.filter(Boolean) : null;
}

function shouldRetryWithInlinedImages(err) {
  if (!err) return false;
  if (
    err.code === 'ABORTED' ||
    err.code === 'TIMEOUT' ||
    err.code === 'NETWORK_ERROR' ||
    err.code === 'AUTH_ERROR' ||
    err.code === 'PAYMENT_REQUIRED' ||
    err.code === 'NOT_FOUND' ||
    err.code === 'RATE_LIMITED'
  ) {
    return false;
  }
  if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
    return true;
  }
  return /(?:image|img|media|vision).*(?:download|fetch|load|invalid|url|access|timeout)|(?:download|fetch|load)\s+image/i.test(
    String(err.message || '')
  );
}

function isResponseFormatError(err) {
  return (
    Boolean(err) &&
    err.status === 400 &&
    /response_format|json_object/i.test(String(err.message || ''))
  );
}

// ============================================================================
// 请求构建、模型响应解析与 askAI
// ============================================================================

function truncatePromptText(text, maxLen) {
  const str = String(text ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}\n…（内容过长已截断）`;
}

/**
 * 有图片时把 user 消息换成 content 数组，每张图前面附带文字标注。
 */
function buildUserContent(text, images, imageDetail = DEFAULTS.imageDetail) {
  if (!images || !images.length) return text;

  const parts = [{ type: 'text', text }];
  for (const img of images) {
    const url = normalizeImageUrl(typeof img === 'string' ? img : img?.url);
    if (!url) continue;
    const label = (typeof img === 'object' && img?.label) || '题目图片';
    parts.push({ type: 'text', text: `${label}：` });
    parts.push({ type: 'image_url', image_url: { url, detail: imageDetail } });
  }
  return parts;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''
      )
      .join('\n');
  }
  return '';
}

function isPlainJsonObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 稳健解析模型返回的 JSON 对象：
 *   1. 直接解析整段文本
 *   2. 优先解析 markdown ```json ... ``` 代码块
 *   3. 平衡扫描所有顶层 {...} 片段（正确跳过字符串与转义），优先选择含 answer/answers 的对象
 */
function parseJsonLoose(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    const direct = JSON.parse(trimmed);
    if (isPlainJsonObject(direct)) return direct;
  } catch (_) {}

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch;
  let firstFenceObj = null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    try {
      const candidate = JSON.parse(fenceMatch[1].trim());
      if (isPlainJsonObject(candidate)) {
        if ('answer' in candidate || 'answers' in candidate) return candidate;
        if (!firstFenceObj) firstFenceObj = candidate;
      }
    } catch (_) {}
  }
  if (firstFenceObj) return firstFenceObj;

  let firstBalancedObj = null;
  for (let start = 0; start < trimmed.length; start++) {
    if (trimmed[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const slice = trimmed.slice(start, i + 1);
          try {
            const candidate = JSON.parse(slice);
            if (isPlainJsonObject(candidate)) {
              if ('answer' in candidate || 'answers' in candidate) return candidate;
              if (!firstBalancedObj) firstBalancedObj = candidate;
            }
          } catch (_) {}
          break;
        }
      }
    }
  }

  return firstBalancedObj;
}

/**
 * 调用 DeepSeek / OpenAI 兼容接口做题。
 */
async function askAI(
  { question = '', options = [], images = [], type = 'single', blankCount = 0 } = {},
  { previewConfig = null, signal = null } = {}
) {
  const releaseKeepAlive = acquireKeepAlive();
  try {
    let cfg;
    if (previewConfig !== null) {
      // TEST_API 严格使用表单传入的配置，绝不回退读取已保存的 apiKey
      const normalizedPreview = normalizeSettings(toConfigInput(previewConfig));
      cfg = {
        ...normalizedPreview,
        requestTimeout: Math.min(TEST_API_MAX_TIMEOUT_MS, normalizedPreview.requestTimeout),
        maxRetries: 1
      };
    } else {
      cfg = await loadSettings();
    }

    if (!cfg.apiKey) {
      throw createApiError('没有配置 DeepSeek API Key。请点扩展图标 → 设置，填入你的 key。', {
        code: 'MISSING_API_KEY',
        fatal: true,
        retryable: false
      });
    }

    let url;
    try {
      url = buildChatCompletionsUrl(cfg.baseUrl);
    } catch (e) {
      throw createApiError(e?.message || 'Base URL 格式无效，请在设置页检查。', {
        code: 'INVALID_BASE_URL',
        fatal: true,
        retryable: false
      });
    }

    const imageList = (Array.isArray(images) ? images : []).filter(
      (img) => img && (typeof img === 'string' ? img.trim() : typeof img.url === 'string' && img.url.trim())
    );

    const safeQuestion = truncatePromptText(
      typeof question === 'string' ? question : '',
      MAX_STEM_CHARS
    ).trim();

    if (!safeQuestion && !imageList.length) {
      throw createApiError('题目解析为空，可能是选择器没匹配到题干。', {
        code: 'BAD_REQUEST',
        fatal: false,
        retryable: false
      });
    }

    const isChoice = type === 'single' || type === 'multi';
    const isMulti = type === 'multi';

    if (isChoice && (!Array.isArray(options) || options.length === 0)) {
      throw createApiError('选择题没有解析出选项，请检查页面结构或选择器配置。', {
        code: 'BAD_REQUEST',
        fatal: false,
        retryable: false
      });
    }

    if (imageList.length && cfg.model === 'deepseek-v4-pro' && isOfficialDeepSeekUrl(cfg.baseUrl)) {
      throw createApiError('这道题带图片，请在设置里选择支持图片输入的 deepseek-flash。', {
        code: 'UNSUPPORTED_VISION_MODEL',
        fatal: true,
        retryable: false
      });
    }

    let system;
    let user;
    const stemText = safeQuestion || '（题干是一张图片，见下图）';

    if (isChoice) {
      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const letterOf = (o, i) => {
        const idx = Number.isInteger(o?.index) ? o.index : i;
        return letters[idx] || String(idx);
      };
      const optionLines = options
        .map((o, i) => {
          const text = truncatePromptText(o?.text ?? '', MAX_OPTION_CHARS).trim();
          return `${letterOf(o, i)}. ${text || '（选项内容是图片，见下图）'}`;
        })
        .join('\n');

      system = [
        '你是一个在线课程的答题助手。根据题干和选项，判断正确答案。',
        isMulti ? '这是多选题，answer 可以包含多个下标。' : '这是单选题，answer 只应包含一个下标。',
        '只输出 JSON，不要输出解释性文字，格式如下：',
        '{"answer":[0],"confidence":0.9,"reason":"不超过 30 字的理由"}',
        'answer 里的数字是选项下标，从 0 开始计数。'
      ].join('\n');

      user = `题干：\n${stemText}\n\n选项：\n${optionLines}`;
    } else if (type === 'fill') {
      const count = Number(blankCount) > 0 ? Number(blankCount) : '若干';

      system = [
        '你是一个在线课程的答题助手。',
        `这是一道填空题，共有 ${count} 个空。`,
        '只输出 JSON，格式如下：',
        '{"answers":["第 1 个空的答案","第 2 个空的答案"],"confidence":0.9,"reason":"不超过 30 字的理由"}',
        'answers 数组的长度要和空的数量一致，按从左到右、从上到下的顺序对应。',
        '每个元素只写答案本身，不要写“答案：”前缀，不要写解释。',
        '如果只有一个空，answers 数组就只有一个元素。',
        '不要复述题干原文，每个元素只给要填进去的内容。',
        '如果题目要求写多个值（例如「分别写出 A、B、C 的值」）但页面上只有一个输入框，仍然把每个值作为 answers 数组的独立元素返回，程序会按顺序拼接。',
        '数值带单位的保留单位，比如 1.5Ω、2.7kΩ。'
      ].join('\n');

      user = `题目：\n${stemText}`;
    } else if (type === 'discuss') {
      system = [
        '你是一个在线课程的学生，正在回答老师在讨论区提出的问题。',
        '要求：直接回答问题，语言自然、具体，像学生自己写的。',
        '不超过 120 字，不要分点编号，不要“首先其次最后”这种结构，不要客套话。',
        '只输出 JSON：{"answer":"你的回答"}'
      ].join('\n');

      user = `讨论题：\n${stemText}`;
    } else if (type === 'essay') {
      system = [
        '你是一个在线课程的答题助手。',
        '这是一道简答题。',
        '只输出 JSON，格式如下：',
        '{"answer":"你的回答","confidence":0.9,"reason":"不超过 30 字的理由"}',
        '回答直接给要点，控制在 200 字以内，不要分点编号。',
        '不要复述或抄写题干原文，直接写答案本身。',
        '题干里可能混着平台的操作提示（工具栏文字、「建议使用附件上传」「支持 txt、mp3…单个文件最大 100M」这类），那些不是题目，忽略它们，只回答真正的题目。',
        '用换行分隔推导与结论。用 ^ 表示上标、_ 表示下标，复合上下标加括号，例如 F_T(t) = 1 - e^(-3λt)。不要用 Markdown 或 LaTeX 命令。'
      ].join('\n');

      user = `题目：\n${stemText}`;
    } else {
      throw createApiError(`未知题型：${type}`, {
        code: 'BAD_REQUEST',
        fatal: false,
        retryable: false
      });
    }

    user = truncatePromptText(user, MAX_USER_PROMPT_CHARS);

    if (imageList.length) {
      system += [
        '',
        '题目和选项有一部分是图片（截图或公式），我会按下面的文字标注顺序逐张发图。',
        '请先读图，再作答。选项里写「见下图」的，对应的就是标注里点名的那张图。'
      ].join('\n');
    }

    // 视觉请求更耗时，单次超时给到 90 秒起步并限制总尝试次数不超过 2 次（TEST_API 仍受 20s / 1 次上限约束）
    const cfgForCall =
      previewConfig !== null
        ? cfg
        : imageList.length
          ? {
              ...cfg,
              requestTimeout: Math.max(90000, cfg.requestTimeout),
              maxRetries: Math.min(2, cfg.maxRetries)
            }
          : cfg;

    const totalBudgetMs =
      previewConfig !== null
        ? Math.min(TEST_API_MAX_TIMEOUT_MS, cfgForCall.requestTimeout)
        : MAX_TOTAL_TIMEOUT_MS;
    const deadline = Date.now() + totalBudgetMs;

    let useResponseFormat = true;
    let currentImages = imageList;
    let triedInlineFallback = false;

    const makeRequest = (imgs, includeResponseFormat) => {
      const payloadBody = {
        model: cfg.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: buildUserContent(user, imgs, cfg.imageDetail) }
        ],
        temperature: cfg.temperature
      };
      if (includeResponseFormat) {
        payloadBody.response_format = { type: 'json_object' };
      }
      return {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(payloadBody)
      };
    };

    let data;
    while (true) {
      try {
        data = await callDeepSeek(url, makeRequest(currentImages, useResponseFormat), cfgForCall, {
          deadline,
          signal
        });
        break;
      } catch (e) {
        // 1) 自定义端点不支持 response_format 时，去掉该字段一次性重试
        if (
          useResponseFormat &&
          isResponseFormatError(e) &&
          deadline - Date.now() >= MIN_RETRY_REMAINING_MS
        ) {
          useResponseFormat = false;
          continue;
        }

        // 2) 仅在 HTTP 4xx / 服务端拉图失败时尝试由扩展安全代拉图片转 data URI 重试一次
        const hasRemoteImage = currentImages.some((img) => {
          const parsed = parseImageUrlForFetch(typeof img === 'string' ? img : img?.url);
          return parsed?.kind === 'remote';
        });

        if (
          !triedInlineFallback &&
          hasRemoteImage &&
          shouldRetryWithInlinedImages(e) &&
          deadline - Date.now() >= MIN_RETRY_REMAINING_MS
        ) {
          triedInlineFallback = true;
          const inlined = await inlineRemoteImages(currentImages, { deadline, signal });
          if (inlined && deadline - Date.now() >= MIN_RETRY_REMAINING_MS) {
            currentImages = inlined;
            try {
              data = await callDeepSeek(
                url,
                makeRequest(currentImages, useResponseFormat),
                { ...cfgForCall, maxRetries: 1 },
                { deadline, signal }
              );
              break;
            } catch (fallbackErr) {
              if (
                useResponseFormat &&
                isResponseFormatError(fallbackErr) &&
                deadline - Date.now() >= MIN_RETRY_REMAINING_MS
              ) {
                useResponseFormat = false;
                continue;
              }
              throw createApiError(
                `${fallbackErr.message}\n（已尝试代拉图片转内联仍失败，请确认当前模型支持图片输入。）`,
                {
                  status: fallbackErr.status,
                  code: fallbackErr.code,
                  fatal: fallbackErr.fatal,
                  retryable: fallbackErr.retryable
                }
              );
            }
          }
        }

        if (imageList.length && shouldRetryWithInlinedImages(e)) {
          throw createApiError(
            `${e.message}\n（请确认当前模型支持图片输入，并检查图片地址是否可访问。）`,
            {
              status: e.status,
              code: e.code,
              fatal: e.fatal,
              retryable: e.retryable
            }
          );
        }
        throw e;
      }
    }

    const choice0 = data?.choices?.[0];
    const message = choice0?.message;
    const finishReason = choice0?.finish_reason || '';
    const refusal = typeof message?.refusal === 'string' ? message.refusal.trim() : '';
    const content = extractMessageText(message?.content);

    if (refusal && !content.trim()) {
      throw createApiError(`模型拒绝作答：${refusal.slice(0, 200)}`, {
        status: 200,
        code: 'INVALID_RESPONSE',
        fatal: false,
        retryable: false
      });
    }

    const parsed = parseJsonLoose(content);

    if (!parsed) {
      if (finishReason === 'content_filter') {
        throw createApiError('模型输出被内容安全策略拦截（content_filter）。', {
          status: 200,
          code: 'INVALID_RESPONSE',
          fatal: false,
          retryable: false
        });
      }
      if (finishReason === 'length') {
        const trimmedContent = content.trim();
        const reasoningText =
          extractMessageText(message?.reasoning_content).trim() ||
          extractMessageText(message?.reasoning).trim();
        const lengthErrMsg = trimmedContent
          ? `AI 输出因达到长度上限被截断，无法解析 JSON：${trimmedContent.slice(0, 200)}`
          : reasoningText
            ? 'AI 思考过程达到上游输出长度上限被截断，尚未输出最终 JSON 答案。'
            : 'AI 输出因达到上游长度上限被截断，未返回有效内容。';
        throw createApiError(lengthErrMsg, {
          status: 200,
          code: 'PARSE_ERROR',
          fatal: false,
          retryable: false
        });
      }
      const snippet = (refusal || content).slice(0, 200);
      throw createApiError(`AI 返回内容无法解析：${snippet}`, {
        status: 200,
        code: 'PARSE_ERROR',
        fatal: false,
        retryable: false
      });
    }

    const base = {
      type,
      confidence: parsed.confidence,
      reason: typeof parsed.reason === 'string' ? parsed.reason : '',
      usage: data.usage
    };

    if (isChoice) {
      let rawAnswer = parsed.answer;
      // 单选题兼容模型偶尔返回标量 {"answer": 1} 或 {"answer": "B"}
      if (!isMulti && !Array.isArray(rawAnswer)) {
        if (typeof rawAnswer === 'number' && Number.isInteger(rawAnswer)) {
          rawAnswer = [rawAnswer];
        } else if (typeof rawAnswer === 'string' && rawAnswer.trim()) {
          rawAnswer = [rawAnswer.trim()];
        }
      }

      if (!Array.isArray(rawAnswer)) {
        throw createApiError(`AI 没有按格式返回选择题答案：${content.slice(0, 200)}`, {
          status: 200,
          code: 'INVALID_RESPONSE',
          fatal: false,
          retryable: false
        });
      }

      const validIndices = new Set(
        options.map((o, i) => (Number.isInteger(o?.index) ? o.index : i))
      );
      const indices = rawAnswer.map((value) => {
        if (typeof value === 'string') {
          const trimmed = value.trim();
          if (/^\d+$/.test(trimmed)) return Number(trimmed);
          if (/^[A-Za-z]$/.test(trimmed)) return trimmed.toUpperCase().charCodeAt(0) - 65;
        }
        return value;
      });
      const answer = [...new Set(indices)];

      if (!answer.length || answer.some((n) => !Number.isInteger(n) || !validIndices.has(n))) {
        throw createApiError('AI 没有给出有效选项下标。', {
          status: 200,
          code: 'INVALID_RESPONSE',
          fatal: false,
          retryable: false
        });
      }
      if (!isMulti && answer.length !== 1) {
        throw createApiError('单选题只接受一个选项。', {
          status: 200,
          code: 'INVALID_RESPONSE',
          fatal: false,
          retryable: false
        });
      }
      return { ...base, answer };
    }

    if (type === 'fill') {
      let answers = parsed.answers;
      if (!Array.isArray(answers) && parsed.answer != null) {
        answers = [].concat(parsed.answer);
      }
      if (
        !Array.isArray(answers) ||
        !answers.length ||
        answers.some(
          (value) => !(typeof value === 'string' && value.trim()) && !Number.isFinite(value)
        )
      ) {
        throw createApiError(`AI 没有按格式返回填空答案：${content.slice(0, 200)}`, {
          status: 200,
          code: 'INVALID_RESPONSE',
          fatal: false,
          retryable: false
        });
      }
      if (blankCount > 1 && answers.length !== blankCount) {
        throw createApiError(`填空题需要 ${blankCount} 个答案，模型返回了 ${answers.length} 个。`, {
          status: 200,
          code: 'INVALID_RESPONSE',
          fatal: false,
          retryable: false
        });
      }
      return { ...base, answers: answers.map((a) => String(a).trim()) };
    }

    if (typeof parsed.answer !== 'string' || !parsed.answer.trim()) {
      throw createApiError(`AI 没有按格式返回文本答案：${content.slice(0, 200)}`, {
        status: 200,
        code: 'INVALID_RESPONSE',
        fatal: false,
        retryable: false
      });
    }
    return { ...base, answer: parsed.answer.trim() };
  } finally {
    releaseKeepAlive();
  }
}

// ============================================================================
// 每标签页请求取消、去重与并发限流
// ============================================================================

const tabActiveControllers = new Map();
const tabInflightAsk = new Map();
const tabConcurrency = new Map();

function hashShort(str) {
  const s = String(str || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${s.length}:${(h >>> 0).toString(16)}`;
}

function makeAskDedupKey(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const type = String(payload.type || 'single');
  const question = String(payload.question || '');
  const blankCount = Number(payload.blankCount) || 0;
  const options = Array.isArray(payload.options)
    ? payload.options.map((o, i) => [Number.isInteger(o?.index) ? o.index : i, String(o?.text ?? '')])
    : [];
  const images = Array.isArray(payload.images)
    ? payload.images.map((img) => {
        if (typeof img === 'string') return hashShort(img);
        return [String(img?.label || ''), hashShort(img?.url || '')];
      })
    : [];
  return JSON.stringify([type, hashShort(question), blankCount, options, images]);
}

function registerTabController(tabId, ctrl) {
  let set = tabActiveControllers.get(tabId);
  if (!set) {
    set = new Set();
    tabActiveControllers.set(tabId, set);
  }
  set.add(ctrl);
  return () => {
    const cur = tabActiveControllers.get(tabId);
    if (!cur) return;
    cur.delete(ctrl);
    if (cur.size === 0) tabActiveControllers.delete(tabId);
  };
}

function acquireTabSlot(tabId, signal) {
  let state = tabConcurrency.get(tabId);
  if (!state) {
    state = { active: 0, queue: [] };
    tabConcurrency.set(tabId, state);
  }

  const release = () => {
    const cur = tabConcurrency.get(tabId);
    if (!cur) return;
    cur.active = Math.max(0, cur.active - 1);
    while (cur.active < MAX_CONCURRENT_ASK_PER_TAB && cur.queue.length > 0) {
      const next = cur.queue.shift();
      next.grant();
    }
    if (cur.active === 0 && cur.queue.length === 0) {
      tabConcurrency.delete(tabId);
    }
  };

  if (state.active < MAX_CONCURRENT_ASK_PER_TAB) {
    state.active++;
    return Promise.resolve(release);
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createApiError('请求已取消', { code: 'ABORTED', retryable: false }));
      return;
    }
    let settled = false;
    const entry = {
      grant: () => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        state.active++;
        resolve(release);
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(createApiError('请求已取消', { code: 'ABORTED', retryable: false }));
      }
    };
    const onAbort = () => {
      const idx = state.queue.indexOf(entry);
      if (idx >= 0) state.queue.splice(idx, 1);
      entry.cancel();
      if (state.active === 0 && state.queue.length === 0) {
        tabConcurrency.delete(tabId);
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    state.queue.push(entry);
  });
}

function abortTabRequests(tabId) {
  const controllers = tabActiveControllers.get(tabId);
  if (controllers) {
    tabActiveControllers.delete(tabId);
    for (const ctrl of controllers) {
      try {
        ctrl.abort();
      } catch (_) {}
    }
  }
  const conc = tabConcurrency.get(tabId);
  if (conc && conc.queue.length) {
    const queued = conc.queue.splice(0, conc.queue.length);
    for (const waiter of queued) {
      waiter.cancel();
    }
    if (conc.active === 0) tabConcurrency.delete(tabId);
  }
  tabInflightAsk.delete(tabId);
}

function askAIForTab(tabId, payload) {
  const dedupKey = makeAskDedupKey(payload);
  let inflight = tabInflightAsk.get(tabId);
  if (dedupKey && inflight?.has(dedupKey)) {
    return inflight.get(dedupKey);
  }

  const ctrl = new AbortController();
  const unregister = registerTabController(tabId, ctrl);

  const task = (async () => {
    const releaseSlot = await acquireTabSlot(tabId, ctrl.signal);
    try {
      return await askAI(payload, { signal: ctrl.signal });
    } finally {
      releaseSlot();
    }
  })().finally(() => {
    unregister();
    const cur = tabInflightAsk.get(tabId);
    if (cur && cur.get(dedupKey) === task) {
      cur.delete(dedupKey);
      if (cur.size === 0) tabInflightAsk.delete(tabId);
    }
  });

  if (dedupKey) {
    if (!inflight) {
      inflight = new Map();
      tabInflightAsk.set(tabId, inflight);
    }
    inflight.set(dedupKey, task);
  }

  return task;
}

// ============================================================================
// 讨论区已发表记录（串行化去重与容量上限）
// ============================================================================

let discussQueue = Promise.resolve();

function enqueueDiscussOp(fn) {
  const next = discussQueue.catch(() => {}).then(fn);
  discussQueue = next;
  return next;
}

function normalizeDiscussionKeys(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > PERSISTED_DISCUSS_LIMIT
    ? out.slice(out.length - PERSISTED_DISCUSS_LIMIT)
    : out;
}

function getPublishedDiscussions() {
  return enqueueDiscussOp(async () => {
    const res = await chrome.storage.local.get('publishedDiscussions');
    return normalizeDiscussionKeys(res?.publishedDiscussions);
  });
}

function markPublishedDiscussion(key) {
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (!trimmed) {
    return Promise.reject(new Error('无效的讨论区标识'));
  }
  return enqueueDiscussOp(async () => {
    const res = await chrome.storage.local.get('publishedDiscussions');
    const list = normalizeDiscussionKeys(res?.publishedDiscussions).filter((k) => k !== trimmed);
    list.push(trimmed);
    const bounded =
      list.length > PERSISTED_DISCUSS_LIMIT
        ? list.slice(list.length - PERSISTED_DISCUSS_LIMIT)
        : list;
    await chrome.storage.local.set({ publishedDiscussions: bounded });
    return bounded;
  });
}

// ============================================================================
// 标签页运行态与多帧活动注册表
// ============================================================================

const tabRunKey = (tabId) => `running:${tabId}`;
const tabFramesKey = (tabId) => `frames:${tabId}`;

const tabCommands = new Map();
const tabFrameOps = new Map();
const tabRunGen = new Map();

function queueTabCommand(tabId, task) {
  const previous = tabCommands.get(tabId) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  tabCommands.set(tabId, next);
  return next.finally(() => {
    if (tabCommands.get(tabId) === next) tabCommands.delete(tabId);
  });
}

function queueFrameOp(tabId, task) {
  const previous = tabFrameOps.get(tabId) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  tabFrameOps.set(tabId, next);
  return next.finally(() => {
    if (tabFrameOps.get(tabId) === next) tabFrameOps.delete(tabId);
  });
}

function bumpTabRunGen(tabId) {
  const next = (tabRunGen.get(tabId) || 0) + 1;
  tabRunGen.set(tabId, next);
  return next;
}

async function readFrameRegistry(tabId) {
  const key = tabFramesKey(tabId);
  const state = await chrome.storage.session.get(key);
  const raw = state?.[key];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

async function writeFrameRegistry(tabId, map) {
  const key = tabFramesKey(tabId);
  const keys = Object.keys(map);
  if (!keys.length) {
    await chrome.storage.session.remove(key);
    return;
  }
  if (keys.length > MAX_TRACKED_FRAMES_PER_TAB) {
    const sorted = keys.sort((a, b) => (map[b]?.lastSeen || 0) - (map[a]?.lastSeen || 0));
    const trimmed = {};
    for (const k of sorted.slice(0, MAX_TRACKED_FRAMES_PER_TAB)) {
      trimmed[k] = map[k];
    }
    await chrome.storage.session.set({ [key]: trimmed });
    return;
  }
  await chrome.storage.session.set({ [key]: map });
}

function clearTabFrames(tabId) {
  return queueFrameOp(tabId, () => chrome.storage.session.remove(tabFramesKey(tabId)));
}

function recordFrameHeartbeat(tabId, frameId, msg) {
  const gen = tabRunGen.get(tabId) || 0;
  return queueFrameOp(tabId, async () => {
    const map = await readFrameRegistry(tabId);
    const now = Date.now();
    map[String(frameId)] = {
      busy: Boolean(msg.busy),
      running: Boolean(msg.running),
      hasContent: Boolean(msg.hasContent),
      lastSeen: now
    };
    await writeFrameRegistry(tabId, map);

    // 仅刷新已经处于运行态的标签页时间戳，防止停止后的迟到心跳“复活”已停止状态
    if (msg.running === true && (tabRunGen.get(tabId) || 0) === gen) {
      const runKey = tabRunKey(tabId);
      const runState = await chrome.storage.session.get(runKey);
      if (runState?.[runKey] && (tabRunGen.get(tabId) || 0) === gen) {
        await chrome.storage.session.set({ [runKey]: now });
      }
    }
    return { ok: true };
  });
}

function clearFrameEntry(tabId, frameId) {
  return queueFrameOp(tabId, async () => {
    const map = await readFrameRegistry(tabId);
    if (Object.prototype.hasOwnProperty.call(map, String(frameId))) {
      delete map[String(frameId)];
      await writeFrameRegistry(tabId, map);
    }
    return { ok: true };
  });
}

function getFrameActivity(tabId, callerFrameId) {
  return queueFrameOp(tabId, async () => {
    const map = await readFrameRegistry(tabId);
    const now = Date.now();
    let changed = false;
    const busyFrameIds = [];
    const knownFrameIds = [];

    for (const [k, entry] of Object.entries(map)) {
      const fid = Number(k);
      const lastSeen = Number(entry?.lastSeen) || 0;
      if (!Number.isInteger(fid) || fid < 0 || now - lastSeen > FRAME_ACTIVITY_TTL_MS) {
        delete map[k];
        changed = true;
        continue;
      }
      knownFrameIds.push(fid);
      if (entry?.busy && fid !== callerFrameId) {
        busyFrameIds.push(fid);
      }
    }

    if (changed) {
      await writeFrameRegistry(tabId, map);
    }

    busyFrameIds.sort((a, b) => a - b);
    knownFrameIds.sort((a, b) => a - b);
    return {
      ok: true,
      busy: busyFrameIds.length > 0,
      busyFrameIds,
      knownFrameIds
    };
  });
}

async function setTabRunning(tabId, on, reason) {
  const key = tabRunKey(tabId);
  bumpTabRunGen(tabId);

  if (on) {
    await chrome.storage.session.set({ [key]: Date.now() });
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'START', reason });
    } catch (error) {
      await chrome.storage.session.remove(key).catch(() => {});
      throw error;
    }
    return { ok: true };
  }

  await chrome.storage.session.remove(key);
  abortTabRequests(tabId);
  await clearTabFrames(tabId).catch(() => {});
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'STOP', reason });
  } catch (error) {
    if (!isMissingReceiverError(error)) {
      throw error;
    }
  }
  return { ok: true };
}

/** 只读查询，不进入写命令串行队列，避免被慢帧阻塞 */
async function getTabRunning(tabId, senderFrameId) {
  const key = tabRunKey(tabId);
  const state = await chrome.storage.session.get(key);
  const ts = state?.[key];
  if (!ts) return { ok: true, on: false };

  if (Date.now() - ts < TAB_RUNNING_TTL_MS) {
    return { ok: true, on: true };
  }

  // 运行超过 2 分钟且未及时续期时，子 frame 向顶层做一次短超时确认
  if (Number.isInteger(senderFrameId) && senderFrameId > 0) {
    const top = await sendTabMessageWithTimeout(
      tabId,
      { type: 'GET_STATUS' },
      { frameId: 0 },
      GET_STATUS_TIMEOUT_MS
    ).catch(() => null);
    if (top?.running) {
      await chrome.storage.session.set({ [key]: Date.now() }).catch(() => {});
      return { ok: true, on: true };
    }
  }

  // 清理已过期的运行键
  await chrome.storage.session.remove(key).catch(() => {});
  return { ok: true, on: false };
}

// ============================================================================
// 全帧探测聚合（PROBE_ALL_FRAMES）
// ============================================================================

function toCount(val) {
  if (typeof val === 'boolean') return val ? 1 : 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function sanitizeSelectors(raw) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const field of SELECTOR_FIELDS) {
    out[field] = typeof src[field] === 'string' ? src[field].trim() : '';
  }
  return out;
}

async function probeAllFrames(tabId, selectors) {
  let tabInfo = null;
  if (typeof chrome.tabs?.get === 'function') {
    try {
      tabInfo = await chrome.tabs.get(tabId);
    } catch (_) {
      throw new Error('找不到目标课程标签页，请确认标签页仍处于打开状态。');
    }
    if (tabInfo?.url && !isCourseUrl(tabInfo.url)) {
      throw new Error('目标标签页不是中国大学 MOOC 课程页。');
    }
  }

  const tracked = await readFrameRegistry(tabId).catch(() => ({}));
  const frameIdSet = new Set([0]);
  for (const key of Object.keys(tracked)) {
    const fid = Number(key);
    if (Number.isInteger(fid) && fid > 0) {
      frameIdSet.add(fid);
    }
  }
  const targetFrameIds = [...frameIdSet].sort((a, b) => a - b);
  const probePayload = { type: 'PROBE', selectors: sanitizeSelectors(selectors) };

  const settled = await Promise.all(
    targetFrameIds.map(async (frameId) => {
      try {
        const res = await sendTabMessageWithTimeout(
          tabId,
          probePayload,
          { frameId },
          PROBE_FRAME_TIMEOUT_MS
        );
        return { frameId, ok: Boolean(res && res.ok !== false), res };
      } catch (err) {
        return { frameId, ok: false, err };
      }
    })
  );

  // 剔除已失效的子帧记录
  const deadChildIds = settled
    .filter((item) => item.frameId > 0 && !item.ok && isMissingReceiverError(item.err))
    .map((item) => item.frameId);
  if (deadChildIds.length) {
    queueFrameOp(tabId, async () => {
      const map = await readFrameRegistry(tabId);
      let removed = false;
      for (const fid of deadChildIds) {
        if (Object.prototype.hasOwnProperty.call(map, String(fid))) {
          delete map[String(fid)];
          removed = true;
        }
      }
      if (removed) await writeFrameRegistry(tabId, map);
    }).catch(() => {});
  }

  const succeeded = settled.filter((item) => item.ok && item.res);
  if (!succeeded.length) {
    const frame0Fail = settled.find((item) => item.frameId === 0);
    throw new Error(frame0Fail?.err?.message || '页面没有响应，请刷新课程页后再试。');
  }

  const controls = { chapterItems: 0, nextButton: 0, submitButton: 0 };
  const selectorMatches = {};
  for (const field of SELECTOR_FIELDS) {
    selectorMatches[field] = 0;
  }

  let video = false;
  let discussion = false;
  let slides = null;
  const questions = [];
  const frames = [];

  for (const { frameId, res } of succeeded) {
    if (res.video) video = true;
    if (res.discussion) discussion = true;
    if (!slides && res.slides) slides = res.slides;

    const frameControls = {
      chapterItems: toCount(res.controls?.chapterItems),
      nextButton: toCount(res.controls?.nextButton),
      submitButton: toCount(res.controls?.submitButton)
    };
    controls.chapterItems += frameControls.chapterItems;
    controls.nextButton += frameControls.nextButton;
    controls.submitButton += frameControls.submitButton;

    const frameMatches = {};
    for (const field of SELECTOR_FIELDS) {
      const count = toCount(res.selectorMatches?.[field]);
      frameMatches[field] = count;
      selectorMatches[field] += count;
    }

    const frameQuestions = Array.isArray(res.questions) ? res.questions : [];
    for (const q of frameQuestions) {
      questions.push(q && typeof q === 'object' ? { ...q, frameId } : q);
    }

    frames.push({
      frameId,
      top: frameId === 0 || Boolean(res.top),
      url: typeof res.url === 'string' ? res.url : '',
      video: Boolean(res.video),
      discussion: Boolean(res.discussion),
      slides: res.slides || null,
      controls: frameControls,
      selectorMatches: frameMatches,
      questionCount: frameQuestions.length
    });
  }

  const frame0Res = succeeded.find((item) => item.frameId === 0)?.res;
  return {
    ok: true,
    tabId,
    tabTitle: typeof tabInfo?.title === 'string' ? tabInfo.title : '',
    tabUrl:
      (typeof tabInfo?.url === 'string' && tabInfo.url) ||
      (typeof frame0Res?.url === 'string' && frame0Res.url) ||
      frames[0]?.url ||
      '',
    frameCount: frames.length,
    video,
    discussion,
    slides,
    controls,
    selectorMatches,
    questions,
    frames
  };
}

// ============================================================================
// 标签页生命周期监听
// ============================================================================

chrome.tabs?.onRemoved?.addListener((tabId) => {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  bumpTabRunGen(tabId);
  abortTabRequests(tabId);
  queueTabCommand(tabId, () => chrome.storage.session.remove(tabRunKey(tabId))).catch(() => {});
  clearTabFrames(tabId).catch(() => {});
  tabRunGen.delete(tabId);
});

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  if (changeInfo?.status !== 'complete') return;
  if (tab?.url && isCourseUrl(tab.url)) return;
  // 导航离开课程页（无 tabs 权限时非课程页 tab.url 为空）时清理状态与在途请求
  bumpTabRunGen(tabId);
  abortTabRequests(tabId);
  queueTabCommand(tabId, async () => {
    const runKey = tabRunKey(tabId);
    const existing = await chrome.storage.session.get(runKey);
    if (existing?.[runKey] !== undefined) {
      await chrome.storage.session.remove(runKey);
    }
  }).catch(() => {});
  queueFrameOp(tabId, async () => {
    const frameKey = tabFramesKey(tabId);
    const existing = await chrome.storage.session.get(frameKey);
    if (existing?.[frameKey] !== undefined) {
      await chrome.storage.session.remove(frameKey);
    }
  }).catch(() => {});
});

// ============================================================================
// 消息路由
// ============================================================================

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    sendResponse({ ok: false, error: '无效的消息格式' });
    return false;
  }

  if (!isSameExtensionSender(sender)) {
    sendResponse({ ok: false, error: '拒绝来自未知扩展的消息' });
    return false;
  }

  const trustedPage = isTrustedExtensionSender(sender);
  const courseContent = isCourseContentSender(sender);

  if (msg.type === 'GET_SETTINGS') {
    if (!trustedPage && !courseContent) {
      sendResponse({ ok: false, error: '未授权的设置读取请求' });
      return false;
    }
    loadSettings()
      .then((cfg) => sendResponse({ ok: true, settings: redactSettings(cfg) }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'OPEN_OPTIONS') {
    if (!trustedPage && !courseContent) {
      sendResponse({ ok: false, error: '未授权的打开设置页请求' });
      return false;
    }
    (async () => {
      let openErr = null;
      if (typeof chrome.runtime?.openOptionsPage === 'function') {
        try {
          await chrome.runtime.openOptionsPage();
          return;
        } catch (e) {
          openErr = e;
        }
      }
      if (typeof chrome.tabs?.create === 'function' && typeof chrome.runtime?.getURL === 'function') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
        return;
      }
      throw openErr || new Error('当前环境不支持打开设置页');
    })()
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'TEST_API') {
    if (!trustedPage) {
      sendResponse({ ok: false, error: '仅允许从扩展设置页测试连接' });
      return false;
    }
    askAI(
      {
        question: '1 + 1 等于几？',
        options: [
          { index: 0, text: '1' },
          { index: 1, text: '2' },
          { index: 2, text: '3' }
        ],
        type: 'single'
      },
      { previewConfig: msg.config && typeof msg.config === 'object' ? msg.config : {} }
    )
      .then((result) => sendResponse({ ok: true, result }))
      .catch((e) => sendResponse(toErrorResponse(e)));
    return true;
  }

  if (msg.type === 'PROBE_ALL_FRAMES') {
    if (!trustedPage) {
      sendResponse({ ok: false, error: '仅允许从扩展页面发起全帧探测' });
      return false;
    }
    if (!Number.isInteger(msg.tabId) || msg.tabId < 0) {
      sendResponse({ ok: false, error: '无效的目标标签页 ID' });
      return false;
    }
    probeAllFrames(msg.tabId, msg.selectors)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'SET_TAB_RUNNING') {
    let targetTabId;
    if (trustedPage) {
      targetTabId = msg.tabId;
    } else if (courseContent) {
      if (msg.tabId !== undefined && msg.tabId !== sender.tab.id) {
        sendResponse({ ok: false, error: '内容脚本不能控制其他标签页的运行状态' });
        return false;
      }
      targetTabId = sender.tab.id;
    } else {
      sendResponse({ ok: false, error: '未授权的运行状态变更请求' });
      return false;
    }

    if (!Number.isInteger(targetTabId) || targetTabId < 0) {
      sendResponse({ ok: false, error: '无效的标签页 ID' });
      return false;
    }

    queueTabCommand(targetTabId, () => setTabRunning(targetTabId, msg.on === true, msg.reason))
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'GET_TAB_RUNNING') {
    let targetTabId;
    if (trustedPage) {
      targetTabId = msg.tabId;
    } else if (courseContent) {
      if (msg.tabId !== undefined && msg.tabId !== sender.tab.id) {
        sendResponse({ ok: false, error: '内容脚本不能查询其他标签页的运行状态' });
        return false;
      }
      targetTabId = sender.tab.id;
    } else {
      sendResponse({ ok: false, error: '未授权的运行状态查询请求' });
      return false;
    }

    if (!Number.isInteger(targetTabId) || targetTabId < 0) {
      sendResponse({ ok: false, error: '无效的标签页 ID' });
      return false;
    }

    getTabRunning(targetTabId, sender.frameId)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'ASK_AI') {
    if (!courseContent) {
      sendResponse(
        toErrorResponse(
          createApiError('仅允许从中国大学 MOOC 课程页发起 AI 作答请求', {
            code: 'AUTH_ERROR',
            fatal: false,
            retryable: false
          })
        )
      );
      return false;
    }
    askAIForTab(sender.tab.id, msg.payload)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((e) => sendResponse(toErrorResponse(e)));
    return true;
  }

  if (msg.type === 'GET_PUBLISHED_DISCUSSIONS') {
    if (!courseContent) {
      sendResponse({ ok: false, error: '未授权的讨论记录查询请求' });
      return false;
    }
    getPublishedDiscussions()
      .then((keys) => sendResponse({ ok: true, keys }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'MARK_PUBLISHED_DISCUSSION') {
    if (!courseContent) {
      sendResponse({ ok: false, error: '未授权的讨论记录写入请求' });
      return false;
    }
    markPublishedDiscussion(msg.key)
      .then((keys) => sendResponse({ ok: true, keys }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'FRAME_HEARTBEAT') {
    if (!courseContent) {
      sendResponse({ ok: false, error: '未授权的帧心跳消息' });
      return false;
    }
    const frameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    recordFrameHeartbeat(sender.tab.id, frameId, msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'FRAME_CLEAR') {
    if (!courseContent) {
      sendResponse({ ok: false, error: '未授权的帧清理消息' });
      return false;
    }
    const frameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    clearFrameEntry(sender.tab.id, frameId)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'GET_FRAME_ACTIVITY') {
    if (!courseContent) {
      sendResponse({ ok: false, error: '未授权的帧活动查询' });
      return false;
    }
    const callerFrameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    getFrameActivity(sender.tab.id, callerFrameId)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg.type === 'FRAME_LOG') {
    if (!courseContent) {
      sendResponse({ ok: false, error: '未授权的子帧日志转发' });
      return false;
    }
    const frameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    if (frameId === 0 || !chrome.tabs?.sendMessage) {
      sendResponse({ ok: true });
      return false;
    }
    chrome.tabs
      .sendMessage(
        sender.tab.id,
        {
          type: 'FRAME_LOG',
          frameId,
          text: String(msg.text || '').slice(0, 1000),
          level: msg.level === 'ok' || msg.level === 'err' ? msg.level : '',
          ts: Number.isFinite(msg.ts) ? msg.ts : Date.now()
        },
        { frameId: 0 }
      )
      .catch(() => {})
      .finally(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'FRAME_DIAG') {
    if (!courseContent) {
      sendResponse({ ok: false, error: '未授权的子帧诊断转发' });
      return false;
    }
    const frameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    if (frameId === 0 || !chrome.tabs?.sendMessage) {
      sendResponse({ ok: true });
      return false;
    }
    chrome.tabs
      .sendMessage(
        sender.tab.id,
        {
          type: 'FRAME_DIAG',
          frameId,
          text: String(msg.text || '').slice(0, 8000),
          summary: msg.summary && typeof msg.summary === 'object' ? msg.summary : undefined
        },
        { frameId: 0 }
      )
      .catch(() => {})
      .finally(() => sendResponse({ ok: true }));
    return true;
  }

  sendResponse({ ok: false, error: `未知消息类型：${msg.type}` });
  return false;
});
