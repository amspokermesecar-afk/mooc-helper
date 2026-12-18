/**
 * 扩展共享配置与校验工具（单一事实来源）
 *
 * 零构建兼容 4 种运行环境：
 *   1. MV3 Service Worker：importScripts('shared/config.js') -> globalThis.__moocConfig
 *   2. 扩展页面（options / popup）：<script src="../shared/config.js"> -> window.__moocConfig
 *   3. Content Script：manifest content_scripts.js -> globalThis.__moocConfig
 *   4. Node.js 单元测试：require('../shared/config.js') -> module.exports
 */
((root, factory) => {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.__moocConfig = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), () => {
  'use strict';

  const OFFICIAL_DEEPSEEK_ORIGIN = 'https://api.deepseek.com';

  const SELECTOR_FIELDS = Object.freeze([
    'video',
    'quizContainer',
    'questionStem',
    'optionItem',
    'chapterItem',
    'nextButton',
    'submitButton'
  ]);

  const DEFAULT_SELECTORS = Object.freeze({
    video: '',
    quizContainer: '',
    questionStem: '',
    optionItem: '',
    chapterItem: '',
    nextButton: '',
    submitButton: ''
  });

  const KNOWN_MODELS = Object.freeze(['deepseek-flash', 'deepseek-v4-pro']);

  const IMAGE_DETAILS = Object.freeze(['high', 'auto', 'low']);

  // 2026-07-24 起官方停用的旧模型名；仅在官方 api.deepseek.com 源下自动映射。
  const LEGACY_MODELS = Object.freeze({
    'deepseek-chat': 'deepseek-flash',
    'deepseek-reasoner': 'deepseek-v4-pro'
  });

  // 注意：autoSubmit 与 autoPublishDiscussion 按明确需求保持默认 true；
  // imageDetail 默认 'high'，保证密集公式/电路截图的视觉识别准确度。
  const DEFAULTS = Object.freeze({
    apiKey: '',
    baseUrl: OFFICIAL_DEEPSEEK_ORIGIN,
    model: 'deepseek-flash',
    temperature: 0.2,
    playbackRate: 2,
    autoPlay: true,
    autoNext: true,
    autoAnswer: true,
    autoSubmit: true,
    autoPublishDiscussion: true,
    muteVideo: true,
    keepAlive: true,
    pollInterval: 2000,
    requestTimeout: 60000,
    maxRetries: 3,
    imageDetail: 'high',
    selectors: DEFAULT_SELECTORS
  });

  const BOUNDS = Object.freeze({
    temperature: Object.freeze({ min: 0, max: 2, fallback: DEFAULTS.temperature }),
    playbackRate: Object.freeze({ min: 0.5, max: 16, fallback: DEFAULTS.playbackRate }),
    pollInterval: Object.freeze({ min: 800, max: 10000, fallback: DEFAULTS.pollInterval, round: true }),
    requestTimeout: Object.freeze({ min: 10000, max: 300000, fallback: DEFAULTS.requestTimeout, round: true }),
    maxRetries: Object.freeze({ min: 1, max: 5, fallback: DEFAULTS.maxRetries, round: true })
  });

  const BOOLEAN_FIELDS = Object.freeze([
    'autoPlay',
    'autoNext',
    'autoAnswer',
    'autoSubmit',
    'autoPublishDiscussion',
    'muteVideo',
    'keepAlive'
  ]);

  const PERSISTED_DISCUSS_LIMIT = 200;
  const FRAME_ACTIVITY_TTL_MS = 30000;

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  function cloneValue(value) {
    if (Array.isArray(value)) return value.map(cloneValue);
    if (isPlainObject(value)) return safeDeepMerge({}, value);
    return value;
  }

  /**
   * 安全的深合并：
   * - 跳过 __proto__ / constructor / prototype，防止原型污染或原型改写
   * - 仅递归合并纯对象（plain object），绝不修改入参 base 或 patch
   * - 忽略 patch 中的 undefined / null，保留 0 / false / '' 等显式值
   */
  function safeDeepMerge(base, patch) {
    const out = {};
    if (isPlainObject(base)) {
      for (const key of Object.keys(base)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        out[key] = cloneValue(base[key]);
      }
    }
    if (isPlainObject(patch)) {
      for (const key of Object.keys(patch)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        const val = patch[key];
        if (val === undefined || val === null) continue;
        if (isPlainObject(val)) {
          out[key] = safeDeepMerge(isPlainObject(out[key]) ? out[key] : {}, val);
        } else {
          out[key] = cloneValue(val);
        }
      }
    }
    return out;
  }

  function clampNumber(val, min, max, fallback, { round = false } = {}) {
    if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'symbol') {
      return fallback;
    }
    if (typeof val === 'object') return fallback;
    if (typeof val === 'string' && val.trim() === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    let clamped = Math.min(max, Math.max(min, n));
    if (round) {
      clamped = Math.min(max, Math.max(min, Math.round(clamped)));
    }
    return clamped;
  }

  function parseUrlSafe(raw) {
    if (typeof URL === 'function') {
      try {
        const u = new URL(raw);
        return {
          protocol: u.protocol,
          hostname: u.hostname,
          origin: u.origin,
          pathname: u.pathname,
          username: u.username,
          password: u.password,
          search: u.search,
          hash: u.hash
        };
      } catch (_) {
        return null;
      }
    }
    // 兜底：用于极简测试 VM 未注入 URL 构造器的情况
    const m = raw.match(/^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i);
    if (!m) return null;
    const protocol = m[1].toLowerCase();
    const authority = m[2];
    if (!authority) return null;
    const atIdx = authority.lastIndexOf('@');
    const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
    const userInfo = atIdx >= 0 ? authority.slice(0, atIdx) : '';
    const colonIdx = userInfo.indexOf(':');
    const username = colonIdx >= 0 ? userInfo.slice(0, colonIdx) : userInfo;
    const password = colonIdx >= 0 ? userInfo.slice(colonIdx + 1) : '';
    let hostname = hostPort;
    let port = '';
    if (hostPort.startsWith('[')) {
      const endBracket = hostPort.indexOf(']');
      if (endBracket < 0) return null;
      hostname = hostPort.slice(0, endBracket + 1).toLowerCase();
      const rest = hostPort.slice(endBracket + 1);
      if (rest) {
        if (!/^:\d+$/.test(rest)) return null;
        port = rest.slice(1);
      }
    } else {
      const pIdx = hostPort.lastIndexOf(':');
      if (pIdx >= 0) {
        port = hostPort.slice(pIdx + 1);
        if (!/^\d+$/.test(port)) return null;
        hostname = hostPort.slice(0, pIdx).toLowerCase();
      } else {
        hostname = hostPort.toLowerCase();
      }
    }
    if (!hostname) return null;
    const isDefaultPort =
      (protocol === 'https:' && port === '443') || (protocol === 'http:' && port === '80');
    const origin = `${protocol}//${hostname}${port && !isDefaultPort ? ':' + port : ''}`;
    return {
      protocol,
      hostname,
      origin,
      pathname: m[3] || '/',
      username,
      password,
      search: m[4] || '',
      hash: m[5] || ''
    };
  }

  function isLoopbackHost(hostname) {
    const host = String(hostname || '').trim().toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  }

  function isOfficialDeepSeekUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed) return false;
    const parsed = parseUrlSafe(trimmed);
    return !!parsed && parsed.origin === OFFICIAL_DEEPSEEK_ORIGIN;
  }

  function normalizeModelForBaseUrl(model, baseUrl) {
    const trimmed = typeof model === 'string' ? model.trim() : '';
    if (!trimmed) {
      return { model: DEFAULTS.model, migrated: false, from: null };
    }
    if (isOfficialDeepSeekUrl(baseUrl) && Object.hasOwn(LEGACY_MODELS, trimmed)) {
      return { model: LEGACY_MODELS[trimmed], migrated: true, from: trimmed };
    }
    return { model: trimmed, migrated: false, from: null };
  }

  function isCourseUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed) return false;
    const parsed = parseUrlSafe(trimmed);
    if (!parsed || parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'icourse163.org' || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.icourse163\.org$/.test(host);
  }

  /**
   * 校验并规范化 API Base URL：
   * - 必须为 http: 或 https:
   * - 禁止原始字符串含 ? 或 #（防止尾部空 ? / # 绕过）以及嵌入式用户名/密码
   * - 允许本机与局域网 http:// 代理；非本机 http:// 返回非阻塞 warning 供 UI 提示
   * - originPattern 不含端口号（符合 Chrome MV3 permissions match pattern 规范）
   */
  function validateBaseUrl(raw) {
    const fail = (error) => ({
      ok: false,
      url: '',
      originPattern: '',
      isHttp: false,
      isLoopback: false,
      warning: '',
      error
    });

    const trimmed = String(raw == null ? '' : raw).trim();
    if (!trimmed) {
      return fail('Base URL 不能为空。');
    }
    if (trimmed.includes('?') || trimmed.includes('#')) {
      return fail('Base URL 不能包含查询参数（?）或片段（#）。');
    }

    const parsed = parseUrlSafe(trimmed);
    if (!parsed || !parsed.hostname) {
      return fail('Base URL 格式无效，请在设置页检查。');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return fail('Base URL 必须使用 HTTP 或 HTTPS 协议。');
    }
    if (parsed.username || parsed.password) {
      return fail('Base URL 不能包含用户名或密码。');
    }
    if (parsed.search || parsed.hash) {
      return fail('Base URL 不能包含查询参数（?）或片段（#）。');
    }

    const normalizedPath = (parsed.pathname || '').replace(/\/+$/, '');
    const normalizedUrl = `${parsed.origin}${normalizedPath}`;
    const isHttp = parsed.protocol === 'http:';
    const isLoopback = isLoopbackHost(parsed.hostname);
    // Chrome match pattern 严禁带端口，省略端口自动匹配该主机全部端口
    const originPattern = `${parsed.protocol}//${parsed.hostname}/*`;
    const warning =
      isHttp && !isLoopback
        ? '当前 Base URL 使用明文 HTTP（非本机），API Key 将以明文传输；建议改用 HTTPS，或仅在可信局域网代理环境中使用。'
        : '';

    return {
      ok: true,
      url: normalizedUrl,
      originPattern,
      isHttp,
      isLoopback,
      warning,
      error: ''
    };
  }

  /** 校验并规范化 chat/completions 地址，避免重复拼接 /chat/completions */
  function buildChatCompletionsUrl(rawBaseUrl) {
    const target =
      rawBaseUrl == null || String(rawBaseUrl).trim() === '' ? DEFAULTS.baseUrl : rawBaseUrl;
    const checked = validateBaseUrl(target);
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    return /\/chat\/completions$/i.test(checked.url)
      ? checked.url
      : `${checked.url}/chat/completions`;
  }

  function normalizeSettings(raw) {
    const merged = safeDeepMerge(DEFAULTS, isPlainObject(raw) ? raw : {});

    const apiKey = typeof merged.apiKey === 'string' ? merged.apiKey.trim() : '';

    const rawBase = typeof merged.baseUrl === 'string' ? merged.baseUrl.trim() : '';
    let baseUrl = DEFAULTS.baseUrl;
    if (rawBase) {
      const checked = validateBaseUrl(rawBase);
      baseUrl = checked.ok ? checked.url : rawBase;
    }

    const { model } = normalizeModelForBaseUrl(merged.model, baseUrl);

    const detail = typeof merged.imageDetail === 'string' ? merged.imageDetail.trim().toLowerCase() : '';
    const imageDetail = IMAGE_DETAILS.includes(detail) ? detail : DEFAULTS.imageDetail;

    const rawSelectors = isPlainObject(merged.selectors) ? merged.selectors : {};
    const selectors = {};
    for (const key of SELECTOR_FIELDS) {
      selectors[key] = typeof rawSelectors[key] === 'string' ? rawSelectors[key].trim() : '';
    }

    const normalized = {
      apiKey,
      baseUrl,
      model,
      temperature: clampNumber(
        merged.temperature,
        BOUNDS.temperature.min,
        BOUNDS.temperature.max,
        BOUNDS.temperature.fallback
      ),
      playbackRate: clampNumber(
        merged.playbackRate,
        BOUNDS.playbackRate.min,
        BOUNDS.playbackRate.max,
        BOUNDS.playbackRate.fallback
      ),
      autoPlay: DEFAULTS.autoPlay,
      autoNext: DEFAULTS.autoNext,
      autoAnswer: DEFAULTS.autoAnswer,
      autoSubmit: DEFAULTS.autoSubmit,
      autoPublishDiscussion: DEFAULTS.autoPublishDiscussion,
      muteVideo: DEFAULTS.muteVideo,
      keepAlive: DEFAULTS.keepAlive,
      pollInterval: clampNumber(
        merged.pollInterval,
        BOUNDS.pollInterval.min,
        BOUNDS.pollInterval.max,
        BOUNDS.pollInterval.fallback,
        { round: true }
      ),
      requestTimeout: clampNumber(
        merged.requestTimeout,
        BOUNDS.requestTimeout.min,
        BOUNDS.requestTimeout.max,
        BOUNDS.requestTimeout.fallback,
        { round: true }
      ),
      maxRetries: clampNumber(
        merged.maxRetries,
        BOUNDS.maxRetries.min,
        BOUNDS.maxRetries.max,
        BOUNDS.maxRetries.fallback,
        { round: true }
      ),
      imageDetail,
      selectors
    };

    for (const key of BOOLEAN_FIELDS) {
      if (typeof merged[key] === 'boolean') {
        normalized[key] = merged[key];
      }
    }

    return normalized;
  }

  /**
   * 脱敏设置对象：移除明文 apiKey，补充 hasApiKey 布尔标识供内容脚本/浮窗提示。
   * 幂等且不修改入参。
   */
  function redactSettings(settings) {
    const src = isPlainObject(settings) ? settings : {};
    const out = safeDeepMerge({}, src);
    const hasApiKey =
      typeof src.apiKey === 'string' ? src.apiKey.trim().length > 0 : Boolean(src.hasApiKey);
    delete out.apiKey;
    out.hasApiKey = hasApiKey;
    return out;
  }

  return Object.freeze({
    OFFICIAL_DEEPSEEK_ORIGIN,
    SELECTOR_FIELDS,
    DEFAULT_SELECTORS,
    KNOWN_MODELS,
    IMAGE_DETAILS,
    LEGACY_MODELS,
    DEFAULTS,
    BOUNDS,
    PERSISTED_DISCUSS_LIMIT,
    FRAME_ACTIVITY_TTL_MS,
    isLoopbackHost,
    isOfficialDeepSeekUrl,
    normalizeModelForBaseUrl,
    isCourseUrl,
    validateBaseUrl,
    buildChatCompletionsUrl,
    clampNumber,
    safeDeepMerge,
    normalizeSettings,
    redactSettings
  });
});
