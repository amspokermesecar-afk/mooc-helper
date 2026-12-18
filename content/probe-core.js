/**
 * 题目与页面控件探测核心逻辑。
 * 纯 DOM 函数，不依赖 chrome.* API，单独拆出来的目的是：
 *   1. content script 与 quiz-engine 用它做实际探测
 *   2. test/mock.html 用同一份代码跑回归测试
 * 所以这里不要依赖任何扩展 API。
 *
 * 题型识别策略：先看 DOM 里有什么控件，再看类名关键字。
 * 中国大学 MOOC 的题目统一包在 .u-questionItem 里，模块类名形如：
 *   m-FillBlank   填空
 *   m-Choice      单选
 *   m-MultiChoice 多选
 *   m-TrueFalse   判断（统一按 single 处理）
 *   m-ShortAnswer 简答
 * 但类名会随版本改，所以它只作为兜底。
 */
(function () {
  'use strict';

  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const QUESTION_ROOT = '.u-questionItem';
  const SLIDE_READER = '.ux-h5pdfreader';
  // MOOC 也给只读题干加 .ql-editor 做排版。只有声明可编辑的元素才是作答位。
  const RICH_TEXT_EDITABLE =
    '[contenteditable="true" i], [contenteditable=""], [contenteditable="plaintext-only" i]';
  const ANSWER_INPUT =
    'input:is([type="radio" i], [type="checkbox" i], [type="text" i], [type="number" i], :not([type])), textarea';
  const UTILITY_AREA =
    `${SLIDE_READER}, nav, [role="navigation"], [role="banner"], [role="search"], [role="toolbar"], [role="menu"], [role="listbox"]`;
  const UTILITY_FIELD =
    '[role="searchbox"], [role="combobox"], [list], [aria-autocomplete="list"], [aria-autocomplete="both"]';
  const ACCOUNT_AUTOCOMPLETE =
    /(?:^|\s)(?:username|email|tel|name|nickname|current-password|new-password|one-time-code)(?:\s|$)/i;
  const UTILITY_FORM =
    /(?:^|\/)(?:search|filter|login|signin|signup|register|preferences|settings)(?:\/|[?#]|$)/i;
  const UTILITY_NAME =
    /(?:^|[^a-z])(?:search|filter|captcha|username|nickname|pagenumber|pageindex)(?:[^a-z]|$)/i;
  const GENERIC_QUESTION_ROOT =
    '.questionItem, .question-item, .qItem, .q-item, .question, [data-question-id]';
  const QUESTION_GROUP = 'fieldset, [role="group"], [role="radiogroup"]';
  const PROMPT = '.stem, .q-title, .question-stem, [data-question-stem], .j-title, .j-richTxt';
  const QUESTION_TEXT =
    /[?？]|_{2,}|(?:下列|以下).{0,24}(?:哪|正确|错误|符合)|(?:试求|求出|求证|计算|简述|填空|列举|写出|证明)|\b(?:calculate|compute|explain|solve|which|what|determine)\b/i;

  const ANSWER_CHROME =
    '[class*="toolbar"], [class*="Toolbar"], [role="toolbar"], ' +
    '[class*="upload"], [class*="Upload"], [class*="attach"], [class*="Attach"], ' +
    '.ql-toolbar, .w-e-toolbar, .cke_toolbar, .cke_top, .cke_bottom, ' +
    '.j-wap-tips, .answer-tip';
  const EDITOR_WRAPPER = '.ql-container, .w-e-text-container, .cke_contents, .cke';
  // 用于保护只读题干不被 ANSWER_CHROME / 编辑器切片误删
  const STEM_GUARD =
    '.j-title, .qaDescription, .j-richTxt, .stem, .q-title, .question-stem, [data-question-stem]';
  // 选项容器内部在 MOOC 上也会用 .j-richTxt，因此判断「选项节点是否误包了题干」时不含 .j-richTxt
  const QUESTION_STEM_ONLY =
    '.j-title, .qaDescription, .stem, .q-title, .question-stem, [data-question-stem]';
  const NOISE_NODES =
    '.position, .qaCate, .j-qacate, .qaIndex, .j-qaindex, .qaMark, .j-qamark, ' +
    '.aiQuery, .j-aiQuery, .scoreLabel, .j-scoreLabel, .f-dn';
  const PLATFORM_HINT_RE = /答案内容超过\s*\d+\s*字建议使用附件形式上传[。.]?/g;
  const ATTACHMENT_TRIGGER_RE = /(?:上传|添加|提交)附件|选择文件|上传文件/;

  const MAX_IMAGES_PER_QUESTION = 12;

  // 在克隆脱离活 DOM 前记录每张有效 <img> 的已解析地址（保留 srcset / <picture> 的 currentSrc）
  const cloneImgUrlMap = new WeakMap();

  function cleanText(s) {
    return String(s || '')
      // 零宽字符和方向控制符（Unicode Cf 类）：页面上看不见，
      // 但会让「题干为空」的判断失败，也会混进去重 key 里
      .replace(/\p{Cf}/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 与 RICH_TEXT_EDITABLE 语义保持一致的富文本编辑框判定 */
  function isRichText(el) {
    if (!el || el.nodeType !== 1) return false;
    const attr = el.getAttribute?.('contenteditable');
    if (attr !== null && attr !== undefined) {
      const val = String(attr).trim().toLowerCase();
      if (val === 'false') return false;
      if (val === '' || val === 'true' || val === 'plaintext-only') return true;
    }
    return el.isContentEditable === true;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  /**
   * 活 DOM 上的图片可见性与装饰过滤：
   * 过滤 display:none / visibility:hidden / opacity:0 / 0×0 / aria-hidden / .f-dn / role=presentation。
   * 注意：不拒绝 1×1（测试夹具 px.png 为 1×1），也不拒绝 naturalWidth===0（部分测试/慢加载图带显式宽高）。
   */
  function isVisibleImage(img) {
    if (!img || img.nodeType !== 1) return false;
    if (img.closest('[aria-hidden="true"], .f-dn, [hidden]')) return false;
    const role = (img.getAttribute('role') || '').trim().toLowerCase();
    if (role === 'presentation' || role === 'none') return false;
    if (!isVisible(img)) return false;
    const style = getComputedStyle(img);
    if (Number(style.opacity) === 0) return false;
    const parent = img.parentElement;
    if (parent && Number(getComputedStyle(parent).opacity) === 0) return false;
    return true;
  }

  function safeQueryAll(scope, selector) {
    if (!scope || !selector || typeof selector !== 'string' || !selector.trim()) return [];
    try {
      return [...scope.querySelectorAll(selector)];
    } catch (_) {
      return [];
    }
  }

  function safeQuery(scope, selector) {
    if (!scope || !selector || typeof selector !== 'string' || !selector.trim()) return null;
    try {
      return scope.querySelector(selector);
    } catch (_) {
      return null;
    }
  }

  function classOf(el) {
    return typeof el?.className === 'string' ? el.className : '';
  }

  function findSlideDeck() {
    const root = [...document.querySelectorAll(SLIDE_READER)].find(isVisible);
    if (!root) return null;

    const prefix = '.ux-h5pdfreader_container_footer_pages_';
    const counter = root.querySelector(prefix + 'in');
    const page = Number(counter?.value ?? counter?.textContent);
    const totalText = root.querySelector(prefix + 'total')?.textContent || '';
    const total = Number(totalText.match(/^\s*[\/／]?\s*(\d+)\s*$/)?.[1]);
    const next = root.querySelector(prefix + 'next');
    const viewer = root.querySelector('.ux-edu-pdfviewer');
    const busy = [...root.querySelectorAll('.ux-h5pdfreader_loadingwrap, [aria-busy="true"]')].some(isVisible);
    const valid = Number.isSafeInteger(page) && Number.isSafeInteger(total) && page >= 1 && page <= total;

    let rendered = true;
    if (viewer) {
      if (!valid) {
        rendered = false;
      } else {
        const loadedMedia = viewer.querySelector(
          `.page[data-page-number="${page}"][data-loaded="true"] :is(canvas, img, svg)`
        );
        if (loadedMedia) {
          rendered = true;
        } else {
          const pageNode = viewer.querySelector(`.page[data-page-number="${page}"]`);
          const explicitNotLoaded = pageNode?.getAttribute('data-loaded') === 'false';
          const hasMedia = !!pageNode?.querySelector('canvas, img, svg');
          rendered =
            !!pageNode &&
            !explicitNotLoaded &&
            !busy &&
            (hasMedia || cleanText(pageNode.textContent).length > 0);
        }
      }
    }

    const nextEnabled =
      isVisible(next) && !next.matches(':disabled, [aria-disabled="true"], .disabled, .disable, .z-dis');

    return { page, total, next, nextEnabled, ready: valid && !busy && rendered };
  }

  function findVideo(selectors = {}, scope = document) {
    if (selectors.video) {
      const matched = safeQueryAll(scope, selectors.video);
      for (const el of matched) {
        const video = el instanceof HTMLVideoElement ? el : el.querySelector?.('video');
        if (video instanceof HTMLVideoElement && isVisible(video)) return video;
      }
    }
    const videos = [...scope.querySelectorAll('video')].filter(isVisible);
    if (!videos.length) return null;
    // 页面里可能有预览小窗和主播放器，优先选面积大的；面积接近时优先选已加载源或正在播放的
    videos.sort((a, b) => {
      const areaDiff =
        b.getBoundingClientRect().width * b.getBoundingClientRect().height -
        a.getBoundingClientRect().width * a.getBoundingClientRect().height;
      if (Math.abs(areaDiff) > 400) return areaDiff;
      const score = (v) =>
        (v.paused ? 0 : 4) + (v.readyState > 0 ? 2 : 0) + (v.currentSrc || v.src ? 1 : 0);
      return score(b) - score(a);
    });
    return videos[0];
  }

  /**
   * 题目容器里所有能作答的控件。
   * 注意这里不含 contenteditable —— 富文本答题框不是 input，
   * 用 collectRichText 单独收，混在一起会把「填值」和「判空」都搞乱。
   */
  function collectInputs(root) {
    return [...root.querySelectorAll(ANSWER_INPUT)].filter(isAnswerInput);
  }

  function isAnswerInput(el) {
    if (el.matches(`:disabled, ${UTILITY_FIELD}`) || el.readOnly || el.closest(UTILITY_AREA)) return false;
    if (ACCOUNT_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '')) return false;
    // 单选、多选的原生控件有时由可见的标签代替显示。
    return isChoiceInput(el) || isVisible(el);
  }

  function isChoiceInput(el) {
    return el?.type === 'radio' || el?.type === 'checkbox';
  }

  /**
   * 题目容器里可见的富文本答题框。
   * 作业、主观题用的是 Quill 那套 contenteditable，没有 input 也没有 textarea，
   * 只按控件找的话整道题会被当成「填空」，然后去填工具栏里的隐藏输入框。
   */
  function collectRichText(root) {
    return [...root.querySelectorAll(RICH_TEXT_EDITABLE)].filter(isVisibleEditor);
  }

  function isVisibleEditor(el) {
    return isVisible(el) && !el.closest(`${UTILITY_AREA}, [aria-hidden="true"]`);
  }

  /**
   * 识别题型。
   * @returns {'single'|'multi'|'fill'|'essay'|'unknown'}
   */
  function detectType(root, richTexts = null, inputs = collectInputs(root)) {
    const radios = inputs.filter((el) => el.type === 'radio').length;
    const checkboxCount = inputs.filter((el) => el.type === 'checkbox').length;
    const textareaCount = inputs.filter((el) => el.tagName === 'TEXTAREA').length;
    const texts = inputs.some((el) => el.type === 'text' || el.type === 'number');
    const rich = richTexts || collectRichText(root);
    const cls = classOf(root);

    // 结构优先：多选要求至少 2 个复选框（或唯一复选框且无其他控件并带多选类名），
    // 防止题目内夹带单个辅助勾选框覆盖整道题型。
    if (
      checkboxCount >= 2 ||
      (checkboxCount === 1 &&
        !radios &&
        !textareaCount &&
        !texts &&
        !rich.length &&
        /MultiChoice|MultiSelect|Checkbox/i.test(cls))
    ) {
      return 'multi';
    }
    if (radios >= 2) return 'single';
    if (textareaCount > 0) {
      // 多空 textarea 或明确填空类名按填空处理，单空普通 textarea 按简答处理
      if (textareaCount > 1 || /FillBlank|FillIn|Blank|填空/i.test(cls)) return 'fill';
      return 'essay';
    }
    // 富文本答题框要排在纯文本框前面：工具栏里的隐藏 input 也会被算进 texts
    if (rich.length) return 'essay';
    if (texts) {
      // 有文字输入框，除非类名明确是简答，否则按填空处理
      return /ShortAnswer|Essay|简答|问答/i.test(cls) ? 'essay' : 'fill';
    }

    // 结构看不出来才退回类名
    if (/MultiChoice|MultiSelect|Checkbox/i.test(cls)) return 'multi';
    if (/FillBlank|FillIn|Blank|填空/i.test(cls)) return 'fill';
    if (/TrueFalse|判断/i.test(cls)) return 'single';
    if (/ShortAnswer|Essay|简答|问答/i.test(cls)) return 'essay';
    if (/Choice|Single|Radio|Select/i.test(cls)) return 'single';

    return 'unknown';
  }

  /**
   * 找出所有题目容器。
   * @param {object} selectors 用户在设置页配的覆盖选择器
   * @param {ParentNode} scope 搜索范围，默认整个文档。测试时传子树，把不同夹具隔开。
   * @returns {Array<{root: Element, inputs: Element[], richTexts?: Element[], q?: object}>}
   */
  function findQuestionBlocks(selectors = {}, scope = document) {
    // 1. 用户显式配的选择器最优先
    if (selectors.quizContainer) {
      const roots = safeQueryAll(scope, selectors.quizContainer).filter(isVisible);
      if (roots.length) return roots.map((root) => ({ root, inputs: collectInputs(root) }));
    }

    // 2. 平台固定容器
    const known = [...scope.querySelectorAll(QUESTION_ROOT)].filter(isVisible);
    if (known.length) {
      return known.map((root) => ({ root, inputs: collectInputs(root) }));
    }

    return findFallbackQuestions(selectors, scope);
  }

  function findFallbackQuestions(selectors, scope) {
    const roots = new Map();
    for (const control of scope.querySelectorAll(`${ANSWER_INPUT}, ${RICH_TEXT_EDITABLE}`)) {
      if (control.closest('header, footer, aside, [role="contentinfo"], [aria-hidden="true"]')) continue;
      const form = control.closest('form');
      if (
        form &&
        (UTILITY_FORM.test(form.getAttribute('action') || '') ||
          form.querySelector('input[type="password"], input[type="search"]'))
      ) {
        continue;
      }
      const names = `${control.id} ${control.getAttribute('name') || ''}`.replace(/([a-z])([A-Z])/g, '$1 $2');
      if (UTILITY_NAME.test(names)) continue;
      const native = control.matches(ANSWER_INPUT);
      const writable = native ? isAnswerInput(control) : isVisibleEditor(control);
      if (!writable) continue;

      const root = fallbackQuestionRoot(control);
      if (!root || !scope.contains(root) || !isVisible(root)) continue;
      if (!roots.has(root)) roots.set(root, { root, inputs: [], richTexts: [] });
      const block = roots.get(root);
      (native ? block.inputs : block.richTexts).push(control);
    }

    const candidates = [...roots.keys()];
    return [...roots.values()]
      .filter(({ root }) => !candidates.some((other) => other !== root && root.contains(other)))
      .map(({ root, inputs, richTexts }) => {
        const q = extractQuestion(root, inputs, selectors, richTexts);
        return { root, inputs, richTexts, q, fallback: true };
      })
      .filter(({ root, inputs, q }) => hasQuestionEvidence(root, inputs, q, selectors))
      .sort((a, b) => (a.root.compareDocumentPosition(b.root) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  }

  function fallbackQuestionRoot(control) {
    const container = control.closest(GENERIC_QUESTION_ROOT) || control.closest(QUESTION_GROUP);
    if (container) return container;
    const parent = control.parentElement;
    for (const root of [parent, parent?.parentElement]) {
      if (!root || root.matches('body, html, main')) continue;
      if (
        [...root.children].some(
          (child) =>
            child.matches(PROMPT) ||
            (child.matches('p, .prompt') && QUESTION_TEXT.test(cleanText(child.innerText)))
        )
      ) {
        return root;
      }
    }
    return null;
  }

  function hasQuestionEvidence(root, inputs, q, selectors) {
    const prompt = safeQuery(root, selectors.questionStem || PROMPT);
    const hasPrompt =
      prompt && isVisible(prompt) && (cleanText(prompt.innerText) || imageUrlsOf(prompt).length);
    const hasQuestionText = q.stem.length >= 4 && QUESTION_TEXT.test(q.stem);
    if (!hasPrompt && !hasQuestionText && !q.stemImages.length) return false;
    if (q.type === 'fill' || q.type === 'essay') return q.blanks.length > 0 && !inputs.some(isChoiceInput);
    if (q.type !== 'single' && q.type !== 'multi') return false;
    if (inputs.length < 2 || inputs.some((el) => el.type !== inputs[0].type)) return false;
    if (q.type === 'single' && new Set(inputs.map((el) => el.name).filter(Boolean)).size > 1) return false;
    const labels = choiceLabels(root, inputs, selectors);
    return (
      q.options.length === inputs.length &&
      inputs.every((input, index) => {
        const label = labels[index];
        return (
          !!cleanText(input.getAttribute('aria-label')) ||
          (label !== root && isVisible(label) && !!(cleanText(label.innerText) || imageUrlsOf(label).length))
        );
      })
    );
  }

  /** 判断题目块是否只有附件上传入口、没有任何可填作答控件 */
  function isAttachmentOnly(root, inputs = collectInputs(root), richTexts = collectRichText(root)) {
    if (!root || inputs.length || richTexts.length) return false;
    if (root.querySelector('input[type="file"]')) return true;
    const triggers = [
      ...root.querySelectorAll(
        'button, a, label, [role="button"], [class*="upload"], [class*="Upload"], [class*="attach"], [class*="Attach"]'
      )
    ];
    return triggers.some(
      (el) => isVisible(el) && ATTACHMENT_TRIGGER_RE.test(cleanText(el.innerText || el.textContent))
    );
  }

  /** 计算活 DOM 节点相对于 root 的子索引路径，绝不修改活 DOM */
  function pathFromRoot(root, node) {
    const path = [];
    let cur = node;
    while (cur && cur !== root) {
      const parent = cur.parentElement;
      if (!parent) return null;
      let idx = 0;
      let sib = cur.previousElementSibling;
      while (sib) {
        idx++;
        sib = sib.previousElementSibling;
      }
      path.push(idx);
      cur = parent;
    }
    return cur === root ? path.reverse() : null;
  }

  function resolveByPath(root, path) {
    let cur = root;
    for (let i = 0; i < path.length; i++) {
      cur = cur?.children?.[path[i]];
      if (!cur) return null;
    }
    return cur;
  }

  /**
   * 过滤可安全从题干克隆中摘除的选项节点：
   * 必须是 root 的真后代、不包裹多个选项控件、且不包含题干锚点。
   */
  function safeChoiceExcludeNodes(root, choiceInputs, selectors = {}) {
    if (!choiceInputs || !choiceInputs.length) return [];
    const labels = choiceLabels(root, choiceInputs, selectors);
    const customStemSel =
      typeof selectors.questionStem === 'string' && selectors.questionStem.trim()
        ? selectors.questionStem.trim()
        : '';
    const out = [];
    const seen = new Set();

    for (const node of labels) {
      if (!node || node === root || seen.has(node) || !root.contains(node)) continue;
      if (choiceInputs.length > 1) {
        let containedInputs = 0;
        for (const inp of choiceInputs) {
          if (node.contains(inp)) containedInputs++;
        }
        if (containedInputs > 1) continue;
      }
      if (node.matches(QUESTION_STEM_ONLY) || node.querySelector(QUESTION_STEM_ONLY)) continue;
      if (customStemSel) {
        try {
          if (node.matches(customStemSel) || node.querySelector(customStemSel)) continue;
        } catch (_) {
          /* 忽略无效自定义选择器 */
        }
      }
      seen.add(node);
      out.push(node);
    }
    return out;
  }

  /**
   * 在不修改活 DOM 的前提下克隆 root，并在任何节点删除之前完成：
   *   1. 活 DOM <img> 的可见性/aria-hidden 过滤与 currentSrc 解析（映射至克隆节点）
   *   2. 待摘除选项节点的树路径映射
   *   3. 活 DOM 富文本编辑器节点与克隆节点的一一配对
   */
  function prepareLiveClone(root, excludeNodes = []) {
    const clone = root.cloneNode(true);
    const liveConnected = !!root.isConnected;

    const liveImgs = [...root.querySelectorAll('img')];
    const cloneImgs = [...clone.querySelectorAll('img')];
    const deadImgs = [];

    for (let i = 0; i < liveImgs.length && i < cloneImgs.length; i++) {
      const liveImg = liveImgs[i];
      const cloneImg = cloneImgs[i];
      if (liveConnected && !isVisibleImage(liveImg)) {
        deadImgs.push(cloneImg);
        continue;
      }
      const url = resolveImageUrl(liveImg);
      if (url) {
        cloneImgUrlMap.set(cloneImg, url);
      } else {
        deadImgs.push(cloneImg);
      }
    }

    const excludeCloneNodes = [];
    for (const node of excludeNodes) {
      const path = pathFromRoot(root, node);
      if (!path) continue;
      const target = resolveByPath(clone, path);
      if (target && target !== clone) excludeCloneNodes.push(target);
    }

    const liveEditors = [...root.querySelectorAll(RICH_TEXT_EDITABLE)];
    const cloneEditors = [...clone.querySelectorAll(RICH_TEXT_EDITABLE)];

    return { clone, deadImgs, excludeCloneNodes, liveEditors, cloneEditors };
  }

  function removeChoiceLabelsAndControls(clone) {
    // 只删选项标签。填空题的 label 可能同时包含题干和答题框。
    clone.querySelectorAll('label').forEach((label) => {
      const control = label.htmlFor
        ? clone.querySelector(`#${CSS.escape(label.htmlFor)}`)
        : label.querySelector('input[type="radio" i], input[type="checkbox" i]');
      if (isChoiceInput(control)) label.remove();
    });

    // 再删剩下的控件本身
    clone.querySelectorAll('input, textarea, button, script, style').forEach((el) => el.remove());

    // 题号、题型、分值、得分栏、AI 入口都不是题干内容
    clone.querySelectorAll(NOISE_NODES).forEach((el) => el.remove());
  }

  function stemClone(root, excludeNodes = []) {
    const { clone, deadImgs, excludeCloneNodes, liveEditors, cloneEditors } = prepareLiveClone(
      root,
      excludeNodes
    );

    deadImgs.forEach((img) => img.remove());
    excludeCloneNodes.forEach((el) => el.remove());

    // 答题区：编辑器本身（或其专属外层 .ql-container），加上它在同一层后面的兄弟（上传附件、提交按钮）。
    // 只删这一层，不往上砍 —— 作业页的正文和答题框可能就在同一个容器里。
    // 同时只认「可见且可编辑的」编辑器：只读 Quill 题干、隐藏粘贴板节点绝不触发向后切片。
    liveEditors.forEach((live, i) => {
      const ed = cloneEditors[i];
      if (!ed || !ed.parentElement) return;

      if (!isVisibleEditor(live)) {
        ed.remove(); // 隐藏的假编辑器，删它自己就够
        return;
      }

      const wrapper = ed.closest(EDITOR_WRAPPER);
      const anchor =
        wrapper && wrapper !== clone && wrapper.parentElement && !wrapper.querySelector(STEM_GUARD)
          ? wrapper
          : ed;

      const siblings = [...anchor.parentElement.children];
      for (let k = siblings.length - 1; k >= siblings.indexOf(anchor); k--) siblings[k].remove();
    });

    // 工具栏/上传区可能排在编辑器前面，按类名再摘一遍；若容器里裹着题干锚点则不误删
    clone.querySelectorAll(ANSWER_CHROME).forEach((el) => {
      if (!el.querySelector(STEM_GUARD)) el.remove();
    });

    removeChoiceLabelsAndControls(clone);
    return clone;
  }

  /**
   * 最小化兜底克隆：只在常规 stemClone 把题干和图片全部切空时启用
   * （例如题目放在答题框下方、或题干容器恰好命中了宽泛的样式关键词）。
   */
  function minimalStemClone(root, excludeNodes = []) {
    const { clone, deadImgs, excludeCloneNodes } = prepareLiveClone(root, excludeNodes);
    deadImgs.forEach((img) => img.remove());
    excludeCloneNodes.forEach((el) => el.remove());
    clone.querySelectorAll(RICH_TEXT_EDITABLE).forEach((el) => el.remove());
    clone
      .querySelectorAll('.ql-toolbar, .w-e-toolbar, .cke_toolbar, [role="toolbar"], .j-wap-tips, .answer-tip')
      .forEach((el) => el.remove());
    removeChoiceLabelsAndControls(clone);
    return clone;
  }

  function stemSource(root, selectors = {}, excludeNodes = null) {
    const configured = selectors.questionStem && safeQuery(root, selectors.questionStem);
    if (configured) return configured;

    let excludes = excludeNodes;
    if (excludes == null) {
      const inputs = collectInputs(root);
      const choiceInputs = inputs.filter(isChoiceInput);
      excludes = safeChoiceExcludeNodes(root, choiceInputs, selectors);
    }

    const primary = stemClone(root, excludes);
    if (stemTextOf(primary) || imageUrlsOf(primary).length) return primary;
    const fallback = minimalStemClone(root, excludes);
    return stemTextOf(fallback) || imageUrlsOf(fallback).length ? fallback : primary;
  }

  function extractStem(root, selectors = {}) {
    return stemTextOf(stemSource(root, selectors));
  }

  function stemTextOf(source) {
    let text = cleanText(source.innerText || source.textContent);
    const cleaned = cleanText(text.replace(PLATFORM_HINT_RE, ' '));
    if (cleaned) text = cleaned;

    // 题干里的公式同样补一份，概率论、电路这类课的题干离不开公式
    const formula = formulaTextOf(source);
    const merged = formula && !text.includes(formula) ? cleanText(`${text} ${formula}`) : text;

    return merged.slice(0, 1500);
  }

  /** 题干里的图片地址。题干整段是图片时，只能把这些图交给模型看 */
  function stemImagesOf(root, selectors = {}) {
    return imageUrlsOf(stemSource(root, selectors));
  }

  /** 元素里所有图片节点。公式题、图形题全靠这个 */
  function imageElementsOf(el) {
    return el.matches('img') ? [el] : [...el.querySelectorAll('img')];
  }

  function resolveImageUrl(img) {
    if (!img) return '';
    const cached = cloneImgUrlMap.get(img);
    if (cached) return cached;

    const raw = (
      img.currentSrc ||
      img.src ||
      img.getAttribute?.('data-src') ||
      img.getAttribute?.('data-original') ||
      ''
    ).trim();
    if (!raw) return '';
    if (/^data:image\//i.test(raw)) return raw;
    if (/^https?:\/\//i.test(raw)) return raw;
    try {
      const resolved = new URL(raw, document.baseURI).href;
      return /^https?:\/\//i.test(resolved) ? resolved : '';
    } catch (_) {
      return '';
    }
  }

  function imageUrlsOf(el) {
    if (!el) return [];
    const connected = !!el.isConnected;
    const seen = new Set();
    const out = [];
    for (const img of imageElementsOf(el)) {
      if (connected && !isVisibleImage(img)) continue;
      const url = resolveImageUrl(img);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push(url);
    }
    return out;
  }

  /**
   * 把渲染成图片或 MathJax/KaTeX/Quill 的公式还原成可读文本。
   * 支持同一容器内 KaTeX/MathJax 与 <img alt> 混排的情况。
   */
  function formulaTextOf(el) {
    if (!el) return '';

    const parts = [];

    // KaTeX 和 MathJax 都会把 LaTeX 源码留在 annotation 里
    el.querySelectorAll('annotation[encoding="application/x-tex"]').forEach((a) => {
      const t = cleanText(a.textContent);
      if (t) parts.push(t);
    });

    // Quill 公式节点或常见公式编辑器会在 data-* 上保留原始 LaTeX
    el.querySelectorAll('.ql-formula[data-value], [data-latex], [data-tex], [data-formula]').forEach((n) => {
      const t = cleanText(
        n.getAttribute('data-value') ||
          n.getAttribute('data-latex') ||
          n.getAttribute('data-tex') ||
          n.getAttribute('data-formula')
      );
      if (t) parts.push(t);
    });

    // MathJax / KaTeX 容器若未含 annotation，则补读其无障碍文本
    el.querySelectorAll('mjx-container, .katex').forEach((n) => {
      if (n.querySelector('annotation[encoding="application/x-tex"]')) return;
      const t = cleanText(n.getAttribute('aria-label'));
      if (t) parts.push(t);
    });

    // 图片形式的公式：不因已有 TeX 节点而跳过共存的图片 alt/title
    imageElementsOf(el).forEach((img) => {
      if (img.closest('mjx-container, .katex')) return;
      const t = cleanText(img.getAttribute('alt') || img.getAttribute('title'));
      if (t) parts.push(t);
    });

    return [...new Set(parts)].join(' ');
  }

  /**
   * 为选项控件寻找对应标签/选项容器。
   */
  function choiceLabel(root, input) {
    return [...(input.labels || [])].find((label) => root.contains(label)) || input.parentElement;
  }

  function choiceLabels(root, inputs, selectors = {}) {
    const configured = selectors.optionItem ? safeQueryAll(root, selectors.optionItem) : [];
    return configured.length === inputs.length
      ? configured
      : inputs.map((input) => choiceLabel(root, input));
  }

  /**
   * 按选项优先原则打包题目视觉图片（保持 MAX_IMAGES_PER_QUESTION = 12）：
   * 先给选项图片预留配额，再填充题干图片，避免多图题干把选项 C/D 截断掉；
   * 最终顺序保持「题干图片 → 选项 A → B → C …」，并暴露截断统计供调用方打日志。
   */
  function collectQuestionImages(q, maxTotal = MAX_IMAGES_PER_QUESTION) {
    const limit = Math.max(1, Number(maxTotal) || MAX_IMAGES_PER_QUESTION);
    const seen = new Set();

    const optEntries = [];
    for (const o of q?.options || []) {
      const letter = LETTERS[o.index] || String(o.index);
      const uniqueOptImgs = [];
      for (const url of o.images || []) {
        if (!url || seen.has(url)) continue;
        seen.add(url);
        uniqueOptImgs.push(url);
      }
      uniqueOptImgs.forEach((url, i) => {
        optEntries.push({
          url,
          label: uniqueOptImgs.length > 1 ? `选项 ${letter} 的图 ${i + 1}` : `选项 ${letter}`
        });
      });
    }

    const stemUrls = [];
    for (const url of q?.stemImages || []) {
      if (!url || seen.has(url)) continue;
      seen.add(url);
      stemUrls.push(url);
    }

    const totalAvailable = stemUrls.length + optEntries.length;

    // 若题干纯图片且选项图本身已占满上限，至少为题干留出 1 个位置
    const minStemReserve = !q?.stem && stemUrls.length > 0 && optEntries.length >= limit ? 1 : 0;
    const optionBudget = Math.max(0, limit - minStemReserve);
    const keptOptions = optEntries.slice(0, optionBudget);
    const stemBudget = Math.max(0, limit - keptOptions.length);
    const keptStemUrls = stemUrls.slice(0, stemBudget);

    const stemEntries = keptStemUrls.map((url, i) => ({
      url,
      label: keptStemUrls.length > 1 ? `题干图片 ${i + 1}` : '题干图片'
    }));

    return {
      images: [...stemEntries, ...keptOptions],
      truncatedStem: stemUrls.length - keptStemUrls.length,
      truncatedOptions: optEntries.length - keptOptions.length,
      totalAvailable
    };
  }

  function questionImagesOf(q, maxTotal = MAX_IMAGES_PER_QUESTION) {
    return collectQuestionImages(q, maxTotal).images;
  }

  /**
   * 从容器里抽出题干、题型、选项或填空位。
   * @returns {{stem: string, stemImages: string[], type: string, options: Array, blanks: Element[], inputs: Element[], attachmentOnly: boolean}}
   */
  function extractQuestion(
    root,
    inputs = collectInputs(root),
    selectors = {},
    richTexts = collectRichText(root)
  ) {
    const all = inputs;
    const type = detectType(root, richTexts, all);

    let options = [];
    let blanks = [];
    let used = all;
    let excludeNodes = [];

    if (type === 'single' || type === 'multi') {
      // 按已判定的题型挑选对应控件，防止单选里夹带的单个辅助复选框混入选项
      const preferred = all.filter((i) => i.type === (type === 'multi' ? 'checkbox' : 'radio'));
      const choiceInputs = preferred.length ? preferred : all.filter(isChoiceInput);

      // 设置页里配了 optionItem 就按它取选项容器，数量对不上再退回启发式
      const labels = choiceLabels(root, choiceInputs, selectors);
      excludeNodes = safeChoiceExcludeNodes(root, choiceInputs, selectors);

      options = choiceInputs
        .map((input, index) => {
          const label = labels[index];

          // 选项整段是图片时，先从活 DOM 提取并过滤可见图片
          const images = imageUrlsOf(label);

          let text = cleanText(label?.innerText);
          if (!text) {
            const aria = cleanText(input.getAttribute('aria-label'));
            const explicitVal =
              !images.length && input.hasAttribute('value') ? cleanText(input.value) : '';
            text = aria || explicitVal;
          }

          // 去掉选项前面的 A. B. C. 编号，交给模型自己对应下标
          text = text.replace(/^[A-ZＡ-Ｚ][.、．:：)）]\s*/, '').trim();

          // 公式选项补一份可读形式，避免分式被压成 "118"
          const formula = formulaTextOf(label);

          // 选项图片/公式前常带裸编号（如 "A" 而非 "A."），一并剥离
          if ((images.length > 0 || formula) && /^[A-ZＡ-Ｚ]$/.test(text)) {
            text = '';
          }

          if (formula && !text.includes(formula)) {
            text = cleanText(`${text} ${formula}`);
          }

          return { index, text, images, input, label };
        })
        // 有文字或者有图片都算有效选项。纯图片选项以前会被过滤掉，
        // 导致整道选择题「解析出 0 个选项」被跳过。
        .filter((o) => o.text || o.images.length);

      used = choiceInputs;
    } else if (richTexts.length) {
      // 作业、主观题：答题区是富文本编辑器，就用它当唯一的作答位
      blanks = richTexts;
      used = richTexts;
    } else {
      blanks = all.filter(
        (el) => el.tagName === 'TEXTAREA' || el.type === 'text' || el.type === 'number' || !el.type
      );
      used = blanks;
    }

    const source = stemSource(root, selectors, excludeNodes);
    const stem = cleanText(stemTextOf(source)).slice(0, 1500);

    // 题干图片去重并剔除已归属选项的图片 URL，防止选项图泄漏到题干
    const optionImageSet = new Set();
    for (const o of options) {
      for (const url of o.images) optionImageSet.add(url);
    }
    const stemImages = imageUrlsOf(source).filter((url) => !optionImageSet.has(url));
    const attachmentOnly = isAttachmentOnly(root, all, richTexts);

    return { stem, stemImages, type, options, blanks, inputs: used, attachmentOnly };
  }

  // ---------------------------------------------------------------- 页面导航与提交控件探测

  function findCatalogUnits(selectors = {}, scope = document) {
    const sel = selectors.chapterItem;
    let units = sel
      ? safeQueryAll(scope, sel)
      : [...scope.querySelectorAll('.j-unitslist li')];

    units = units.filter(isVisible);

    // 兜底：有些版本目录不带 .j-unitslist，靠 .unit-name 反推 li
    if (!units.length && !sel) {
      units = [...scope.querySelectorAll('.unit-name')]
        .filter(isVisible)
        .map((el) => el.closest('li') || el.parentElement)
        .filter(Boolean);
    } else if (!units.length && sel) {
      // 自定义选择器未命中时仍保留原回退逻辑仅在导航处显式调用；这里保持行为一致
      units = [...scope.querySelectorAll('.j-unitslist li')].filter(isVisible);
      if (!units.length) {
        units = [...scope.querySelectorAll('.unit-name')]
          .filter(isVisible)
          .map((el) => el.closest('li') || el.parentElement)
          .filter(Boolean);
      }
    }

    return [...new Set(units)];
  }

  function findNextButton(selectors = {}, scope = document) {
    const sel = selectors.nextButton;
    if (sel) {
      const el = safeQuery(scope, sel);
      if (el && isVisible(el)) return el;
    }
    return [...scope.querySelectorAll('button, a, div[role="button"]')].find(
      (el) => isVisible(el) && /^(下一[节章课讲]|下一节|next)$/i.test(cleanText(el.innerText))
    );
  }

  function findSubmitButton(selectors = {}, scope = document) {
    const sel = selectors.submitButton;
    if (sel) {
      const el = safeQuery(scope, sel);
      if (el && isVisible(el)) return el;
    }
    return [...scope.querySelectorAll('button, a, .u-btn, .ant-btn, [role="button"]')].find(
      (el) =>
        isVisible(el) &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        /^(提交(?:答案|作业|试卷|测验)?|交卷)$/.test(cleanText(el.innerText))
    );
  }

  /**
   * 探测全部 7 项选择器匹配数及页面导航/提交控件，供 PROBE / PROBE_ALL_FRAMES 使用。
   */
  function probeControls(selectors = {}, scope = document, prefoundBlocks = null) {
    const sel = selectors || {};
    const blocks = Array.isArray(prefoundBlocks) ? prefoundBlocks : findQuestionBlocks(sel, scope);
    const units = findCatalogUnits(sel, scope);
    const nextBtn = findNextButton(sel, scope);
    const submitBtn = findSubmitButton(sel, scope);

    const countCustom = (key) => {
      const raw = typeof sel[key] === 'string' ? sel[key].trim() : '';
      if (!raw) return null;
      if (key === 'video') {
        return safeQueryAll(scope, raw).filter((el) => {
          const v = el instanceof HTMLVideoElement ? el : el.querySelector?.('video');
          return v instanceof HTMLVideoElement && isVisible(v);
        }).length;
      }
      return safeQueryAll(scope, raw).filter(isVisible).length;
    };

    const extracted = blocks.map((b) => b.q || extractQuestion(b.root, b.inputs, sel, b.richTexts));
    const heuristicStems = extracted.filter((q) => q.stem || (q.stemImages && q.stemImages.length)).length;
    const heuristicOptions = extracted.reduce((sum, q) => sum + (q.options ? q.options.length : 0), 0);

    const selectorMatches = {
      video: countCustom('video') ?? (findVideo({}, scope) ? 1 : 0),
      quizContainer: countCustom('quizContainer') ?? blocks.length,
      questionStem: countCustom('questionStem') ?? heuristicStems,
      optionItem: countCustom('optionItem') ?? heuristicOptions,
      chapterItem: countCustom('chapterItem') ?? units.length,
      nextButton: countCustom('nextButton') ?? (nextBtn ? 1 : 0),
      submitButton: countCustom('submitButton') ?? (submitBtn ? 1 : 0)
    };

    return {
      controls: {
        chapterItems: units.length,
        nextButton: !!nextBtn,
        submitButton: !!submitBtn
      },
      selectorMatches
    };
  }

  const api = {
    QUESTION_ROOT,
    RICH_TEXT_EDITABLE,
    ANSWER_INPUT,
    MAX_IMAGES_PER_QUESTION,
    cleanText,
    isRichText,
    isVisible,
    findVideo,
    findSlideDeck,
    collectInputs,
    collectRichText,
    detectType,
    isAttachmentOnly,
    findQuestionBlocks,
    extractQuestion,
    extractStem,
    stemImagesOf,
    imageUrlsOf,
    collectQuestionImages,
    questionImagesOf,
    findCatalogUnits,
    findNextButton,
    findSubmitButton,
    probeControls
  };

  globalThis.__MoocProbe = api;
  globalThis.__moocProbeCore = api;
})();
