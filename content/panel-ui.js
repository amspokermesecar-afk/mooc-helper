/**
 * 悬浮控制面板（Shadow DOM）。
 * 负责：
 *   1. 挂载与清理旧实例（防止扩展重载后出现重复面板）
 *   2. 自适应浅色/深色毛玻璃视觉、头部拖拽、视口边界钳制与位置记忆（默认右下角 16px，绝不越界）
 *   3. 紧凑收起胶囊态（#collapsedLabel + #miniRun + #collapse）与完整状态卡（#stateLabel / #phaseTag / #action）
 *   4. 增量追加带右对齐等宽时间戳与状态圆点的结构化日志、粘性自动滚动与一键清空
 *   5. 无障碍焦点环、aria-live 状态区、prefers-reduced-motion 与所有既有 DOM ID 契约兼容
 */
(function () {
  'use strict';

  const HOST_ID = '__mooc_helper_host__';
  const POS_STORAGE_KEY = '__mooc_helper_panel_pos__';
  const MAX_LOG_BUFFER = 60;
  const MAX_VISIBLE_LOGS = 50;
  const VIEWPORT_MARGIN = 8;

  const PLAY_MASK_URL =
    "url(\"data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27black%27%3E%3Cpath%20d%3D%27M7%205.5v13a1%201%200%200%200%201.52.85l10.5-6.5a1%201%200%200%200%200-1.7L8.52%204.65A1%201%200%200%200%207%205.5Z%27%2F%3E%3C%2Fsvg%3E\")";
  const STOP_MASK_URL =
    "url(\"data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27black%27%3E%3Crect%20x%3D%276%27%20y%3D%276%27%20width%3D%2712%27%20height%3D%2712%27%20rx%3D%272.5%27%2F%3E%3C%2Fsvg%3E\")";
  const WARN_MASK_URL =
    "url(\"data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M10.29%203.86%201.82%2018a2%202%200%200%200%201.71%203h16.94a2%202%200%200%200%201.71-3L13.71%203.86a2%202%200%200%200-3.42%200z%27%2F%3E%3Cline%20x1%3D%2712%27%20y1%3D%279%27%20x2%3D%2712%27%20y2%3D%2713%27%2F%3E%3Cline%20x1%3D%2712%27%20y1%3D%2717%27%20x2%3D%2712.01%27%20y2%3D%2717%27%2F%3E%3C%2Fsvg%3E\")";

  function formatTime(ts) {
    const d = ts instanceof Date ? ts : new Date(Number.isFinite(ts) ? ts : Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function getSafeStorage(name) {
    try {
      return window[name] || null;
    } catch (_) {
      return null;
    }
  }

  function readSavedPosition() {
    for (const store of [getSafeStorage('localStorage'), getSafeStorage('sessionStorage')]) {
      if (!store) continue;
      try {
        const raw = store.getItem(POS_STORAGE_KEY);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (parsed && Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) {
          return { left: parsed.left, top: parsed.top };
        }
      } catch (_) {
        /* 忽略被禁用或损坏的存储 */
      }
    }
    return null;
  }

  function writeSavedPosition(pos) {
    const serialized = pos ? JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }) : null;
    for (const store of [getSafeStorage('localStorage'), getSafeStorage('sessionStorage')]) {
      if (!store) continue;
      try {
        if (serialized) store.setItem(POS_STORAGE_KEY, serialized);
        else store.removeItem(POS_STORAGE_KEY);
        return;
      } catch (_) {
        /* 尝试下一个存储后端 */
      }
    }
  }

  function clampPosition(left, top, width, height) {
    const vw = window.innerWidth || document.documentElement?.clientWidth || 1024;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 768;
    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN);
    return {
      left: Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, left)),
      top: Math.min(maxTop, Math.max(VIEWPORT_MARGIN, top))
    };
  }

  function derivePhase(actionText, isRunning, hasDiag) {
    const text = String(actionText || '').trim();
    if (
      /拦截|出错|失败|卡顿|未确认|停下|超时|异常|认证|无法|附件|错误|拒绝|耗尽/.test(text) ||
      (hasDiag && !isRunning)
    ) {
      return { label: '需注意', tone: 'warn', attention: true };
    }
    if (/播放|视频/.test(text)) {
      return { label: '视频', tone: 'video', attention: false };
    }
    if (/课件/.test(text)) {
      return { label: '课件', tone: 'slides', attention: false };
    }
    if (/题|提交|作答|冷静期|重做|选项|填空/.test(text)) {
      return { label: '测验', tone: 'quiz', attention: false };
    }
    if (/讨论/.test(text)) {
      return { label: '讨论', tone: 'discuss', attention: false };
    }
    if (/下一节|frame|刷新|启动|目录|章节|翻页|刷完|已完成/.test(text)) {
      return { label: '导航', tone: 'nav', attention: false };
    }
    return { label: '待机', tone: 'idle', attention: false };
  }

  function deriveCollapsedLabel(actionText, isRunning, phase) {
    const text = String(actionText || '').trim();
    if (phase.attention) return '需注意';
    if (!isRunning) {
      if (/已完成|刷完/.test(text)) return '已完成';
      if (/已停止/.test(text)) return '已停止';
      return '待机';
    }
    if (phase.tone === 'video') {
      const rateMatch = text.match(/(\d+(?:\.\d+)?)x/i);
      if (rateMatch) return `播放 ${rateMatch[1]}x`;
      if (/等待/.test(text)) return '加载视频';
      return '播放中';
    }
    if (phase.tone === 'slides') {
      const pageMatch = text.match(/课件\s*(\d+)\s*\/\s*(\d+)/);
      if (pageMatch) return `课件 ${pageMatch[1]}/${pageMatch[2]}`;
      return '课件中';
    }
    if (phase.tone === 'quiz') {
      if (/手动提交/.test(text)) return '待提交';
      if (/冷静期/.test(text)) return '冷静期';
      return '测验中';
    }
    if (phase.tone === 'discuss') {
      return /草稿/.test(text) ? '讨论草稿' : '讨论中';
    }
    if (/已完成|刷完/.test(text)) return '本节已完成';
    if (/启动/.test(text)) return '启动中';
    if (phase.tone === 'nav') return '导航中';
    return '运行中';
  }

  function createPanel(callbacks = {}) {
    // 清理扩展重载前残留的旧宿主节点，避免页面上叠出两个面板
    document.querySelectorAll(`#${HOST_ID}`).forEach((node) => node.remove());

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);';
    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          color-scheme: light dark;

          /* Surfaces */
          --bg-canvas: #f4f6fa;
          --bg-surface: #ffffff;
          --bg-surface-subtle: #f8fafc;
          --bg-surface-hover: #eef2f7;
          --bg-glass: rgba(255, 255, 255, 0.88);
          --bg-input: #ffffff;
          --bg-code: #f1f5f9;

          /* Borders & Hairlines */
          --border-hairline: rgba(15, 23, 42, 0.09);
          --border-strong: rgba(15, 23, 42, 0.16);
          --border-glass-highlight: rgba(255, 255, 255, 0.78);

          /* Typography */
          --font-sans: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
          --font-mono: ui-monospace, "Cascadia Code", Consolas, monospace;
          --text-primary: #0f172a;
          --text-secondary: #475569;
          --text-muted: #5b677a;

          /* Brand */
          --brand-500: #3b82f6;
          --brand-600: #2563eb;
          --brand-700: #1d4ed8;
          --brand-gradient: linear-gradient(135deg, #2563eb 0%, #4338ca 100%);
          --brand-gradient-hover: linear-gradient(135deg, #1d4ed8 0%, #3730a3 100%);
          --brand-soft-bg: #eff6ff;
          --brand-soft-border: #bfdbfe;
          --brand-soft-text: #1d4ed8;

          /* Semantic: Emerald */
          --ok-dot: #10b981;
          --ok-bg: #ecfdf5;
          --ok-border: #a7f3d0;
          --ok-text: #047857;

          /* Semantic: Amber */
          --warn-dot: #d97706;
          --warn-bg: #fffbeb;
          --warn-border: #fcd34d;
          --warn-text: #92400e;

          /* Semantic: Rose */
          --danger-solid: #dc2626;
          --danger-hover: #b91c1c;
          --danger-gradient: linear-gradient(135deg, #dc2626 0%, #be123c 100%);
          --danger-gradient-hover: linear-gradient(135deg, #b91c1c 0%, #9f1239 100%);
          --danger-soft-bg: #fff1f2;
          --danger-soft-border: #fecdd3;
          --danger-text: #be123c;
          --danger-dot: #dc2626;

          /* Phase accents */
          --slides-bg: #eef2ff;
          --slides-border: #c7d2fe;
          --slides-text: #4338ca;
          --discuss-bg: #f0f9ff;
          --discuss-border: #bae6fd;
          --discuss-text: #0369a1;

          /* Controls */
          --switch-off: #cbd5e1;
          --switch-thumb: #ffffff;
          --disabled-bg: #e2e8f0;
          --disabled-text: #64748b;
          --focus-color: #2563eb;
          --focus-ring: 0 0 0 3px rgba(37, 99, 235, 0.25);

          /* Radii & Shadows */
          --radius-card: 16px;
          --radius-sub: 12px;
          --radius-control: 10px;
          --radius-pill: 999px;
          --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05), 0 4px 12px -2px rgba(15, 23, 42, 0.05);
          --shadow-float: 0 4px 12px rgba(15, 23, 42, 0.07), 0 18px 40px -6px rgba(15, 23, 42, 0.16);
          --shadow-brand: 0 2px 8px rgba(37, 99, 235, 0.28);
          --shadow-danger: 0 2px 8px rgba(220, 38, 38, 0.26);

          /* Motion */
          --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
          --dur-fast: 150ms;
          --dur-med: 220ms;

          --scrollbar-thumb: rgba(15, 23, 42, 0.16);
          --scrollbar-thumb-hover: rgba(15, 23, 42, 0.28);
        }

        @media (prefers-color-scheme: dark) {
          :host {
            --bg-canvas: #0d1117;
            --bg-surface: #151b24;
            --bg-surface-subtle: #1c2432;
            --bg-surface-hover: #242e3f;
            --bg-glass: rgba(21, 27, 36, 0.88);
            --bg-input: #10151e;
            --bg-code: #10151e;

            --border-hairline: rgba(248, 250, 252, 0.09);
            --border-strong: rgba(248, 250, 252, 0.17);
            --border-glass-highlight: rgba(255, 255, 255, 0.07);

            --text-primary: #f1f5f9;
            --text-secondary: #cbd5e1;
            --text-muted: #94a3b8;

            --brand-gradient: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%);
            --brand-gradient-hover: linear-gradient(135deg, #3b82f6 0%, #6366f1 100%);
            --brand-soft-bg: rgba(59, 130, 246, 0.16);
            --brand-soft-border: rgba(96, 165, 250, 0.34);
            --brand-soft-text: #93c5fd;

            --ok-dot: #34d399;
            --ok-bg: rgba(16, 185, 129, 0.15);
            --ok-border: rgba(52, 211, 153, 0.32);
            --ok-text: #6ee7b7;

            --warn-dot: #fbbf24;
            --warn-bg: rgba(245, 158, 11, 0.15);
            --warn-border: rgba(251, 191, 36, 0.32);
            --warn-text: #fde68a;

            --danger-soft-bg: rgba(244, 63, 94, 0.15);
            --danger-soft-border: rgba(251, 113, 133, 0.32);
            --danger-text: #fda4af;
            --danger-dot: #fb7185;

            --slides-bg: rgba(99, 102, 241, 0.16);
            --slides-border: rgba(129, 140, 248, 0.34);
            --slides-text: #a5b4fc;
            --discuss-bg: rgba(14, 165, 233, 0.16);
            --discuss-border: rgba(56, 189, 248, 0.34);
            --discuss-text: #7dd3fc;

            --switch-off: #334155;
            --disabled-bg: #222b3a;
            --disabled-text: #8594ad;
            --focus-color: #60a5fa;
            --focus-ring: 0 0 0 3px rgba(96, 165, 250, 0.30);

            --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.25), 0 6px 16px -4px rgba(0, 0, 0, 0.35);
            --shadow-float: 0 8px 24px rgba(0, 0, 0, 0.38), 0 20px 48px -8px rgba(0, 0, 0, 0.52);

            --scrollbar-thumb: rgba(248, 250, 252, 0.16);
            --scrollbar-thumb-hover: rgba(248, 250, 252, 0.28);
          }
        }

        *, *::before, *::after {
          box-sizing: border-box;
        }

        .panel {
          width: 296px;
          max-width: calc(100vw - 16px);
          max-height: calc(100vh - 16px);
          display: flex;
          flex-direction: column;
          font-family: var(--font-sans);
          font-size: 13px;
          line-height: 1.5;
          background: var(--bg-glass);
          color: var(--text-primary);
          border: 1px solid var(--border-hairline);
          border-radius: var(--radius-card);
          box-shadow: inset 0 1px 0 var(--border-glass-highlight), var(--shadow-float);
          overflow: hidden;
          backdrop-filter: blur(18px) saturate(160%);
          -webkit-backdrop-filter: blur(18px) saturate(160%);
          -webkit-font-smoothing: antialiased;
        }

        .panel.collapsed {
          width: auto;
          min-width: 176px;
          max-width: 256px;
          border-radius: var(--radius-pill);
        }

        button {
          appearance: none;
          border: 0;
          background: none;
          font: inherit;
          color: inherit;
          margin: 0;
          padding: 0;
        }

        button:focus-visible,
        .diag:focus-visible {
          outline: 2px solid var(--focus-color);
          outline-offset: 2px;
          box-shadow: var(--focus-ring);
        }

        /* Header */
        .head {
          display: flex;
          align-items: center;
          gap: 7px;
          padding: 10px 10px 10px 11px;
          border-bottom: 1px solid var(--border-hairline);
          user-select: none;
          cursor: grab;
          touch-action: none;
          min-height: 44px;
        }

        .head.dragging {
          cursor: grabbing;
        }

        .panel.collapsed .head {
          border-bottom-color: transparent;
          padding: 6px 8px 6px 13px;
          min-height: 38px;
          gap: 8px;
        }

        .grip {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 12px;
          height: 16px;
          flex: none;
          color: var(--text-muted);
          opacity: 0.48;
          transition: opacity var(--dur-fast) var(--ease-out);
        }

        .head:hover .grip,
        .head.dragging .grip {
          opacity: 0.92;
        }

        .panel.collapsed .grip {
          display: none;
        }

        @keyframes mooc-pulse {
          0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.52); }
          70% { box-shadow: 0 0 0 6px rgba(16, 185, 129, 0); }
          100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); }
        }

        @keyframes mooc-pulse-warn {
          0% { box-shadow: 0 0 0 0 rgba(217, 119, 6, 0.50); }
          70% { box-shadow: 0 0 0 6px rgba(217, 119, 6, 0); }
          100% { box-shadow: 0 0 0 0 rgba(217, 119, 6, 0); }
        }

        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          flex: none;
          background: var(--text-muted);
          opacity: 0.55;
          transition: background var(--dur-med) var(--ease-out), opacity var(--dur-med) var(--ease-out), box-shadow var(--dur-med) var(--ease-out);
        }

        .dot.on {
          background: var(--ok-dot);
          opacity: 1;
          animation: mooc-pulse 2s infinite;
        }

        .dot.warn {
          background: var(--warn-dot);
          opacity: 1;
          box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.20);
        }

        .dot.on.warn {
          background: var(--warn-dot);
          opacity: 1;
          animation: mooc-pulse-warn 1.8s infinite;
        }

        .title {
          font-weight: 600;
          font-size: 13px;
          letter-spacing: -0.01em;
          color: var(--text-primary);
          flex: 1;
          min-width: 0;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .panel.collapsed .title {
          display: none;
        }

        .collapsed-label {
          display: none;
          flex: 1;
          min-width: 0;
          max-width: 112px;
          font-size: 12.5px;
          font-weight: 600;
          color: var(--text-primary);
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .panel.collapsed .collapsed-label {
          display: block;
        }

        .head-actions {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          flex: none;
        }

        .icon-btn {
          cursor: pointer;
          width: 26px;
          height: 26px;
          border-radius: 8px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          color: var(--text-secondary);
          transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
        }

        .icon-btn:hover {
          background: var(--bg-surface-hover);
          color: var(--text-primary);
        }

        .icon-btn svg {
          width: 15px;
          height: 15px;
          display: block;
          transition: transform var(--dur-med) var(--ease-out);
        }

        .panel.collapsed .collapse-btn {
          border-radius: var(--radius-pill);
        }

        .panel.collapsed .collapse-btn svg {
          transform: rotate(180deg);
        }

        .chip-btn {
          cursor: pointer;
          height: 26px;
          padding: 0 8px;
          border-radius: 8px;
          border: 1px solid var(--border-hairline);
          background: var(--bg-surface-subtle);
          color: var(--text-secondary);
          font-size: 11.5px;
          font-weight: 500;
          line-height: 1;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          white-space: nowrap;
          transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
        }

        .chip-btn:hover {
          background: var(--bg-surface-hover);
          border-color: var(--border-strong);
          color: var(--text-primary);
        }

        .chip-btn svg {
          width: 13px;
          height: 13px;
          display: block;
          flex: none;
        }

        .chip-btn .ic-check {
          display: none;
        }

        .chip-btn.copied {
          background: var(--ok-bg);
          border-color: var(--ok-border);
          color: var(--ok-text);
        }

        .chip-btn.copied .ic-copy {
          display: none;
        }

        .chip-btn.copied .ic-check {
          display: block;
        }

        .chip-btn.fallback {
          background: var(--warn-bg);
          border-color: var(--warn-border);
          color: var(--warn-text);
        }

        .panel.collapsed #openOptions,
        .panel.collapsed #copyDiag {
          display: none;
        }

        .mini-run {
          display: none;
          cursor: pointer;
          width: 24px;
          height: 24px;
          border-radius: var(--radius-pill);
          align-items: center;
          justify-content: center;
          background: var(--brand-gradient);
          color: #ffffff;
          box-shadow: var(--shadow-brand);
          flex: none;
          transition: background var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
        }

        .panel.collapsed .mini-run {
          display: inline-flex;
        }

        .mini-run:hover {
          background: var(--brand-gradient-hover);
          transform: scale(1.05);
        }

        .mini-run:active {
          transform: scale(0.96);
        }

        .mini-run.stop {
          background: var(--danger-gradient);
          box-shadow: var(--shadow-danger);
        }

        .mini-run.stop:hover {
          background: var(--danger-gradient-hover);
        }

        .mini-run svg {
          width: 12px;
          height: 12px;
          display: block;
        }

        .mini-run .ic-stop {
          display: none;
        }

        .mini-run.stop .ic-play {
          display: none;
        }

        .mini-run.stop .ic-stop {
          display: block;
        }

        /* Body */
        .body {
          padding: 12px;
          overflow: hidden;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }

        .body.hidden {
          display: none;
        }

        /* Hero Status Card */
        .status-card {
          background: var(--bg-surface-subtle);
          border: 1px solid var(--border-hairline);
          border-radius: var(--radius-sub);
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }

        .status-meta {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          min-height: 19px;
        }

        .state-label {
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.02em;
          color: var(--text-muted);
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }

        .state-label.running {
          color: var(--ok-text);
        }

        .state-label.attention {
          color: var(--warn-text);
        }

        .phase-tag {
          font-size: 10.5px;
          font-weight: 600;
          line-height: 1;
          padding: 3px 8px;
          border-radius: var(--radius-pill);
          border: 1px solid var(--border-hairline);
          background: var(--bg-surface-hover);
          color: var(--text-secondary);
          white-space: nowrap;
        }

        .phase-tag[hidden] {
          display: none;
        }

        .phase-tag[data-tone="video"] {
          background: var(--brand-soft-bg);
          border-color: var(--brand-soft-border);
          color: var(--brand-soft-text);
        }

        .phase-tag[data-tone="slides"] {
          background: var(--slides-bg);
          border-color: var(--slides-border);
          color: var(--slides-text);
        }

        .phase-tag[data-tone="quiz"] {
          background: var(--ok-bg);
          border-color: var(--ok-border);
          color: var(--ok-text);
        }

        .phase-tag[data-tone="discuss"] {
          background: var(--discuss-bg);
          border-color: var(--discuss-border);
          color: var(--discuss-text);
        }

        .phase-tag[data-tone="warn"] {
          background: var(--warn-bg);
          border-color: var(--warn-border);
          color: var(--warn-text);
        }

        .phase-tag[data-tone="nav"],
        .phase-tag[data-tone="idle"] {
          background: var(--bg-surface-hover);
          border-color: var(--border-hairline);
          color: var(--text-secondary);
        }

        .action {
          font-size: 12.5px;
          font-weight: 500;
          line-height: 1.48;
          color: var(--text-primary);
          min-height: 18px;
          overflow-wrap: anywhere;
          font-variant-numeric: tabular-nums;
        }

        /* Diagnostic Chip */
        .diag {
          display: none;
          position: relative;
          font-size: 11.5px;
          line-height: 1.48;
          color: var(--warn-text);
          background: var(--warn-bg);
          border: 1px solid var(--warn-border);
          border-radius: var(--radius-control);
          padding: 7px 10px 7px 29px;
          max-height: 72px;
          overflow-y: auto;
          overflow-wrap: anywhere;
          cursor: pointer;
          transition: border-color var(--dur-fast) var(--ease-out);
        }

        .diag::before {
          content: "";
          position: absolute;
          left: 9px;
          top: 8px;
          width: 14px;
          height: 14px;
          background-color: currentColor;
          -webkit-mask: ${WARN_MASK_URL} center / contain no-repeat;
          mask: ${WARN_MASK_URL} center / contain no-repeat;
        }

        .diag.show {
          display: block;
        }

        .diag.expanded {
          max-height: 220px;
        }

        /* Primary CTA */
        .row {
          display: flex;
          gap: 8px;
        }

        button.run {
          cursor: pointer;
          flex: 1;
          height: 38px;
          padding: 0 14px;
          border-radius: var(--radius-control);
          background: var(--brand-gradient);
          color: #ffffff;
          font-size: 13px;
          font-weight: 600;
          letter-spacing: 0.02em;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          box-shadow: var(--shadow-brand);
          transition: background var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
        }

        button.run::before {
          content: "";
          width: 13px;
          height: 13px;
          flex: none;
          background-color: currentColor;
          -webkit-mask: ${PLAY_MASK_URL} center / contain no-repeat;
          mask: ${PLAY_MASK_URL} center / contain no-repeat;
        }

        button.run:hover {
          background: var(--brand-gradient-hover);
          transform: translateY(-0.5px);
        }

        button.run:active {
          transform: translateY(0);
        }

        button.run.stop {
          background: var(--danger-gradient);
          box-shadow: var(--shadow-danger);
        }

        button.run.stop::before {
          -webkit-mask: ${STOP_MASK_URL} center / contain no-repeat;
          mask: ${STOP_MASK_URL} center / contain no-repeat;
        }

        button.run.stop:hover {
          background: var(--danger-gradient-hover);
        }

        /* Structured Activity Feed */
        .logs-section {
          display: flex;
          flex-direction: column;
          gap: 6px;
          min-height: 0;
        }

        .logs-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 0 2px;
        }

        .logs-title-group {
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }

        .logs-title {
          font-size: 11px;
          font-weight: 600;
          color: var(--text-muted);
          letter-spacing: 0.02em;
        }

        .log-count {
          font-size: 10px;
          font-weight: 600;
          line-height: 1;
          padding: 2px 6px;
          border-radius: var(--radius-pill);
          background: var(--bg-surface-hover);
          color: var(--text-secondary);
          font-variant-numeric: tabular-nums;
        }

        .log-count[hidden],
        .clear-logs[hidden] {
          display: none;
        }

        .clear-logs {
          cursor: pointer;
          font-size: 11px;
          font-weight: 500;
          color: var(--text-muted);
          padding: 2px 6px;
          border-radius: 6px;
          transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
        }

        .clear-logs:hover {
          background: var(--bg-surface-hover);
          color: var(--text-primary);
        }

        .logs {
          max-height: 152px;
          overflow-y: auto;
          padding: 4px 8px;
          border-radius: var(--radius-control);
          background: var(--bg-surface-subtle);
          border: 1px solid var(--border-hairline);
          font-size: 11.5px;
          line-height: 1.5;
          color: var(--text-secondary);
          user-select: text;
        }

        .logs::-webkit-scrollbar,
        .diag::-webkit-scrollbar {
          width: 4px;
        }

        .logs::-webkit-scrollbar-track,
        .diag::-webkit-scrollbar-track {
          background: transparent;
        }

        .logs::-webkit-scrollbar-thumb,
        .diag::-webkit-scrollbar-thumb {
          background: var(--scrollbar-thumb);
          border-radius: 999px;
        }

        .logs::-webkit-scrollbar-thumb:hover,
        .diag::-webkit-scrollbar-thumb:hover {
          background: var(--scrollbar-thumb-hover);
        }

        .logs .l {
          display: flex;
          align-items: flex-start;
          gap: 7px;
          padding: 5px 2px;
          border-bottom: 1px solid var(--border-hairline);
        }

        .logs .l:last-child {
          border-bottom: 0;
        }

        .logs .l::before {
          content: "";
          width: 5px;
          height: 5px;
          border-radius: 50%;
          flex: none;
          margin-top: 6px;
          background: var(--text-muted);
          opacity: 0.65;
        }

        .logs .l.ok::before {
          background: var(--ok-dot);
          opacity: 1;
        }

        .logs .l.err::before {
          background: var(--danger-dot);
          opacity: 1;
        }

        .logs .msg {
          flex: 1;
          min-width: 0;
          overflow-wrap: anywhere;
          color: var(--text-secondary);
        }

        .logs .l.ok .msg {
          color: var(--ok-text);
        }

        .logs .l.err .msg {
          color: var(--danger-text);
        }

        .logs .ts {
          flex: none;
          margin-left: auto;
          font-size: 10.5px;
          line-height: 1.65;
          color: var(--text-muted);
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
        }

        .logs:empty::after {
          content: "点击「开始」自动播放视频、翻阅课件与 AI 辅助答题";
          display: block;
          text-align: center;
          padding: 16px 8px;
          font-size: 11.5px;
          line-height: 1.55;
          color: var(--text-muted);
        }

        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after {
            animation-duration: 0.01ms !important;
            animation-iteration-count: 1 !important;
            transition-duration: 0.01ms !important;
            scroll-behavior: auto !important;
          }
        }
      </style>
      <div class="panel" id="panel" role="region" aria-label="MOOC 助手控制面板">
        <div class="head" id="head" title="拖拽移动面板，双击恢复右下角默认位置">
          <span class="grip" aria-hidden="true">
            <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
              <circle cx="2.5" cy="2.5" r="1.25" />
              <circle cx="7.5" cy="2.5" r="1.25" />
              <circle cx="2.5" cy="7" r="1.25" />
              <circle cx="7.5" cy="7" r="1.25" />
              <circle cx="2.5" cy="11.5" r="1.25" />
              <circle cx="7.5" cy="11.5" r="1.25" />
            </svg>
          </span>
          <span class="dot" id="dot" aria-hidden="true"></span>
          <span class="title">MOOC 助手</span>
          <span class="collapsed-label" id="collapsedLabel">待机</span>
          <div class="head-actions">
            <button type="button" class="icon-btn" id="openOptions" title="打开设置" aria-label="打开设置">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
            <button type="button" class="chip-btn copy" id="copyDiag" title="复制诊断快照和日志" aria-label="复制诊断快照和日志">
              <svg class="ic-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              <svg class="ic-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span id="copyDiagLabel">诊断</span>
            </button>
            <button type="button" class="mini-run" id="miniRun" title="开始" aria-label="开始" aria-pressed="false">
              <svg class="ic-play" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M7.5 5.2v13.6a.9.9 0 0 0 1.38.76l10.6-6.8a.9.9 0 0 0 0-1.52l-10.6-6.8a.9.9 0 0 0-1.38.76Z" />
              </svg>
              <svg class="ic-stop" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="6" width="12" height="12" rx="2.5" />
              </svg>
            </button>
            <button type="button" class="icon-btn collapse-btn" id="collapse" title="收起" aria-label="收起面板" aria-expanded="true" aria-controls="body">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          </div>
        </div>
        <div class="body" id="body">
          <div class="status-card">
            <div class="status-meta">
              <span class="state-label" id="stateLabel">未启动</span>
              <span class="phase-tag" id="phaseTag" data-tone="idle" hidden>待机</span>
            </div>
            <div class="action" id="action" role="status" aria-live="polite">待机</div>
          </div>
          <div class="diag" id="diag" role="status" aria-live="polite" tabindex="0" title="点击展开或收起诊断详情"></div>
          <div class="row">
            <button type="button" class="run" id="run" aria-pressed="false">开始</button>
          </div>
          <div class="logs-section">
            <div class="logs-header">
              <div class="logs-title-group">
                <span class="logs-title">活动记录</span>
                <span class="log-count" id="logCount" hidden>0</span>
              </div>
              <button type="button" class="clear-logs" id="clearLogs" title="清空活动记录" hidden>清空</button>
            </div>
            <div class="logs" id="logs" role="log" aria-live="polite" aria-relevant="additions"></div>
          </div>
        </div>
      </div>
    `;

    (document.documentElement || document.body).appendChild(host);

    const $ = (id) => shadow.getElementById(id);
    const els = {
      panel: $('panel'),
      head: $('head'),
      dot: $('dot'),
      collapsedLabel: $('collapsedLabel'),
      openOptions: $('openOptions'),
      copyDiag: $('copyDiag'),
      copyDiagLabel: $('copyDiagLabel'),
      miniRun: $('miniRun'),
      collapse: $('collapse'),
      body: $('body'),
      stateLabel: $('stateLabel'),
      phaseTag: $('phaseTag'),
      action: $('action'),
      diag: $('diag'),
      run: $('run'),
      logs: $('logs'),
      logCount: $('logCount'),
      clearLogs: $('clearLogs')
    };

    const logEntries = [];
    let customPosition = null;
    let copyTimer = null;
    let isRunning = false;
    let currentAction = '待机';
    let currentDiag = '';

    function syncVisualStatus() {
      const phase = derivePhase(currentAction, isRunning, !!currentDiag);

      els.dot.classList.toggle('on', isRunning);
      els.dot.classList.toggle('warn', phase.attention);

      if (isRunning) {
        els.stateLabel.textContent = '运行中';
        els.stateLabel.className = phase.attention ? 'state-label attention' : 'state-label running';
      } else if (phase.attention) {
        els.stateLabel.textContent = '已暂停';
        els.stateLabel.className = 'state-label attention';
      } else {
        els.stateLabel.textContent = '未启动';
        els.stateLabel.className = 'state-label';
      }

      els.phaseTag.textContent = phase.label;
      els.phaseTag.dataset.tone = phase.tone;
      els.phaseTag.hidden = phase.tone === 'idle' || phase.label === els.stateLabel.textContent;
      els.collapsedLabel.textContent = deriveCollapsedLabel(currentAction, isRunning, phase);
    }

    function syncLogMeta() {
      const count = els.logs.childElementCount;
      const hasLogs = count > 0;
      els.logCount.textContent = String(count);
      els.logCount.hidden = !hasLogs;
      els.clearLogs.hidden = !hasLogs;
    }

    function applyPosition(pos) {
      if (!pos) {
        customPosition = null;
        host.style.left = '';
        host.style.top = '';
        host.style.right = '16px';
        host.style.bottom = '16px';
        return;
      }
      const rect = host.getBoundingClientRect();
      const collapsed = els.panel.classList.contains('collapsed');
      const width = rect.width || (collapsed ? 176 : 296);
      const height = rect.height || (collapsed ? 38 : 60);
      const clamped = clampPosition(pos.left, pos.top, width, height);
      customPosition = clamped;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      host.style.left = `${Math.round(clamped.left)}px`;
      host.style.top = `${Math.round(clamped.top)}px`;
    }

    function ensureInViewport() {
      if (!customPosition) return;
      applyPosition(customPosition);
    }

    // 恢复已保存的位置并钳制在当前视口内
    const saved = readSavedPosition();
    if (saved) applyPosition(saved);

    // 头部拖拽
    let dragState = null;

    els.head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest('button')) return;
      const rect = host.getBoundingClientRect();
      dragState = {
        pointerId: e.pointerId,
        offsetX: e.clientX - rect.left,
        offsetY: e.clientY - rect.top,
        moved: false
      };
      els.head.classList.add('dragging');
      try {
        els.head.setPointerCapture(e.pointerId);
      } catch (_) {
        /* 某些模拟环境无 pointer capture */
      }
    });

    els.head.addEventListener('pointermove', (e) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      dragState.moved = true;
      applyPosition({
        left: e.clientX - dragState.offsetX,
        top: e.clientY - dragState.offsetY
      });
    });

    const finishDrag = (e) => {
      if (!dragState || (e && e.pointerId !== dragState.pointerId)) return;
      const didMove = dragState.moved;
      const pointerId = dragState.pointerId;
      dragState = null;
      els.head.classList.remove('dragging');
      try {
        els.head.releasePointerCapture(pointerId);
      } catch (_) {
        /* ignore */
      }
      if (didMove && customPosition) {
        writeSavedPosition(customPosition);
      }
    };

    els.head.addEventListener('pointerup', finishDrag);
    els.head.addEventListener('pointercancel', finishDrag);

    els.head.addEventListener('dblclick', (e) => {
      if (e.target && e.target.closest('button')) return;
      applyPosition(null);
      writeSavedPosition(null);
    });

    const onResize = () => ensureInViewport();
    window.addEventListener('resize', onResize, { passive: true });

    // 打开设置
    els.openOptions.addEventListener('click', () => {
      callbacks.onOpenOptions?.();
    });

    // 开始 / 停止按钮（主 CTA 与收起胶囊态快捷按钮共用）
    const handleToggle = () => {
      callbacks.onToggle?.();
    };
    els.run.addEventListener('click', handleToggle);
    els.miniRun.addEventListener('click', handleToggle);

    // 复制诊断快照
    els.copyDiag.addEventListener('click', async () => {
      const text = callbacks.onCopyDiag ? String(callbacks.onCopyDiag() || '') : '';
      els.copyDiag.classList.remove('copied', 'fallback');
      try {
        await navigator.clipboard.writeText(text);
        els.copyDiag.classList.add('copied');
        els.copyDiagLabel.textContent = '已复制';
      } catch (_) {
        addLog('剪贴板写入失败，已输出到控制台', 'err');
        console.log('[MOOC 助手诊断]\n' + text);
        els.copyDiag.classList.add('fallback');
        els.copyDiagLabel.textContent = '见控制台';
      }
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        if (!els.copyDiag.isConnected) return;
        els.copyDiag.classList.remove('copied', 'fallback');
        els.copyDiagLabel.textContent = '诊断';
      }, 1500);
    });

    // 折叠 / 展开按钮（同步胶囊态、title、aria-expanded 与视口边界）
    els.collapse.addEventListener('click', () => {
      const collapsed = els.body.classList.toggle('hidden');
      els.panel.classList.toggle('collapsed', collapsed);
      els.collapse.title = collapsed ? '展开' : '收起';
      els.collapse.setAttribute('aria-label', collapsed ? '展开面板' : '收起面板');
      els.collapse.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      ensureInViewport();
    });

    // 诊断条点击/回车展开全文
    const toggleDiagExpanded = () => {
      if (!currentDiag) return;
      const sel = shadow.getSelection?.() || window.getSelection?.();
      if (sel && String(sel).trim()) return;
      els.diag.classList.toggle('expanded');
      ensureInViewport();
    };
    els.diag.addEventListener('click', toggleDiagExpanded);
    els.diag.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleDiagExpanded();
      }
    });

    // 清空活动记录
    els.clearLogs.addEventListener('click', () => {
      logEntries.length = 0;
      els.logs.replaceChildren();
      syncLogMeta();
      ensureInViewport();
    });

    function setRunning(nextRunning) {
      isRunning = !!nextRunning;
      els.run.textContent = isRunning ? '停止' : '开始';
      els.run.classList.toggle('stop', isRunning);
      els.run.setAttribute('aria-pressed', isRunning ? 'true' : 'false');

      els.miniRun.classList.toggle('stop', isRunning);
      els.miniRun.title = isRunning ? '停止' : '开始';
      els.miniRun.setAttribute('aria-label', isRunning ? '停止' : '开始');
      els.miniRun.setAttribute('aria-pressed', isRunning ? 'true' : 'false');

      syncVisualStatus();
    }

    function setAction(text) {
      currentAction = String(text ?? '');
      els.action.textContent = currentAction;
      syncVisualStatus();
    }

    function setDiagnostic(text) {
      currentDiag = String(text || '');
      els.diag.textContent = currentDiag;
      els.diag.classList.toggle('show', !!currentDiag);
      if (!currentDiag) {
        els.diag.classList.remove('expanded');
      }
      syncVisualStatus();
      ensureInViewport();
    }

    /** 增量追加一条日志：绝不清空 innerHTML，仅在已贴近底部时自动滚底 */
    function addLog(text, level = '', ts = Date.now()) {
      const safeLevel = level === 'ok' || level === 'err' ? level : '';
      const time = formatTime(ts);
      const message = String(text ?? '');
      logEntries.push({ text: message, level: safeLevel, time });
      if (logEntries.length > MAX_LOG_BUFFER) {
        logEntries.splice(0, logEntries.length - MAX_LOG_BUFFER);
      }

      const container = els.logs;
      const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 24;

      const row = document.createElement('div');
      row.className = safeLevel ? `l ${safeLevel}` : 'l';

      const msgSpan = document.createElement('span');
      msgSpan.className = 'msg';
      msgSpan.textContent = message;

      const tsSpan = document.createElement('span');
      tsSpan.className = 'ts';
      tsSpan.textContent = time;

      row.append(msgSpan, tsSpan);
      container.appendChild(row);

      while (container.childElementCount > MAX_VISIBLE_LOGS && container.firstElementChild) {
        container.firstElementChild.remove();
      }

      syncLogMeta();

      if (nearBottom) {
        container.scrollTop = container.scrollHeight;
      }
    }

    function getLogs() {
      return logEntries.slice();
    }

    function render(state = {}) {
      if ('running' in state) setRunning(state.running);
      if ('action' in state) setAction(state.action);
      if ('diagnostic' in state) setDiagnostic(state.diagnostic);
    }

    function destroy() {
      clearTimeout(copyTimer);
      window.removeEventListener('resize', onResize);
      host.remove();
    }

    syncVisualStatus();
    syncLogMeta();

    return {
      host,
      shadow,
      setRunning,
      setAction,
      setDiagnostic,
      addLog,
      getLogs,
      render,
      ensureInViewport,
      destroy
    };
  }

  globalThis.__moocPanelUI = {
    createPanel
  };
})();
