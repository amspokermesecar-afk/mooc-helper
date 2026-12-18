/**
 * content script 主编排器（瘦身版）
 * 在 icourse163.org 的每个 frame 里各跑一份，按 manifest 顺序依赖：
 *   1. shared/config.js      -> globalThis.__moocConfig
 *   2. content/probe-core.js -> globalThis.__MoocProbe / __moocProbeCore
 *   3. content/panel-ui.js   -> globalThis.__moocPanelUI
 *   4. content/quiz-engine.js-> globalThis.__moocQuizEngine
 *
 * 职责：
 *   - 生命周期与扩展上下文失效自停
 *   - SPA 单元切换前置重置（resetUnitState）
 *   - 视频播放/卡顿/静音兜底、课件翻页、结构化目录/下拉导航
 *   - 基于 background 的多 frame 心跳、日志与诊断汇聚、7 项选择器 PROBE
 */
(() => {
  'use strict';

  if (window.__moocHelperInjected) return;
  window.__moocHelperInjected = true;

  const Config = globalThis.__moocConfig || null;
  const Probe = globalThis.__MoocProbe || globalThis.__moocProbeCore;
  const PanelUI = globalThis.__moocPanelUI;
  const QuizEngine = globalThis.__moocQuizEngine;

  if (!Probe || !QuizEngine) {
    console.error('[MOOC 助手] 前置模块未加载（probe-core.js / quiz-engine.js），无法启动');
    return;
  }

  const TYPE_LABEL = {
    single: '单选',
    multi: '多选',
    fill: '填空',
    essay: '简答',
    unknown: '未识别'
  };

  const isTop = window.top === window.self;
  const bootedWithExtensionId = (() => {
    try {
      return (
        typeof chrome !== 'undefined' &&
        typeof chrome.runtime?.id === 'string' &&
        chrome.runtime.id.length > 0
      );
    } catch (_) {
      return false;
    }
  })();

  let settings = null;
  let running = false;
  let runId = 0;
  let loopTimer = null;
  let heartbeatTimer = null;
  let lastAction = '待机';
  let lastDiagnostic = '';
  let childDiagnostic = '';
  let lastNextAt = 0;
  let idleTicks = 0;
  let pendingTicks = 0;
  let emptyFrameTicks = 0;
  let lastCheckedUnitKey = '';
  let childBusy = false;
  let lastHasContent = false;
  let advancing = false;

  // 后台保活 AudioContext
  let keepAliveCtx = null;
  let resumeKeepAlive = null;

  // 视频状态与防复用误跳保护
  let watchedVideo = null;
  let videoEvents = null;
  let watchedVideoSrc = '';
  let watchedVideoEnded = false;
  let staleEndedVideo = null; // 切节瞬间复用上一节已播完 <video> 时的保护状态
  let waitingForNewMedia = false;
  let videoPlayBlockedLogged = false;
  let videoPlayTimeoutLogged = false;
  let videoErrorLogged = false;
  let videoErrorTicks = 0;
  let videoLastTime = -1;
  let videoStallTicks = 0;
  const extensionMutedVideos = new WeakSet();

  // 跨域子 iframe 首次可见时间戳（不写活 DOM）
  const seenIframes = new WeakMap();

  // 面板与去重初始化控制
  let panel = null;
  let localChildLogs = [];
  let initLoadPromise = null;
  let lastInitLoadedAt = 0;

  const INVALID_SELECTOR_LOG_LIMIT = 100;
  const invalidSelectorsLogged = new Set();
  let lastRawSelectorsSig = '';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isRuntimeAlive() {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime) return false;
      if (bootedWithExtensionId) {
        return typeof chrome.runtime.id === 'string' && chrome.runtime.id.length > 0;
      }
      return typeof chrome.runtime.sendMessage === 'function';
    } catch (_) {
      return false;
    }
  }

  function shutdownOrphaned() {
    running = false;
    runId++;
    clearTimeout(loopTimer);
    loopTimer = null;
    stopHeartbeat();
    stopKeepAlive();
    detachVideo({ preserveStaleGuard: false });
  }

  async function sendRuntimeMessage(msg) {
    if (!isRuntimeAlive()) {
      shutdownOrphaned();
      throw new Error('扩展已重载或上下文已失效，请刷新页面');
    }
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      if (/Extension context invalidated/i.test(String(e?.message || e))) {
        shutdownOrphaned();
      }
      throw e;
    }
  }

  /** 反复检查一个条件，成立就提前返回，超时就返回 false */
  async function waitFor(fn, timeout = 8000, step = 300) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (!isRuntimeAlive()) {
        shutdownOrphaned();
        return false;
      }
      try {
        if (fn()) return true;
      } catch (_) {
        /* 条件函数自身出错当作没成立 */
      }
      await sleep(step);
    }
    return false;
  }

  // ---------------------------------------------------------------- 日志 / 状态 / 面板

  function setAction(text) {
    lastAction = String(text ?? '');
    if (panel) panel.setAction(lastAction);
  }

  function setDiagnostic(text) {
    lastDiagnostic = String(text || '');
    if (isTop) {
      if (panel) panel.setDiagnostic(lastDiagnostic || childDiagnostic);
    } else if (isRuntimeAlive()) {
      sendRuntimeMessage({ type: 'FRAME_DIAG', text: lastDiagnostic }).catch(() => {});
    }
  }

  function addLog(text, level = '') {
    const safeLevel = level === 'ok' || level === 'err' ? level : '';
    const message = String(text ?? '');
    const ts = Date.now();
    if (isTop) {
      if (panel) {
        panel.addLog(message, safeLevel, ts);
      } else {
        localChildLogs.push({ text: message, level: safeLevel, ts });
        if (localChildLogs.length > 60) localChildLogs = localChildLogs.slice(-60);
      }
    } else {
      localChildLogs.push({ text: message, level: safeLevel, ts });
      if (localChildLogs.length > 60) localChildLogs = localChildLogs.slice(-60);
      if (isRuntimeAlive()) {
        sendRuntimeMessage({ type: 'FRAME_LOG', text: message, level: safeLevel, ts }).catch(() => {});
      }
    }
  }

  function mountPanel() {
    if (!isTop || panel || !PanelUI) return;
    panel = PanelUI.createPanel({
      onToggle: () => {
        requestTabRunning(!running);
      },
      onCopyDiag: () => buildDiagnosticSnapshot(),
      onOpenOptions: () => {
        sendRuntimeMessage({ type: 'OPEN_OPTIONS' })
          .then((res) => {
            if (res && res.ok === false) {
              throw new Error(res.error || '打开设置失败');
            }
          })
          .catch((e) => addLog('打开设置失败：' + (e?.message || String(e)), 'err'));
      }
    });
    // 回放挂载前产生的少量日志
    for (const entry of localChildLogs) {
      panel.addLog(entry.text, entry.level, entry.ts);
    }
    localChildLogs = [];
    panel.render({ running, action: lastAction, diagnostic: lastDiagnostic || childDiagnostic });
  }

  function buildDiagnosticSnapshot() {
    const ctx = computeUnitContext();
    const unit = surveyUnit(ctx);
    const lines = [
      `URL: ${location.href}`,
      `运行状态: ${running ? '运行中' : '已停止'} | 动作: ${lastAction}`,
      `单元概览: video=${unit.video} quiz=${unit.quiz} discuss=${unit.discuss} slides=${unit.slides} blocks=${unit.blocks.length} unrecognized=${unit.unrecognized} attachmentOnly=${unit.attachmentOnly}`
    ];
    if (lastDiagnostic) lines.push(`诊断提示: ${lastDiagnostic}`);
    if (childDiagnostic) lines.push(`子帧诊断: ${childDiagnostic}`);
    for (const b of Probe.findQuestionBlocks(settings?.selectors || {}).slice(0, 10)) {
      const q = b.q || Probe.extractQuestion(b.root, b.inputs, settings?.selectors || {}, b.richTexts);
      lines.push(
        `- [${q.type}${q.attachmentOnly ? '/附件' : ''}] 题干(${q.stem.length}字, ${q.stemImages.length}图): ${q.stem.slice(0, 80) || '(空)'}`
      );
      lines.push(`  骨架: ${quiz.blockShapeOf(b.root)}`);
    }
    lines.push('--- 最近日志 ---');
    const entries = panel ? panel.getLogs() : localChildLogs;
    lines.push(
      ...entries.map((entry) => {
        const prefix = entry.time ? `[${entry.time}] ` : '';
        const lv = entry.level ? `[${entry.level}] ` : '';
        return `${prefix}${lv}${entry.text}`;
      })
    );
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- 设置加载与热更新协调

  function sanitizeSelectors(rawSelectors, logInvalid = true) {
    const selectors = {};
    const entries = Object.entries(rawSelectors || {});
    const sig = JSON.stringify(entries);
    if (logInvalid && sig !== lastRawSelectorsSig) {
      lastRawSelectorsSig = sig;
      invalidSelectorsLogged.clear();
    }
    for (const [key, value] of entries) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const trimmed = value.trim();
      try {
        document.querySelector(trimmed);
        selectors[key] = trimmed;
      } catch (_) {
        if (logInvalid) {
          const signature = `${key}: ${trimmed}`;
          if (!invalidSelectorsLogged.has(signature)) {
            invalidSelectorsLogged.add(signature);
            if (invalidSelectorsLogged.size > INVALID_SELECTOR_LOG_LIMIT) {
              const keep = [...invalidSelectorsLogged].slice(-50);
              invalidSelectorsLogged.clear();
              keep.forEach((k) => invalidSelectorsLogged.add(k));
            }
            addLog(`忽略无效的 CSS 选择器 ${signature}，请在设置里更正`, 'err');
          }
        }
      }
    }
    return selectors;
  }

  function applySettingsObject(incoming) {
    const base = Config ? Config.normalizeSettings(incoming || {}) : { ...(incoming || {}) };
    if (incoming && typeof incoming.hasApiKey === 'boolean') {
      base.hasApiKey = incoming.hasApiKey;
    } else if (typeof incoming?.apiKey === 'string') {
      base.hasApiKey = incoming.apiKey.trim().length > 0;
    }
    base.selectors = sanitizeSelectors(base.selectors, true);
    settings = base;
    reconcileLiveSettings();
  }

  /** 设置热更新后立即同步运行中的 AudioContext、静音与倍速状态 */
  function reconcileLiveSettings() {
    if (!settings) return;
    if (running) {
      if (settings.keepAlive) startKeepAlive();
      else stopKeepAlive();
    } else {
      stopKeepAlive();
    }

    if (watchedVideo && watchedVideo.isConnected) {
      if (settings.muteVideo) {
        if (!watchedVideo.muted) {
          watchedVideo.muted = true;
          extensionMutedVideos.add(watchedVideo);
        }
      } else if (extensionMutedVideos.has(watchedVideo)) {
        watchedVideo.muted = false;
        extensionMutedVideos.delete(watchedVideo);
      }

      if (running) {
        const rate = clampPlaybackRate(settings.playbackRate);
        try {
          if (Math.abs(watchedVideo.playbackRate - rate) > 0.01) {
            watchedVideo.playbackRate = rate;
          }
        } catch (_) {
          /* ignore */
        }
      }
    }
  }

  async function loadSettings() {
    try {
      const resp = await sendRuntimeMessage({ type: 'GET_SETTINGS' });
      if (resp?.ok && resp.settings && typeof resp.settings === 'object') {
        applySettingsObject(resp.settings);
        return true;
      }
      if (resp?.settings && typeof resp.settings === 'object') {
        applySettingsObject(resp.settings);
        return true;
      }
    } catch (_) {
      /* 保留已有 settings，仅首次启动为空时落回默认配置 */
    }
    if (!settings) {
      applySettingsObject(Config ? Config.DEFAULTS : {});
    }
    return false;
  }

  // ---------------------------------------------------------------- 单元识别与目录工具

  function normText(el) {
    return Probe.cleanText((el?.getAttribute('title') || el?.innerText || '').replace(/\u00a0/g, ' '));
  }

  function unitTitle(li) {
    const name = li.querySelector('.unit-name');
    return Probe.cleanText(name?.innerText || li.innerText).slice(0, 24);
  }

  /** 先按高亮类名找当前目录节点，找不到再按 URL 匹配（优先 cid 再 id） */
  function findCurrentUnitIndex(units) {
    const byClass = units.findIndex(
      (el) =>
        /(^|\s)current(\s|$)/.test(typeof el.className === 'string' ? el.className : '') ||
        el.getAttribute?.('aria-current') === 'page'
    );
    if (byClass >= 0) return byClass;

    const raw = `${location.hash}&${location.search}`;
    const cidMatch = raw.match(/[?&#]cid=(\d+)/);
    const idMatch = raw.match(/[?&#]id=(\d+)/);

    const matchById = (id, keyName) => {
      const paramRe =
        keyName === 'cid'
          ? new RegExp(`[?&#]cid=${id}(?:\\D|$)`)
          : new RegExp(`[?&#](?:cid|id)=${id}(?:\\D|$)`);
      return units.findIndex((el) => {
        if (keyName === 'cid' && el.dataset?.cid === id) return true;
        if (el.dataset?.cid === id || el.dataset?.id === id) return true;
        const elemId = String(el.id || '');
        if (elemId === id || new RegExp(`(?:^|[-_])${id}$`).test(elemId)) return true;
        const link = el.matches('a[href]') ? el : el.querySelector('a[href]');
        const href = link?.getAttribute('href') || '';
        return paramRe.test(href);
      });
    };

    if (cidMatch) {
      const idx = matchById(cidMatch[1], 'cid');
      if (idx >= 0) return idx;
    }
    if (idMatch) {
      return matchById(idMatch[1], 'id');
    }
    return -1;
  }

  function buildUnitKey(curUnitEl) {
    return (curUnitEl ? unitTitle(curUnitEl) : '') + '|' + location.href;
  }

  function computeUnitContext() {
    const units = Probe.findCatalogUnits(settings?.selectors || {});
    const curUnitIdx = findCurrentUnitIndex(units);
    const curUnitEl = curUnitIdx >= 0 ? units[curUnitIdx] : null;
    return {
      units,
      curUnitIdx,
      curUnitEl,
      unitKey: buildUnitKey(curUnitEl)
    };
  }

  function currentUnitKey() {
    return computeUnitContext().unitKey;
  }

  function currentUnitId() {
    const raw = `${location.hash}&${location.search}`;
    const cid = raw.match(/[?&#]cid=(\d+)/);
    if (cid) return 'cid-' + cid[1];
    const id = raw.match(/[?&#]id=(\d+)/);
    return id ? 'id-' + id[1] : '';
  }

  function clickUnit(li) {
    const target = li.querySelector('a[href]') || li.querySelector('.unit-name') || li;
    target.click();
  }

  // ---------------------------------------------------------------- 视频跟踪与控制

  function clampPlaybackRate(raw) {
    const bounds = Config?.BOUNDS?.playbackRate || { min: 0.5, max: 16, fallback: 2 };
    if (Config?.clampNumber) {
      return Config.clampNumber(raw, bounds.min, bounds.max, bounds.fallback);
    }
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(bounds.max, Math.max(bounds.min, n)) : bounds.fallback;
  }

  function detachVideo({ preserveStaleGuard = false } = {}) {
    if (preserveStaleGuard && watchedVideo && watchedVideoEnded) {
      staleEndedVideo = {
        el: watchedVideo,
        src: watchedVideoSrc,
        at: Date.now()
      };
    } else if (!preserveStaleGuard) {
      staleEndedVideo = null;
    }

    videoEvents?.abort();
    videoEvents = null;
    watchedVideo = null;
    watchedVideoSrc = '';
    watchedVideoEnded = false;
    waitingForNewMedia = false;
    videoPlayBlockedLogged = false;
    videoPlayTimeoutLogged = false;
    videoErrorLogged = false;
    videoErrorTicks = 0;
    videoLastTime = -1;
    videoStallTicks = 0;
  }

  /**
   * 跟踪当前视频播放完成状态。
   * 对 SPA 换节时复用同一个 <video> 且仍残留上一节 ended=true 的情形做保护，
   * 直到触发 loadstart 或 src 切换才恢复结束判定，避免秒跳下一节。
   */
  function watchVideoEnd(video) {
    const src = video.currentSrc || video.src || '';
    if (watchedVideo === video && watchedVideoSrc === src) return;

    videoEvents?.abort();
    videoEvents = new AbortController();
    const options = { signal: videoEvents.signal };

    const isStaleReused =
      !!staleEndedVideo &&
      staleEndedVideo.el === video &&
      staleEndedVideo.src === src &&
      Date.now() - staleEndedVideo.at < 15000 &&
      !!video.ended;

    watchedVideo = video;
    watchedVideoSrc = src;
    waitingForNewMedia = isStaleReused;
    watchedVideoEnded = isStaleReused ? false : !!video.ended;
    videoPlayBlockedLogged = false;
    videoPlayTimeoutLogged = false;
    videoErrorLogged = false;
    videoErrorTicks = 0;
    videoLastTime = -1;
    videoStallTicks = 0;

    if (!isStaleReused) {
      staleEndedVideo = null;
    }

    video.addEventListener(
      'loadstart',
      () => {
        if (watchedVideo !== video) return;
        waitingForNewMedia = false;
        staleEndedVideo = null;
        watchedVideoEnded = false;
        watchedVideoSrc = video.currentSrc || video.src || '';
        videoErrorLogged = false;
        videoErrorTicks = 0;
        videoStallTicks = 0;
        videoLastTime = -1;
      },
      options
    );

    video.addEventListener(
      'ended',
      () => {
        if (watchedVideo !== video || waitingForNewMedia) return;
        watchedVideoEnded = true;
      },
      options
    );

    video.addEventListener(
      'timeupdate',
      () => {
        if (watchedVideo !== video) return;
        const d = video.duration;
        if (waitingForNewMedia && Number.isFinite(d) && d > 2 && video.currentTime < d - 2) {
          waitingForNewMedia = false;
          staleEndedVideo = null;
        }
        if (waitingForNewMedia) return;
        if (Number.isFinite(d) && d > 1 && video.currentTime >= d - 0.8) {
          watchedVideoEnded = true;
        }
      },
      options
    );

    video.addEventListener(
      'playing',
      () => {
        if (watchedVideo !== video) return;
        waitingForNewMedia = false;
        staleEndedVideo = null;
        videoPlayBlockedLogged = false;
        videoErrorTicks = 0;
        if (!watchedVideoEnded) return;
        const d = video.duration;
        if (Number.isFinite(d) && d > 2 && video.currentTime > 0.2 && video.currentTime < d - 2) {
          watchedVideoEnded = false;
        }
      },
      options
    );
  }

  function findVideoContinueButton() {
    const candidates = [...document.querySelectorAll('button, a, .u-btn, .ant-btn, [role="button"]')];
    return candidates.find((el) => {
      if (!Probe.isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') {
        return false;
      }
      const text = Probe.cleanText(el.innerText);
      if (!/^(继续播放|继续学习|继续观看)$/.test(text)) return false;
      const host = el.closest(
        '.ant-modal, [role="dialog"], [class*="dialog"], [class*="modal"], [class*="quiz"], [class*="video"]'
      );
      if (!host) return false;
      return !/验证|滑块|安全检查/.test(host.innerText || '');
    });
  }

  function playWithTimeout(video, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('PLAY_TIMEOUT'));
      }, timeoutMs);
      Promise.resolve()
        .then(() => video.play())
        .then(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  async function workOnVideo(video, canAct) {
    if (!video) return false;

    if (waitingForNewMedia) {
      if (staleEndedVideo && Date.now() - staleEndedVideo.at >= 15000) {
        waitingForNewMedia = false;
        staleEndedVideo = null;
      } else {
        setAction('等待新一节视频加载…');
        return false;
      }
    }

    if (video.error) {
      videoErrorTicks++;
      if (!videoErrorLogged) {
        videoErrorLogged = true;
        addLog(`视频加载错误（code=${video.error.code || 'unknown'}）`, 'err');
      }
      setAction('视频加载出错，等待恢复');
      if (videoErrorTicks >= 3) {
        requestTabRunning(false, `视频加载出错（code=${video.error.code || 'unknown'}），已停下，请刷新页面`);
      }
      return false;
    }
    videoErrorTicks = 0;

    const rate = clampPlaybackRate(settings?.playbackRate);
    try {
      if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
    } catch (_) {
      /* 个别播放器在元数据未加载前会拒绝设置倍速 */
    }
    if (settings?.muteVideo && !video.muted) {
      video.muted = true;
      extensionMutedVideos.add(video);
    }

    if (video.paused && !watchedVideoEnded) {
      videoStallTicks = 0;
      const continueBtn = findVideoContinueButton();
      if (continueBtn) {
        continueBtn.click();
        addLog('已点击「继续播放」', 'ok');
        await sleep(400);
        if (!canAct()) return false;
      }
      if (video.paused && !watchedVideoEnded) {
        try {
          await playWithTimeout(video, 5000);
          videoPlayBlockedLogged = false;
          videoPlayTimeoutLogged = false;
        } catch (err) {
          if (!canAct()) return false;
          if (err?.name === 'NotAllowedError') {
            // 若当前未静音，尝试静音兜底自动播放一次
            if (!video.muted) {
              video.muted = true;
              extensionMutedVideos.add(video);
              try {
                await playWithTimeout(video, 3000);
                videoPlayBlockedLogged = false;
                addLog('有声自动播放被拦截，已自动静音并继续播放');
              } catch (_) {
                if (!canAct()) return false;
                setAction('自动播放被浏览器拦截，请先手动点一次播放');
                if (!videoPlayBlockedLogged) {
                  videoPlayBlockedLogged = true;
                  addLog('自动播放被浏览器拦截，请先手动点一次播放', 'err');
                }
                return false;
              }
            } else {
              setAction('自动播放被浏览器拦截，请先手动点一次播放');
              if (!videoPlayBlockedLogged) {
                videoPlayBlockedLogged = true;
                addLog('自动播放被浏览器拦截，请先手动点一次播放', 'err');
              }
              return false;
            }
          } else if (err?.message === 'PLAY_TIMEOUT') {
            if (!videoPlayTimeoutLogged) {
              videoPlayTimeoutLogged = true;
              addLog('视频播放启动超时，下一轮重试', 'err');
            }
            setAction('视频启动超时，等待恢复');
            return false;
          } else {
            setAction('自动播放被浏览器拦截，请先手动点一次播放');
            return false;
          }
        }
      }
    } else if (!video.paused && !watchedVideoEnded) {
      // 检测视频长时间卡顿（非暂停但进度纹丝不动）
      const curTime = Number(video.currentTime);
      if (Number.isFinite(curTime)) {
        if (videoLastTime >= 0 && Math.abs(curTime - videoLastTime) < 0.05) {
          videoStallTicks++;
          if (videoStallTicks === 5) {
            addLog('视频进度停滞，尝试恢复播放', 'err');
            playWithTimeout(video, 3000).catch(() => {});
          } else if (videoStallTicks >= 15) {
            requestTabRunning(false, '视频长时间卡顿无进度，已停下，请检查网络或刷新页面');
            return false;
          }
        } else {
          videoStallTicks = 0;
        }
        videoLastTime = curTime;
      }
    }

    if (!canAct()) return false;
    if (Number.isFinite(video.duration) && video.duration > 0) {
      setAction(
        `播放中 ${fmt(Math.floor(video.currentTime))} / ${fmt(Math.floor(video.duration))} · ${rate}x`
      );
    }
    return true;
  }

  // ---------------------------------------------------------------- 章 / 节下拉与目录推进

  const CHAPTER_RE =
    /^(?:[一二三四五六七八九十百]+、|第\s*[一二三四五六七八九十百\d]+\s*[章周单元讲]|(?:chapter|week|unit|module)\s*\d+)/i;
  const LESSON_RE =
    /^(?:\d+\.\d+|第\s*[一二三四五六七八九十百\d]+\s*[节课讲]|(?:lesson|section)\s*\d+)/i;

  /**
   * 顶部章/节下拉触发器：结构优先（容器类名 + DOM 顺序），文本正则兜底，
   * 兼容中文、英文（Chapter/Week）及非编号标题（导学/导论）。
   */
  function findDropdownTriggers() {
    const ups = [...document.querySelectorAll('.j-up')].filter(Probe.isVisible);
    if (!ups.length) return { chapter: null, lesson: null };

    let chapter =
      ups.find((el) => el.closest('[class*="chapter" i], .j-chapter')) ||
      ups.find((el) => CHAPTER_RE.test(normText(el))) ||
      null;
    let lesson =
      ups.find((el) => el !== chapter && el.closest('[class*="lesson" i], .j-lesson')) ||
      ups.find((el) => el !== chapter && LESSON_RE.test(normText(el))) ||
      null;

    if (ups.length >= 2) {
      if (!chapter) chapter = ups.find((el) => el !== lesson) || ups[0];
      if (!lesson) lesson = ups.find((el) => el !== chapter) || null;
    } else if (!chapter && !lesson) {
      // 仅有一个可见下拉时按文本特征归类
      if (LESSON_RE.test(normText(ups[0]))) lesson = ups[0];
      else chapter = ups[0];
    }

    return { chapter, lesson };
  }

  function dropdownContainerOf(trigger) {
    if (!trigger) return null;
    return (
      trigger.closest(
        '.u-select, .j-select, .m-learnhead-select, [class*="select" i], [class*="dropdown" i]'
      ) || trigger.parentElement
    );
  }

  function dropdownItems(trigger, kind) {
    const container = dropdownContainerOf(trigger);
    if (container) {
      const scoped = [
        ...container.querySelectorAll('.list[title], .j-list .list, [role="option"], li[title]')
      ].filter(
        (el) =>
          Probe.isVisible(el) &&
          el !== trigger &&
          !trigger.contains(el) &&
          normText(el).length > 0
      );
      if (scoped.length) return scoped;
    }

    const re = kind === 'chapter' ? CHAPTER_RE : LESSON_RE;
    const globalLists = [...document.querySelectorAll('.list[title]')].filter(Probe.isVisible);
    const matched = globalLists.filter((el) => re.test(normText(el)));
    return matched.length ? matched : globalLists;
  }

  async function openDropdown(trigger, kind, isActive) {
    if (!trigger || !isActive()) return false;
    if (dropdownItems(trigger, kind).length) return true;
    trigger.click();
    await sleep(400);
    return isActive() && dropdownItems(trigger, kind).length > 0;
  }

  async function closeDropdown(trigger, kind) {
    if (!trigger) return;
    if (!dropdownItems(trigger, kind).length) return;
    trigger.click();
    await sleep(250);
  }

  async function pickFromDropdown(trigger, kind, name, isActive) {
    if (!(await openDropdown(trigger, kind, isActive)) || !isActive()) return false;
    const item = dropdownItems(trigger, kind).find((el) => normText(el) === name);
    if (!item) return false;
    item.click();
    await sleep(1200);
    return isActive();
  }

  function unitsSignatureOf(units) {
    return units
      .map((u) => {
        const href = u.querySelector?.('a[href]')?.getAttribute('href') || u.dataset?.cid || u.id || '';
        return `${unitTitle(u)}@${href}`;
      })
      .join('|');
  }

  async function waitForUnits(prevSignature, isActive, timeout = 8000) {
    const start = Date.now();
    let latest = [];
    while (Date.now() - start < timeout) {
      if (!isActive() || !isRuntimeAlive()) return [];
      const units = Probe.findCatalogUnits(settings?.selectors || {});
      if (units.length) {
        latest = units;
        if (!prevSignature || unitsSignatureOf(units) !== prevSignature) {
          return units;
        }
      }
      await sleep(400);
    }
    return isActive() ? latest : [];
  }

  async function enterFirstUnit(label, isActive, prevSignature = '') {
    const units = await waitForUnits(prevSignature, isActive);
    if (!isActive() || !units.length) return false;
    clickUnit(units[0]);
    addLog(`${label}，进入第一个单元：${unitTitle(units[0])}`);
    await sleep(2400);
    return isActive();
  }

  async function settleAfterAdvance(before, isActive) {
    await sleep(1200);
    const changed = await waitFor(() => !isActive() || currentUnitKey() !== before, 5000, 400);
    if (!isActive()) return false;

    if (changed) {
      addLog('页面已切换到下一节');
    } else {
      addLog('点了下一节，但页面位置没变化，下一轮会再试', 'err');
    }
    return changed;
  }

  /**
   * 前进到下一节。
   * 顺序：下一节按钮 → 当前节的下一个单元 → 下一个节 → 下一个章。
   */
  async function advanceToNext(reason, isActive) {
    if (!isActive()) return false;
    const ctx = computeUnitContext();
    const before = ctx.unitKey;

    const btn = Probe.findNextButton(settings?.selectors || {});
    if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
      btn.click();
      addLog(`下一节（${reason}）`);
      return settleAfterAdvance(before, isActive);
    }

    // 1. 当前节内还有下一个单元
    const { units, curUnitIdx: cur } = ctx;
    if (units.length && cur < 0) {
      requestTabRunning(false, '无法判断当前在目录里的位置，已停下，请手动选择下一节');
      return false;
    }

    if (cur >= 0 && cur + 1 < units.length) {
      const next = units[cur + 1];
      clickUnit(next);
      addLog(`进入下一节（${reason}）：${unitTitle(next)}`);
      return settleAfterAdvance(before, isActive);
    }

    const prevUnitsSig = unitsSignatureOf(units);
    const { chapter: chapterTrigger, lesson: lessonTrigger } = findDropdownTriggers();

    // 2. 当前节刷完，切到下一个节
    const currentLesson = normText(lessonTrigger);
    if (lessonTrigger && (await openDropdown(lessonTrigger, 'lesson', isActive))) {
      const lessons = dropdownItems(lessonTrigger, 'lesson').map(normText);
      const idx = lessons.indexOf(currentLesson);
      if (idx >= 0 && idx + 1 < lessons.length) {
        const next = lessons[idx + 1];
        if (!(await pickFromDropdown(lessonTrigger, 'lesson', next, isActive))) return false;
        addLog(`切到下一节：${next}`);
        return enterFirstUnit('新节已加载', isActive, prevUnitsSig);
      }
      // 打开章下拉前先收起已展开的节下拉，防止遮挡或错匹配
      await closeDropdown(lessonTrigger, 'lesson');
    }

    // 3. 当前章刷完，切到下一个章
    const currentChapter = normText(chapterTrigger);
    if (chapterTrigger && (await openDropdown(chapterTrigger, 'chapter', isActive))) {
      const chapters = dropdownItems(chapterTrigger, 'chapter').map(normText);
      const idx = chapters.indexOf(currentChapter);
      if (idx >= 0 && idx + 1 < chapters.length) {
        const next = chapters[idx + 1];
        if (!(await pickFromDropdown(chapterTrigger, 'chapter', next, isActive))) return false;
        addLog(`切到下一章：${next}`);
        return enterFirstUnit('新章已加载', isActive, prevUnitsSig);
      }
      await closeDropdown(chapterTrigger, 'chapter');
    }

    if (!isActive()) return false;
    if (!Probe.findCatalogUnits(settings?.selectors || {}).length) {
      requestTabRunning(
        false,
        '这一页找不到课程目录，无法继续翻页（可能是作业页或独立页面），请手动回到目录'
      );
      return false;
    }

    requestTabRunning(false, '目录已到最后一章最后一节，全部刷完');
    return false;
  }

  async function maybeAdvance(reason, isActive) {
    if (!isTop || !isActive() || advancing) return false;
    if (!settings?.autoNext) return false;
    if (Date.now() - lastNextAt < 6000) return false;

    advancing = true;
    lastNextAt = Date.now();
    try {
      return await advanceToNext(reason, isActive);
    } finally {
      advancing = false;
    }
  }

  // ---------------------------------------------------------------- 课件逐页翻阅

  function clickSlideArrow(arrow) {
    const rect = arrow.getBoundingClientRect();
    const options = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      detail: 1
    };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const buttons = type.endsWith('down') ? 1 : 0;
      const event = type.startsWith('pointer')
        ? new PointerEvent(type, {
            ...options,
            buttons,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true
          })
        : new MouseEvent(type, { ...options, buttons });
      arrow.dispatchEvent(event);
    }
  }

  async function workOnSlides(deck, canAct) {
    const canTurn = () => canAct() && settings?.autoNext;
    if (!canTurn() || !deck?.ready || !deck.nextEnabled || !deck.next.isConnected) return false;

    setAction(`课件 ${deck.page} / ${deck.total}，正在翻页`);
    clickSlideArrow(deck.next);

    const isAdvanced = () => {
      if (!canTurn()) return true;
      const current = Probe.findSlideDeck();
      return !!current?.ready && current.total === deck.total && current.page > deck.page;
    };

    let moved = await waitFor(isAdvanced, 8000, 200);
    if (!canTurn()) return false;

    // 若页码已推进但页面仍在渲染加载，再补等一轮渲染，不重复点击也不误停
    if (!moved) {
      const latest = Probe.findSlideDeck();
      if (latest && latest.total === deck.total && latest.page > deck.page && !latest.ready) {
        addLog(`课件第 ${latest.page} 页渲染较慢，继续等待加载`);
        moved = await waitFor(isAdvanced, 6000, 250);
      }
    }

    if (!canTurn()) return false;
    if (!moved) {
      requestTabRunning(false, `课件 ${deck.page} / ${deck.total} 翻页未确认，已停下，请检查阅读器`);
      return false;
    }
    return true;
  }

  // ---------------------------------------------------------------- QuizEngine 实例

  const quiz = QuizEngine.createQuizEngine({
    Probe,
    getSettings: () => settings,
    addLog,
    setAction,
    setDiagnostic,
    requestStop: (reason) => requestTabRunning(false, reason),
    getUnitKey: currentUnitKey,
    getUnitId: currentUnitId,
    sendRuntimeMessage,
    findVideoContinueButton,
    waitFor,
    maxPersistedDiscussions: Config?.PERSISTED_DISCUSS_LIMIT || 200
  });

  // ---------------------------------------------------------------- 单元状态探测与切换重置

  /** SPA 切节时的统一状态重置（必须在 surveyUnit 之前执行） */
  function resetUnitState(newUnitKey) {
    const hadPrevious = lastCheckedUnitKey !== '';
    lastCheckedUnitKey = newUnitKey;
    idleTicks = 0;
    pendingTicks = 0;
    emptyFrameTicks = 0;
    quiz.resetUnitState();
    detachVideo({ preserveStaleGuard: hadPrevious });
    if (hadPrevious) {
      setDiagnostic('');
      if (isTop) childDiagnostic = '';
    }
  }

  function surveyUnit(ctx = computeUnitContext()) {
    const videoEl = Probe.findVideo(settings?.selectors || {});
    if (videoEl) {
      watchVideoEnd(videoEl);
    } else if (watchedVideo) {
      detachVideo({ preserveStaleGuard: false });
    }

    const { unitKey, curUnitEl } = ctx;
    const { blocks, skipped, unrecognized, attachmentOnly } = quiz.answerableBlocks(unitKey);
    const unfinished = blocks.filter((b) => !quiz.isBlockFilled(b, unitKey));

    const submitState = quiz.getSubmitState();
    const sameSubmittedQuiz =
      submitState.submittedUnitKey === unitKey &&
      (!blocks.length || quiz.quizSignatureOf(blocks, unitKey) === submitState.submittedQuizSignature);
    const hasQuizNodes = !!(blocks.length || unrecognized || attachmentOnly);
    const submitted = sameSubmittedQuiz || (hasQuizNodes && quiz.isQuizSubmitted());
    const quizStatus = submitted ? 'done' : hasQuizNodes ? 'pending' : 'none';

    const discussion = quiz.findDiscussion();
    let discuss = 'none';
    if (discussion) {
      const editor = discussion.editor;
      const key = quiz.discussionKeyForRoot(discussion.root);
      discuss =
        key && quiz.isDiscussionDone(key) ? 'done' : quiz.hasDraft(editor) ? 'draft' : 'pending';
    }

    const deck = Probe.findSlideDeck();
    const expectsDeck =
      !videoEl &&
      quizStatus === 'none' &&
      !discussion &&
      !!curUnitEl &&
      (/^文档[：:]/.test(curUnitEl.title || '') || /(?:课件|PPT|PDF)$/i.test(unitTitle(curUnitEl)));
    const slides =
      deck?.ready && deck.page === deck.total ? 'done' : deck || expectsDeck ? 'pending' : 'none';

    return {
      videoEl,
      video: !videoEl ? 'none' : watchedVideoEnded ? 'done' : 'playing',
      quiz: quizStatus,
      discuss,
      discussionRoot: discussion?.root || null,
      deck,
      slides,
      blocks,
      unfinished,
      unrecognized,
      attachmentOnly,
      skipped
    };
  }

  function describeUnit(u) {
    if (u.slides === 'done') return '课件已翻至末页';
    if (u.video === 'done') return '视频播放完毕';
    if (u.quiz === 'done' && u.blocks.length) return '题目已完成';
    if (u.discuss === 'done') return '讨论已完成';
    return '当前页没有待做内容';
  }

  function reportUnitSelfCheck(unit) {
    if (unit.skipped.length) {
      const reasons = [...new Set(unit.skipped)].join('、');
      addLog(`这一页有 ${unit.skipped.length} 处控件不像题目，已忽略（${reasons}）`);
    }
    if (unit.quiz === 'pending' && unit.attachmentOnly) {
      addLog(`检测到 ${unit.attachmentOnly} 道仅支持上传附件的题目，需要手动上传附件`, 'err');
    }
    if (unit.quiz === 'pending' && unit.unrecognized) {
      addLog(`有 ${unit.unrecognized} 道题无法识别题干或答题位，请检查是否需要附件或手动处理`, 'err');
    }

    if (unit.blocks.length) {
      const types = [
        ...new Set(unit.blocks.map((b) => b.q?.type || Probe.detectType(b.root, null, b.inputs)))
      ];
      addLog(
        `新页面：${unit.blocks.length} 道题（${types.map((t) => TYPE_LABEL[t] || t).join('、')}）`
      );
      return;
    }
    if (unit.quiz === 'pending') return;
    if (unit.videoEl) {
      addLog('新页面：视频');
      return;
    }
    if (unit.discuss !== 'none') {
      addLog('新页面：讨论');
      return;
    }
    if (unit.slides !== 'none') {
      addLog('新页面：课件，等待阅读器就绪');
      return;
    }
    addLog('新页面：没有发现待处理内容');
  }

  // ---------------------------------------------------------------- 多 frame 后台总线

  function quickHasContent() {
    const sel = settings?.selectors || {};
    return !!(
      Probe.findVideo(sel) ||
      Probe.findSlideDeck() ||
      quiz.findDiscussion() ||
      Probe.findQuestionBlocks(sel).length
    );
  }

  function sendFrameHeartbeat(busy, hasContent = lastHasContent) {
    if (!isRuntimeAlive()) return;
    sendRuntimeMessage({
      type: 'FRAME_HEARTBEAT',
      busy: !!busy,
      running: !!running,
      hasContent: !!hasContent
    }).catch(() => {});
  }

  function sendFrameClear() {
    if (!bootedWithExtensionId) {
      window.__moocChildBusy = false;
    }
    if (!isRuntimeAlive()) return;
    sendRuntimeMessage({ type: 'FRAME_CLEAR' }).catch(() => {});
  }

  function updateChildBusy(busy, hasContent = false) {
    lastHasContent = !!hasContent || !!busy;
    if (isTop) return;
    const nextBusy = !!busy;
    const changed = nextBusy !== childBusy;
    childBusy = nextBusy;
    if (!bootedWithExtensionId) {
      window.__moocChildBusy = nextBusy;
    }
    if (changed) {
      sendFrameHeartbeat(nextBusy, lastHasContent);
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) return;
    // 子帧每 5 秒上报繁忙/在线状态，顶层每 15 秒续期 session running 标记（避免超过 2 分钟刷新失效）
    const interval = isTop ? 15000 : 5000;
    heartbeatTimer = setInterval(() => {
      if (!running || !isRuntimeAlive()) {
        stopHeartbeat();
        return;
      }
      sendFrameHeartbeat(isTop ? false : childBusy, lastHasContent);
    }, interval);
  }

  function stopHeartbeat() {
    if (!heartbeatTimer) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function isRelevantCourseIframe(iframe) {
    const src = (iframe.getAttribute('src') || '').trim();
    if (!src || /^(?:about:|javascript:)/i.test(src)) return true;
    try {
      const u = new URL(src, location.href);
      if (u.origin === location.origin) return true;
      return Config
        ? Config.isCourseUrl(u.href)
        : /^https:\/\/(?:[\w-]+\.)*icourse163\.org\//i.test(u.href);
    } catch (_) {
      return false;
    }
  }

  function hasLoadingChildIframes() {
    if (!isTop) return false;
    const iframes = [...document.querySelectorAll('iframe')].filter(Probe.isVisible);
    const now = Date.now();
    for (const iframe of iframes) {
      if (!isRelevantCourseIframe(iframe)) continue;
      try {
        const doc = iframe.contentDocument;
        if (doc && doc.readyState !== 'complete') return true;
      } catch (_) {
        // 跨域课程子帧刚挂载时留 4 秒启动窗口，防止顶层过早翻页
        const firstSeen = seenIframes.get(iframe);
        if (!firstSeen) {
          seenIframes.set(iframe, now);
          return true;
        }
        if (now - firstSeen < 4000) return true;
      }
    }
    return false;
  }

  async function hasBusyChildFrames() {
    if (!isTop) return false;
    if (hasLoadingChildIframes()) return true;

    try {
      const act = await sendRuntimeMessage({ type: 'GET_FRAME_ACTIVITY' });
      if (act?.ok && typeof act.busy === 'boolean') {
        return act.busy;
      }
    } catch (_) {
      /* 失败时走下面独立夹具兜底 */
    }

    // 仅用于脱离 background.js 的本地 HTML 多帧夹具（如 test/frames.html）
    if (!bootedWithExtensionId) {
      const iframes = [...document.querySelectorAll('iframe')].filter(Probe.isVisible);
      for (const iframe of iframes) {
        try {
          if (iframe.contentWindow?.__moocChildBusy === true) return true;
        } catch (_) {
          /* ignore cross-origin */
        }
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- 主循环

  const isRunning = (id) => running && runId === id && isRuntimeAlive();
  const hasPendingWork = (unit) =>
    unit.video === 'playing' ||
    unit.quiz === 'pending' ||
    unit.slides === 'pending' ||
    unit.discuss === 'pending' ||
    unit.discuss === 'draft';
  const hasAnyUnitContent = (unit) =>
    unit.video !== 'none' ||
    unit.quiz !== 'none' ||
    unit.discuss !== 'none' ||
    unit.slides !== 'none';

  async function tick(id) {
    if (!isRunning(id)) return;

    let didWork = false;

    try {
      // 1. 每轮只算一次目录与 unitKey，并在 surveyUnit() 之前完成 SPA 切节状态重置
      const ctx = computeUnitContext();
      const { unitKey } = ctx;
      const canAct = () => isRunning(id) && currentUnitKey() === unitKey;

      const isNewUnit = unitKey !== lastCheckedUnitKey;
      if (isNewUnit) {
        resetUnitState(unitKey);
      }

      const unit = surveyUnit(ctx);
      if (isNewUnit) {
        reportUnitSelfCheck(unit);
      }

      const hasContent = hasAnyUnitContent(unit);
      emptyFrameTicks = hasContent ? 0 : emptyFrameTicks + 1;

      // 子帧一开场先上报繁忙状态，防止多图测验耗时期间顶层误判空页翻走
      updateChildBusy(hasPendingWork(unit), hasContent);

      // 2. 题目
      if (settings?.autoAnswer && unit.quiz === 'pending') {
        const quizRes = await quiz.workOnQuiz(unit, canAct, unitKey);
        if (quizRes.fatal || !canAct()) return;
        if (quizRes.did) didWork = true;
      }
      if (!canAct()) return;

      // 3. 视频（有未答完的随堂弹题时，先答题再继续播）
      if (settings?.autoPlay && unit.video === 'playing') {
        const currentUnit = didWork ? surveyUnit(ctx) : unit;
        if (currentUnit.quiz !== 'pending' && (await workOnVideo(currentUnit.videoEl || unit.videoEl, canAct))) {
          didWork = true;
        }
      }
      if (!canAct()) return;

      // 4. 讨论
      if (!didWork && settings?.autoAnswer && unit.discuss === 'pending') {
        const discRes = await quiz.handleDiscussion(canAct);
        if (discRes.fatal || !canAct()) return;
        if (discRes.acted) didWork = true;
      }

      // 5. 课件
      if (!didWork && unit.slides === 'pending' && (await workOnSlides(unit.deck, canAct))) {
        didWork = true;
      }
      if (!canAct()) return;

      // 6. 推进判定
      const after = didWork ? surveyUnit(ctx) : unit;
      const blocked = hasPendingWork(after);
      const afterHasContent = hasAnyUnitContent(after);
      emptyFrameTicks = afterHasContent ? 0 : emptyFrameTicks + 1;
      updateChildBusy(blocked, afterHasContent);

      const submitState = quiz.getSubmitState();

      if (blocked) {
        idleTicks = 0;

        if (after.discuss === 'draft') {
          pendingTicks = 0;
          setAction('讨论有草稿，等待手动发表');
        } else if (
          after.quiz === 'pending' &&
          after.attachmentOnly &&
          !after.unfinished.length &&
          !after.unrecognized
        ) {
          pendingTicks = 0;
          requestTabRunning(false, '本页包含需要上传附件的题目，无法自动作答，请手动上传并提交');
          return;
        } else if (
          after.quiz === 'pending' &&
          !after.unfinished.length &&
          !after.unrecognized &&
          !after.attachmentOnly &&
          (!settings?.autoSubmit || submitState.readyToSubmitUnitKey !== unitKey)
        ) {
          pendingTicks = 0;
          setAction('题目已填完，等待手动提交');
        } else if (after.quiz === 'pending' && Date.now() < submitState.submitCooldownUntil) {
          pendingTicks = 0;
          setAction('等待提交冷静期结束');
        } else if (after.slides === 'pending' && after.quiz !== 'pending') {
          const deck = after.deck;
          const pageLabel = deck?.ready ? `课件 ${deck.page} / ${deck.total}` : '等待课件阅读器加载';
          setAction(pageLabel);
          if (didWork || !settings?.autoNext) {
            pendingTicks = 0;
          } else if (++pendingTicks >= 15) {
            requestTabRunning(false, `${pageLabel}，未找到可用的翻页控件，已停下，请检查阅读器`);
            return;
          }
        } else if (after.video === 'playing' && after.quiz !== 'pending') {
          pendingTicks = 0;
        } else {
          // 所有未完成题块（或待答讨论）都已耗尽最大重试次数时，立即停下，不空耗 30 秒
          if (
            after.quiz === 'pending' &&
            !after.unrecognized &&
            !after.attachmentOnly &&
            after.unfinished.length > 0 &&
            quiz.allUnfinishedExhausted(after.unfinished, unitKey)
          ) {
            pendingTicks = 0;
            requestTabRunning(
              false,
              `本页剩余 ${after.unfinished.length} 道题均已多次重试失败，已停下（先不翻页），请查看日志或手动处理`
            );
            return;
          }
          if (
            after.quiz !== 'pending' &&
            after.discuss === 'pending' &&
            quiz.isDiscussionExhausted(after.discussionRoot)
          ) {
            pendingTicks = 0;
            requestTabRunning(false, '讨论题多次重试失败，已停下（先不翻页），请查看日志或手动处理');
            return;
          }

          pendingTicks++;
          const n = after.unfinished.length + after.unrecognized + after.attachmentOnly;

          if (after.quiz === 'pending') {
            setAction(n ? `还有 ${n} 道题没做完，第 ${pendingTicks} 次检查` : '题目已填完，等待提交结果');
            if (pendingTicks === 1 && n) addLog(`这一页还有 ${n} 道题没做完，先不翻页`, 'err');
          } else {
            setAction(`讨论还没完成，第 ${pendingTicks} 次重试`);
            if (pendingTicks === 1) addLog('讨论回答还没完成，先不翻页', 'err');
          }

          if (pendingTicks >= 15) {
            pendingTicks = 0;
            requestTabRunning(false, '这一页始终没完成，已停下，请查看日志或手动处理');
            return;
          }
        }
      } else if (await hasBusyChildFrames()) {
        if (!canAct()) return;
        idleTicks = 0;
        setAction('其他 frame 里还有内容，等待中');
      } else {
        if (!canAct()) return;
        pendingTicks = 0;
        if (!settings?.autoNext) {
          idleTicks = 0;
          setAction('本节已完成（已关闭自动切下一节）');
        } else {
          idleTicks++;
          if (idleTicks >= 2) {
            idleTicks = 0;
            await maybeAdvance(describeUnit(after), () => isRunning(id) && settings?.autoNext);
          } else {
            setAction('本节已完成，准备进入下一节');
          }
        }
      }
    } catch (e) {
      if (isRunning(id)) addLog('循环异常：' + (e?.message || String(e)), 'err');
    } finally {
      scheduleNext(id);
    }
  }

  function scheduleNext(id) {
    if (!isRunning(id)) return;
    const base = Math.max(800, Number(settings?.pollInterval) || 2000);
    // 空子帧逐步退避轮询间隔（最高 10 秒），降低后台 iframe CPU/DOM 扫描开销
    const delay =
      !isTop && emptyFrameTicks >= 3
        ? Math.min(10000, base * Math.min(4, emptyFrameTicks - 1))
        : base;
    loopTimer = setTimeout(() => tick(id), delay);
  }

  function fmt(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  async function ensureInitialDataLoaded(forceRefresh = false) {
    if (!forceRefresh && initLoadPromise) {
      await initLoadPromise;
      return;
    }
    if (!forceRefresh && settings && Date.now() - lastInitLoadedAt < 2000) {
      return;
    }
    const task = Promise.all([loadSettings(), quiz.loadPersistedDiscussions()]).finally(() => {
      if (initLoadPromise === task) initLoadPromise = null;
      lastInitLoadedAt = Date.now();
    });
    initLoadPromise = task;
    await task;
  }

  async function start() {
    if (running || !isRuntimeAlive()) return;
    const id = ++runId;
    running = true;
    setAction('启动中…');
    // 立即同步按钮为「停止」，防止初始化期间双击把启动反向取消
    if (panel) {
      panel.render({ running: true, action: lastAction, diagnostic: lastDiagnostic || childDiagnostic });
    }

    await ensureInitialDataLoaded(Date.now() - lastInitLoadedAt >= 2000);
    if (!isRunning(id)) return;

    idleTicks = 0;
    pendingTicks = 0;
    emptyFrameTicks = 0;
    lastNextAt = 0;
    lastCheckedUnitKey = '';
    childDiagnostic = '';
    setDiagnostic('');
    detachVideo({ preserveStaleGuard: false });
    quiz.resetRunState();

    startKeepAlive();
    sendFrameHeartbeat(false, quickHasContent());
    startHeartbeat();
    addLog('已启动', 'ok');
    setAction('启动中…');
    if (panel) {
      panel.render({ running: true, action: lastAction, diagnostic: lastDiagnostic || childDiagnostic });
    }
    tick(id);
  }

  function stop(reason) {
    if (!running) return;
    running = false;
    runId++;
    clearTimeout(loopTimer);
    loopTimer = null;
    idleTicks = 0;
    pendingTicks = 0;
    emptyFrameTicks = 0;
    stopKeepAlive();
    stopHeartbeat();
    detachVideo({ preserveStaleGuard: false });
    childBusy = false;
    sendFrameClear();
    setAction(reason || '已停止');
    addLog(reason || '已停止');
    if (panel) {
      panel.render({ running: false, action: lastAction, diagnostic: lastDiagnostic || childDiagnostic });
    }
  }

  // ---------------------------------------------------------------- 后台保活

  function startKeepAlive() {
    if (keepAliveCtx || !isTop || !settings?.keepAlive) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;

      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 20000;
      gain.gain.value = 0.0001;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();

      keepAliveCtx = ctx;
      keepAliveCtx.__osc = osc;
      ctx.resume?.().catch(() => {});

      if (ctx.state !== 'running') {
        const detachResume = () => {
          if (resumeKeepAlive) {
            document.removeEventListener('click', resumeKeepAlive);
            resumeKeepAlive = null;
          }
        };
        resumeKeepAlive = () => {
          if (keepAliveCtx !== ctx || ctx.state === 'running') {
            detachResume();
            return;
          }
          ctx.resume?.()
            .then(() => {
              if (ctx.state === 'running') detachResume();
            })
            .catch(() => {});
        };
        document.addEventListener('click', resumeKeepAlive, { passive: true });
      }
    } catch (_) {
      keepAliveCtx = null;
    }
  }

  function stopKeepAlive() {
    if (resumeKeepAlive) {
      document.removeEventListener('click', resumeKeepAlive);
      resumeKeepAlive = null;
    }
    if (!keepAliveCtx) return;
    try {
      keepAliveCtx.__osc?.stop();
      keepAliveCtx.close().catch(() => {});
    } catch (_) {
      /* ignore */
    }
    keepAliveCtx = null;
  }

  // ---------------------------------------------------------------- 运行状态协同

  async function requestTabRunning(on, reason) {
    if (!on) stop(reason);
    try {
      const result = await sendRuntimeMessage({ type: 'SET_TAB_RUNNING', on, reason });
      if (!result?.ok) throw new Error(result?.error || '页面未响应');
    } catch (e) {
      addLog('切换运行状态失败：' + (e?.message || String(e)), 'err');
    }
  }

  async function shouldRestoreRuntime() {
    try {
      const result = await sendRuntimeMessage({ type: 'GET_TAB_RUNNING' });
      return !!result?.on;
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------- 消息处理

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'START') {
      start()
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
      return true;
    }

    if (msg.type === 'STOP') {
      stop(msg.reason);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'GET_STATUS') {
      // 真实扩展环境仅顶层响应，避免子帧抢答覆盖状态；本地多帧夹具允许直调子帧查询
      if (!isTop && bootedWithExtensionId) return;
      const hasApiKey =
        typeof settings?.hasApiKey === 'boolean'
          ? settings.hasApiKey
          : typeof settings?.apiKey === 'string' && settings.apiKey.trim().length > 0;
      sendResponse({
        ok: true,
        running,
        action: lastAction,
        top: isTop,
        hasApiKey,
        diagnostic: lastDiagnostic || childDiagnostic || ''
      });
      return;
    }

    if (msg.type === 'RELOAD_SETTINGS') {
      const work =
        msg.settings && typeof msg.settings === 'object'
          ? Promise.resolve().then(() => applySettingsObject(msg.settings))
          : loadSettings();
      work
        .then(() => {
          if (isTop) addLog('设置已更新');
          sendResponse({ ok: true });
        })
        .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
      return true;
    }

    if (msg.type === 'FRAME_LOG') {
      if (isTop && msg.text) {
        const prefix = '[子帧] ';
        const safeLevel = msg.level === 'ok' || msg.level === 'err' ? msg.level : '';
        if (panel) panel.addLog(prefix + String(msg.text), safeLevel, msg.ts);
        else addLog(prefix + String(msg.text), safeLevel);
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'FRAME_DIAG') {
      if (isTop) {
        childDiagnostic = msg.text ? `[子帧] ${String(msg.text)}` : '';
        if (panel) panel.setDiagnostic(lastDiagnostic || childDiagnostic);
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'PROBE') {
      try {
        const incomingSelectors =
          msg.selectors && typeof msg.selectors === 'object'
            ? msg.selectors
            : settings?.selectors || {};
        const safeSelectors = sanitizeSelectors(incomingSelectors, false);
        const blocks = Probe.findQuestionBlocks(safeSelectors);
        const deck = Probe.findSlideDeck();
        const discussion = !!quiz.findDiscussion();
        const probed = Probe.probeControls(incomingSelectors, document, blocks);

        const result = {
          ok: true,
          top: isTop,
          url: location.href,
          video: !!Probe.findVideo(safeSelectors),
          discussion,
          slides: deck ? { page: deck.page, total: deck.total, ready: deck.ready } : null,
          controls: probed.controls,
          selectorMatches: probed.selectorMatches,
          questions: blocks.map((b) => {
            const q =
              b.q || Probe.extractQuestion(b.root, b.inputs, safeSelectors, b.richTexts);
            return {
              type: q.type,
              attachmentOnly: !!q.attachmentOnly,
              stem: q.stem.slice(0, 120),
              stemImages: (q.stemImages || []).length,
              options: q.options.map((o) => ({
                index: o.index,
                text: o.text || (o.images?.length ? `[图片 ×${o.images.length}]` : '')
              })),
              blanks: q.blanks.length,
              blankElements: q.blanks.map((el) => {
                const rich = Probe.isRichText(el);
                const val = rich ? el.innerText || el.textContent || '' : el.value || '';
                return {
                  tag: String(el.tagName || '').toLowerCase(),
                  cls: typeof el.className === 'string' ? el.className : '',
                  type: el.type || (rich ? 'richtext' : ''),
                  readOnly: !!el.readOnly,
                  value: Probe.cleanText(val).slice(0, 40)
                };
              })
            };
          })
        };
        sendResponse(result);
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
      return;
    }
  });

  // 路由与卸载事件
  const onRouteChange = () => {
    idleTicks = 0;
    pendingTicks = 0;
    emptyFrameTicks = 0;
  };
  window.addEventListener('hashchange', onRouteChange);
  window.addEventListener('popstate', onRouteChange);
  window.addEventListener('pagehide', () => {
    sendFrameClear();
    stopHeartbeat();
    stopKeepAlive();
  });

  // ---------------------------------------------------------------- 初始化

  (async () => {
    await ensureInitialDataLoaded(true);
    if (!isRuntimeAlive()) return;

    if (isTop) {
      mountPanel();
    }

    // 启动即向 background 注册本 frame，确保 PROBE_ALL_FRAMES 能发现所有子帧
    lastHasContent = quickHasContent();
    sendFrameHeartbeat(false, lastHasContent);

    const previousRun = runId;
    if ((await shouldRestoreRuntime()) && previousRun === runId && !running) {
      addLog('检测到刚刷新过，自动继续上次的运行', 'ok');
      start().catch((e) => addLog('自动恢复失败：' + (e?.message || String(e)), 'err'));
    }
  })();
})();
